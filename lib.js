// @ts-check
// Pure helpers shared by the page (app.js), the tests and scripts/validate.mjs. No DOM, no network.

/**
 * @typedef {{ ref?: string, verdict?: "ok"|"close"|"wrong", note?: string, point?: string, t?: string }} Review
 * @typedef {{ id: string, start: number, end: number, en: string, zh: string, mark: "ok"|"q", again?: boolean, t: string, review?: Review }} Card
 * @typedef {{ stuck?: string, patterns?: string[], next?: string, t?: string }} Summary
 * @typedef {{ note?: string, t?: string }} JotAI
 * @typedef {{ id: string, kind: "w"|"s"|"p", text: string, mean?: string, at?: number, end?: number, card?: string, t: string, ai?: JotAI }} Jot
 * @typedef {{ version: 1, video: string, part: number|null, title: string, created: string, updated: string,
 *   cards: Card[], deleted?: Record<string,string>, summary?: Summary, memo?: string, memoT?: string, jots?: Jot[] }} Part
 */

/** @param {string} s @returns {string|null} 11-char YouTube video id */
export function parseVideoId(s) {
  s = String(s || "").trim();
  if (/^[\w-]{11}$/.test(s)) return s;
  let u;
  try { u = new URL(s); } catch { return null; }
  const host = u.hostname.replace(/^(www|m|music)\./, "");
  let id = null;
  if (host === "youtu.be") id = u.pathname.slice(1).split("/")[0];
  else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    id = u.searchParams.get("v");
    const m = u.pathname.match(/^\/(embed|shorts|live)\/([\w-]{11})/);
    if (!id && m) id = m[2];
  }
  return id && /^[\w-]{11}$/.test(id) ? id : null;
}

/** "Part 14" in a title → 14 @param {string} title */
export function partFromTitle(title) {
  const m = String(title || "").match(/\bpart\s*(\d{1,3})\b/i);
  return m ? Number(m[1]) : null;
}

/** 328.4 → "05:28" (h:mm:ss above an hour); with tenths → "05:28.4" @param {number} sec @param {boolean} [tenths] */
export function fmtTime(sec, tenths) {
  const t = Math.max(0, Number(sec) || 0);
  const whole = Math.floor(t);
  const h = Math.floor(whole / 3600), m = Math.floor((whole % 3600) / 60), s = whole % 60;
  const mm = String(m).padStart(2, "0"), ss = String(s).padStart(2, "0");
  const d = Math.round((t - whole) * 10) % 10;
  return (h ? h + ":" + mm + ":" + ss : mm + ":" + ss) + (tenths && d ? "." + d : "");
}

/** What the learner types → seconds: "5:28", "05:28.5", "1:02:05", "328", "328.5". Bad input → null. @param {string} s */
export function parseTime(s) {
  const m = String(s || "").trim().replace(/：/g, ":").match(/^(?:(\d+):)?(?:(\d+):)?(\d+(?:\.\d+)?)$/);
  if (!m) return null;
  const parts = [m[1], m[2], m[3]].filter((x) => x != null).map(Number);
  const [sec, min = 0, hr = 0] = parts.reverse();
  if (parts.length > 1 && sec >= 60) return null;
  if (parts.length > 2 && min >= 60) return null;
  return Math.round((hr * 3600 + min * 60 + sec) * 10) / 10;
}

/**
 * Turn a pasted transcript into timed lines. Accepts YouTube's "Show transcript" copy (time on its own line or before
 * the text), Obsidian clipper notes ("[0:03](…&t=3s) text", "**0:03** text", "- 0:03 · text") and WebVTT/SRT cues.
 * @param {string} raw @returns {{t: number, text: string}[]} sorted by time, empty if nothing looked timed
 */
/**
 * Copying YouTube's new transcript panel (or clipping it with a selector) glues the screen-reader label to the text:
 * "0:00" + "0秒钟" + "You know…", "1:05" + "1 minute, 5 seconds" + "will not…". Drop the label, but only when it says
 * the same time as the timestamp, so real text such as "5 seconds later" stays.
 * @param {string} s text after the timestamp  @param {number} t the timestamp in seconds
 */
