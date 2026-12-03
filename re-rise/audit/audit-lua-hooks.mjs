#!/usr/bin/env node
// Static AST auditor for REFramework Lua scripts (clean-room zero-dependency Lua 5.3 AST).
// Catches known silent-failure and cross-quest crash patterns:
//   1. SDK_HOOK_RETVAL_CHECK: `sdk.hook(...)` used in ANY value-consuming expression position (assignment, if/while
//      condition, binary/logical expression, return, call arg) or `hook_ok(...)` (sdk.hook returns nil on success).
//   2. SINGLE_OVERLOAD_MAKE_QUEST_LIST: `get_method("makeQuestList_Normal")` (has 2 overloads in Rise; use `get_methods()`).
//   3. RAW_RETVAL_DEREF: `:call(` / `:get_field(` directly on a post-hook's raw 1st parameter (any parameter name, e.g.
//      `retval`/`r`/`list`, including callbacks passed through `install(...)` wrappers) without `sdk.to_managed_object(...)`.
//   4. MANAGED_STRING_NO_PERM_REF / MANAGED_ALLOC_NO_PERM_REF: `sdk.create_managed_string` (and `create_managed_array` /
//      `create_instance` / `create_userdata`, including guarded `sdk and sdk.create_* and safe(...) or nil` forms) must
//      strictly pin THAT EXACT variable via `:add_ref_permanent()`, rejecting:
//        - inline or two-line silent `or <var>` unpinned fallbacks (`local p = safe(...); return p or s`),
//        - discarded `safe(...)`/`pcall(...)` returns followed by raw `<var>` return or table store,
//        - weak `:add_ref()` fallbacks (`elseif` or inline `or`),
//        - dead-branch guards including constant-folded always-false conditions (`1 == 2`, `0 ~= 0`, `not true`),
//        - uncalled nested closures (`local function unused() return s:add_ref_permanent() end`),
//        - unrelated-variable laundering (`other:add_ref_permanent()`).
//   5. HOOK_LAZY_MANAGED_STRING: `sdk.create_managed_string(...)` reachable via intra-file call graph (including
//      forward-referenced local functions, aliases, IIFEs, higher-order wrappers, and local `install(m, pre, post)`
//      hook-wrappers) from any `sdk.hook(...)` or `pcall(sdk.hook, ...)` callback.
//      Main-thread callbacks (`re.on_frame`, `re.on_draw_ui`, `re.on_script_reset`, `re.on_*application_entry`) are excluded
//      except for deferred hooks registered inside them.
//
// Zero external dependencies, zero hardcoded paths.
//
// Usage:
//   node re-rise/audit/audit-lua-hooks.mjs --selftest
//   node re-rise/audit/audit-lua-hooks.mjs <file-or-dir> [...]

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseLua } from "./lua53-ast.mjs";

const ALLOC_METHODS = new Set([
  "create_managed_string",
  "create_managed_array",
  "create_instance",
  "create_userdata",
]);

const RAW_RETVAL_METHODS = new Set([
  "call",
  "get_field",
  "set_field",
  "get_size",
  "get_element",
]);

const MAIN_THREAD_RE_CALLBACKS = new Set([
  "on_frame",
  "on_draw_ui",
  "on_script_reset",
  "on_application_entry",
  "on_pre_application_entry",
  "on_config_save",
]);

const SAFE_CALL_WRAPPERS = new Set(["safe", "pcall", "xpcall"]);
const GUARDED_CALL_WRAPPERS = new Set(["guarded", "guarded_call"]);

// ---------------------------------------------------------------------------
// AST helpers & constant folder
// ---------------------------------------------------------------------------

function walkAst(node, visitor, parent = null) {
  if (!node || typeof node !== "object") return;
  if (visitor(node, parent) === false) return;
  for (const key of Object.keys(node)) {
    if (key === "loc" || key === "range") continue;
    const child = node[key];
    if (Array.isArray(child)) {
      for (const c of child) {
        if (c && typeof c === "object" && c.type) walkAst(c, visitor, node);
      }
    } else if (child && typeof child === "object" && child.type) {
      walkAst(child, visitor, node);
    }
  }
}

function getConstStringValue(node) {
  if (!node) return null;
  const lit = getStringLiteralValue(node);
  if (lit !== null) return lit;
  const ev = evalConstExpr(node);
  return ev.known && typeof ev.value === "string" ? ev.value : null;
}

// Extracts { base, name, indexer } from MemberExpression (`obj.prop` / `obj:prop`)
// or IndexExpression with a constant string key (`obj["prop"]`).
function getMemberAccess(node) {
  if (!node || typeof node !== "object") return null;
  if (node.type === "MemberExpression" && node.base && node.identifier && node.identifier.type === "Identifier") {
    return { base: node.base, name: node.identifier.name, indexer: node.indexer };
  }
  if (node.type === "IndexExpression" && node.base && node.index) {
    const key = getConstStringValue(node.index);
    if (key !== null) {
      return { base: node.base, name: key, indexer: "[" };
    }
  }
  return null;
}

function makeAliasCell(value, uninitialized = false) {
  return { value, uninitialized };
}

function lookupSdkAlias(name, env) {
  if (env && env.has(name)) {
    const cell = env.get(name);
    return cell ? cell.value : null;
  }
  if (name === "sdk") return { kind: "sdk" };
  return null;
}

function resolveSdkBinding(rawNode, env) {
  const node = unwrapGuardExpr(rawNode);
  if (!node || typeof node !== "object") return null;
  if (node.type === "Identifier") {
    return lookupSdkAlias(node.name, env);
  }
  const mem = getMemberAccess(node);
  if (mem && mem.indexer !== ":") {
    const baseBinding = resolveSdkBinding(mem.base, env);
    if (baseBinding && baseBinding.kind === "sdk") {
      return { kind: "sdk_member", member: mem.name };
    }
  }
  return null;
}

function getSdkMemberName(node, aliasEnvByNode = null) {
  if (!node || typeof node !== "object") return null;
  const env = aliasEnvByNode ? aliasEnvByNode.get(node) : null;
  const binding = resolveSdkBinding(node, env);
  return binding && binding.kind === "sdk_member" ? binding.member : null;
}

function isSdkMember(node, name, aliasEnvByNode = null) {
  return getSdkMemberName(node, aliasEnvByNode) === name;
}

function buildAliasEnvs(ast) {
  const aliasEnvByNode = new WeakMap();
  const rootEnv = new Map();

  function recordSubtree(node, env) {
    if (!node || typeof node !== "object") return;
    aliasEnvByNode.set(node, env);

    if (node.type === "FunctionDeclaration") {
      if (node.identifier) aliasEnvByNode.set(node.identifier, env);
      const bodyEnv = new Map(env);
      for (const p of node.parameters || []) {
        if (p && p.type === "Identifier") {
          aliasEnvByNode.set(p, bodyEnv);
          bodyEnv.set(p.name, makeAliasCell(null, false));
        }
      }
      walkStmts(node.body, bodyEnv);
      return;
    }

    if (node.type === "DoStatement") {
      walkStmts(node.body, new Map(env));
      return;
    }

    if (node.type === "IfStatement") {
      for (const cl of node.clauses || []) {
        if (!cl) continue;
        aliasEnvByNode.set(cl, env);
        if (cl.condition) recordSubtree(cl.condition, env);
        walkStmts(cl.body, new Map(env));
      }
      return;
    }

    if (node.type === "WhileStatement") {
      if (node.condition) recordSubtree(node.condition, env);
      walkStmts(node.body, new Map(env));
      return;
    }

    if (node.type === "RepeatStatement") {
      const bodyEnv = walkStmts(node.body, new Map(env));
      if (node.condition) recordSubtree(node.condition, bodyEnv);
      return;
    }

    if (node.type === "ForNumericStatement") {
      if (node.start) recordSubtree(node.start, env);
      if (node.end) recordSubtree(node.end, env);
      if (node.step) recordSubtree(node.step, env);
      const loopEnv = new Map(env);
      if (node.variable && node.variable.type === "Identifier") {
        aliasEnvByNode.set(node.variable, loopEnv);
        loopEnv.set(node.variable.name, makeAliasCell(null, false));
      }
      walkStmts(node.body, loopEnv);
      return;
    }

    if (node.type === "ForGenericStatement") {
      for (const it of node.iterators || []) recordSubtree(it, env);
      const loopEnv = new Map(env);
      for (const v of node.variables || []) {
        if (v && v.type === "Identifier") {
          aliasEnvByNode.set(v, loopEnv);
          loopEnv.set(v.name, makeAliasCell(null, false));
        }
      }
      walkStmts(node.body, loopEnv);
      return;
    }

    for (const key of Object.keys(node)) {
      if (key === "loc" || key === "range") continue;
      const child = node[key];
      if (Array.isArray(child)) {
        for (const c of child) {
          if (c && typeof c === "object" && c.type) recordSubtree(c, env);
        }
      } else if (child && typeof child === "object" && child.type) {
        recordSubtree(child, env);
      }
    }
  }

  function walkStmts(stmts, startEnv) {
    let env = startEnv;
    if (!Array.isArray(stmts)) return env;
    for (const st of stmts) {
      if (!st) continue;
      if (st.type === "LocalStatement") {
        aliasEnvByNode.set(st, env);
        const vars = st.variables || [];
        const inits = st.init || [];
        const resolved = [];
        for (let k = 0; k < inits.length; k++) {
          recordSubtree(inits[k], env);
          resolved.push(resolveSdkBinding(inits[k], env));
        }
        const nextEnv = new Map(env);
        for (let k = 0; k < vars.length; k++) {
          const v = vars[k];
          if (v && v.type === "Identifier") {
            aliasEnvByNode.set(v, nextEnv);
            const hasInit = k < inits.length;
            nextEnv.set(v.name, makeAliasCell(hasInit ? resolved[k] : null, !hasInit));
          }
        }
        env = nextEnv;
        continue;
      }

      if (st.type === "FunctionDeclaration" && st.identifier) {
        if (st.identifier.type === "Identifier") {
          const nextEnv = new Map(env);
          nextEnv.set(st.identifier.name, makeAliasCell(null, false));
          env = nextEnv;
        }
        recordSubtree(st, env);
        continue;
      }

      if (st.type === "AssignmentStatement") {
        aliasEnvByNode.set(st, env);
        const vars = st.variables || [];
        const inits = st.init || [];
        const resolved = [];
        for (let k = 0; k < inits.length; k++) {
          recordSubtree(inits[k], env);
          resolved.push(resolveSdkBinding(inits[k], env));
        }
        let nextEnv = env;
        for (let k = 0; k < vars.length; k++) {
          const v = vars[k];
          if (!v) continue;
          recordSubtree(v, env);
          if (v.type === "Identifier") {
            const val = k < inits.length ? resolved[k] : null;
            const existing = env.get(v.name);
            if (existing && existing.uninitialized) {
              existing.value = val;
              existing.uninitialized = false;
            } else {
              if (nextEnv === env) nextEnv = new Map(env);
              nextEnv.set(v.name, makeAliasCell(val, false));
            }
          }
        }
        env = nextEnv;
        continue;
      }

      recordSubtree(st, env);
    }
    return env;
  }

  aliasEnvByNode.set(ast, rootEnv);
  walkStmts(ast.body, rootEnv);
  return aliasEnvByNode;
}

function isReMainThreadCall(node) {
  if (!node || node.type !== "CallExpression") return false;
  const mem = getMemberAccess(node.base);
  return Boolean(
    mem &&
    mem.indexer !== ":" &&
    mem.base.type === "Identifier" &&
    mem.base.name === "re" &&
    MAIN_THREAD_RE_CALLBACKS.has(mem.name)
  );
}

function getAllocKind(node, aliasEnvByNode = null) {
  if (!node || node.type !== "CallExpression") return null;
  const member = getSdkMemberName(node.base, aliasEnvByNode);
  return member && ALLOC_METHODS.has(member) ? member : null;
}

function isMethodCallOnVar(node, varName, methodName) {
  return (
    node &&
    node.type === "CallExpression" &&
    node.base &&
    node.base.type === "MemberExpression" &&
    node.base.indexer === ":" &&
    node.base.base &&
    node.base.base.type === "Identifier" &&
    node.base.base.name === varName &&
    node.base.identifier &&
    node.base.identifier.name === methodName
  );
}

function isSafeOrPcallCall(node) {
  return (
    node &&
    node.type === "CallExpression" &&
    node.base &&
    node.base.type === "Identifier" &&
    SAFE_CALL_WRAPPERS.has(node.base.name)
  );
}

function isAnonFn(node) {
  return node && node.type === "FunctionDeclaration" && !node.identifier;
}

function getStringLiteralValue(node) {
  if (!node || node.type !== "StringLiteral") return null;
  if (typeof node.value === "string") return node.value;
  if (typeof node.raw === "string") {
    const r = node.raw;
    if ((r.startsWith('"') && r.endsWith('"')) || (r.startsWith("'") && r.endsWith("'"))) {
      return r.slice(1, -1);
    }
    const longM = r.match(/^\[(=*)\[([\s\S]*)\]\1\]$/);
    if (longM) return longM[2];
  }
  return null;
}

