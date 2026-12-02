#!/usr/bin/env node
// Shared quest description line-wrapper for MHRS custom quests (.msg.539100710 & REFramework Lua).
//
// Retail `questdata_hall_mr.msg.539100710` empirical conventions (5,909/5,909 multiline entries use `\r\n`, 0 bare `\n`):
//   - zhs / zht / ja: max 16 full-width units per line (ASCII/halfwidth = 0.5, fullwidth = 1.0),
//     allowing +1 overflow to 17 to keep leading-forbidden punctuation (`，。！？、；：）》】」…—`, etc.)
//     attached to the previous line, without splitting short bracketed tags or stranding opening brackets.
//   - en (and non-CJK fallback text in any column): word-boundary wrap at max 38 characters per line.
//
// Usage:
//   node re-rise/newem/quest-text-wrap.mjs --selftest

import { fileURLToPath } from "node:url";
import path from "node:path";

export const DEFAULT_EOL = "\r\n";
export const CJK_LANGS = new Set(["zhs", "zht", "ja"]);

// Characters forbidden at the start of a wrapped CJK line (Kinsoku shori / 行首禁则)
// Note: Japanese kana iteration/small-kana codepoints use \u escapes for ASCII-safe source hygiene.
export const LEADING_FORBIDDEN = new Set([
  ..."，。！？、；：）》】」』”’…—,.!?;:)]}·\u30fb\uff5e\u301c\u30fc\u3063\u3083\u3085\u3087\u30c3\u30e3\u30e5\u30e7",
]);

// Opening brackets/quotes forbidden at the end of a wrapped CJK line (行尾禁则)
export const TRAILING_FORBIDDEN = new Set([
  ..."（《【「『“‘([",
]);

const BRACKET_PAIRS = new Map([
  ["【", "】"],
  ["（", "）"],
  ["「", "」"],
  ["『", "』"],
  ["《", "》"],
  ["“", "”"],
  ["[", "]"],
]);

const CJK_CHAR_RE = /[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff01-\uff60]/;

export function isHalfWidthChar(ch) {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return true;
  if (cp <= 0x007f) return true;
  if (cp >= 0xff61 && cp <= 0xff9f) return true;
  return false;
}

export function charWidth(ch) {
  return isHalfWidthChar(ch) ? 0.5 : 1.0;
}

export function displayWidth(str, lang = "zhs") {
  const normLang = String(lang || "en").toLowerCase();
  if (!CJK_LANGS.has(normLang)) return str.length;
  let w = 0;
  for (const ch of str) w += charWidth(ch);
  return w;
}

export function hasLeadingForbiddenPunct(line) {
  if (!line) return false;
  const first = [...line][0];
  return LEADING_FORBIDDEN.has(first);
}

export function hasTrailingForbiddenPunct(line) {
  if (!line) return false;
  const chars = [...line];
  return TRAILING_FORBIDDEN.has(chars[chars.length - 1]);
}

function isAsciiWordChar(ch) {
  return ch !== undefined && /^[A-Za-z0-9]$/.test(ch);
}

