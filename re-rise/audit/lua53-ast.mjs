// lua53-ast.mjs — Clean-room zero-dependency Lua 5.3 lexer & recursive-descent AST parser.
// Emits standard Lua AST node shapes (`Chunk`, `LocalStatement`, `AssignmentStatement`,
// `CallStatement`, `FunctionDeclaration`, `IfStatement`, `DoStatement`, `WhileStatement`,
// `RepeatStatement`, `ForNumericStatement`, `ForGenericStatement`, `ReturnStatement`,
// `BreakStatement`, `GotoStatement`, `LabelStatement`, `CallExpression`, `MemberExpression`,
// `IndexExpression`, `TableConstructorExpression`, `UnaryExpression`, `BinaryExpression`,
// `LogicalExpression`, and literals) with 1-based `loc: { start: { line, column } }`.
//
// Scope: syntax-level Lua 5.3 parser only; it does not perform semantic control-flow
// validation for unresolved `goto` targets, duplicate labels, `break` outside loops,
// or `...` outside vararg functions.
//
// Pure MIT clean-room implementation; zero external dependencies.

const KEYWORDS = new Set([
  "and", "break", "do", "else", "elseif", "end", "false", "for", "function",
  "goto", "if", "in", "local", "nil", "not", "or", "repeat", "return",
  "then", "true", "until", "while",
]);

function syntaxError(msg, line, column = 0) {
  const err = new SyntaxError(`[${line}:${column}] ${msg}`);
  err.line = line;
  err.column = column;
  return err;
}

function isIdentStart(ch) {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c >= 128;
}

function isIdentPart(ch) {
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || isIdentStart(ch);
}