function isLuaFalsyValue(v) {
  return v === false || v === null;
}

function evalConstExpr(node) {
  if (!node || typeof node !== "object") return { known: false };
  switch (node.type) {
    case "BooleanLiteral":
      return { known: true, value: Boolean(node.value) };
    case "NilLiteral":
      return { known: true, value: null };
    case "NumericLiteral":
      return typeof node.value === "number" ? { known: true, value: node.value } : { known: false };
    case "StringLiteral": {
      const s = getStringLiteralValue(node);
      return s !== null ? { known: true, value: s } : { known: false };
    }
    case "UnaryExpression": {
      const arg = evalConstExpr(node.argument);
      if (!arg.known) return { known: false };
      if (node.operator === "not") return { known: true, value: isLuaFalsyValue(arg.value) };
      if (node.operator === "-" && typeof arg.value === "number") return { known: true, value: -arg.value };
      if (node.operator === "~" && typeof arg.value === "number") return { known: true, value: ~arg.value };
      if (node.operator === "#" && typeof arg.value === "string") return { known: true, value: arg.value.length };
      return { known: false };
    }
    case "BinaryExpression": {
      const l = evalConstExpr(node.left);
      const r = evalConstExpr(node.right);
      if (!l.known || !r.known) return { known: false };
      const lv = l.value;
      const rv = r.value;
      switch (node.operator) {
        case "==": return { known: true, value: lv === rv };
        case "~=": return { known: true, value: lv !== rv };
        case "<":
          if ((typeof lv === "number" && typeof rv === "number") || (typeof lv === "string" && typeof rv === "string")) {
            return { known: true, value: lv < rv };
          }
          return { known: false };
        case "<=":
          if ((typeof lv === "number" && typeof rv === "number") || (typeof lv === "string" && typeof rv === "string")) {
            return { known: true, value: lv <= rv };
          }
          return { known: false };
        case ">":
          if ((typeof lv === "number" && typeof rv === "number") || (typeof lv === "string" && typeof rv === "string")) {
            return { known: true, value: lv > rv };
          }
          return { known: false };
        case ">=":
          if ((typeof lv === "number" && typeof rv === "number") || (typeof lv === "string" && typeof rv === "string")) {
            return { known: true, value: lv >= rv };
          }
          return { known: false };
        case "+": return typeof lv === "number" && typeof rv === "number" ? { known: true, value: lv + rv } : { known: false };
        case "-": return typeof lv === "number" && typeof rv === "number" ? { known: true, value: lv - rv } : { known: false };
        case "*": return typeof lv === "number" && typeof rv === "number" ? { known: true, value: lv * rv } : { known: false };
        case "/": return typeof lv === "number" && typeof rv === "number" && rv !== 0 ? { known: true, value: lv / rv } : { known: false };
        case "//": return typeof lv === "number" && typeof rv === "number" && rv !== 0 ? { known: true, value: Math.floor(lv / rv) } : { known: false };
        case "%": return typeof lv === "number" && typeof rv === "number" && rv !== 0 ? { known: true, value: lv - Math.floor(lv / rv) * rv } : { known: false };
        case "^": return typeof lv === "number" && typeof rv === "number" ? { known: true, value: Math.pow(lv, rv) } : { known: false };
        case "&": return typeof lv === "number" && typeof rv === "number" ? { known: true, value: lv & rv } : { known: false };
        case "|": return typeof lv === "number" && typeof rv === "number" ? { known: true, value: lv | rv } : { known: false };
        case "~": return typeof lv === "number" && typeof rv === "number" ? { known: true, value: lv ^ rv } : { known: false };
        case "<<": return typeof lv === "number" && typeof rv === "number" ? { known: true, value: lv << rv } : { known: false };
        case ">>": return typeof lv === "number" && typeof rv === "number" ? { known: true, value: lv >>> rv } : { known: false };
        case "..":
          if ((typeof lv === "string" || typeof lv === "number") && (typeof rv === "string" || typeof rv === "number")) {
            return { known: true, value: String(lv) + String(rv) };
          }
          return { known: false };
        default:
          return { known: false };
      }
    }
    case "LogicalExpression": {
      const l = evalConstExpr(node.left);
      const r = evalConstExpr(node.right);
      if (node.operator === "and") {
        if (l.known && isLuaFalsyValue(l.value)) return l;
        if (l.known && !isLuaFalsyValue(l.value)) return r;
        if (r.known && isLuaFalsyValue(r.value)) return r;
        return { known: false };
      }
      if (node.operator === "or") {
        if (l.known && !isLuaFalsyValue(l.value)) return l;
        if (l.known && isLuaFalsyValue(l.value)) return r;
        return { known: false };
      }
      return { known: false };
    }
    default:
      return { known: false };
  }
}

function exprIsAlwaysFalsy(n) {
  const r = evalConstExpr(n);
  return r.known && isLuaFalsyValue(r.value);
}

// Strip outer null-guard wrappers such as `sdk and sdk.create_instance and safe(...) or nil`.
function unwrapGuardExpr(expr) {
  let cur = expr;
  while (cur && cur.type === "LogicalExpression") {
    if (cur.operator === "or" && cur.right && cur.right.type === "NilLiteral") {
      cur = cur.left;
      continue;
    }
    if (cur.operator === "and") {
      if (exprIsAlwaysFalsy(cur.left)) return null;
      cur = cur.right;
      continue;
    }
    break;
  }
  return cur;
}

function isDirectPermChain(node, aliasEnvByNode = null) {
  if (!node || node.type !== "CallExpression") return null;
  if (
    node.base &&
    node.base.type === "MemberExpression" &&
    node.base.indexer === ":" &&
    node.base.identifier &&
    node.base.identifier.name === "add_ref_permanent"
  ) {
    const inner = node.base.base;
    const directKind = getAllocKind(inner, aliasEnvByNode);
    if (directKind) return { allocNode: inner, allocKind: directKind };
    const wrapped = unwrapSafeOrPcallAlloc(inner, aliasEnvByNode);
    if (wrapped && wrapped.varOffset === 0) return wrapped;
  }
  return null;
}

function unwrapSafeOrPcallAlloc(rawExpr, aliasEnvByNode = null) {
  const expr = unwrapGuardExpr(rawExpr);
  if (!expr || expr.type !== "CallExpression") return null;

  const chained = isDirectPermChain(expr, aliasEnvByNode);
  if (chained) {
    return { allocNode: chained.allocNode, allocKind: chained.allocKind, varOffset: 0, alreadyPermChained: true };
  }

  const directKind = getAllocKind(expr, aliasEnvByNode);
  if (directKind) return { allocNode: expr, allocKind: directKind, varOffset: 0 };

  if (expr.base && expr.base.type === "Identifier" && (expr.base.name === "safe" || expr.base.name === "pcall")) {
    const varOffset = expr.base.name === "pcall" ? 1 : 0;
    const args = expr.arguments || [];
    if (args.length >= 1) {
      const a0 = args[0];
      // safe(sdk.create_managed_string, text) / safe(sdk["create_managed_string"], text) / safe(cms, text)
      const a0Member = getSdkMemberName(a0, aliasEnvByNode);
      if (a0Member && ALLOC_METHODS.has(a0Member)) {
        return { allocNode: expr, allocKind: a0Member, varOffset };
      }
      // safe(function() ... return sdk.create_managed_string(text) end)
      if (isAnonFn(a0) && Array.isArray(a0.body) && a0.body.length >= 1) {
        const ret = a0.body[a0.body.length - 1];
        if (ret && ret.type === "ReturnStatement" && Array.isArray(ret.arguments) && ret.arguments.length >= 1) {
          const retArg = unwrapGuardExpr(ret.arguments[0]);
          const k = getAllocKind(retArg, aliasEnvByNode);
          if (k) return { allocNode: retArg, allocKind: k, varOffset };
          const permChained = isDirectPermChain(retArg, aliasEnvByNode);
          if (permChained) {
            return { allocNode: permChained.allocNode, allocKind: permChained.allocKind, varOffset, alreadyPermChained: true };
          }
        }
      }
    }
  }
  return null;
}

// Walk an expression without descending into arbitrary FunctionDeclarations;
// ONLY allows descending into an anonymous FunctionDeclaration passed directly as arg0 of safe/pcall/xpcall.
function walkExprNoArbitraryFns(node, visitor) {
  if (!node || typeof node !== "object") return;
  if (node.type === "FunctionDeclaration") return;
  if (visitor(node) === false) return;
  if (isSafeOrPcallCall(node)) {
    const args = node.arguments || [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (i === 0 && isAnonFn(a)) {
        for (const st of a.body || []) walkExprNoArbitraryFns(st, visitor);
      } else {
        walkExprNoArbitraryFns(a, visitor);
      }
    }
    return;
  }
  for (const key of Object.keys(node)) {
    if (key === "loc" || key === "range") continue;
    const child = node[key];
    if (Array.isArray(child)) {
      for (const c of child) {
        if (c && typeof c === "object" && c.type) walkExprNoArbitraryFns(c, visitor);
      }
    } else if (child && typeof child === "object" && child.type) {
      walkExprNoArbitraryFns(child, visitor);
    }
  }
}

function containsPermCallOn(n, varName) {
  let found = false;
  walkExprNoArbitraryFns(n, (sub) => {
    if (isMethodCallOnVar(sub, varName, "add_ref_permanent")) {
      found = true;
      return false;
    }
    if (
      isSafeOrPcallCall(sub) &&
      Array.isArray(sub.arguments) &&
      sub.arguments.length >= 2 &&
      sub.arguments[0] &&
      sub.arguments[0].type === "MemberExpression" &&
      sub.arguments[0].base &&
      sub.arguments[0].base.type === "Identifier" &&
      sub.arguments[0].base.name === varName &&
      sub.arguments[0].identifier &&
      sub.arguments[0].identifier.name === "add_ref_permanent" &&
      sub.arguments[1] &&
      sub.arguments[1].type === "Identifier" &&
      sub.arguments[1].name === varName
    ) {
      found = true;
      return false;
    }
  });
  return found;
}

function exprReferencesAny(n, nameSet) {
  if (!n || nameSet.size === 0) return false;
  let found = false;
  walkExprNoArbitraryFns(n, (sub) => {
    if (sub.type === "Identifier" && nameSet.has(sub.name)) {
      found = true;
      return false;
    }
  });
  return found;
}

const READ_ONLY_INSPECTION_FNS = new Set([
  "type",
  "tostring",
  "tonumber",
  "print",
  "assert",
  "error",
  "logline",
  "push_log",
  "dbg_log",
  "log_info",
  "log_warn",
  "log_error",
]);

function isReadOnlyInspectionCall(node, aliasEnvByNode = null) {
  if (!node || node.type !== "CallExpression" || !node.base) return false;
  if (isSdkMember(node.base, "is_managed_object", aliasEnvByNode)) return true;
  if (node.base.type === "Identifier") {
    return READ_ONLY_INSPECTION_FNS.has(node.base.name);
  }
  const mem = getMemberAccess(node.base);
  if (mem && mem.indexer !== ":" && mem.base.type === "Identifier") {
    const b = mem.base.name;
    const m = mem.name;
    if (b === "log") return true;
    if (b === "string" && m === "format") return true;
  }
  return false;
}

function isDangerousEscapeCall(node, aliasEnvByNode = null) {
  if (!node || node.type !== "CallExpression" || !node.base) return false;
  if (isSdkMember(node.base, "to_ptr", aliasEnvByNode)) return true;
  if (node.base.type === "MemberExpression" && node.base.indexer === ":") {
    return true;
  }
  if (node.base.type === "Identifier" && node.base.name === "rawset") {
    return true;
  }
  const mem = getMemberAccess(node.base);
  if (mem && mem.indexer !== ":" && mem.base.type === "Identifier") {
    if (mem.base.name === "table" && mem.name === "insert") return true;
  }
  return false;
}

function isSafeDirectPermCall(node, varName) {
  if (!isSafeOrPcallCall(node)) return false;
  const args = node.arguments || [];
  return (
    args.length >= 2 &&
    args[0] &&
    args[0].type === "MemberExpression" &&
    args[0].base &&
    args[0].base.type === "Identifier" &&
    args[0].base.name === varName &&
    args[0].identifier &&
    args[0].identifier.name === "add_ref_permanent" &&
    args[1] &&
    args[1].type === "Identifier" &&
    args[1].name === varName
  );
}

function exprEscapesUnpinned(expr, aliasSet, aliasEnvByNode = null) {
  if (!expr || aliasSet.size === 0) return false;
  switch (expr.type) {
    case "Identifier":
      return aliasSet.has(expr.name);
    case "LogicalExpression":
      if (expr.operator === "and") {
        return exprEscapesUnpinned(expr.right, aliasSet, aliasEnvByNode);
      }
      if (expr.operator === "or") {
        return exprEscapesUnpinned(expr.left, aliasSet, aliasEnvByNode) || exprEscapesUnpinned(expr.right, aliasSet, aliasEnvByNode);
      }
      return false;
    case "BinaryExpression":
    case "UnaryExpression":
      return false;
    case "TableConstructorExpression":
      return (expr.fields || []).some((f) => f && exprEscapesUnpinned(f.value, aliasSet, aliasEnvByNode));
    case "CallExpression": {
      if (
        expr.base &&
        expr.base.type === "MemberExpression" &&
        expr.base.indexer === ":" &&
        expr.base.identifier &&
        expr.base.identifier.name === "add_ref_permanent"
      ) {
        return false;
      }
      if (isReadOnlyInspectionCall(expr, aliasEnvByNode)) return false;
      return (expr.arguments || []).some((a) => exprEscapesUnpinned(a, aliasSet, aliasEnvByNode));
    }
    default:
      return false;
  }
}