// Tokenize CJK text into indivisible layout tokens so we never split inline engine tags (<PL>),
// ASCII numbers/words (G3, MR6), paired dashes/ellipses (——, ……, ！？), or short bracketed tags (【大雪主】, “红兜”).
function tokenizeCjk(text, maxBracketWidth = 10) {
  const chars = [...text];
  const tokens = [];
  let i = 0;

  while (i < chars.length) {
    const ch = chars[i];

    // 1. Inline RE Engine markup tag e.g. <PL>, <COLOR FF0000>, </COLOR>
    if (ch === "<") {
      let j = i + 1;
      while (j < chars.length && chars[j] !== ">" && j - i <= 24) j++;
      if (j < chars.length && chars[j] === ">") {
        const s = chars.slice(i, j + 1).join("");
        tokens.push({ text: s, width: displayWidth(s, "zhs"), leadingForbidden: false, trailingForbidden: false });
        i = j + 1;
        continue;
      }
    }

    // 2. Short bracketed tag e.g. 【大雪主】, “红兜”, 【决战场地：禁足地】
    if (BRACKET_PAIRS.has(ch)) {
      const closeCh = BRACKET_PAIRS.get(ch);
      let j = i + 1;
      let w = charWidth(ch);
      while (j < chars.length && chars[j] !== closeCh && w <= maxBracketWidth) {
        w += charWidth(chars[j]);
        j++;
      }
      if (j < chars.length && chars[j] === closeCh) {
        w += charWidth(closeCh);
        if (w <= maxBracketWidth) {
          const s = chars.slice(i, j + 1).join("");
          tokens.push({ text: s, width: w, leadingForbidden: false, trailingForbidden: false });
          i = j + 1;
          continue;
        }
      }
    }

    // 3. Consecutive ASCII alphanumeric/hyphen unit (e.g. "G3", "100%", "M6")
    if (/[A-Za-z0-9]/.test(ch)) {
      let j = i + 1;
      while (j < chars.length && /[A-Za-z0-9%+\-]/.test(chars[j])) j++;
      const s = chars.slice(i, j).join("");
      tokens.push({ text: s, width: displayWidth(s, "zhs"), leadingForbidden: false, trailingForbidden: false });
      i = j;
      continue;
    }

    // 4. Double/paired leading-forbidden punctuation (——, ……, ！？, ！！, ？！)
    if (
      i + 1 < chars.length &&
      ((ch === "…" && chars[i + 1] === "…") ||
        (ch === "—" && chars[i + 1] === "—") ||
        ((ch === "！" || ch === "？") && (chars[i + 1] === "！" || chars[i + 1] === "？")))
    ) {
      const s = ch + chars[i + 1];
      tokens.push({ text: s, width: charWidth(ch) + charWidth(chars[i + 1]), leadingForbidden: true, trailingForbidden: false });
      i += 2;
      continue;
    }

    // 5. Single character token
    tokens.push({
      text: ch,
      width: charWidth(ch),
      leadingForbidden: LEADING_FORBIDDEN.has(ch),
      trailingForbidden: TRAILING_FORBIDDEN.has(ch),
    });
    i += 1;
  }

  return tokens;
}