function isDigit(ch) {
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

function isHexDigit(ch) {
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function parseHexFloat(raw) {
  // Handle Lua 5.3 hex literals including optional fractional part and binary exponent (p/P)
  const s = raw.slice(2);
  const pIdx = s.search(/[pP]/);
  let mant = pIdx >= 0 ? s.slice(0, pIdx) : s;
  let exp = pIdx >= 0 ? parseInt(s.slice(pIdx + 1), 10) : 0;
  const dotIdx = mant.indexOf(".");
  let val = 0;
  if (dotIdx >= 0) {
    const intPart = mant.slice(0, dotIdx);
    const fracPart = mant.slice(dotIdx + 1);
    val = intPart ? parseInt(intPart, 16) : 0;
    let fracScale = 1 / 16;
    for (let i = 0; i < fracPart.length; i++) {
      val += parseInt(fracPart[i], 16) * fracScale;
      fracScale /= 16;
    }
  } else {
    val = parseInt(mant, 16);
  }
  return pIdx >= 0 ? val * Math.pow(2, exp) : val;
}

export function tokenizeLua(source) {
  let text = String(source ?? "");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const len = text.length;
  let i = 0;
  let line = 1;
  let lineStart = 0;

  // Optional shebang on line 1
  if (text.startsWith("#!")) {
    while (i < len && text[i] !== "\n") i++;
  }

  const tokens = [];
  const col = () => i - lineStart;

  function advanceNewline() {
    if (text[i] === "\r" && text[i + 1] === "\n") {
      i += 2;
    } else {
      i += 1;
    }
    line += 1;
    lineStart = i;
  }

  function matchLongBracketOpen(pos) {
    if (text[pos] !== "[") return -1;
    let p = pos + 1;
    while (p < len && text[p] === "=") p++;
    if (p < len && text[p] === "[") return p - pos - 1;
    return -1;
  }

  function readLongString(eqCount, startLine, startCol) {
    const rawStart = i;
    i += 2 + eqCount; // skip [==[
    // Lua spec: ignore immediate newline right after opening long bracket
    if (i < len && (text[i] === "\n" || text[i] === "\r")) {
      advanceNewline();
    }
    const contentStart = i;
    const closeDelim = "]" + "=".repeat(eqCount) + "]";
    while (i < len) {
      if (text[i] === "]" && text.startsWith(closeDelim, i)) {
        const value = text.slice(contentStart, i);
        i += closeDelim.length;
        const raw = text.slice(rawStart, i);
        return { value, raw };
      }
      if (text[i] === "\n" || text[i] === "\r") {
        advanceNewline();
      } else {
        i += 1;
      }
    }
    throw syntaxError("unfinished long string or comment", startLine, startCol);
  }

  function readShortString(quote, startLine, startCol) {
    const rawStart = i;
    i += 1;
    let out = "";
    while (i < len) {
      const ch = text[i];
      if (ch === quote) {
        i += 1;
        return { value: out, raw: text.slice(rawStart, i) };
      }
      if (ch === "\n" || ch === "\r") {
        throw syntaxError("unfinished string", line, col());
      }
      if (ch === "\\") {
        i += 1;
        if (i >= len) throw syntaxError("unfinished escape sequence", line, col());
        const esc = text[i];
        if (esc === "\n" || esc === "\r") {
          advanceNewline();
          out += "\n";
          continue;
        }
        switch (esc) {
          case "a": out += "\x07"; i += 1; break;
          case "b": out += "\b"; i += 1; break;
          case "f": out += "\f"; i += 1; break;
          case "n": out += "\n"; i += 1; break;
          case "r": out += "\r"; i += 1; break;
          case "t": out += "\t"; i += 1; break;
          case "v": out += "\v"; i += 1; break;
          case "\\": out += "\\"; i += 1; break;
          case '"': out += '"'; i += 1; break;
          case "'": out += "'"; i += 1; break;
          case "z": {
            i += 1;
            while (i < len && (text[i] === " " || text[i] === "\t" || text[i] === "\r" || text[i] === "\n" || text[i] === "\f" || text[i] === "\v")) {
              if (text[i] === "\n" || text[i] === "\r") advanceNewline();
              else i += 1;
            }
            break;
          }
          case "x": {
            const hex = text.slice(i + 1, i + 3);
            if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw syntaxError("invalid hex escape", line, col());
            out += String.fromCharCode(parseInt(hex, 16));
            i += 3;
            break;
          }
          case "u": {
            if (text[i + 1] !== "{") throw syntaxError("expected '{' in \\u escape", line, col());
            const endBrace = text.indexOf("}", i + 2);
            if (endBrace < 0) throw syntaxError("unterminated \\u{...} escape", line, col());
            const hex = text.slice(i + 2, endBrace);
            if (!/^[0-9a-fA-F]+$/.test(hex)) throw syntaxError("invalid \\u{...} escape", line, col());
            const trimmedHex = hex.replace(/^0+/, "") || "0";
            if (trimmedHex.length > 6) throw syntaxError("UTF-8 value too large in \\u{...} escape", line, col());
            const cp = parseInt(trimmedHex, 16);
            if (cp > 0x10ffff) throw syntaxError("UTF-8 value too large in \\u{...} escape", line, col());
            out += String.fromCodePoint(cp);
            i = endBrace + 1;
            break;
          }
          default: {
            if (isDigit(esc)) {
              const escCol = col();
              let num = esc;
              i += 1;
              if (i < len && isDigit(text[i])) { num += text[i]; i += 1; }
              if (i < len && isDigit(text[i])) { num += text[i]; i += 1; }
              const val = parseInt(num, 10);
              if (val > 255) throw syntaxError(`decimal escape '\\${num}' too large`, line, escCol);
              out += String.fromCharCode(val);
            } else {
              throw syntaxError(`invalid escape sequence '\\${esc}'`, line, col());
            }
            break;
          }
        }
        continue;
      }
      out += ch;
      i += 1;
    }
    throw syntaxError("unfinished string", startLine, startCol);
  }

  while (i < len) {
    const ch = text[i];

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\f" || ch === "\v") {
      i += 1;
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      advanceNewline();
      continue;
    }

    // Comments
    if (ch === "-" && text[i + 1] === "-") {
      const startLine = line;
      const startCol = col();
      i += 2;
      const eq = matchLongBracketOpen(i);
      if (eq >= 0) {
        readLongString(eq, startLine, startCol);
      } else {
        while (i < len && text[i] !== "\n" && text[i] !== "\r") i += 1;
      }
      continue;
    }

    const startLine = line;
    const startCol = col();
    const startPos = i;

    // Long string literal
    if (ch === "[") {
      const eq = matchLongBracketOpen(i);
      if (eq >= 0) {
        const { value, raw } = readLongString(eq, startLine, startCol);
        tokens.push({ type: "StringLiteral", value, raw, line: startLine, column: startCol, range: [startPos, i] });
        continue;
      }
    }

    // Short string literal
    if (ch === '"' || ch === "'") {
      const { value, raw } = readShortString(ch, startLine, startCol);
      tokens.push({ type: "StringLiteral", value, raw, line: startLine, column: startCol, range: [startPos, i] });
      continue;
    }

    // Numbers
    if (isDigit(ch) || (ch === "." && i + 1 < len && isDigit(text[i + 1]))) {
      let raw = "";
      if (ch === "0" && (text[i + 1] === "x" || text[i + 1] === "X")) {
        i += 2;
        const hexStart = i;
        while (i < len && isHexDigit(text[i])) i += 1;
        let fracDigits = 0;
        if (i < len && text[i] === ".") {
          i += 1;
          const fracStart = i;
          while (i < len && isHexDigit(text[i])) i += 1;
          fracDigits = i - fracStart;
        }
        if (i === hexStart || (i - hexStart === 1 && text[hexStart] === "." && fracDigits === 0)) {
          throw syntaxError("malformed hexadecimal number", startLine, startCol);
        }
        if (i < len && (text[i] === "p" || text[i] === "P")) {
          i += 1;
          if (i < len && (text[i] === "+" || text[i] === "-")) i += 1;
          const expStart = i;
          while (i < len && isDigit(text[i])) i += 1;
          if (i === expStart) throw syntaxError("malformed binary exponent", startLine, startCol);
        }
        raw = text.slice(startPos, i);
        const val = parseHexFloat(raw);
        tokens.push({ type: "NumericLiteral", value: val, raw, line: startLine, column: startCol, range: [startPos, i] });
      } else {
        while (i < len && isDigit(text[i])) i += 1;
        if (i < len && text[i] === ".") {
          i += 1;
          while (i < len && isDigit(text[i])) i += 1;
        }
        if (i < len && (text[i] === "e" || text[i] === "E")) {
          i += 1;
          if (i < len && (text[i] === "+" || text[i] === "-")) i += 1;
          const expStart = i;
          while (i < len && isDigit(text[i])) i += 1;
          if (i === expStart) throw syntaxError("malformed decimal exponent", startLine, startCol);
        }
        raw = text.slice(startPos, i);
        tokens.push({ type: "NumericLiteral", value: Number(raw), raw, line: startLine, column: startCol, range: [startPos, i] });
      }
      continue;
    }

    // Identifiers & Keywords
    if (isIdentStart(ch)) {
      i += 1;
      while (i < len && isIdentPart(text[i])) i += 1;
      const word = text.slice(startPos, i);
      if (word === "true" || word === "false") {
        tokens.push({ type: "BooleanLiteral", value: word === "true", raw: word, line: startLine, column: startCol, range: [startPos, i] });
      } else if (word === "nil") {
        tokens.push({ type: "NilLiteral", value: null, raw: word, line: startLine, column: startCol, range: [startPos, i] });
      } else if (KEYWORDS.has(word)) {
        tokens.push({ type: "Keyword", value: word, raw: word, line: startLine, column: startCol, range: [startPos, i] });
      } else {
        tokens.push({ type: "Identifier", value: word, raw: word, line: startLine, column: startCol, range: [startPos, i] });
      }
      continue;
    }

    // Multi-char punctuators
    if (ch === "." && text[i + 1] === "." && text[i + 2] === ".") {
      i += 3;
      tokens.push({ type: "VarargLiteral", value: "...", raw: "...", line: startLine, column: startCol, range: [startPos, i] });
      continue;
    }
    const two = text.slice(i, i + 2);
    if (two === ".." || two === "==" || two === "~=" || two === "<=" || two === ">=" ||
        two === "<<" || two === ">>" || two === "//" || two === "::") {
      i += 2;
      tokens.push({ type: "Punctuator", value: two, raw: two, line: startLine, column: startCol, range: [startPos, i] });
      continue;
    }

    // Single-char punctuators
    if ("+-*/%^#&~|<>=(){}[];:,.".includes(ch)) {
      i += 1;
      tokens.push({ type: "Punctuator", value: ch, raw: ch, line: startLine, column: startCol, range: [startPos, i] });
      continue;
    }

    throw syntaxError(`unexpected character ${JSON.stringify(ch)}`, startLine, startCol);
  }

  tokens.push({ type: "EOF", value: "<eof>", raw: "", line, column: col(), range: [len, len] });
  return tokens;
}

const BINARY_PREC = new Map([
  ["or", 1],
  ["and", 2],
  ["<", 3], [">", 3], ["<=", 3], [">=", 3], ["~=", 3], ["==", 3],
  ["|", 4],
  ["~", 5],
  ["&", 6],
  ["<<", 7], [">>", 7],
  ["..", 8],
  ["+", 9], ["-", 9],
  ["*", 10], ["/", 10], ["//", 10], ["%", 10],
  // unary = 11
  ["^", 12],
]);

const RIGHT_ASSOC = new Set(["..", "^"]);

const BLOCK_FOLLOWERS = new Set(["else", "elseif", "end", "until"]);

export function parseLua(source) {
  const tokens = tokenizeLua(source);
  let pos = 0;

  const peek = (offset = 0) => tokens[Math.min(pos + offset, tokens.length - 1)];
  const next = () => tokens[pos++];

  function makeLoc(tok) {
    return { start: { line: tok.line, column: tok.column } };
  }

  function isKw(val, offset = 0) {
    const t = peek(offset);
    return t.type === "Keyword" && t.value === val;
  }

  function isPunc(val, offset = 0) {
    const t = peek(offset);
    return t.type === "Punctuator" && t.value === val;
  }

  function consumeKw(val) {
    const t = peek();
    if (t.type !== "Keyword" || t.value !== val) {
      throw syntaxError(`expected '${val}' near '${t.value}'`, t.line, t.column);
    }
    return next();
  }

  function consumePunc(val) {
    const t = peek();
    if (t.type !== "Punctuator" || t.value !== val) {
      throw syntaxError(`expected '${val}' near '${t.value}'`, t.line, t.column);
    }
    return next();
  }

  function parseIdentifier() {
    const t = peek();
    if (t.type !== "Identifier") {
      throw syntaxError(`expected identifier near '${t.value}'`, t.line, t.column);
    }
    next();
    return { type: "Identifier", name: t.value, loc: makeLoc(t), range: t.range };
  }

  function parseBlock() {
    const stmts = [];
    while (true) {
      const t = peek();
      if (t.type === "EOF") break;
      if (t.type === "Keyword" && BLOCK_FOLLOWERS.has(t.value)) break;
      if (isPunc(";")) {
        next();
        continue;
      }
      const st = parseStatement();
      stmts.push(st);
      if (st.type === "ReturnStatement") {
        if (isPunc(";")) next();
        break;
      }
    }
    return stmts;
  }

  function parseStatement() {
    const t = peek();
    if (t.type === "Keyword") {
      switch (t.value) {
        case "local": return parseLocalStatement();
        case "if": return parseIfStatement();
        case "while": return parseWhileStatement();
        case "do": return parseDoStatement();
        case "repeat": return parseRepeatStatement();
        case "for": return parseForStatement();
        case "function": return parseFunctionDeclaration(false);
        case "return": return parseReturnStatement();
        case "break": {
          next();
          return { type: "BreakStatement", loc: makeLoc(t) };
        }
        case "goto": {
          next();
          const label = parseIdentifier();
          return { type: "GotoStatement", label, loc: makeLoc(t) };
        }
        default:
          throw syntaxError(`unexpected keyword '${t.value}'`, t.line, t.column);
      }
    }
    if (isPunc("::")) {
      next();
      const label = parseIdentifier();
      consumePunc("::");
      return { type: "LabelStatement", label, loc: makeLoc(t) };
    }
    return parseAssignmentOrCallStatement();
  }

  function parseLocalStatement() {
    const kw = consumeKw("local");
    if (isKw("function")) {
      return parseFunctionDeclaration(true, kw);
    }
    const variables = [parseIdentifier()];
    while (isPunc(",")) {
      next();
      variables.push(parseIdentifier());
    }
    const init = [];
    if (isPunc("=")) {
      next();
      init.push(...parseExprList());
    }
    return { type: "LocalStatement", variables, init, loc: makeLoc(kw) };
  }

  function parseIfStatement() {
    const kw = consumeKw("if");
    const clauses = [];
    const cond = parseExpression();
    consumeKw("then");
    const body = parseBlock();
    clauses.push({ type: "IfClause", condition: cond, body, loc: makeLoc(kw) });

    while (isKw("elseif")) {
      const ekw = next();
      const econd = parseExpression();
      consumeKw("then");
      const ebody = parseBlock();
      clauses.push({ type: "ElseifClause", condition: econd, body: ebody, loc: makeLoc(ekw) });
    }
    if (isKw("else")) {
      const ekw = next();
      const ebody = parseBlock();
      clauses.push({ type: "ElseClause", body: ebody, loc: makeLoc(ekw) });
    }
    consumeKw("end");
    return { type: "IfStatement", clauses, loc: makeLoc(kw) };
  }

  function parseWhileStatement() {
    const kw = consumeKw("while");
    const condition = parseExpression();
    consumeKw("do");
    const body = parseBlock();
    consumeKw("end");
    return { type: "WhileStatement", condition, body, loc: makeLoc(kw) };
  }

  function parseDoStatement() {
    const kw = consumeKw("do");
    const body = parseBlock();
    consumeKw("end");
    return { type: "DoStatement", body, loc: makeLoc(kw) };
  }

  function parseRepeatStatement() {
    const kw = consumeKw("repeat");
    const body = parseBlock();
    consumeKw("until");
    const condition = parseExpression();
    return { type: "RepeatStatement", condition, body, loc: makeLoc(kw) };
  }

  function parseForStatement() {
    const kw = consumeKw("for");
    const firstVar = parseIdentifier();
    if (isPunc("=")) {
      next();
      const start = parseExpression();
      consumePunc(",");
      const end = parseExpression();
      let step = null;
      if (isPunc(",")) {
        next();
        step = parseExpression();
      }
      consumeKw("do");
      const body = parseBlock();
      consumeKw("end");
      return { type: "ForNumericStatement", variable: firstVar, start, end, step, body, loc: makeLoc(kw) };
    }
    const variables = [firstVar];
    while (isPunc(",")) {
      next();
      variables.push(parseIdentifier());
    }
    consumeKw("in");
    const iterators = parseExprList();
    consumeKw("do");
    const body = parseBlock();
    consumeKw("end");
    return { type: "ForGenericStatement", variables, iterators, body, loc: makeLoc(kw) };
  }

  function parseFunctionBody(startTok, identifier, isLocal) {
    consumePunc("(");
    const parameters = [];
    if (!isPunc(")")) {
      while (true) {
        const pt = peek();
        if (pt.type === "VarargLiteral") {
          next();
          parameters.push({ type: "VarargLiteral", value: "...", raw: "...", loc: makeLoc(pt) });
          break;
        }
        parameters.push(parseIdentifier());
        if (isPunc(",")) {
          next();
          continue;
        }
        break;
      }
    }
    consumePunc(")");
    const body = parseBlock();
    consumeKw("end");
    return {
      type: "FunctionDeclaration",
      identifier,
      isLocal,
      parameters,
      body,
      loc: makeLoc(startTok),
    };
  }

  function parseFunctionDeclaration(isLocal, startTokOverride = null) {
    const kw = consumeKw("function");
    const startTok = startTokOverride || kw;
    let identifier = parseIdentifier();
    if (!isLocal) {
      while (isPunc(".")) {
        next();
        const prop = parseIdentifier();
        identifier = { type: "MemberExpression", base: identifier, indexer: ".", identifier: prop, loc: identifier.loc };
      }
      if (isPunc(":")) {
        next();
        const prop = parseIdentifier();
        identifier = { type: "MemberExpression", base: identifier, indexer: ":", identifier: prop, loc: identifier.loc };
      }
    }
    return parseFunctionBody(startTok, identifier, isLocal);
  }

  function parseReturnStatement() {
    const kw = consumeKw("return");
    const args = [];
    const t = peek();
    if (t.type !== "EOF" && !isPunc(";") && !(t.type === "Keyword" && BLOCK_FOLLOWERS.has(t.value))) {
      args.push(...parseExprList());
    }
    return { type: "ReturnStatement", arguments: args, loc: makeLoc(kw) };
  }

  function parseAssignmentOrCallStatement() {
    const startTok = peek();
    const expr = parseSuffixedExpr();
    if (isPunc(",") || isPunc("=")) {
      const isAssignable = (n) => n && !n.inParens && (n.type === "Identifier" || n.type === "MemberExpression" || n.type === "IndexExpression");
      const variables = [expr];
      while (isPunc(",")) {
        next();
        variables.push(parseSuffixedExpr());
      }
      for (const v of variables) {
        if (!isAssignable(v)) {
          throw syntaxError("invalid assignment target", v?.loc?.start?.line ?? startTok.line, v?.loc?.start?.column ?? startTok.column);
        }
      }
      consumePunc("=");
      const init = parseExprList();
      return { type: "AssignmentStatement", variables, init, loc: makeLoc(startTok) };
    }
    if (expr.type === "CallExpression") {
      return { type: "CallStatement", expression: expr, loc: expr.loc };
    }
    throw syntaxError(`unexpected expression statement near '${peek().value}'`, startTok.line, startTok.column);
  }

  function parseExprList() {
    const list = [parseExpression()];
    while (isPunc(",")) {
      next();
      list.push(parseExpression());
    }
    return list;
  }

  function parseExpression(minPrec = 1) {
    let left = parseUnaryExpr();

    while (true) {
      const t = peek();
      let op = null;
      if (t.type === "Keyword" && (t.value === "and" || t.value === "or")) {
        op = t.value;
      } else if (t.type === "Punctuator" && BINARY_PREC.has(t.value)) {
        op = t.value;
      }
      if (!op) break;
      const prec = BINARY_PREC.get(op);
      if (prec < minPrec) break;
      next();
      const nextMin = RIGHT_ASSOC.has(op) ? prec : prec + 1;
      const right = parseExpression(nextMin);
      left = {
        type: (op === "and" || op === "or") ? "LogicalExpression" : "BinaryExpression",
        operator: op,
        left,
        right,
        loc: left.loc,
      };
    }

    return left;
  }

  function parseUnaryExpr() {
    const t = peek();
    if ((t.type === "Keyword" && t.value === "not") ||
        (t.type === "Punctuator" && (t.value === "-" || t.value === "#" || t.value === "~"))) {
      next();
      const argument = parseExpression(11);
      return { type: "UnaryExpression", operator: t.value, argument, loc: makeLoc(t) };
    }
    return parseSimpleExpr();
  }

  function parseSimpleExpr() {
    const t = peek();
    if (t.type === "NumericLiteral" || t.type === "StringLiteral" ||
        t.type === "BooleanLiteral" || t.type === "NilLiteral" || t.type === "VarargLiteral") {
      next();
      return { type: t.type, value: t.value, raw: t.raw, loc: makeLoc(t), range: t.range };
    }
    if (isKw("function")) {
      const kw = next();
      return parseFunctionBody(kw, null, false);
    }
    if (isPunc("{")) {
      return parseTableConstructor();
    }
    return parseSuffixedExpr();
  }

  function parsePrimaryExpr() {
    const t = peek();
    if (isPunc("(")) {
      next();
      const expr = parseExpression();
      consumePunc(")");
      if (expr && typeof expr === "object") expr.inParens = true;
      return expr;
    }
    if (t.type === "Identifier") {
      return parseIdentifier();
    }
    throw syntaxError(`unexpected symbol '${t.value}'`, t.line, t.column);
  }

  function parseCallArgs() {
    if (isPunc("(")) {
      next();
      const args = [];
      if (!isPunc(")")) {
        args.push(...parseExprList());
      }
      consumePunc(")");
      return args;
    }
    if (isPunc("{")) {
      return [parseTableConstructor()];
    }
    if (peek().type === "StringLiteral") {
      const st = next();
      return [{ type: "StringLiteral", value: st.value, raw: st.raw, loc: makeLoc(st), range: st.range }];
    }
    const t = peek();
    throw syntaxError(`expected function call arguments near '${t.value}'`, t.line, t.column);
  }

  function parseSuffixedExpr() {
    let base = parsePrimaryExpr();
    while (true) {
      if (isPunc(".")) {
        next();
        const prop = parseIdentifier();
        base = { type: "MemberExpression", base, indexer: ".", identifier: prop, loc: base.loc };
      } else if (isPunc("[")) {
        next();
        const index = parseExpression();
        consumePunc("]");
        base = { type: "IndexExpression", base, index, loc: base.loc };
      } else if (isPunc(":")) {
        next();
        const prop = parseIdentifier();
        const mem = { type: "MemberExpression", base, indexer: ":", identifier: prop, loc: base.loc };
        const args = parseCallArgs();
        base = { type: "CallExpression", base: mem, arguments: args, loc: base.loc };
      } else if (isPunc("(") || isPunc("{") || peek().type === "StringLiteral") {
        const args = parseCallArgs();
        base = { type: "CallExpression", base, arguments: args, loc: base.loc };
      } else {
        break;
      }
    }
    return base;
  }

  function parseTableConstructor() {
    const open = consumePunc("{");
    const fields = [];
    while (!isPunc("}")) {
      const ft = peek();
      if (isPunc("[")) {
        next();
        const key = parseExpression();
        consumePunc("]");
        consumePunc("=");
        const value = parseExpression();
        fields.push({ type: "TableKey", key, value, loc: makeLoc(ft) });
      } else if (ft.type === "Identifier" && isPunc("=", 1)) {
        const key = parseIdentifier();
        consumePunc("=");
        const value = parseExpression();
        fields.push({ type: "TableKeyString", key, value, loc: makeLoc(ft) });
      } else {
        const value = parseExpression();
        fields.push({ type: "TableValue", value, loc: makeLoc(ft) });
      }
      if (isPunc(",") || isPunc(";")) {
        next();
        continue;
      }
      break;
    }
    consumePunc("}");
    return { type: "TableConstructorExpression", fields, loc: makeLoc(open) };
  }

  const body = parseBlock();
  const endTok = peek();
  if (endTok.type !== "EOF") {
    throw syntaxError(`unexpected token '${endTok.value}'`, endTok.line, endTok.column);
  }
  return { type: "Chunk", body, loc: { start: { line: 1, column: 0 } } };
}