function safeCallReturnsPerm(callNode, varName) {
  if (!isSafeOrPcallCall(callNode)) return false;
  const args = callNode.arguments || [];
  if (args.length === 0) return false;
  const a0 = args[0];
  if (isSafeDirectPermCall(callNode, varName)) {
    return true;
  }
  if (!isAnonFn(a0)) return false;
  const localPermHolders = new Set();
  const localUnpinned = new Set([varName]);
  let returnsPerm = false;
  let hasUnpinnedReturn = false;

  function isPurePermExpr(expr) {
    if (!expr) return false;
    const unwrapped = unwrapGuardExpr(expr);
    if (!unwrapped) return false;
    if (isMethodCallOnVar(unwrapped, varName, "add_ref_permanent")) return true;
    if (unwrapped.type === "Identifier" && localPermHolders.has(unwrapped.name)) return true;
    if (isSafeOrPcallCall(unwrapped) && safeCallReturnsPerm(unwrapped, varName)) return true;
    return false;
  }

  function scanBody(stmts, inDead) {
    for (const st of stmts || []) {
      if (!st) continue;
      if (st.type === "IfStatement") {
        for (const cl of st.clauses || []) {
          const dead = inDead || (cl.type !== "ElseClause" && exprIsAlwaysFalsy(cl.condition));
          scanBody(cl.body, dead);
        }
        continue;
      }
      if (st.type === "LocalStatement" || st.type === "AssignmentStatement") {
        const vars = st.variables || [];
        const inits = st.init || [];
        for (let k = 0; k < Math.min(vars.length, inits.length); k++) {
          if (inDead || !vars[k] || vars[k].type !== "Identifier") continue;
          if (isPurePermExpr(inits[k])) {
            localPermHolders.add(vars[k].name);
          } else if (inits[k] && inits[k].type === "Identifier" && localUnpinned.has(inits[k].name)) {
            localUnpinned.add(vars[k].name);
          }
        }
        continue;
      }
      if (st.type === "ReturnStatement") {
        const r0 = (st.arguments || [])[0];
        if (!inDead && r0) {
          if (isPurePermExpr(r0)) {
            returnsPerm = true;
          } else if (exprEscapesUnpinned(r0, localUnpinned)) {
            hasUnpinnedReturn = true;
          }
        }
      }
    }
  }
  scanBody(a0.body, false);
  return returnsPerm && !hasUnpinnedReturn;
}

// ---------------------------------------------------------------------------
// Rule 4 bound-allocation dataflow analyzer
// ---------------------------------------------------------------------------

function inspectBoundAlloc(stmts, startIdx, varName, allocNode, allocKind, lines, fileLabel, issues, aliasEnvByNode = null) {
  let hasPermRef = false;
  let hasWeakAddRef = false;
  let hasSilentOrFallback = false;
  let hasDeadGuardPerm = false;
  let hasDiscardedSafePerm = false;
  let hasUnpinnedEscape = false;
  let varIsPinned = false;
  const pinnedVars = new Set();
  const unpinnedAliases = new Set([varName]);
  const localDecls = new Set([varName]);

  function scanExpr(node, inDeadBranch, inSafeClosure, inReadOnlyCtx = false) {
    if (!node || typeof node !== "object") return;
    if (node.type === "FunctionDeclaration") return;

    if (node.type === "LogicalExpression") {
      if (node.operator === "and") {
        scanExpr(node.left, inDeadBranch, inSafeClosure, inReadOnlyCtx);
        scanExpr(node.right, inDeadBranch || exprIsAlwaysFalsy(node.left), inSafeClosure, inReadOnlyCtx);
        return;
      }
      if (node.operator === "or") {
        if (
          node.right &&
          node.right.type === "Identifier" &&
          unpinnedAliases.has(node.right.name) &&
          (containsPermCallOn(node.left, varName) || exprReferencesAny(node.left, pinnedVars))
        ) {
          hasSilentOrFallback = true;
        }
        scanExpr(node.left, inDeadBranch, inSafeClosure, inReadOnlyCtx);
        scanExpr(node.right, inDeadBranch, inSafeClosure, inReadOnlyCtx);
        return;
      }
    }

    if (isMethodCallOnVar(node, varName, "add_ref_permanent")) {
      if (inDeadBranch) {
        hasDeadGuardPerm = true;
      } else if (!inSafeClosure) {
        hasPermRef = true;
        varIsPinned = true;
      }
      return;
    }

    if (isMethodCallOnVar(node, varName, "add_ref")) {
      hasWeakAddRef = true;
      return;
    }

    if (node.type === "TableConstructorExpression") {
      if (!inDeadBranch && !varIsPinned) {
        for (const f of node.fields || []) {
          if (f && exprEscapesUnpinned(f.value, unpinnedAliases)) {
            hasUnpinnedEscape = true;
          }
        }
      }
      for (const f of node.fields || []) {
        if (f) scanExpr(f, inDeadBranch, inSafeClosure, inReadOnlyCtx);
      }
      return;
    }

    if (isSafeOrPcallCall(node)) {
      const args = node.arguments || [];
      if (isSafeDirectPermCall(node, varName)) {
        return;
      }
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (i === 0 && isAnonFn(a)) {
          for (const sub of a.body || []) {
            scanSafeInnerStmt(sub, inDeadBranch);
          }
        } else {
          if (i >= 1 && !inDeadBranch && !varIsPinned && !inReadOnlyCtx &&
              (hasPermRef || isDangerousEscapeCall({ type: "CallExpression", base: args[0], arguments: args.slice(1) }, aliasEnvByNode)) &&
              exprEscapesUnpinned(a, unpinnedAliases, aliasEnvByNode)) {
            hasUnpinnedEscape = true;
          }
          scanExpr(a, inDeadBranch, true, inReadOnlyCtx);
        }
      }
      return;
    }

    if (node.type === "CallExpression") {
      const roCall = isReadOnlyInspectionCall(node, aliasEnvByNode);
      const nextRo = inReadOnlyCtx || roCall;
      if (!inDeadBranch && !varIsPinned && !roCall) {
        const checkArgs = isDangerousEscapeCall(node, aliasEnvByNode) || (hasPermRef && !inReadOnlyCtx);
        if (checkArgs) {
          for (const a of node.arguments || []) {
            if (exprEscapesUnpinned(a, unpinnedAliases, aliasEnvByNode)) {
              hasUnpinnedEscape = true;
            }
          }
        }
      }
      scanExpr(node.base, inDeadBranch, inSafeClosure, nextRo);
      for (const a of node.arguments || []) {
        scanExpr(a, inDeadBranch, inSafeClosure, nextRo);
      }
      return;
    }

    for (const key of Object.keys(node)) {
      if (key === "loc" || key === "range") continue;
      const child = node[key];
      if (Array.isArray(child)) {
        for (const c of child) {
          if (c && typeof c === "object" && c.type) scanExpr(c, inDeadBranch, inSafeClosure, inReadOnlyCtx);
        }
      } else if (child && typeof child === "object" && child.type) {
        scanExpr(child, inDeadBranch, inSafeClosure, inReadOnlyCtx);
      }
    }
  }

  function scanSafeInnerStmt(st, inDeadBranch) {
    if (!st || typeof st !== "object") return;
    if (st.type === "FunctionDeclaration") return;
    if (st.type === "IfStatement") {
      for (const cl of st.clauses || []) {
        const dead = inDeadBranch || (cl.type !== "ElseClause" && exprIsAlwaysFalsy(cl.condition));
        if (cl.condition) scanExpr(cl.condition, inDeadBranch, true);
        for (const sub of cl.body || []) scanSafeInnerStmt(sub, dead);
      }
      return;
    }
    if (st.type === "DoStatement" || st.type === "WhileStatement" || st.type === "RepeatStatement" ||
        st.type === "ForNumericStatement" || st.type === "ForGenericStatement") {
      const dead = inDeadBranch || (st.type === "WhileStatement" && exprIsAlwaysFalsy(st.condition));
      if (st.condition) scanExpr(st.condition, inDeadBranch, true);
      for (const sub of st.body || []) scanSafeInnerStmt(sub, dead);
      return;
    }
    scanExpr(st, inDeadBranch, true);
  }

  function handleSafeRhsBinding(rawRhs, targetVar, secondaryVar, inDeadBranch) {
    const rhs = unwrapGuardExpr(rawRhs);
    if (!rhs || !isSafeOrPcallCall(rhs) || !containsPermCallOn(rhs, varName)) return false;
    const isPcall = rhs.base.name === "pcall" || rhs.base.name === "xpcall";
    if (inDeadBranch) {
      hasDeadGuardPerm = true;
    } else if (!safeCallReturnsPerm(rhs, varName)) {
      hasDiscardedSafePerm = true;
    } else {
      hasPermRef = true;
      const recv = isPcall ? secondaryVar : targetVar;
      if (recv && recv.type === "Identifier") {
        if (recv.name === varName) {
          varIsPinned = true;
        } else {
          pinnedVars.add(recv.name);
        }
      } else {
        hasDiscardedSafePerm = true;
      }
    }
    scanExpr(rhs, inDeadBranch, true);
    return true;
  }

  function scanStmt(st, inDeadBranch) {
    if (!st || typeof st !== "object") return;
    if (st.type === "FunctionDeclaration") return;

    if (st.type === "IfStatement") {
      const savedPinned = varIsPinned;
      let allNonReturningPinned = true;
      let hasElse = false;
      for (const cl of st.clauses || []) {
        if (cl.type === "ElseClause") hasElse = true;
        const condDead = cl.type !== "ElseClause" && exprIsAlwaysFalsy(cl.condition);
        if (cl.condition) scanExpr(cl.condition, inDeadBranch, false);
        const clauseDead = inDeadBranch || condDead;
        varIsPinned = savedPinned;
        let clauseReturns = false;
        for (const sub of cl.body || []) {
          scanStmt(sub, clauseDead);
          if (sub.type === "ReturnStatement") clauseReturns = true;
        }
        if (!clauseDead && !clauseReturns && !varIsPinned) {
          allNonReturningPinned = false;
        }
      }
      if (!hasElse && !savedPinned) allNonReturningPinned = false;
      varIsPinned = savedPinned || allNonReturningPinned;
      return;
    }

    if (st.type === "DoStatement" || st.type === "WhileStatement" || st.type === "RepeatStatement" ||
        st.type === "ForNumericStatement" || st.type === "ForGenericStatement") {
      const loopDead = inDeadBranch || (st.type === "WhileStatement" && exprIsAlwaysFalsy(st.condition));
      if (st.condition) scanExpr(st.condition, inDeadBranch, false);
      const savedPinned = varIsPinned;
      for (const sub of st.body || []) scanStmt(sub, loopDead);
      if (st.type === "WhileStatement" || st.type === "ForNumericStatement" || st.type === "ForGenericStatement") {
        varIsPinned = savedPinned;
      }
      return;
    }

    if (st.type === "CallStatement") {
      const expr = st.expression;
      if (isSafeOrPcallCall(expr) && containsPermCallOn(expr, varName)) {
        if (inDeadBranch) hasDeadGuardPerm = true;
        else hasDiscardedSafePerm = true;
        scanExpr(expr, inDeadBranch, true);
        return;
      }
      scanExpr(expr, inDeadBranch, false);
      return;
    }

    if (st.type === "LocalStatement" || st.type === "AssignmentStatement") {
      const vars = st.variables || [];
      const inits = st.init || [];
      if (st.type === "LocalStatement") {
        for (const v of vars) {
          if (v && v.type === "Identifier") localDecls.add(v.name);
        }
      }
      for (let k = 0; k < inits.length; k++) {
        const rhs = inits[k];
        const lhs = vars[k];
        const lhsNext = vars[k + 1];
        if (!rhs) continue;

        if (handleSafeRhsBinding(rhs, lhs, lhsNext, inDeadBranch)) {
          continue;
        }

        if (isMethodCallOnVar(rhs, varName, "add_ref_permanent")) {
          if (inDeadBranch) {
            hasDeadGuardPerm = true;
          } else {
            hasPermRef = true;
            varIsPinned = true;
            if (lhs && lhs.type === "Identifier" && lhs.name !== varName) {
              pinnedVars.add(lhs.name);
            }
          }
          continue;
        }

        scanExpr(rhs, inDeadBranch, false);

        if (!inDeadBranch && lhs && lhs.type === "Identifier" && lhs.name === varName &&
            rhs.type === "Identifier" && pinnedVars.has(rhs.name)) {
          varIsPinned = true;
        }

        if (!inDeadBranch && !varIsPinned && lhs && lhs.type === "Identifier" && pinnedVars.has(lhs.name) &&
            rhs.type === "Identifier" && unpinnedAliases.has(rhs.name)) {
          hasSilentOrFallback = true;
        }

        if (!inDeadBranch && !varIsPinned && lhs && lhs.type === "Identifier" && !pinnedVars.has(lhs.name) &&
            rhs.type === "Identifier" && unpinnedAliases.has(rhs.name)) {
          unpinnedAliases.add(lhs.name);
        }

        if (!inDeadBranch && !varIsPinned && lhs &&
            (lhs.type === "MemberExpression" || lhs.type === "IndexExpression") &&
            exprEscapesUnpinned(rhs, unpinnedAliases)) {
          hasUnpinnedEscape = true;
        }

        if (!inDeadBranch && !varIsPinned && st.type === "AssignmentStatement" && lhs &&
            lhs.type === "Identifier" && !localDecls.has(lhs.name) &&
            exprEscapesUnpinned(rhs, unpinnedAliases)) {
          hasUnpinnedEscape = true;
        }
      }
      return;
    }

    if (st.type === "ReturnStatement") {
      for (const arg of st.arguments || []) {
        if (!arg) continue;
        const unwrappedArg = unwrapGuardExpr(arg);
        if (unwrappedArg && isSafeOrPcallCall(unwrappedArg) && containsPermCallOn(unwrappedArg, varName)) {
          if (inDeadBranch) {
            hasDeadGuardPerm = true;
          } else if (safeCallReturnsPerm(unwrappedArg, varName)) {
            hasPermRef = true;
          } else {
            hasDiscardedSafePerm = true;
          }
          scanExpr(unwrappedArg, inDeadBranch, true);
          continue;
        }
        scanExpr(arg, inDeadBranch, false);
        if (!inDeadBranch && !varIsPinned && exprEscapesUnpinned(arg, unpinnedAliases)) {
          hasUnpinnedEscape = true;
        }
      }
      return;
    }

    scanExpr(st, inDeadBranch, false);
  }

  for (let j = startIdx + 1; j < stmts.length; j++) {
    const st = stmts[j];
    if (st.type === "LocalStatement" && (st.variables || []).some((v) => v.name === varName)) {
      for (const init of st.init || []) scanExpr(init, false, false);
      break;
    }
    if (st.type === "AssignmentStatement") {
      const idxInVars = (st.variables || []).findIndex((v) => v.type === "Identifier" && v.name === varName);
      if (idxInVars !== -1) {
        const rhs = (st.init || [])[idxInVars];
        if (rhs && unwrapSafeOrPcallAlloc(rhs, aliasEnvByNode)) break;
      }
    }
    scanStmt(st, false);
    if (st.type === "ReturnStatement") break;
  }

  if (!hasPermRef || hasWeakAddRef || hasSilentOrFallback || hasDeadGuardPerm || hasDiscardedSafePerm || hasUnpinnedEscape) {
    const line = allocNode.loc ? allocNode.loc.start.line : 1;
    const trimmed = (lines[line - 1] || "").trim();
    const reasons = [];
    if (!hasPermRef) reasons.push(`variable '${varName}' never invokes :add_ref_permanent()`);
    if (hasWeakAddRef) reasons.push(`variable '${varName}' has weak :add_ref() fallback`);
    if (hasSilentOrFallback) reasons.push(`silent unpinned 'or ${varName}' fallback after :add_ref_permanent()`);
    if (hasDeadGuardPerm) reasons.push(`:add_ref_permanent() on '${varName}' is inside a dead/always-false branch`);
    if (hasDiscardedSafePerm) reasons.push(`safe()/pcall() wrapping :add_ref_permanent() on '${varName}' discards its return value or may return unpinned '${varName}'`);
    if (hasUnpinnedEscape) reasons.push(`unpinned '${varName}' escapes via return, call argument, or table store without capturing pinned result`);
    issues.push({
      file: fileLabel,
      line,
      rule: allocKind === "create_managed_string" ? "MANAGED_STRING_NO_PERM_REF" : "MANAGED_ALLOC_NO_PERM_REF",
      detail: `sdk.${allocKind}() must strictly pin via :add_ref_permanent() (${reasons.join("; ")}): ${trimmed}`,
    });
  }
}