function wrapCjk(rawText, { maxWidth = 16, kinsokuOverflow = 1, eol = DEFAULT_EOL } = {}) {
  const hardLimit = maxWidth + kinsokuOverflow;

  // Idempotency check: if already multiline and every line obeys width & Kinsoku limits, preserve breaks
  if (/\r?\n/.test(rawText)) {
    const existing = rawText.split(/\r?\n/);
    const allOk = existing.every(
      (line) =>
        displayWidth(line, "zhs") <= hardLimit &&
        !hasLeadingForbiddenPunct(line) &&
        !hasTrailingForbiddenPunct(line)
    );
    if (allOk) return existing.join(eol);
  }

  // Unwrap existing linebreaks cleanly (keep a space only when joining two ASCII word chars)
  const existingLines = rawText.split(/\r?\n/);
  let flat = "";
  for (const seg of existingLines) {
    if (!seg) continue;
    if (flat && isAsciiWordChar(flat[flat.length - 1]) && isAsciiWordChar(seg[0])) {
      flat += " " + seg;
    } else {
      flat += seg;
    }
  }

  if (displayWidth(flat, "zhs") <= maxWidth) return flat;

  const tokens = tokenizeCjk(flat);
  const lines = [];
  let cur = [];
  let curW = 0;

  const flushLine = () => {
    if (cur.length > 0) {
      lines.push(cur.map((t) => t.text).join(""));
      cur = [];
      curW = 0;
    }
  };

  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];

    // Gather contiguous leading-forbidden tokens (e.g., "”！" or "……" or "，") as one Kinsoku cluster
    if (tok.leadingForbidden) {
      let end = idx + 1;
      let clusterW = tok.width;
      while (end < tokens.length && tokens[end].leadingForbidden) {
        clusterW += tokens[end].width;
        end++;
      }
      const cluster = tokens.slice(idx, end);

      if (curW + clusterW <= hardLimit || cur.length === 0) {
        cur.push(...cluster);
        curW += clusterW;
        idx = end;
        continue;
      }

      // Cluster would overflow hardLimit (17): pull back trailing token(s) from cur onto next line
      // so the Kinsoku cluster stays glued to its preceding character and never starts a line.
      const carry = [];
      while (cur.length > 1) {
        const popped = cur.pop();
        curW -= popped.width;
        carry.unshift(popped);
        // Also pull back any newly exposed trailing-forbidden opening bracket
        while (cur.length > 1 && cur[cur.length - 1].trailingForbidden) {
          const openTok = cur.pop();
          curW -= openTok.width;
          carry.unshift(openTok);
        }
        break;
      }
      flushLine();
      cur.push(...carry, ...cluster);
      curW = cur.reduce((s, t) => s + t.width, 0);
      idx = end;
      continue;
    }

    // Normal token: check if it fits within base maxWidth (16)
    if (cur.length > 0 && curW + tok.width > maxWidth) {
      // Do not leave a trailing-forbidden opening bracket stranded at end of cur
      const carry = [];
      while (cur.length > 1 && cur[cur.length - 1].trailingForbidden) {
        const openTok = cur.pop();
        curW -= openTok.width;
        carry.unshift(openTok);
      }
      flushLine();
      if (carry.length) {
        cur.push(...carry);
        curW = carry.reduce((s, t) => s + t.width, 0);
      }
    }

    cur.push(tok);
    curW += tok.width;
    idx += 1;
  }

  flushLine();
  return lines.join(eol);
}

function wrapEnglish(rawText, { maxWidth = 38, eol = DEFAULT_EOL } = {}) {
  // Idempotency check: if already multiline and every line is within maxWidth, preserve breaks
  if (/\r?\n/.test(rawText)) {
    const existing = rawText.split(/\r?\n/);
    if (existing.every((line) => line.length <= maxWidth)) {
      return existing.join(eol);
    }
  }

  const normalized = rawText.replace(/\s*\r?\n\s*/g, " ").replace(/[ \t]+/g, " ").trim();
  if (normalized.length <= maxWidth) return normalized;

  const words = normalized.split(" ");
  const lines = [];
  let cur = "";

  for (const word of words) {
    if (!cur) {
      cur = word;
    } else if (cur.length + 1 + word.length <= maxWidth) {
      cur += " " + word;
    } else {
      lines.push(cur);
      cur = word;
    }
  }
  if (cur) lines.push(cur);

  return lines.join(eol);
}

/**
 * Wrap a quest description into retail-compliant multiline text.
 *
 * @param {string} text - Input quest description (single-line or pre-wrapped)
 * @param {"zhs"|"zht"|"ja"|"en"|string} lang - Language code
 * @param {{ maxWidth?: number, kinsokuOverflow?: number, eol?: string }} [opts]
 * @returns {string}
 */
export function wrapQuestDescription(text, lang = "zhs", opts = {}) {
  if (typeof text !== "string" || text.length === 0) return String(text ?? "");
  const normLang = String(lang || "en").toLowerCase();
  const eol = opts.eol ?? DEFAULT_EOL;

  // If a CJK language column actually contains English/Latin fallback text (0 CJK chars),
  // wrap it on word boundaries instead of chopping English words mid-word.
  if (CJK_LANGS.has(normLang) && CJK_CHAR_RE.test(text)) {
    return wrapCjk(text, {
      maxWidth: opts.maxWidth ?? 16,
      kinsokuOverflow: opts.kinsokuOverflow ?? 1,
      eol,
    });
  }

  return wrapEnglish(text, {
    maxWidth: opts.maxWidth ?? 38,
    eol,
  });
}