function dropSpokenTime(s, t) {
  const m = s.match(/^\s*((?:\d+\s*(?:hours?|minutes?|seconds?|小時|小时|分鐘|分钟|秒鐘|秒钟|秒)[,，\s]*)+)/i);
  if (!m) return s;
  let secs = 0;
  for (const [, n, unit] of m[1].matchAll(/(\d+)\s*(hours?|minutes?|seconds?|小時|小时|分鐘|分钟|秒鐘|秒钟|秒)/gi)) {
    secs += Number(n) * (/^(h|小)/i.test(unit) ? 3600 : /^(m|分)/i.test(unit) ? 60 : 1);
  }
  return secs === Math.floor(t) ? s.slice(m[0].length) : s;
}
export function parseTranscript(raw) {
  if (/-->/.test(String(raw || ""))) return parseCues(String(raw));
  const TS = /^\s*(?:[-*+]\s+)?(?:\*\*|\[|\()?\s*((?:\d{1,2}:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?)\s*(?:\*\*|\]|\))?(?:\([^)]*\))?\s*(?:-->\s*[\d:.,]+)?\s*[-–:·|]?\s*(.*)$/;
  /** @type {{t: number, text: string}[]} */
  const out = [];
  let cur = null;
  // Clipped notes sometimes keep the whole transcript in one paragraph: "[0:00] text [0:03](…) text **0:07** text".
  // Start a new line at every bracketed / bold / linked time that follows other text.
  const text = String(raw || "").replace(/\r/g, "")
    .replace(/([^\n])[ \t]+(?=(?:\[|\(|\*\*)(?:\d{1,2}:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?(?:\]|\)|\*\*))/g, "$1\n");
  for (let line of text.split("\n")) {
    line = line.trim();
    // A heading or a divider ends the transcript part of a note (so later notes are not glued to the last line).
    if (/^(#{1,6}\s|---+$|___+$)/.test(line)) { cur = null; continue; }
    if (!line || /^WEBVTT/i.test(line) || /^\d+$/.test(line) || /^(Kind|Language|NOTE)\b/.test(line)) continue;
    // YouTube adds spoken-time labels for screen readers: "3 seconds", "1 minute, 5 seconds", "1分钟5秒钟".
    if (/^(\d+\s*(hours?|minutes?|seconds?)[,\s]*)+$/i.test(line) || /^(\d+\s*(小時|小时|分鐘|分钟|秒鐘|秒钟|秒)[,，\s]*)+$/.test(line)) continue;
    const m = line.match(TS);
    const t = m ? parseTime(m[1].replace(",", ".")) : null;
    if (m && t != null) {
      cur = { t, text: cleanCaption(dropSpokenTime(m[2], t)) };
      out.push(cur);
    } else if (cur) {
      cur.text = (cur.text + " " + cleanCaption(line)).trim();
    }
  }
  const lines = out.filter((x) => x.text).sort((a, b) => a.t - b.t);
  // Auto-generated captions repeat the previous line; keep each text once.
  return lines.filter((x, i) => i === 0 || x.text !== lines[i - 1].text);
}
/**
 * WebVTT / SRT cues. YouTube's auto captions roll (each cue repeats the previous line and adds a new one with a time
 * tag before every word): then only the new words are kept, each with its own time, so ranges cut precisely.
 * @param {string} raw
 */
function parseCues(raw) {
  const WORD_TAG = /<(\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}|\d{1,2}:\d{2}[.,]\d{1,3})>/;
  const rolling = WORD_TAG.test(raw);
  /** @type {{t: number, text: string}[]} */
  const out = [];
  // Cues are separated by an empty line; YouTube puts a line holding one space inside cues, so split on truly empty lines.
  for (const block of raw.replace(/\r/g, "").split(/\n\n+/)) {
    const lines = block.split("\n");
    const i = lines.findIndex((l) => l.includes("-->"));
    if (i < 0) continue;
    const [a, b] = lines[i].split("-->");
    const start = parseTime(a.trim().replace(",", "."));
    const end = parseTime((b || "").trim().split(/\s+/)[0].replace(",", "."));
    if (start == null) continue;
    const text = lines.slice(i + 1);
    if (!rolling) { const s = cleanCaption(text.join(" ")); if (s) out.push({ t: start, text: s }); continue; }
    // Rolling: 10 ms "hold" cues only repeat text; in a real cue the new words are on the last line.
    if (end != null && exactSeconds(b) - exactSeconds(a) < 0.05) continue;
    const last = text.filter((l) => l.trim()).pop();
    if (last) {
      const line = last;
      const pieces = line.split(WORD_TAG); // [text, time, text, time, text…]
      let t = start;
      for (let k = 0; k < pieces.length; k++) {
        if (k % 2 === 1) { const w = parseTime(pieces[k].replace(",", ".")); if (w != null) t = w; continue; }
        const word = cleanCaption(pieces[k]);
        if (word) out.push({ t, text: word });
      }
    }
  }
  out.sort((a, b) => a.t - b.t);
  // Whole-line cues: drop a line that just repeats the previous one. Word cues: only exact duplicates.
  return out.filter((x, k) => k === 0 || x.text !== out[k - 1].text || (rolling && x.t !== out[k - 1].t));
}
/** "00:00:05.349 align:…" → 5.349 (no rounding: the 10 ms hold cues must be recognised). @param {string} s */
function exactSeconds(s) {
  return String(s || "").trim().split(/\s+/)[0].replace(",", ".").split(":").map(Number).reduce((acc, x) => acc * 60 + x, 0);
}
/** @param {string} s */
function cleanCaption(s) {
  return String(s || "").replace(/<[^>]+>/g, "")
    .replace(/\\?\[[a-z][^\]\n]{0,40}?\\?\]/gi, "") // sound notes: [Music], \[clears throat\], [gasps and sighs]
    .replace(/\\([[\]*_`#])/g, "$1")                 // Markdown escapes left by clippers
    .replace(/\s+/g, " ").replace(/\s+([,.!?;:])/g, "$1").trim();
}

/**
 * The subtitle text spoken between start and end (a line counts when its time span overlaps the range).
 * @param {{t: number, text: string}[]} subs @param {number} start @param {number} end
 */
export function textForRange(subs, start, end) {
  const picked = [];
  for (let i = 0; i < subs.length; i++) {
    // A line ends where the next begins, but never more than 30 s later (gaps in pasted notes).
    const s = subs[i].t, e = Math.min(i + 1 < subs.length ? subs[i + 1].t : s + 5, s + 30);
    // Counts when at least half of the line is inside the card, or it fills at least half of the card
    // (a long line around a short card). A line that only touches the edge is left out.
    const inside = Math.min(e, end) - Math.max(s, start);
    if (inside > 0 && inside >= Math.min((e - s) / 2, (end - start) / 2)) picked.push(subs[i].text);
  }
  return picked.join(" ").replace(/\s+/g, " ").trim();
}

/** @param {string} video @param {number|null} part @param {string} title @param {Date} now @returns {Part} */
export function newPart(video, part, title, now) {
  const iso = now.toISOString();
  return { version: 1, video, part, title: title || "", created: iso.slice(0, 10), updated: iso, cards: [] };
}

/** A card for "I didn't get what was just said": from `back` seconds before (default 4) to 1 s after.
 * @param {number} at current video time @param {Date} now @param {string} id @param {number} [back] @returns {Card} */
export function newCard(at, now, id, back) {
  const t = Math.max(0, Number(at) || 0);
  const b = Number(back) > 0 ? Number(back) : 4;
  return { id, start: round1(Math.max(0, t - b)), end: round1(t + 1), en: "", zh: "", mark: "q", t: now.toISOString() };
}

/** Keep start >= 0 and end at least 0.5 s after start. @param {number} start @param {number} end */
export function clampRange(start, end) {
  const s = round1(Math.max(0, Number(start) || 0));
  const e = round1(Math.max(s + 0.5, Number(end) || 0));
  return { start: s, end: e };
}

/** @param {number} n */
function round1(n) { return Math.round(n * 10) / 10; }

/** @param {Card[]} cards */
export function sortCards(cards) { return cards.slice().sort((a, b) => a.start - b.start || a.id.localeCompare(b.id)); }

/** 随手记 entries in video order (no time → last), then by when they were written. @param {Jot[]} jots */
export function sortJots(jots) {
  const at = (/** @type {Jot} */ j) => typeof j.at === "number" ? j.at : Infinity;
  return jots.slice().sort((a, b) => at(a) - at(b) || ms(a.t) - ms(b.t) || a.id.localeCompare(b.id));
}

/** A word note "tornado 龙卷风" / "tornado = 龙卷风" / "tornado: 龙卷风" → { text: "tornado", mean: "龙卷风" }.
 * @param {string} raw @returns {{ text: string, mean: string }} */
export function splitWord(raw) {
  const s = String(raw || "").trim().replace(/\s+/g, " ");
  let m = s.match(/^(.+?)\s*(?:=|：|:|—|–| - )\s*(.+)$/);
  if (!m) m = s.match(/^([^㐀-鿿]*[A-Za-z][^㐀-鿿]*?)\s+([㐀-鿿].*)$/);
  return m ? { text: m[1].trim(), mean: m[2].trim() } : { text: s, mean: "" };
}

/** Which part of the video a 随手记 entry is about: words/sentences end at `at` (written right after hearing them),
 * paragraphs run from `at` (started typing) to `end` (saved). @param {Jot} j @returns {{ start: number, end: number }|null} */
export function jotRange(j) {
  if (typeof j.at !== "number") return null;
  if (j.kind === "p" && typeof j.end === "number" && j.end > j.at) return clampRange(j.at - 1, j.end + 1);
  return clampRange(j.at - (j.kind === "w" ? 4 : 7), j.at + 1);
}

/** Remove a card and remember the deletion so sync doesn't bring it back. @param {Part} p @param {string} id @param {Date} now */
export function deleteCard(p, id, now) {
  p.cards = p.cards.filter((c) => c.id !== id);
  p.deleted = Object.assign({}, p.deleted, { [id]: now.toISOString() });
  p.updated = now.toISOString();
}

/** Parse an ISO time; missing/bad → -Infinity. @param {string|undefined} s */
function ms(s) { const n = Date.parse(s || ""); return Number.isNaN(n) ? -Infinity : n; }
/** @param {string|undefined} a @param {string|undefined} b  true if a is newer than b */
function newer(a, b) { return ms(a) > ms(b); }
/** Pick the AI's review/summary: one that exists beats a missing one, then the newer `t`.
 * @template {{t?: string}} T @param {T|undefined} x @param {T|undefined} y @returns {T|undefined} */
function pickAI(x, y) { if (!x) return y; if (!y) return x; return newer(y.t, x.t) ? y : x; }

/**
 * Merge two copies of the same Part (this browser vs the repo). Per card the newer edit (`t`) wins; deletions win
 * over older edits; the AI's `review` and `summary` are merged on their own timestamps, so a learner's later edit
 * never drops an AI review written meanwhile.
 * @param {Part} a @param {Part} b @returns {Part}
 */
export function mergeParts(a, b) {
  const base = newer(b.updated, a.updated) ? b : a;
  /** @type {Record<string,string>} */
  const deleted = Object.assign({}, a.deleted);
  for (const [id, t] of Object.entries(b.deleted || {})) if (newer(t, deleted[id])) deleted[id] = t;
  /** @type {Map<string, Card>} */
  const byId = new Map();
  for (const c of [...a.cards, ...b.cards]) {
    const prev = byId.get(c.id);
    if (!prev) { byId.set(c.id, c); continue; }
    const win = newer(c.t, prev.t) ? c : prev, lose = win === c ? prev : c;
    const review = pickAI(win.review, lose.review);
    byId.set(c.id, review ? { ...win, review } : { ...win });
  }
  const cards = sortCards([...byId.values()].filter((c) => !(deleted[c.id] && !newer(c.t, deleted[c.id]))));
  const summary = pickAI(a.summary, b.summary);
  /** @type {Map<string, Jot>} */
  const jotById = new Map();
  for (const j of [...(a.jots || []), ...(b.jots || [])]) {
    const prev = jotById.get(j.id);
    if (!prev) { jotById.set(j.id, j); continue; }
    const win = newer(j.t, prev.t) ? j : prev, lose = win === j ? prev : j;
    const ai = pickAI(win.ai, lose.ai);
    jotById.set(j.id, ai ? { ...win, ai } : { ...win });
  }
  const jots = sortJots([...jotById.values()].filter((j) => !(deleted[j.id] && !newer(j.t, deleted[j.id]))));
  /** @type {Part} */
  const out = { ...base, cards, updated: newer(b.updated, a.updated) ? b.updated : a.updated };
  if (Object.keys(deleted).length) out.deleted = deleted; else delete out.deleted;
  if (summary) out.summary = summary; else delete out.summary;
  if (jots.length) out.jots = jots; else delete out.jots;
  const memo = newer(b.memoT, a.memoT) ? b : a; // the quick-notes box: the newer edit wins on its own time
  if (memo.memoT) { out.memo = memo.memo || ""; out.memoT = memo.memoT; } else { delete out.memo; delete out.memoT; }
  return out;
}

/** @param {unknown} s */
function isIso(s) { return typeof s === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(s) && !Number.isNaN(Date.parse(s)); }

/** Counts for the shelf. @param {Part} p */
export function partStats(p) {
  return { cards: p.cards.length, q: p.cards.filter((c) => c.mark === "q").length, again: p.cards.filter((c) => c.again).length, jots: (p.jots || []).length,
    reviewed: p.cards.filter((c) => c.review && c.review.ref).length };
}

/** File name in the notes repo. @param {Part} p */
export function partPath(p) { return "parts/" + p.video + ".json"; }

/**
 * Check a Part file (used by scripts/validate.mjs so an AI can check before pushing).
 * @param {any} p @returns {string[]} problems (empty = ok)
 */
export function validatePart(p) {
  const errs = [];
  if (!p || typeof p !== "object") return ["not an object"];
  if (p.version !== 1) errs.push("version must be 1");
  if (!/^[\w-]{11}$/.test(p.video || "")) errs.push("video must be an 11-char YouTube id");
  if (p.part !== null && !(Number.isInteger(p.part) && p.part > 0)) errs.push("part must be a positive integer or null");
  if (!Array.isArray(p.cards)) return errs.concat("cards must be an array");
  const ids = new Set();
  p.cards.forEach((/** @type {any} */ c, /** @type {number} */ i) => {
    const w = "cards[" + i + "]";
    if (!c || typeof c.id !== "string" || !c.id) { errs.push(w + ".id missing"); return; }
    if (ids.has(c.id)) errs.push(w + ".id duplicate " + c.id);
    ids.add(c.id);
    if (!(typeof c.start === "number" && typeof c.end === "number" && c.end > c.start && c.start >= 0)) errs.push(w + " start/end invalid");
    if (typeof c.en !== "string" || typeof c.zh !== "string") errs.push(w + " en/zh must be strings");
    if (c.mark !== "ok" && c.mark !== "q") errs.push(w + ".mark must be ok or q");
    if (c.again != null && typeof c.again !== "boolean") errs.push(w + ".again must be true or false");
    if (!isIso(c.t)) errs.push(w + ".t must be an ISO time like 2026-11-14T09:30:00Z");
    if (c.review != null) {
      if (typeof c.review !== "object") errs.push(w + ".review must be an object");
      else {
        if (typeof c.review.ref !== "string" || !c.review.ref) errs.push(w + ".review.ref missing");
        if (!isIso(c.review.t)) errs.push(w + ".review.t must be an ISO time like 2026-11-14T09:30:00Z");
        if (c.review.verdict && !["ok", "close", "wrong"].includes(c.review.verdict)) errs.push(w + ".review.verdict must be ok, close or wrong");
      }
    }
  });
  if (p.summary != null) {
    if (typeof p.summary !== "object") errs.push("summary must be an object");
    else {
      if (p.summary.patterns && !Array.isArray(p.summary.patterns)) errs.push("summary.patterns must be an array");
      if (!isIso(p.summary.t)) errs.push("summary.t must be an ISO time like 2026-11-14T09:30:00Z");
    }
  }
  if (p.jots != null) {
    if (!Array.isArray(p.jots)) errs.push("jots must be an array");
    else p.jots.forEach((/** @type {any} */ j, /** @type {number} */ i) => {
      const w = "jots[" + i + "]";
      if (!j || typeof j.id !== "string" || !j.id) { errs.push(w + ".id missing"); return; }
      if (ids.has(j.id)) errs.push(w + ".id duplicate " + j.id);
      ids.add(j.id);
      if (!["w", "s", "p"].includes(j.kind)) errs.push(w + ".kind must be w, s or p");
      if (typeof j.text !== "string") errs.push(w + ".text must be a string");
      if (j.at != null && !(typeof j.at === "number" && j.at >= 0)) errs.push(w + ".at must be seconds >= 0");
      if (j.end != null && typeof j.end !== "number") errs.push(w + ".end must be seconds");
      if (!isIso(j.t)) errs.push(w + ".t must be an ISO time like 2026-11-14T09:30:00Z");
      if (j.ai != null && (typeof j.ai !== "object" || !isIso(j.ai.t))) errs.push(w + ".ai.t must be an ISO time like 2026-11-14T09:30:00Z");
    });
  }
  if (p.memo != null && typeof p.memo !== "string") errs.push("memo must be a string");
  if (p.memo != null && !isIso(p.memoT)) errs.push("memoT must be an ISO time like 2026-11-14T09:30:00Z");
  if (!isIso(p.updated)) errs.push("updated must be an ISO time like 2026-11-14T09:30:00Z");
  return errs;
}