// ---------------------------------------------------------------------------
// Rule 5 & Rule 3 helper: lexical scope, hook-wrapper discovery & call graph
// ---------------------------------------------------------------------------

function getCalleeName(node) {
  if (!node) return null;
  if (node.type === "Identifier") return node.name;
  const mem = getMemberAccess(node);
  if (mem && mem.base && mem.base.type === "Identifier") {
    return `${mem.base.name}.${mem.name}`;
  }
  return null;
}

function getFnDeclName(fnNode) {
  if (!fnNode || !fnNode.identifier) return null;
  return getCalleeName(fnNode.identifier);
}

function makeScope(parent) {
  return {
    parent,
    locals: new Set(),
    fns: new Map(),
  };
}

function addFnToScope(scope, key, fnNode) {
  if (!key || !fnNode) return;
  let arr = scope.fns.get(key);
  if (!arr) {
    arr = [];
    scope.fns.set(key, arr);
  }
  if (!arr.includes(fnNode)) arr.push(fnNode);
}

function resolveFnInScope(scope, key) {
  if (!key) return [];
  let cur = scope;
  while (cur) {
    const fns = cur.fns.get(key);
    if (fns && fns.length > 0) return fns;
    if (cur.locals.has(key)) return [];
    cur = cur.parent;
  }
  return [];
}

function findDeclaringScope(scope, name, rootScope) {
  let cur = scope;
  while (cur) {
    if (cur.locals.has(name) || cur.fns.has(name)) return cur;
    cur = cur.parent;
  }
  return rootScope;
}