// ============================================================================
// Self-test (`--selftest`)
// ============================================================================
export function runSelfTest({ silent = false } = {}) {
  let passed = 0;
  let failed = 0;
  const log = silent ? () => {} : console.log;
  const err = silent ? () => {} : console.error;
  const check = (cond, name, detail = "") => {
    if (cond) {
      log(`  [PASS] ${name}${detail ? `: ${detail}` : ""}`);
      passed++;
    } else {
      err(`  [FAIL] ${name}${detail ? `: ${detail}` : ""}`);
      failed++;
    }
  };

  log("=== quest-text-wrap.mjs --selftest ===");

  const jaSample =
    "\u5bc6\u6797\u306e\u5965\u5730\u306b\u3066\u3001\u306a\u3093\u3068\uff12\u982d\u3082\u306e\u7d2b\u6bd2\u59eb\u30ea\u30aa\u30ec\u30a4\u30a2\u304c\u78ba\u8a8d\u3055\u308c\u305f\uff01\uff12\u982d\u304c\u5408\u6d41\u3059\u308c\u3070\u8fba\u308a\u4e00\u9762\u304c\u5287\u6bd2\u306e\u9727\u306b\u5305\u307e\u308c\u3001\u751f\u9084\u306f\u6975\u3081\u3066\u56f0\u96e3\u3068\u306a\u308b\u3002\u7279\u6b8a\u8a31\u53ef\u3092\u6301\u3064\u30cf\u30f3\u30bf\u30fc\u3088\u3001\uff12\u982d\u3059\u3079\u3066\u3092\u72e9\u731f\u305b\u3088\uff01";

  const cjkCases = [
    {
      name: "zhs-dreadqueen",
      lang: "zhs",
      text: "密林深处观测到了身披暗紫甲壳的异常雌火龙！其剧毒连常规解毒手段都难以压制，请持有特殊许可的猎人火速前往讨伐！",
    },
    {
      name: "zhs-redhelm-quotes",
      lang: "zhs",
      text: "废神社深处目击到了头顶赤红怒发、体型远超常理的二名青熊兽“红兜”！其挥臂掀起的真空裂风足以撕裂大地，请持有特殊许可的猎人务必小心迎击！",
      keepIntact: ["“红兜”"],
    },
    {
      name: "zhs-snowbaron-brackets",
      lang: "zhs",
      text: "在冰封群岛目击到了冠有【大雪主】之名的白兔兽个体。其掀起的暴风雪滑行与巨大雪球极具威胁，但在举起大雪球时似乎对高频音爆十分敏感。",
      keepIntact: ["【大雪主】"],
    },
    {
      name: "zhs-g3-emdash-pullback",
      lang: "zhs",
      text: "密林中出现了一头极具攻击性的紫毒姬高危个体！本次极限许可绝不允许任何失误——只要力尽一次便会立刻判定任务失败。请以万全的抗毒准备迎接这场一决生死的狩猎！",
      keepIntact: ["——"],
    },
    {
      name: "zhs-ellipsis-overflow-boundary",
      lang: "zhs",
      text: "一二三四五六七八九十一二三四五六……后面的文字继续排布，绝不可把省略号拆分到下一行开头。",
      keepIntact: ["……"],
    },
    {
      name: "zht-dreadking-dual",
      lang: "zht",
      text: "城塞高地同時觀測到了兩頭二名黑炎王雄火龍！雙王盤踞天際之時，延遲黑炎核爆與龍風壓將封鎖整片戰場，請持有特殊許可的獵人優先破翼逐一討伐！",
    },
    {
      name: "ja-dreadqueen-dual",
      lang: "ja",
      text: jaSample,
    },
  ];

  for (const tc of cjkCases) {
    const wrapped = wrapQuestDescription(tc.text, tc.lang);
    const lines = wrapped.split(/\r?\n/);
    const widths = lines.map((l) => displayWidth(l, tc.lang));
    const maxW = Math.max(...widths);
    const badLead = lines.filter((l) => hasLeadingForbiddenPunct(l));
    const badTrail = lines.filter((l) => hasTrailingForbiddenPunct(l));
    const joined = lines.join("");
    const idemp = wrapQuestDescription(wrapped, tc.lang);
    const idempLf = wrapQuestDescription(wrapped.replace(/\r\n/g, "\n"), tc.lang);
    const intactOk = (tc.keepIntact || []).every((tok) => lines.some((l) => l.includes(tok)));

    check(
      lines.length >= 2 &&
        wrapped.includes("\n") &&
        wrapped.includes("\r\n") &&
        maxW <= 17 &&
        badLead.length === 0 &&
        badTrail.length === 0 &&
        joined === tc.text &&
        idemp === wrapped &&
        idempLf === wrapped &&
        intactOk,
      tc.name,
      `lines=${lines.length} widths=[${widths.join(",")}] maxW=${maxW} leadBad=${badLead.length} trailBad=${badTrail.length} lossless=${joined === tc.text} idemp=${idemp === wrapped}`
    );
  }

  const enCases = [
    {
      name: "en-dreadqueen",
      lang: "en",
      text: "A Dreadqueen Rathian bearing noxious venom has been sighted in the Jungle. Only hunters with a Special Permit may take on this standalone hunt!",
    },
    {
      name: "en-stonefist",
      lang: "en",
      text: "A Stonefist Hermitaur wielding an impenetrable shield-like left claw has been sighted in the Infernal Springs. Even purple sharpness bounces off its left claw—aim for its legs, skull shell, or Sonic Bomb openings!",
    },
    {
      name: "en-fallback-in-zht-column",
      lang: "zht",
      text: "A Rustrazor Ceanataur wielding razor-sharp pincers has appeared in the Flooded Forest. Stay alert against its sweeping slashes and pressurized water beams!",
    },
  ];

  for (const tc of enCases) {
    const wrapped = wrapQuestDescription(tc.text, tc.lang);
    const lines = wrapped.split(/\r?\n/);
    const lens = lines.map((l) => l.length);
    const maxL = Math.max(...lens);
    const rejoined = lines.join(" ");
    const idemp = wrapQuestDescription(wrapped, tc.lang);
    check(
      lines.length >= 2 &&
        wrapped.includes("\n") &&
        maxL <= 38 &&
        rejoined === tc.text &&
        idemp === wrapped,
      tc.name,
      `lines=${lines.length} lens=[${lens.join(",")}] maxL=${maxL} lossless=${rejoined === tc.text} idemp=${idemp === wrapped}`
    );
  }

  // Short texts must NOT be wrapped
  const shortZhs = "狩猎1头紫毒姬雌火龙";
  const shortEn = "Hunt a Dreadqueen Rathian";
  check(
    wrapQuestDescription(shortZhs, "zhs") === shortZhs && !wrapQuestDescription(shortZhs, "zhs").includes("\n"),
    "short-zhs-no-wrap",
    JSON.stringify(shortZhs)
  );
  check(
    wrapQuestDescription(shortEn, "en") === shortEn && !wrapQuestDescription(shortEn, "en").includes("\n"),
    "short-en-no-wrap",
    JSON.stringify(shortEn)
  );

  // Explicit LF option check
  const lfOut = wrapQuestDescription(cjkCases[0].text, "zhs", { eol: "\n" });
  check(lfOut.includes("\n") && !lfOut.includes("\r"), "custom-eol-lf", `lines=${lfOut.split("\n").length}`);

  log(`\nSELFTEST RESULT: ${failed === 0 ? `PASS (${passed}/${passed})` : `FAIL (${failed} failed)`}`);
  return { ok: failed === 0, passed, failed };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain && process.argv.includes("--selftest")) {
  const res = runSelfTest();
  process.exit(res.ok ? 0 : 1);
}