function buildScopesAndCallGraph(ast, aliasEnvByNode) {
  const rootScope = makeScope(null);
  const fnMeta = new Map();
  const blockScopeByNode = new WeakMap();
  const allFnNodes = [];

  function registerFn(fnNode, name, declScope) {
    if (fnMeta.has(fnNode)) {
      if (name && !fnMeta.get(fnNode).name) fnMeta.get(fnNode).name = name;
      return fnMeta.get(fnNode);
    }
    const bodyScope = makeScope(declScope);
    const params = [];
    for (const p of fnNode.parameters || []) {
      if (p && p.type === "Identifier") {
        params.push(p.name);
        bodyScope.locals.add(p.name);
      }
    }
    const meta = {
      node: fnNode,
      name: name || "<anonymous>",
      declScope,
      bodyScope,
      params,
      directCalls: [],
      callSites: [],
      invokedParamIdxs: new Set(),
      allocStringNodes: [],
    };
    fnMeta.set(fnNode, meta);
    allFnNodes.push(fnNode);
    if (name) addFnToScope(declScope, name, fnNode);
    return meta;
  }

  function indexBlock(stmts, scope) {
    if (!Array.isArray(stmts)) return;
    for (const st of stmts) {
      if (!st) continue;
      if (st.type === "LocalStatement") {
        for (const v of st.variables || []) {
          if (v && v.type === "Identifier") scope.locals.add(v.name);
        }
      } else if (st.type === "FunctionDeclaration" && st.identifier) {
        const name = getFnDeclName(st);
        const targetScope = st.isLocal ? scope : findDeclaringScope(scope, name, rootScope);
        if (st.isLocal && name && !name.includes(".")) scope.locals.add(name);
        registerFn(st, name, targetScope);
      }
    }

    for (const st of stmts) {
      if (!st) continue;
      indexNode(st, scope);
    }
  }

  function indexNode(node, scope) {
    if (!node || typeof node !== "object") return;
    if (node.type === "FunctionDeclaration") {
      const name = getFnDeclName(node);
      const targetScope = node.isLocal ? scope : (name ? findDeclaringScope(scope, name, rootScope) : scope);
      const meta = registerFn(node, name, targetScope);
      indexBlock(node.body, meta.bodyScope);
      return;
    }
    if (node.type === "LocalStatement" || node.type === "AssignmentStatement") {
      const vars = node.variables || [];
      const inits = node.init || [];
      for (let k = 0; k < inits.length; k++) {
        const init = inits[k];
        const v = vars[k];
        const vName = getCalleeName(v);
        if (init && init.type === "FunctionDeclaration" && vName) {
          const targetScope = node.type === "LocalStatement" ? scope : findDeclaringScope(scope, vName, rootScope);
          const meta = registerFn(init, vName, targetScope);
          indexBlock(init.body, meta.bodyScope);
          continue;
        }
        if (init && init.type === "TableConstructorExpression" && v && v.type === "Identifier") {
          for (const f of init.fields || []) {
            if (f && f.type === "TableKeyString" && f.key && f.key.type === "Identifier" &&
                f.value && f.value.type === "FunctionDeclaration") {
              const targetScope = node.type === "LocalStatement" ? scope : findDeclaringScope(scope, v.name, rootScope);
              const meta = registerFn(f.value, `${v.name}.${f.key.name}`, targetScope);
              indexBlock(f.value.body, meta.bodyScope);
            } else {
              indexNode(f, scope);
            }
          }
          continue;
        }
        if (init && (init.type === "Identifier" || init.type === "MemberExpression") && vName) {
          const rhsKey = getCalleeName(init);
          if (rhsKey) {
            const rhsFns = resolveFnInScope(scope, rhsKey);
            if (rhsFns.length > 0) {
              const targetScope = node.type === "LocalStatement" ? scope : findDeclaringScope(scope, vName, rootScope);
              for (const rf of rhsFns) addFnToScope(targetScope, vName, rf);
            }
          }
        }
        indexNode(init, scope);
      }
      return;
    }
    if (node.type === "DoStatement") {
      const subScope = makeScope(scope);
      blockScopeByNode.set(node, subScope);
      indexBlock(node.body, subScope);
      return;
    }
    if (node.type === "IfStatement") {
      for (const cl of node.clauses || []) {
        if (cl.condition) indexNode(cl.condition, scope);
        const subScope = makeScope(scope);
        blockScopeByNode.set(cl, subScope);
        indexBlock(cl.body, subScope);
      }
      return;
    }
    if (node.type === "WhileStatement" || node.type === "RepeatStatement") {
      if (node.condition) indexNode(node.condition, scope);
      const subScope = makeScope(scope);
      blockScopeByNode.set(node, subScope);
      indexBlock(node.body, subScope);
      return;
    }
    if (node.type === "ForNumericStatement" || node.type === "ForGenericStatement") {
      const loopScope = makeScope(scope);
      blockScopeByNode.set(node, loopScope);
      if (node.variable && node.variable.type === "Identifier") loopScope.locals.add(node.variable.name);
      for (const v of node.variables || []) {
        if (v && v.type === "Identifier") loopScope.locals.add(v.name);
      }
      if (node.start) indexNode(node.start, scope);
      if (node.end) indexNode(node.end, scope);
      if (node.step) indexNode(node.step, scope);
      for (const it of node.iterators || []) indexNode(it, scope);
      indexBlock(node.body, loopScope);
      return;
    }
    for (const key of Object.keys(node)) {
      if (key === "loc" || key === "range") continue;
      const child = node[key];
      if (Array.isArray(child)) {
        for (const c of child) {
          if (c && typeof c === "object" && c.type) indexNode(c, scope);
        }
      } else if (child && typeof child === "object" && child.type) {
        indexNode(child, scope);
      }
    }
  }

  indexBlock(ast.body, rootScope);

  function collectFnActivity(ownerMeta, node, scope) {
    if (!node || typeof node !== "object") return;
    if (isReMainThreadCall(node)) return;

    if (node.type === "FunctionDeclaration") {
      return;
    }

    if (node.type === "CallExpression") {
      const allocKind = getAllocKind(node, aliasEnvByNode);
      if (allocKind === "create_managed_string") {
        ownerMeta.allocStringNodes.push(node);
      }

      const calleeKey = getCalleeName(node.base);
      const args = node.arguments || [];
      if (isSafeOrPcallCall(node) && args.length >= 1 && isSdkMember(args[0], "create_managed_string", aliasEnvByNode)) {
        ownerMeta.allocStringNodes.push(node);
      }
      if (isAnonFn(node.base)) {
        const subMeta = fnMeta.get(node.base);
        const subScope = subMeta ? subMeta.bodyScope : scope;
        for (const st of node.base.body || []) collectFnActivity(ownerMeta, st, subScope);
        for (const a of args) collectFnActivity(ownerMeta, a, scope);
        return;
      }
      if (calleeKey) {
        ownerMeta.directCalls.push({ key: calleeKey, scope });
        if (args.length > 0) {
          ownerMeta.callSites.push({ key: calleeKey, scope, args });
        }
      }

      if (node.base && node.base.type === "Identifier") {
        const bname = node.base.name;
        if (SAFE_CALL_WRAPPERS.has(bname) && args.length >= 1) {
          const a0 = args[0];
          if (isAnonFn(a0)) {
            const subMeta = fnMeta.get(a0);
            const subScope = subMeta ? subMeta.bodyScope : scope;
            for (const st of a0.body || []) collectFnActivity(ownerMeta, st, subScope);
          } else {
            const k0 = getCalleeName(a0);
            if (k0) ownerMeta.directCalls.push({ key: k0, scope });
          }
          for (let i = 1; i < args.length; i++) collectFnActivity(ownerMeta, args[i], scope);
          return;
        }
        if (GUARDED_CALL_WRAPPERS.has(bname) && args.length >= 2) {
          const a1 = args[1];
          if (isAnonFn(a1)) {
            const subMeta = fnMeta.get(a1);
            const subScope = subMeta ? subMeta.bodyScope : scope;
            for (const st of a1.body || []) collectFnActivity(ownerMeta, st, subScope);
          } else {
            const k1 = getCalleeName(a1);
            if (k1) ownerMeta.directCalls.push({ key: k1, scope });
          }
          collectFnActivity(ownerMeta, args[0], scope);
          for (let i = 2; i < args.length; i++) collectFnActivity(ownerMeta, args[i], scope);
          return;
        }
      }
    }

    if (node.type === "LocalStatement" || node.type === "AssignmentStatement") {
      for (const init of node.init || []) {
        if (init && init.type !== "FunctionDeclaration") collectFnActivity(ownerMeta, init, scope);
      }
      return;
    }
    if (node.type === "DoStatement") {
      const subScope = blockScopeByNode.get(node) || scope;
      for (const st of node.body || []) collectFnActivity(ownerMeta, st, subScope);
      return;
    }
    if (node.type === "IfStatement") {
      for (const cl of node.clauses || []) {
        if (cl.condition) collectFnActivity(ownerMeta, cl.condition, scope);
        const subScope = blockScopeByNode.get(cl) || scope;
        for (const st of cl.body || []) collectFnActivity(ownerMeta, st, subScope);
      }
      return;
    }
    if (node.type === "WhileStatement" || node.type === "RepeatStatement") {
      if (node.condition) collectFnActivity(ownerMeta, node.condition, scope);
      const subScope = blockScopeByNode.get(node) || scope;
      for (const st of node.body || []) collectFnActivity(ownerMeta, st, subScope);
      return;
    }
    if (node.type === "ForNumericStatement" || node.type === "ForGenericStatement") {
      if (node.start) collectFnActivity(ownerMeta, node.start, scope);
      if (node.end) collectFnActivity(ownerMeta, node.end, scope);
      if (node.step) collectFnActivity(ownerMeta, node.step, scope);
      for (const it of node.iterators || []) collectFnActivity(ownerMeta, it, scope);
      const subScope = blockScopeByNode.get(node) || scope;
      for (const st of node.body || []) collectFnActivity(ownerMeta, st, subScope);
      return;
    }

    for (const key of Object.keys(node)) {
      if (key === "loc" || key === "range") continue;
      const child = node[key];
      if (Array.isArray(child)) {
        for (const c of child) {
          if (c && typeof c === "object" && c.type) collectFnActivity(ownerMeta, c, scope);
        }
      } else if (child && typeof child === "object" && child.type) {
        collectFnActivity(ownerMeta, child, scope);
      }
    }
  }

  for (const fnNode of allFnNodes) {
    const meta = fnMeta.get(fnNode);
    for (const st of fnNode.body || []) {
      collectFnActivity(meta, st, meta.bodyScope);
    }
  }

  // Pass 2.5: discover higher-order call wrappers (e.g., `local function try_run(fn) return pcall(fn) end`)
  for (let iter = 0; iter < 4; iter++) {
    let changed = false;
    for (const fnNode of allFnNodes) {
      const meta = fnMeta.get(fnNode);
      if (meta.params.length === 0) continue;
      const before = meta.invokedParamIdxs.size;
      for (const call of meta.directCalls) {
        const idx = meta.params.indexOf(call.key);
        if (idx !== -1) meta.invokedParamIdxs.add(idx);
      }
      for (const cs of meta.callSites) {
        for (const tf of resolveFnInScope(cs.scope, cs.key)) {
          const tMeta = fnMeta.get(tf);
          if (!tMeta) continue;
          for (const pi of tMeta.invokedParamIdxs) {
            const arg = cs.args[pi];
            if (arg && arg.type === "Identifier") {
              const idx = meta.params.indexOf(arg.name);
              if (idx !== -1) meta.invokedParamIdxs.add(idx);
            }
          }
        }
      }
      if (meta.invokedParamIdxs.size > before) changed = true;
    }
    if (!changed) break;
  }

  function paramIndicesUsedAsCallback(wrapperMeta, cbExpr, scope = wrapperMeta.bodyScope, visited = new Set()) {
    const indices = new Set();
    if (!cbExpr || wrapperMeta.params.length === 0) return indices;
    if (cbExpr.type === "Identifier") {
      const idx = wrapperMeta.params.indexOf(cbExpr.name);
      if (idx !== -1) {
        indices.add(idx);
        return indices;
      }
      const key = `id:${cbExpr.name}`;
      if (visited.has(key)) return indices;
      visited.add(key);
      for (const fn of resolveFnInScope(scope, cbExpr.name)) {
        for (const pIdx of paramIndicesUsedAsCallback(wrapperMeta, fn, scope, visited)) {
          indices.add(pIdx);
        }
      }
      return indices;
    }
    if (cbExpr.type === "FunctionDeclaration") {
      if (visited.has(cbExpr)) return indices;
      visited.add(cbExpr);
      const cbMeta = fnMeta.get(cbExpr);
      if (cbMeta) {
        for (const call of cbMeta.directCalls) {
          const idx = wrapperMeta.params.indexOf(call.key);
          if (idx !== -1) {
            indices.add(idx);
          } else {
            for (const subFn of resolveFnInScope(call.scope, call.key)) {
              for (const pIdx of paramIndicesUsedAsCallback(wrapperMeta, subFn, call.scope, visited)) {
                indices.add(pIdx);
              }
            }
          }
        }
      }
      return indices;
    }
    return indices;
  }

  const wrapperInfoByFn = new Map();

  function getCallHookArgs(callNode, scope) {
    if (!callNode || callNode.type !== "CallExpression") return null;
    const args = callNode.arguments || [];
    if (isSdkMember(callNode.base, "hook", aliasEnvByNode)) {
      return { preArg: args[1] || null, postArg: args[2] || null };
    }
    if (isSafeOrPcallCall(callNode) && args.length >= 2 && isSdkMember(args[0], "hook", aliasEnvByNode)) {
      return { preArg: args[2] || null, postArg: args[3] || null };
    }
    let targetKey = getCalleeName(callNode.base);
    let callArgs = args;
    if (isSafeOrPcallCall(callNode) && args.length >= 1) {
      targetKey = getCalleeName(args[0]);
      callArgs = args.slice(1);
    }
    if (targetKey) {
      const targets = resolveFnInScope(scope, targetKey);
      const preArgs = [];
      const postArgs = [];
      for (const tf of targets) {
        const wi = wrapperInfoByFn.get(tf);
        if (!wi) continue;
        for (const pi of wi.preIdxs) if (callArgs[pi]) preArgs.push(callArgs[pi]);
        for (const pi of wi.postIdxs) if (callArgs[pi]) postArgs.push(callArgs[pi]);
      }
      if (preArgs.length > 0 || postArgs.length > 0) {
        return { preArgs, postArgs };
      }
    }
    return null;
  }

  for (let iter = 0; iter < 5; iter++) {
    let changed = false;
    for (const fnNode of allFnNodes) {
      const meta = fnMeta.get(fnNode);
      if (meta.params.length === 0) continue;
      let info = wrapperInfoByFn.get(fnNode);
      const preBefore = info ? info.preIdxs.size : 0;
      const postBefore = info ? info.postIdxs.size : 0;
      function walkWrapperNode(sub, curScope) {
        if (!sub || typeof sub !== "object") return;
        if (sub !== fnNode && sub.type === "FunctionDeclaration" && sub.identifier) return;
        if (sub.type === "CallExpression") {
          const ha = getCallHookArgs(sub, curScope);
          if (ha) {
            const preList = ha.preArgs || (ha.preArg ? [ha.preArg] : []);
            const postList = ha.postArgs || (ha.postArg ? [ha.postArg] : []);
            for (const pa of preList) {
              for (const idx of paramIndicesUsedAsCallback(meta, pa, curScope)) {
                if (!info) { info = { preIdxs: new Set(), postIdxs: new Set() }; wrapperInfoByFn.set(fnNode, info); }
                info.preIdxs.add(idx);
              }
            }
            for (const pa of postList) {
              for (const idx of paramIndicesUsedAsCallback(meta, pa, curScope)) {
                if (!info) { info = { preIdxs: new Set(), postIdxs: new Set() }; wrapperInfoByFn.set(fnNode, info); }
                info.postIdxs.add(idx);
              }
            }
          }
        }
        const nextScope = blockScopeByNode.get(sub) || (sub !== fnNode && fnMeta.get(sub)?.bodyScope) || curScope;
        for (const key of Object.keys(sub)) {
          if (key === "loc" || key === "range") continue;
          const child = sub[key];
          if (Array.isArray(child)) {
            for (const c of child) {
              if (c && typeof c === "object" && c.type) walkWrapperNode(c, nextScope);
            }
          } else if (child && typeof child === "object" && child.type) {
            walkWrapperNode(child, nextScope);
          }
        }
      }
      for (const st of fnNode.body || []) walkWrapperNode(st, meta.bodyScope);
      if (info && (info.preIdxs.size > preBefore || info.postIdxs.size > postBefore)) {
        changed = true;
      }
    }
    if (!changed) break;
  }

  const hookRootFns = new Set();
  const postHookCallbackNodes = new WeakSet();

  function addHookArgRoots(argExpr, scope, isPost) {
    if (!argExpr) return;
    if (argExpr.type === "FunctionDeclaration") {
      hookRootFns.add(argExpr);
      if (isPost) postHookCallbackNodes.add(argExpr);
      return;
    }
    if (argExpr.type === "Identifier" || argExpr.type === "MemberExpression") {
      const key = getCalleeName(argExpr);
      for (const f of resolveFnInScope(scope, key)) {
        hookRootFns.add(f);
        if (isPost) postHookCallbackNodes.add(f);
      }
      return;
    }
    if (argExpr.type === "CallExpression") {
      const key = getCalleeName(argExpr.base);
      for (const f of resolveFnInScope(scope, key)) {
        walkAst(f, (sub) => {
          if (sub.type === "ReturnStatement") {
            const r0 = (sub.arguments || [])[0];
            if (r0 && r0.type === "FunctionDeclaration") {
              hookRootFns.add(r0);
              if (isPost) postHookCallbackNodes.add(r0);
            }
          }
        });
      }
    }
  }

  function collectRootsInNode(node, scope) {
    if (!node || typeof node !== "object") return;
    if (node.type === "FunctionDeclaration") {
      const meta = fnMeta.get(node);
      const nextScope = meta ? meta.bodyScope : scope;
      for (const st of node.body || []) collectRootsInNode(st, nextScope);
      return;
    }
    if (node.type === "CallExpression") {
      const ha = getCallHookArgs(node, scope);
      if (ha) {
        const preList = ha.preArgs || (ha.preArg ? [ha.preArg] : []);
        const postList = ha.postArgs || (ha.postArg ? [ha.postArg] : []);
        for (const pa of preList) addHookArgRoots(pa, scope, false);
        for (const pa of postList) addHookArgRoots(pa, scope, true);
      }
    }
    const nextScope = blockScopeByNode.get(node) || scope;
    for (const key of Object.keys(node)) {
      if (key === "loc" || key === "range") continue;
      const child = node[key];
      if (Array.isArray(child)) {
        for (const c of child) {
          if (c && typeof c === "object" && c.type) collectRootsInNode(c, nextScope);
        }
      } else if (child && typeof child === "object" && child.type) {
        collectRootsInNode(child, nextScope);
      }
    }
  }
  collectRootsInNode(ast, rootScope);

  const reachableFromHook = new Map();
  const queue = [];
  for (const rootFn of hookRootFns) {
    const meta = fnMeta.get(rootFn);
    const label = meta && meta.name !== "<anonymous>" ? meta.name : `<hook@L${rootFn.loc ? rootFn.loc.start.line : "?"}>`;
    if (!reachableFromHook.has(rootFn)) {
      reachableFromHook.set(rootFn, [label]);
      queue.push(rootFn);
    }
  }
  function enqueueReachable(targetFn, curPath, fallbackLabel) {
    if (!targetFn || reachableFromHook.has(targetFn)) return;
    const tMeta = fnMeta.get(targetFn);
    const tLabel = tMeta && tMeta.name !== "<anonymous>" ? tMeta.name : fallbackLabel;
    reachableFromHook.set(targetFn, [...curPath, tLabel]);
    queue.push(targetFn);
  }
  while (queue.length > 0) {
    const curFn = queue.shift();
    const curPath = reachableFromHook.get(curFn);
    const meta = fnMeta.get(curFn);
    if (!meta) continue;
    for (const call of meta.directCalls) {
      for (const targetFn of resolveFnInScope(call.scope, call.key)) {
        enqueueReachable(targetFn, curPath, call.key);
      }
    }
    for (const cs of meta.callSites) {
      for (const targetFn of resolveFnInScope(cs.scope, cs.key)) {
        const tMeta = fnMeta.get(targetFn);
        if (!tMeta || tMeta.invokedParamIdxs.size === 0) continue;
        for (const pi of tMeta.invokedParamIdxs) {
          const arg = cs.args[pi];
          if (!arg) continue;
          if (arg.type === "FunctionDeclaration") {
            enqueueReachable(arg, curPath, `${cs.key}(<fn@L${arg.loc ? arg.loc.start.line : "?"}>)`);
          } else if (arg.type === "Identifier" || arg.type === "MemberExpression") {
            const aKey = getCalleeName(arg);
            for (const af of resolveFnInScope(cs.scope, aKey)) {
              enqueueReachable(af, curPath, aKey);
            }
          }
        }
      }
    }
  }

  return { fnMeta, reachableFromHook, postHookCallbackNodes };
}

// ---------------------------------------------------------------------------
// Primary AST Auditor
// ---------------------------------------------------------------------------

function auditAst(fileLabel, text, lines) {
  const ast = parseLua(text);
  const issues = [];
  const handledAllocNodes = new WeakSet();
  const aliasEnvByNode = buildAliasEnvs(ast);

  walkAst(ast, (node) => {
    if (node.type === "CallExpression") {
      const chained = isDirectPermChain(node, aliasEnvByNode);
      if (chained) handledAllocNodes.add(chained.allocNode);
    }
  });

  const { fnMeta, reachableFromHook, postHookCallbackNodes } = buildScopesAndCallGraph(ast, aliasEnvByNode);

  const reportedHookAllocNodes = new WeakSet();
  for (const [fnNode, chain] of reachableFromHook.entries()) {
    const meta = fnMeta.get(fnNode);
    if (!meta) continue;
    for (const allocNode of meta.allocStringNodes) {
      if (reportedHookAllocNodes.has(allocNode)) continue;
      reportedHookAllocNodes.add(allocNode);
      const line = allocNode.loc ? allocNode.loc.start.line : 1;
      const trimmed = (lines[line - 1] || "").trim();
      const via = chain.length > 1 ? ` (reachable via ${chain.join(" -> ")})` : "";
      issues.push({
        file: fileLabel,
        line,
        rule: "HOOK_LAZY_MANAGED_STRING",
        detail: `sdk.create_managed_string() must NOT be called from sdk.hook() callback${via} (prewarm on main thread instead): ${trimmed}`,
      });
    }
  }

  function visitStmtList(stmts) {
    if (!Array.isArray(stmts)) return;
    for (let i = 0; i < stmts.length; i++) {
      const st = stmts[i];
      if (!st) continue;

      if (st.type === "LocalStatement" || st.type === "AssignmentStatement") {
        const vars = st.variables || [];
        const inits = st.init || [];
        for (let k = 0; k < inits.length; k++) {
          const rhs = inits[k];
          const wrapped = unwrapSafeOrPcallAlloc(rhs, aliasEnvByNode);
          if (wrapped) {
            if (wrapped.alreadyPermChained) {
              handledAllocNodes.add(wrapped.allocNode);
            } else if (!handledAllocNodes.has(wrapped.allocNode)) {
              const targetVar = vars[k + wrapped.varOffset];
              if (targetVar && targetVar.type === "Identifier") {
                handledAllocNodes.add(wrapped.allocNode);
                inspectBoundAlloc(stmts, i, targetVar.name, wrapped.allocNode, wrapped.allocKind, lines, fileLabel, issues, aliasEnvByNode);
              }
            }
          }
        }
      }

      function descendIntoChildren(node) {
        if (!node || typeof node !== "object") return;
        for (const key of Object.keys(node)) {
          if (key === "loc" || key === "range") continue;
          const child = node[key];
          if (key === "body" && Array.isArray(child)) {
            visitStmtList(child);
          } else if (Array.isArray(child)) {
            for (const c of child) {
              if (c && typeof c === "object" && c.type) descendIntoChildren(c);
            }
          } else if (child && typeof child === "object" && child.type) {
            descendIntoChildren(child);
          }
        }
      }
      descendIntoChildren(st);
    }
  }
  visitStmtList(ast.body);

  function isToManagedObjectExpr(rawExpr, allowPcall) {
    const expr = unwrapGuardExpr(rawExpr);
    if (!expr || expr.type !== "CallExpression") return false;
    if (isSdkMember(expr.base, "to_managed_object", aliasEnvByNode)) return true;
    if (isSafeOrPcallCall(expr)) {
      const isPcall = expr.base.name === "pcall" || expr.base.name === "xpcall";
      if (isPcall && !allowPcall) return false;
      const args = expr.arguments || [];
      if (args.length >= 1 && isSdkMember(args[0], "to_managed_object", aliasEnvByNode)) return true;
      if (args.length >= 1 && isAnonFn(args[0]) && Array.isArray(args[0].body) && args[0].body.length >= 1) {
        const last = args[0].body[args[0].body.length - 1];
        if (last && last.type === "ReturnStatement" && last.arguments && last.arguments[0]) {
          return isToManagedObjectExpr(last.arguments[0], false);
        }
      }
    }
    return false;
  }

  function walkBodyWithRetval(stmts, parentNode, rawRetvalNames) {
    let curRaw = new Set(rawRetvalNames);
    for (const st of stmts || []) {
      if (!st) continue;
      walkWithContext(st, parentNode, curRaw);
      if (st.type === "LocalStatement") {
        for (const v of st.variables || []) {
          if (v && v.type === "Identifier" && curRaw.has(v.name)) {
            curRaw = new Set(curRaw);
            curRaw.delete(v.name);
          }
        }
      }
      if (st.type === "AssignmentStatement") {
        const vars = st.variables || [];
        const inits = st.init || [];
        for (let k = 0; k < vars.length; k++) {
          const v = vars[k];
          if (v && v.type === "Identifier" && curRaw.has(v.name)) {
            const rhs = inits[k];
            const prevRhs = k > 0 ? inits[k - 1] : null;
            const converted =
              (rhs && isToManagedObjectExpr(rhs, false)) ||
              (prevRhs && isSafeOrPcallCall(prevRhs) &&
                (prevRhs.base.name === "pcall" || prevRhs.base.name === "xpcall") &&
                isToManagedObjectExpr(prevRhs, true));
            if (converted) {
              curRaw = new Set(curRaw);
              curRaw.delete(v.name);
            }
          }
        }
      }
    }
  }

  function walkWithContext(node, parent, rawRetvalNames) {
    if (!node || typeof node !== "object") return;

    let nextRaw = rawRetvalNames;
    if (node.type === "FunctionDeclaration") {
      nextRaw = new Set(rawRetvalNames);
      const params = node.parameters || [];
      for (const p of params) {
        if (p && p.type === "Identifier") nextRaw.delete(p.name);
      }
      for (const p of params) {
        if (p && p.type === "Identifier" && p.name === "retval") nextRaw.add("retval");
      }
      if (postHookCallbackNodes.has(node) && params.length >= 1 && params[0] && params[0].type === "Identifier") {
        nextRaw.add(params[0].name);
      }
      walkBodyWithRetval(node.body, node, nextRaw);
      return;
    }

    if (node.type === "CallExpression") {
      const line = node.loc ? node.loc.start.line : 1;
      const trimmed = (lines[line - 1] || "").trim();

      if (isSdkMember(node.base, "hook", aliasEnvByNode) && (!parent || parent.type !== "CallStatement")) {
        issues.push({
          file: fileLabel,
          line,
          rule: "SDK_HOOK_RETVAL_CHECK",
          detail: `sdk.hook() returns nil on success; return value must not be checked or consumed (${parent ? parent.type : "expr"}): ${trimmed}`,
        });
      }

      if (node.base && node.base.type === "Identifier" && node.base.name === "hook_ok") {
        issues.push({
          file: fileLabel,
          line,
          rule: "SDK_HOOK_RETVAL_CHECK",
          detail: `sdk.hook() returns nil on success; checking return value causes false-negative failure: ${trimmed}`,
        });
      }

      const baseMem = getMemberAccess(node.base);
      if (baseMem && baseMem.name === "get_method" && Array.isArray(node.arguments) && node.arguments.length >= 1) {
        const methodArg =
          baseMem.indexer === ":"
            ? getConstStringValue(node.arguments[0])
            : (getConstStringValue(node.arguments[0]) ?? (node.arguments.length >= 2 ? getConstStringValue(node.arguments[1]) : null));
        if (methodArg === "makeQuestList_Normal") {
          issues.push({
            file: fileLabel,
            line,
            rule: "SINGLE_OVERLOAD_MAKE_QUEST_LIST",
            detail: `makeQuestList_Normal has 2 overloads; iterate get_methods() instead of get_method(): ${trimmed}`,
          });
        }
      }

      if (
        baseMem &&
        baseMem.base &&
        baseMem.base.type === "Identifier" &&
        nextRaw.has(baseMem.base.name) &&
        RAW_RETVAL_METHODS.has(baseMem.name)
      ) {
        issues.push({
          file: fileLabel,
          line,
          rule: "RAW_RETVAL_DEREF",
          detail: `post-hook '${baseMem.base.name}' is a raw pointer (void*); wrap with sdk.to_managed_object(${baseMem.base.name}) first: ${trimmed}`,
        });
      }

      const allocKind = getAllocKind(node, aliasEnvByNode);
      if (allocKind && !handledAllocNodes.has(node)) {
        issues.push({
          file: fileLabel,
          line,
          rule: allocKind === "create_managed_string" ? "MANAGED_STRING_NO_PERM_REF" : "MANAGED_ALLOC_NO_PERM_REF",
          detail: `sdk.${allocKind}() must strictly invoke :add_ref_permanent() without weak :add_ref() or unpinned fallback: ${trimmed}`,
        });
      }
    }

    for (const key of Object.keys(node)) {
      if (key === "loc" || key === "range") continue;
      const child = node[key];
      if (key === "body" && Array.isArray(child)) {
        walkBodyWithRetval(child, node, nextRaw);
      } else if (Array.isArray(child)) {
        for (const c of child) {
          if (c && typeof c === "object" && c.type) walkWithContext(c, node, nextRaw);
        }
      } else if (child && typeof child === "object" && child.type) {
        walkWithContext(child, node, nextRaw);
      }
    }
  }
  walkBodyWithRetval(ast.body, ast, new Set(["retval"]));

  return issues;
}

export function auditText(fileLabel, text) {
  const lines = String(text ?? "").split(/\r?\n/);
  try {
    return auditAst(fileLabel, text, lines);
  } catch (e) {
    return [{
      file: fileLabel,
      line: e.line || 1,
      rule: "LUA_SYNTAX_ERROR",
      detail: `Lua 5.3 AST parse failed: ${e.message}`,
    }];
  }
}

export function collectLuaFiles(target, out = []) {
  if (!fs.existsSync(target)) throw new Error(`Path not found: ${target}`);
  const st = fs.statSync(target);
  if (st.isFile()) {
    if (target.endsWith(".lua")) out.push(target);
    return out;
  }
  for (const e of fs.readdirSync(target, { withFileTypes: true })) {
    const p = path.join(target, e.name);
    if (e.isDirectory()) collectLuaFiles(p, out);
    else if (e.name.endsWith(".lua")) out.push(p);
  }
  return out;
}

export function runSelftest({ silent = false } = {}) {
  const failures = [];
  let passed = 0;
  const expectRule = (label, src, rule) => {
    const iss = auditText(label, src);
    if (!iss.some((x) => x.rule === rule)) {
      failures.push(`${label}: expected rule ${rule}, got [${iss.map((x) => x.rule).join(",") || "NONE"}]`);
    } else {
      passed += 1;
    }
  };
  const expectClean = (label, src) => {
    const iss = auditText(label, src);
    if (iss.length > 0) {
      failures.push(`${label}: expected 0 issues, got ${iss.map((x) => `${x.rule}@L${x.line} (${x.detail})`).join(", ")}`);
    } else {
      passed += 1;
    }
  };

  // Core Rules 1-4 baseline bad cases
  const badCore = [
    'local m = td:get_method("makeQuestList_Normal")',
    'local id = sdk.hook(m, function(args) end, function(retval) retval:call("Add", 1); return retval end)',
    'if hook_ok(id) then end',
    'local s1 = sdk.create_managed_string(x):add_ref()',
  ].join("\n");
  expectRule("<bad-rule1>", badCore, "SDK_HOOK_RETVAL_CHECK");
  expectRule("<bad-rule2>", badCore, "SINGLE_OVERLOAD_MAKE_QUEST_LIST");
  expectRule("<bad-rule3>", badCore, "RAW_RETVAL_DEREF");
  expectRule("<bad-rule4-weak-inline>", badCore, "MANAGED_STRING_NO_PERM_REF");

  expectRule("<bad-bare>", [
    'local function mk(x)',
    '  local s = sdk.create_managed_string(x)',
    '  return s',
    'end',
  ].join("\n"), "MANAGED_STRING_NO_PERM_REF");

  expectRule("<bad-weak-multiline>", [
    'local function mk(x)',
    '  local s = safe(function() return sdk.create_managed_string(x) end)',
    '  if s == nil then return nil end',
    '  return safe(function() return s:add_ref() end) or s',
    'end',
  ].join("\n"), "MANAGED_STRING_NO_PERM_REF");

  expectRule("<bad-m4-or-s>", [
    'local function to_managed(v)',
    '  local s = safe(function() return sdk.create_managed_string(v) end)',
    '  if s == nil then return v end',
    '  return safe(function() return s:add_ref_permanent() end) or s',
    'end',
  ].join("\n"), "MANAGED_STRING_NO_PERM_REF");

  expectRule("<bad-m5-bypass1a-inline-or-addref>", [
    'local function mk(x)',
    '  local s = sdk.create_managed_string(x)',
    '  s = (false and s:add_ref_permanent()) or s:add_ref()',
    '  return s',
    'end',
  ].join("\n"), "MANAGED_STRING_NO_PERM_REF");

  expectRule("<bad-m5-bypass1b-elseif-addref>", [
    'local function mk(x)',
    '  local ms = safe(function() return sdk.create_managed_string(x) end)',
    '  if ms == nil then return nil end',
    '  if safe(function() return ms.add_ref_permanent ~= nil end) then',
    '    ms = safe(function() return ms:add_ref_permanent() end)',
    '  elseif safe(function() return ms.add_ref ~= nil end) then',
    '    ms = safe(function() return ms:add_ref() end)',
    '  end',
    '  return ms',
    'end',
  ].join("\n"), "MANAGED_STRING_NO_PERM_REF");

  expectRule("<bad-m5-bypass2-unrelated-var>", [
    'local function mk(x, unrelated_obj)',
    '  local s = sdk.create_managed_string(x)',
    '  unrelated_obj:add_ref_permanent()',
    '  return s',
    'end',
  ].join("\n"), "MANAGED_STRING_NO_PERM_REF");

  expectRule("<bad-m5-bypass3a-create-instance>", [
    'local function mk_prefab()',
    '  local instance = sdk.create_instance("via.Prefab")',
    '  instance:add_ref()',
    '  return instance',
    'end',
  ].join("\n"), "MANAGED_ALLOC_NO_PERM_REF");

  expectRule("<bad-m5-bypass3a-create-array>", [
    'local function mk_arr(rt, n)',
    '  local a = sdk.create_managed_array(rt, n)',
    '  return a',
    'end',
  ].join("\n"), "MANAGED_ALLOC_NO_PERM_REF");

  expectRule("<bad-m5-bypass3b-hook-lazy-alloc>", [
    'sdk.hook(m, function(args)',
    '  local s = sdk.create_managed_string("Dreadqueen"):add_ref_permanent()',
    '  thread.get_hook_storage().s = s',
    'end, function(retval) return retval end)',
  ].join("\n"), "HOOK_LAZY_MANAGED_STRING");

  expectRule("<bad-m5-bypass3b-pcall-hook-named-cb>", [
    'local function pre_cb(args)',
    '  local s = sdk.create_managed_string("Dreadqueen"):add_ref_permanent()',
    '  return s',
    'end',
    'pcall(sdk.hook, m, pre_cb, function(r) return r end)',
  ].join("\n"), "HOOK_LAZY_MANAGED_STRING");

  // R2 Adversarial Suite (Adv1..Adv9)
  expectRule("<bad-r2-adv1-wrapper-callgraph-closure>", [
    'local function lazy_helper(k)',
    '  local s = safe(function() return sdk.create_managed_string(k) end)',
    '  if s == nil then return nil end',
    '  local p = safe(function() return s:add_ref_permanent() end)',
    '  if p == nil then return nil end',
    '  return p',
    'end',
    'local function pre_cb(args)',
    '  return lazy_helper("em001_03")',
    'end',
    'local function install(m, pre, post)',
    '  pcall(sdk.hook, m, function(a) pcall(pre, a) end, function(r) return post(r) end)',
    'end',
    'install(m, pre_cb, function(r) return r end)',
  ].join("\n"), "HOOK_LAZY_MANAGED_STRING");

  expectRule("<bad-r2-adv1b-wrapper-direct-pass>", [
    'local function mk_str(x) return sdk.create_managed_string(x):add_ref_permanent() end',
    'local function pre_cb(args) return mk_str("hi") end',
    'local function hook_method(m, pre, post) sdk.hook(m, pre, post) end',
    'hook_method(m, pre_cb, function(r) return r end)',
  ].join("\n"), "HOOK_LAZY_MANAGED_STRING");

  expectRule("<bad-r2-adv2-direct-hook-helper>", [
    'local function get_name(id)',
    '  local s = sdk.create_managed_string("em" .. tostring(id)):add_ref_permanent()',
    '  return s',
    'end',
    'sdk.hook(m, function(args) get_name(769) end, function(r) return r end)',
  ].join("\n"), "HOOK_LAZY_MANAGED_STRING");

  expectRule("<bad-r2-adv2b-hook-safe-direct-fnref>", [
    'sdk.hook(m, function(args)',
    '  local s = safe(sdk.create_managed_string, "Dreadqueen")',
    '  if s then local p = safe(function() return s:add_ref_permanent() end); return p end',
    'end, function(r) return r end)',
  ].join("\n"), "HOOK_LAZY_MANAGED_STRING");

  expectClean("<good-r2-rule5-mainthread-prewarm>", [
    'local CACHE = {}',
    'local function prewarm()',
    '  local s = safe(function() return sdk.create_managed_string("Dreadqueen") end)',
    '  if s == nil then return end',
    '  local p = safe(function() return s:add_ref_permanent() end)',
    '  if p == nil then return end',
    '  CACHE[769] = p',
    'end',
    'local function lookup(id) return CACHE[id] end',
    'local function install(m, pre, post)',
    '  pcall(sdk.hook, m, function(a) pcall(pre, a) end, function(r) return post(r) end)',
    'end',
    're.on_frame(function() prewarm() end)',
    'install(m, function(args) return lookup(769) end, function(r) return r end)',
  ].join("\n"));

  expectRule("<bad-r2-adv3-twoline-pinned-or-s>", [
    'local function mk(x)',
    '  local s = safe(function() return sdk.create_managed_string(x) end)',
    '  if s == nil then return nil end',
    '  local pinned = safe(function() return s:add_ref_permanent() end)',
    '  return pinned or s',
    'end',
  ].join("\n"), "MANAGED_STRING_NO_PERM_REF");

  expectRule("<bad-r2-adv3b-if-pinned-nil-return-s>", [
    'local function mk(x)',
    '  local s = safe(function() return sdk.create_managed_string(x) end)',
    '  if s == nil then return nil end',
    '  local pinned = safe(function() return s:add_ref_permanent() end)',
    '  if pinned == nil then return s end',
    '  return pinned',
    'end',
  ].join("\n"), "MANAGED_STRING_NO_PERM_REF");

  expectRule("<bad-r2-adv3c-if-not-p-assign-s>", [
    'local function mk(x)',
    '  local s = safe(function() return sdk.create_managed_string(x) end)',
    '  if s == nil then return nil end',
    '  local p = safe(function() return s:add_ref_permanent() end)',
    '  if not p then p = s end',
    '  return p',
    'end',
  ].join("\n"), "MANAGED_STRING_NO_PERM_REF");

  expectRule("<bad-r2-adv4-discarded-safe-return-s>", [
    'local function mk(x)',
    '  local s = sdk.create_managed_string(x)',
    '  safe(function() s:add_ref_permanent() end)',
    '  return s',
    'end',
  ].join("\n"), "MANAGED_STRING_NO_PERM_REF");

  expectRule("<bad-r2-adv4b-discarded-safe-cache-s>", [
    'local CACHE = {}',
    'local function mk(k, x)',
    '  local s = sdk.create_managed_string(x)',
    '  safe(function() s:add_ref_permanent() end)',
    '  CACHE[k] = s',
    'end',
  ].join("\n"), "MANAGED_STRING_NO_PERM_REF");

  expectRule("<bad-r2-adv5a-const-1-eq-2>", [
    'local function mk(x)',
    '  local s = sdk.create_managed_string(x)',
    '  if (1 == 2) then s:add_ref_permanent() end',
    '  return s',
    'end',
  ].join("\n"), "MANAGED_STRING_NO_PERM_REF");

  expectRule("<bad-r2-adv5b-const-0-neq-0>", [
    'local function mk(x)',
    '  local s = sdk.create_managed_string(x)',
    '  if (0 ~= 0) then s:add_ref_permanent() end',
    '  return s',
    'end',
  ].join("\n"), "MANAGED_STRING_NO_PERM_REF");

  expectRule("<bad-r2-adv5c-const-not-true>", [
    'local function mk(x)',
    '  local s = sdk.create_managed_string(x)',
    '  if not true then s:add_ref_permanent() end',
    '  return s',
    'end',
  ].join("\n"), "MANAGED_STRING_NO_PERM_REF");

  expectRule("<bad-r2-adv6-uncalled-nested-closure>", [
    'local function mk(x)',
    '  local s = sdk.create_managed_string(x)',
    '  local function unused() return s:add_ref_permanent() end',
    '  return s',
    'end',
  ].join("\n"), "MANAGED_STRING_NO_PERM_REF");

  expectRule("<bad-r2-adv6b-uncalled-anon-closure>", [
    'local function mk(x)',
    '  local s = sdk.create_managed_string(x)',
    '  local f = function() return s:add_ref_permanent() end',
    '  return s',
    'end',
  ].join("\n"), "MANAGED_STRING_NO_PERM_REF");

  expectRule("<bad-r2-adv7a-post-param-r>", [
    'sdk.hook(m, function(args) end, function(r) r:call("Add", 1); return r end)',
  ].join("\n"), "RAW_RETVAL_DEREF");

  expectRule("<bad-r2-adv7b-wrapper-post-param-list>", [
    'local function install(m, pre, post)',
    '  pcall(sdk.hook, m, function(a) pcall(pre, a) end, function(rv) return post(rv) end)',
    'end',
    'install(m, function() end, function(list) list:call("Add", 1); return list end)',
  ].join("\n"), "RAW_RETVAL_DEREF");

  expectClean("<good-r2-adv7-wrapped-post-param-r>", [
    'sdk.hook(m, function(args) end, function(r)',
    '  local obj = sdk.to_managed_object(r)',
    '  if obj then obj:call("Add", 1) end',
    '  return r',
    'end)',
  ].join("\n"));

  expectRule("<bad-r2-adv8a-if-sdk-hook>", [
    'if sdk.hook(m, function(args) end, function(r) return r end) then end',
  ].join("\n"), "SDK_HOOK_RETVAL_CHECK");

  expectRule("<bad-r2-adv8b-while-sdk-hook>", [
    'while sdk.hook(m, function(args) end, function(r) return r end) do break end',
  ].join("\n"), "SDK_HOOK_RETVAL_CHECK");

  expectRule("<bad-r2-adv8c-binary-sdk-hook>", [
    'local ok = sdk.hook(m, function(args) end, function(r) return r end) ~= nil',
  ].join("\n"), "SDK_HOOK_RETVAL_CHECK");

  expectRule("<bad-r2-adv8d-return-sdk-hook>", [
    'local function f(m) return sdk.hook(m, function(a) end, function(r) return r end) end',
  ].join("\n"), "SDK_HOOK_RETVAL_CHECK");

  expectClean("<good-r2-adv8-safe-statement-hook>", [
    'safe(function()',
    '  sdk.hook(m, function(args) end, function(r) return r end)',
    'end)',
    'local ok = pcall(sdk.hook, m, function(args) end, function(r) return r end)',
  ].join("\n"));

  expectClean("<good-r2-adv9-guarded-create-instance>", [
    'local function mk()',
    '  local setup = sdk and sdk.create_instance and safe(function()',
    '    return sdk.create_instance("snow.enemy.SetupActionBaseData", true)',
    '  end) or nil',
    '  if setup then',
    '    local pinned = safe(function() return setup:add_ref_permanent() end)',
    '    if pinned == nil then return nil end',
    '    return pinned',
    '  end',
    '  return nil',
    'end',
  ].join("\n"));

  expectClean("<good-m5-fp1-multiline-nil-check>", [
    'local function mk(x)',
    '  local s = sdk.create_managed_string(x)',
    '  if s == nil then',
    '    logline("fail")',
    '    return nil',
    '  end',
    '  local pinned = safe(function() return s:add_ref_permanent() end)',
    '  if pinned == nil then',
    '    logline("pin fail")',
    '    return nil',
    '  end',
    '  return pinned',
    'end',
  ].join("\n"));

  expectClean("<good-m5-fp2-strings-and-longstring>", [
    'log("never call sdk.create_managed_string(x) inside a hook")',
    'local s = sdk.create_managed_string([[a -- b]]):add_ref_permanent()',
  ].join("\n"));

  expectClean("<good-all>", [
    'for _, m in ipairs(td:get_methods()) do',
    '  if m:get_name() == "makeQuestList_Normal" then',
    '    sdk.hook(m, function(args) end, function(retval) local obj = sdk.to_managed_object(retval); if obj then obj:call("Add", 1) end; return retval end)',
    '  end',
    'end',
    'local s1 = sdk.create_managed_string(x):add_ref_permanent()',
    'local function to_managed(v)',
    '  local s = safe(function() return sdk.create_managed_string(v) end)',
    '  if s == nil then return v end',
    '  local pinned = safe(function() return s:add_ref_permanent() end)',
    '  if pinned == nil then return v end',
    '  return pinned',
    'end',
    'local function mk_arr(rt, n)',
    '  local a = safe(function() return sdk.create_managed_array(rt, n) end)',
    '  if a == nil then return nil end',
    '  local pinned = safe(function() return a:add_ref_permanent() end)',
    '  if pinned == nil then return nil end',
    '  return pinned',
    'end',
  ].join("\n"));

  // R3 Adversarial Suite (R3_Adv1..R3_Adv12)
  expectRule("<bad-r3-adv1-deferred-hook-in-on-frame-rule5>", [
    'local hooked = false',
    're.on_frame(function()',
    '  if hooked then return end',
    '  hooked = true',
    '  sdk.hook(m, function(args)',
    '    local s = sdk.create_managed_string("deferred"):add_ref_permanent()',
    '    return s',
    '  end, function(r) return r end)',
    'end)',
  ].join("\n"), "HOOK_LAZY_MANAGED_STRING");

  expectRule("<bad-r3-adv2-deferred-hook-in-on-frame-rule3>", [
    're.on_frame(function()',
    '  sdk.hook(m, function(args) end, function(r)',
    '    r:call("Add", 1)',
    '    return r',
    '  end)',
    'end)',
  ].join("\n"), "RAW_RETVAL_DEREF");

  expectRule("<bad-r3-adv3-local-wrap-pre-rule5>", [
    'local function lazy_mk(x) return sdk.create_managed_string(x):add_ref_permanent() end',
    'local function install(m, pre, post)',
    '  local wrap_pre = function(a) pcall(pre, a) end',
    '  local wrap_post = function(r) return post(r) end',
    '  sdk.hook(m, wrap_pre, wrap_post)',
    'end',
    'install(m, function(args) lazy_mk("x") end, function(r) return r end)',
  ].join("\n"), "HOOK_LAZY_MANAGED_STRING");

  expectRule("<bad-r3-adv4-local-wrap-post-rule3>", [
    'local function install(m, pre, post)',
    '  local wrap_pre = function(a) pcall(pre, a) end',
    '  local wrap_post = function(r) return post(r) end',
    '  sdk.hook(m, wrap_pre, wrap_post)',
    'end',
    'install(m, function(a) end, function(list) list:call("Add", 1); return list end)',
  ].join("\n"), "RAW_RETVAL_DEREF");

  expectRule("<bad-r3-adv5-hook-iife-rule5>", [
    'sdk.hook(m, function(args)',
    '  return (function() return sdk.create_managed_string("iife"):add_ref_permanent() end)()',
    'end, function(r) return r end)',
  ].join("\n"), "HOOK_LAZY_MANAGED_STRING");

  expectRule("<bad-r3-adv6-custom-try-run-rule5>", [
    'local function try_run(fn) return pcall(fn) end',
    'sdk.hook(m, function(args)',
    '  try_run(function() return sdk.create_managed_string("hi"):add_ref_permanent() end)',
    'end, function(r) return r end)',
  ].join("\n"), "HOOK_LAZY_MANAGED_STRING");

  expectRule("<bad-r3-adv7-fn-alias-rule5>", [
    'local function lazy_helper(x) return sdk.create_managed_string(x):add_ref_permanent() end',
    'local fn_alias = lazy_helper',
    'sdk.hook(m, function(args) return fn_alias("x") end, function(r) return r end)',
  ].join("\n"), "HOOK_LAZY_MANAGED_STRING");

  expectRule("<bad-r3-adv8-var-alias-or-raw>", [
    'local function mk(x)',
    '  local s = safe(function() return sdk.create_managed_string(x) end)',
    '  if s == nil then return nil end',
    '  local raw = s',
    '  local pinned = safe(function() return s:add_ref_permanent() end)',
    '  return pinned or raw',
    'end',
  ].join("\n"), "MANAGED_STRING_NO_PERM_REF");

  expectRule("<bad-r3-adv9a-unpinned-set-field-arg>", [
    'local function apply(obj, x)',
    '  local s = safe(function() return sdk.create_managed_string(x) end)',
    '  if s == nil then return nil end',
    '  local pinned = safe(function() return s:add_ref_permanent() end)',
    '  if pinned == nil then return nil end',
    '  obj:set_field("_DbgName", s)',
    '  return pinned',
    'end',
  ].join("\n"), "MANAGED_STRING_NO_PERM_REF");

  expectRule("<bad-r3-adv9b-unpinned-return-to-ptr>", [
    'local function mk_ptr(x)',
    '  local s = safe(function() return sdk.create_managed_string(x) end)',
    '  if s == nil then return nil end',
    '  local pinned = safe(function() return s:add_ref_permanent() end)',
    '  if pinned == nil then return nil end',
    '  return sdk.to_ptr(s)',
    'end',
  ].join("\n"), "MANAGED_STRING_NO_PERM_REF");

  expectRule("<bad-r3-adv9c-unpinned-post-pin-helper-arg>", [
    'local function apply(x)',
    '  local s = safe(function() return sdk.create_managed_string(x) end)',
    '  if s == nil then return nil end',
    '  local pinned = safe(function() return s:add_ref_permanent() end)',
    '  if pinned == nil then return nil end',
    '  stash_global(s)',
    '  return pinned',
    'end',
  ].join("\n"), "MANAGED_STRING_NO_PERM_REF");

  expectClean("<good-r3-adv9-pre-pin-type-inspection>", [
    'local function load_ud(tn, path)',
    '  local u = safe(function() return sdk.create_userdata(tn, path) end)',
    '  if u == nil or obj_type(u) ~= tn then return nil end',
    '  local pinned = safe(function() return u:add_ref_permanent() end)',
    '  if pinned == nil then return nil end',
    '  u = pinned',
    '  return u',
    'end',
  ].join("\n"));

  expectRule("<bad-r3-adv10-branch-return-unpinned-s>", [
    'local function mk(x, cond)',
    '  local s = safe(function() return sdk.create_managed_string(x) end)',
    '  if s == nil then return nil end',
    '  local p = safe(function()',
    '    if cond then return s:add_ref_permanent() end',
    '    return s',
    '  end)',
    '  return p',
    'end',
  ].join("\n"), "MANAGED_STRING_NO_PERM_REF");

  expectClean("<good-r3-adv11-multiline-safe-alloc>", [
    'local function mk(x)',
    '  local s = safe(function()',
    '    local t = tostring(x)',
    '    return sdk.create_managed_string(t)',
    '  end)',
    '  if s == nil then return nil end',
    '  local pinned = safe(function() return s:add_ref_permanent() end)',
    '  if pinned == nil then return nil end',
    '  return pinned',
    'end',
  ].join("\n"));

  expectClean("<good-r3-adv12-post-hook-reassigned-to-managed>", [
    'sdk.hook(m, function(args) end, function(r)',
    '  r = sdk.to_managed_object(r)',
    '  if r then r:call("Add", 1) end',
    '  return r',
    'end)',
  ].join("\n"));

  // Forward-referenced local function call graph + syntax-error fail-closed controls
  expectRule("<bad-forward-ref-local-fn-rule5>", [
    'local late_helper',
    'local function pre_cb(args) return late_helper("fwd") end',
    'sdk.hook(m, pre_cb, function(r) return r end)',
    'late_helper = function(x) return sdk.create_managed_string(x):add_ref_permanent() end',
  ].join("\n"), "HOOK_LAZY_MANAGED_STRING");

  expectRule("<bad-upval-global-assign-unpinned>", [
    'local G_CACHE = nil',
    'local function mk(x)',
    '  local s = safe(function() return sdk.create_managed_string(x) end)',
    '  if s == nil then return nil end',
    '  local pinned = safe(function() return s:add_ref_permanent() end)',
    '  G_CACHE = s',
    '  return pinned',
    'end',
  ].join("\n"), "MANAGED_STRING_NO_PERM_REF");

  expectRule("<bad-syntax-error-fail-closed>", 'local function broken(', "LUA_SYNTAX_ERROR");

  // v1.3.1 Adversarial Suite: strict Lua 5.3 short-string escapes + SDK alias/bracket indexing + lexical shadowing
  expectRule("<bad-v131-invalid-short-escape>", 'local s = "\\q"', "LUA_SYNTAX_ERROR");
  expectRule("<bad-v131-decimal-escape-overflow>", 'local s = "\\256"', "LUA_SYNTAX_ERROR");
  expectClean("<good-v131-valid-lua53-escapes>", 'local s = "\\a\\b\\f\\n\\r\\t\\v\\\\\\"\\\'\\x41\\u{0041}\\065\\z   ok"');

  expectRule("<bad-v131-hook-alias-raw-retval>", 'local h = sdk.hook; h(m, nil, function(r) r:get_field("a") end)', "RAW_RETVAL_DEREF");
  expectRule("<bad-v131-hook-alias-retval-check>", 'local h = sdk.hook; local ok = h(m, function() end)', "SDK_HOOK_RETVAL_CHECK");
  expectRule("<bad-v131-hook-alias-lazy-string>", 'local h = sdk.hook; h(m, function() return sdk.create_managed_string("x"):add_ref_permanent() end)', "HOOK_LAZY_MANAGED_STRING");
  expectRule("<bad-v131-bracket-hook-and-alloc-lazy>", 'local h = sdk["hook"]; h(m, function() local cms = sdk["create_managed_string"]; return cms("x"):add_ref_permanent() end)', "HOOK_LAZY_MANAGED_STRING");
  expectRule("<bad-v131-sdk-table-alias-hook-check>", 'local sd = sdk; local h = sd["hook"]; local ok = h(m, function() end)', "SDK_HOOK_RETVAL_CHECK");
  expectRule("<bad-v131-bracket-create-managed-string>", 'sdk["create_managed_string"]("z")', "MANAGED_STRING_NO_PERM_REF");
  expectRule("<bad-v131-sdk-table-alias-alloc>", 'local sd = sdk; sd.create_managed_string("q")', "MANAGED_STRING_NO_PERM_REF");
  expectRule("<bad-v131-alloc-fn-alias>", 'local cms = sdk.create_managed_string; cms("q")', "MANAGED_STRING_NO_PERM_REF");
  expectRule("<bad-v131-bracket-get-method-2arg>", 't["get_method"](t, "makeQuestList_Normal")', "SINGLE_OVERLOAD_MAKE_QUEST_LIST");
  expectRule("<bad-v131-dot-get-method-2arg>", 't.get_method(t, "makeQuestList_Normal")', "SINGLE_OVERLOAD_MAKE_QUEST_LIST");
  expectRule("<bad-v131-bracket-get-method-1arg>", 't["get_method"]("makeQuestList_Normal")', "SINGLE_OVERLOAD_MAKE_QUEST_LIST");
  expectClean("<good-v131-bracket-get-methods-neg>", 't["get_methods"](t, "makeQuestList_Normal")');
  expectClean("<good-v131-shadowed-sdk-local-neg>", 'local sdk = { create_managed_string = function(x) return x end }; local s = sdk.create_managed_string("ok")');
  expectClean("<good-v131-shadowed-hook-param-neg>", 'local h = sdk.hook; local function f(h) local ok = h(m, function() end); return ok end');

  if (failures.length > 0) {
    if (!silent) {
      console.error(`SELFTEST FAIL (${failures.length} failure(s), ${passed} passed, engine=lua53-ast):`);
      for (const f of failures) console.error("  - " + f);
    }
    throw new Error(`audit-lua-hooks selftest failed (${failures.length} failure(s)): ${failures[0]}`);
  }
  if (!silent) {
    console.log(`SELFTEST PASS: ${passed}/${passed} checks, engine=lua53-ast, all 5 rules + forward refs + R1/R2/R3 adversarial suite verified`);
  }
  return { ok: true, passed, failed: 0, engine: "lua53-ast" };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    const out = args.length === 0 ? console.error : console.log;
    out("Usage: audit-lua-hooks.mjs --selftest | <file-or-dir> [...]");
    process.exit(args.length === 0 ? 2 : 0);
  }
  if (args.includes("--selftest")) {
    try {
      runSelftest();
    } catch {
      process.exit(1);
    }
  } else {
    const files = [];
    try {
      for (const a of args) collectLuaFiles(a, files);
    } catch (e) {
      console.error(`AUDIT ERROR: ${e.message}`);
      process.exit(2);
    }
    if (files.length === 0) {
      console.error("AUDIT FAILED: 0 Lua file(s) found in target path(s)");
      process.exit(2);
    }
    const allIssues = [];
    for (const f of files) {
      allIssues.push(...auditText(f, fs.readFileSync(f, "utf8")));
    }
    if (allIssues.length > 0) {
      for (const iss of allIssues) {
        console.error(`FAIL [${iss.rule}] ${iss.file}:${iss.line} - ${iss.detail}`);
      }
      console.error(`AUDIT FAILED: ${allIssues.length} issue(s) across ${files.length} file(s)`);
      process.exit(1);
    }
    console.log(`AUDIT PASS: 0 issues across ${files.length} Lua file(s) (engine=lua53-ast)`);
  }
}
