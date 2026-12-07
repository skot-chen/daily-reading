import test from "node:test";
import assert from "node:assert/strict";
import { parseVideoId, partFromTitle, fmtTime, parseTime, newPart, newCard, clampRange, deleteCard, mergeParts, partStats, validatePart, splitWord, jotRange, sortJots }
  from "../lib.js";

const T = (s) => new Date("2026-11-14T10:00:" + s + "Z");

test("parseVideoId", () => {
  assert.equal(parseVideoId("https://www.youtube.com/watch?v=hUVab77Hrao"), "hUVab77Hrao");
  assert.equal(parseVideoId("https://youtu.be/hUVab77Hrao?t=30"), "hUVab77Hrao");
  assert.equal(parseVideoId("https://m.youtube.com/watch?v=hUVab77Hrao&t=5s"), "hUVab77Hrao");
  assert.equal(parseVideoId("hUVab77Hrao"), "hUVab77Hrao");
  assert.equal(parseVideoId("https://example.com/watch?v=hUVab77Hrao"), null);
  assert.equal(parseVideoId("hello"), null);
});

test("partFromTitle", () => {
  assert.equal(partFromTitle("The Wizard of Oz | Deep Work Session | Part 14"), 14);
  assert.equal(partFromTitle("no number"), null);
});

test("fmtTime", () => {
  assert.equal(fmtTime(328.9), "05:28");
  assert.equal(fmtTime(-3), "00:00");
  assert.equal(fmtTime(3725), "1:02:05");
});

test("newCard covers 4 s before (or the chosen rewind) to 1 s after, never below 0", () => {
  const c = newCard(100.26, T("00"), "c1");
  assert.deepEqual([c.start, c.end, c.mark], [96.3, 101.3, "q"]);
  assert.equal(newCard(2, T("00"), "c2").start, 0);
  assert.equal(newCard(100, T("00"), "c3", 10).start, 90);
});

test("fmtTime with tenths, parseTime", () => {
  assert.equal(fmtTime(328.5, true), "05:28.5");
  assert.equal(fmtTime(328, true), "05:28");
  assert.equal(parseTime("5:28"), 328);
  assert.equal(parseTime("05:28.5"), 328.5);
  assert.equal(parseTime("1:02:05"), 3725);
  assert.equal(parseTime("328"), 328);
  assert.equal(parseTime("5：28"), 328);
  assert.equal(parseTime("5:75"), null);
  assert.equal(parseTime("abc"), null);
  assert.equal(parseTime(""), null);
});

test("clampRange keeps end after start", () => {
  assert.deepEqual(clampRange(-1, 3), { start: 0, end: 3 });
  assert.deepEqual(clampRange(10, 9), { start: 10, end: 10.5 });
});

test("merge: newer card edit wins, AI review survives a later learner edit", () => {
  const local = newPart("hUVab77Hrao", 14, "", T("00"));
  const remote = structuredClone(local);
  local.cards = [{ ...newCard(50, T("10"), "a"), zh: "我的新翻译", t: T("30").toISOString() }];
  remote.cards = [{ ...newCard(50, T("10"), "a"), zh: "旧", t: T("10").toISOString(),
    review: { ref: "参考", verdict: "ok", t: T("20").toISOString() } }];
  const m = mergeParts(local, remote);
  assert.equal(m.cards[0].zh, "我的新翻译");
  assert.equal(m.cards[0].review.ref, "参考");
});

test("merge: deletion wins over older edits, keeps cards from both sides, sorted", () => {
  const a = newPart("hUVab77Hrao", 14, "", T("00"));
  a.cards = [newCard(80, T("01"), "x"), newCard(20, T("01"), "y")];
  const b = structuredClone(a);
  deleteCard(b, "x", T("05"));
  b.cards.push(newCard(10, T("06"), "z"));
  const m = mergeParts(a, b);
  assert.deepEqual(m.cards.map((c) => c.id), ["z", "y"]);
  assert.ok(m.deleted.x);
  assert.equal(m.updated, b.updated);
});

test("merge: summary taken from the newer side", () => {
  const a = newPart("hUVab77Hrao", 14, "", T("00"));
  const b = { ...structuredClone(a), summary: { stuck: "连读", t: T("09").toISOString() } };
  assert.equal(mergeParts(a, b).summary.stuck, "连读");
  assert.equal(mergeParts(b, a).summary.stuck, "连读");
});

test("merge: an AI review/summary without t is kept, not dropped", () => {
  const a = newPart("hUVab77Hrao", 14, "", T("00"));
  a.cards = [{ ...newCard(5, T("01"), "a"), zh: "新", t: T("40").toISOString() }];
  const b = structuredClone(a);
  b.cards[0] = { ...b.cards[0], zh: "旧", t: T("10").toISOString(), review: { ref: "参考" } };
  b.summary = { stuck: "长句" };
  const m = mergeParts(a, b);
  assert.equal(m.cards[0].zh, "新");
  assert.equal(m.cards[0].review.ref, "参考");
  assert.equal(m.summary.stuck, "长句");
});

test("merge: times compare as dates, not text", () => {
  const a = newPart("hUVab77Hrao", 14, "", T("00"));
  a.cards = [{ ...newCard(5, T("01"), "a"), zh: "旧", t: "2026-11-14T10:00:30.000Z" }];
  const b = structuredClone(a);
  b.cards[0] = { ...b.cards[0], zh: "新", t: "2026-11-14T18:01:00+08:00" }; // = 10:01:00Z, newer
  assert.equal(mergeParts(a, b).cards[0].zh, "新");
});

test("merge: a card edited after its deletion comes back", () => {
  const a = newPart("hUVab77Hrao", 14, "", T("00"));
  a.cards = [newCard(5, T("01"), "x")];
  const b = structuredClone(a);
  deleteCard(b, "x", T("05"));
  a.cards[0].t = T("09").toISOString();
  assert.deepEqual(mergeParts(a, b).cards.map((c) => c.id), ["x"]);
});

test("partStats", () => {
  const p = newPart("hUVab77Hrao", 14, "", T("00"));
  p.cards = [newCard(1, T("00"), "a"), { ...newCard(9, T("00"), "b"), mark: "ok", again: true, review: { ref: "r" } }];
  assert.deepEqual(partStats(p), { cards: 2, q: 1, again: 1, jots: 0, reviewed: 1 });
});

test("merge: quick notes (memo) — the newer memo edit wins, even if the other side changed cards later", () => {
  const a = newPart("hUVab77Hrao", 14, "", T("00"));
  a.cards = [newCard(5, T("01"), "x")];
  const b = structuredClone(a);
  a.memo = "0:35 tornado"; a.memoT = T("20").toISOString(); a.updated = T("20").toISOString();
  b.cards[0] = { ...b.cards[0], again: true, t: T("30").toISOString() }; b.updated = T("30").toISOString();
  for (const m of [mergeParts(a, b), mergeParts(b, a)]) {
    assert.equal(m.memo, "0:35 tornado");
    assert.equal(m.memoT, a.memoT);
    assert.equal(m.cards[0].again, true);
  }
  const c = { ...structuredClone(a), memo: "", memoT: T("40").toISOString() }; // cleared later → stays cleared
  assert.equal(mergeParts(a, c).memo, "");
  assert.equal("memo" in mergeParts(b, structuredClone(b)), false);
});

test("validatePart", () => {
  const p = newPart("hUVab77Hrao", 14, "", T("00"));
  p.cards = [newCard(5, T("00"), "a")];
  assert.deepEqual(validatePart(p), []);
  p.cards[0].review = { ref: "r", verdict: "ok", t: "2026-11-14T09:30:00Z" };
  p.summary = { stuck: "x", patterns: [], t: T("05").toISOString() };
  assert.deepEqual(validatePart(p), []);
  p.cards.push({ ...p.cards[0], mark: "maybe", review: { verdict: "great" } });
  delete p.summary.t;
  const errs = validatePart(p);
  assert.ok(errs.some((e) => e.includes("duplicate")));
  assert.ok(errs.some((e) => e.includes("mark")));
  assert.ok(errs.some((e) => e.includes("verdict")));
  assert.ok(errs.some((e) => e.includes("review.ref")));
  assert.ok(errs.some((e) => e.includes("review.t")));
  assert.ok(errs.some((e) => e.includes("summary.t")));
  const q = newPart("hUVab77Hrao", 14, "", T("00"));
  q.cards = [{ ...newCard(5, T("00"), "a"), again: true }];
  q.memo = "words"; q.memoT = T("01").toISOString();
  assert.deepEqual(validatePart(q), []);
  q.cards[0].again = "yes"; delete q.memoT;
  assert.deepEqual(validatePart(q).length, 2);
  assert.deepEqual(validatePart({ version: 1, video: "bad", part: 0, cards: [], updated: T("00").toISOString() }).length, 2);
});

import { parseTranscript, textForRange } from "../lib.js";

test("parseTranscript: YouTube copy with the time on its own line", () => {
  const subs = parseTranscript("0:00\nwelcome back\n0:03\nso she blew upon a\nsilver whistle\n1:02:05\nthe end");
  assert.deepEqual(subs, [{ t: 0, text: "welcome back" }, { t: 3, text: "so she blew upon a silver whistle" }, { t: 3725, text: "the end" }]);
});

test("parseTranscript: time before the text, Obsidian links, bold, bullets", () => {
  const raw = "- 0:03 · So she blew\n[0:07](https://www.youtube.com/watch?v=hUVab77Hrao&t=7s) that hung around\n**0:10** her neck.\n(0:12) At once";
  assert.deepEqual(parseTranscript(raw).map((x) => [x.t, x.text]),
    [[3, "So she blew"], [7, "that hung around"], [10, "her neck."], [12, "At once"]]);
});

test("parseTranscript: WebVTT with tags and repeated auto lines", () => {
  const raw = "WEBVTT\nKind: captions\n\n00:00:03.000 --> 00:00:05.000\n<c>so she</c> blew\n\n00:00:05.000 --> 00:00:06.000\nso she blew\n\n00:00:06.500 --> 00:00:09.000\n[Music] a silver whistle";
  assert.deepEqual(parseTranscript(raw), [{ t: 3, text: "so she blew" }, { t: 6.5, text: "a silver whistle" }]);
});

test("parseTranscript: nothing timed → empty", () => {
  assert.deepEqual(parseTranscript("just some text\nwith no times"), []);
});

test("textForRange picks the lines that overlap the card", () => {
  const subs = [{ t: 0, text: "a" }, { t: 3, text: "b" }, { t: 6, text: "c" }, { t: 9, text: "d" }];
  assert.equal(textForRange(subs, 3.5, 8.5), "b c");
  assert.equal(textForRange(subs, 0, 2), "a");
  assert.equal(textForRange(subs, 9, 12), "d");
  assert.equal(textForRange([], 0, 5), "");
});

test("parseTranscript skips YouTube's spoken-time labels", () => {
  assert.deepEqual(parseTranscript("0:03\n3 seconds\nso she blew\n1:05\n1 minute, 5 seconds\na whistle\n1:09\n1分钟9秒钟\nthe end"),
    [{ t: 3, text: "so she blew" }, { t: 65, text: "a whistle" }, { t: 69, text: "the end" }]);
});

test("parseTranscript: YouTube auto captions (rolling, word times) → words in time order, no repeats", () => {
  const raw = `WEBVTT
Kind: captions
Language: en

00:00:00.240 --> 00:00:02.230 align:start position:0%
 
The<00:00:00.560><c> best</c><00:00:00.719><c> way</c>

00:00:02.230 --> 00:00:02.240 align:start position:0%
The best way

00:00:02.240 --> 00:00:05.349 align:start position:0%
The best way
skills<00:00:02.800><c> is</c><00:00:03.120><c> through</c>`;
  const subs = parseTranscript(raw);
  assert.deepEqual(subs.map((x) => x.text).join(" "), "The best way skills is through");
  assert.equal(textForRange(subs, 0.5, 2.9), "best way skills"); // "is" starts at 2.8: mostly outside
  assert.ok(!subs.some((x) => x.text.includes("align")));
});

test("textForRange leaves out a long line that only touches the edge of the card", () => {
  const subs = [{ t: 0, text: "a" }, { t: 3, text: "b" }, { t: 8, text: "c" }, { t: 14, text: "d" }];
  assert.equal(textForRange(subs, 3.5, 8.5), "b");
  assert.equal(textForRange(subs, 9, 10), "c"); // short card inside a long line
});

test("parseTranscript: Obsidian clip with the transcript in one paragraph, then other notes", () => {
  const raw = `---
title: Learn English with a Classic Book | Part 14
source: https://www.youtube.com/watch?v=hUVab77Hrao
---
## Transcript
[0:00](https://www.youtube.com/watch?v=hUVab77Hrao&t=0s) The best way [0:03](https://www.youtube.com/watch?v=hUVab77Hrao&t=3s) through reading. **0:08** The Wizard of Oz (0:14) is part 14
## My notes
- shaggy: 毛茸茸的`;
  assert.deepEqual(parseTranscript(raw).map((x) => [x.t, x.text]),
    [[0, "The best way"], [3, "through reading."], [8, "The Wizard of Oz"], [14, "is part 14"]]);
});

test("parseTranscript: a time inside a sentence without brackets is not split", () => {
  assert.deepEqual(parseTranscript("0:03 we met at 5:30 in the park"), [{ t: 3, text: "we met at 5:30 in the park" }]);
});

test("parseTranscript: Obsidian Web Clipper YouTube note (**0:00** · text, chapters, sound notes)", () => {
  const raw = `![](https://www.youtube.com/watch?v=Vp4KTObU4t8)

In Part 16 of L. Frank Baum's "The Wizard of Oz", we analyze the text.
https://buymeacoffee.com/englishwitheric

## Transcript

### Introduction

**0:00** · The best way to improve your language skills is through reading stories.

**0:53** · Now, the wicked \[clears throat\] witch had a great longing.

### The 'i' sound analysis

**1:04** · So let's talk about the letter I.

**14:01** · \[gasps and sighs\] Very cunning.`;
  assert.deepEqual(parseTranscript(raw).map((x) => [x.t, x.text]), [
    [0, "The best way to improve your language skills is through reading stories."],
    [53, "Now, the wicked witch had a great longing."],
    [64, "So let's talk about the letter I."],
    [841, "Very cunning."],
  ]);
});

test("parseTranscript drops YouTube's spoken-time label glued to the text (new transcript panel)", () => {
  const r = parseTranscript("## Transcript\n\n0:000秒钟You know that\n1:051分钟5秒钟will not, retorted\n9:009分钟Archaic.\n"
    + "1:02:031小时2分钟3秒钟Later on\n0:077 secondspart 17\n1:121 minute, 12 secondsIntroduce\n0:305 seconds later she left");
  assert.deepEqual(r.map((x) => x.text), ["You know that", "part 17", "5 seconds later she left", "will not, retorted", "Introduce", "Archaic.", "Later on"]);
});

test("parseTranscript reads every transcript shape the learner pastes", () => {
  const want = [{ t: 0, text: "You know that" }, { t: 65, text: "will not, retorted" }];
  // Obsidian clip, old style
  assert.deepEqual(parseTranscript("## Transcript\n\n**0:00** · You know that\n**1:05** · will not, retorted"), want);
  // Obsidian clip with the selector template (label glued on), Simplified and Traditional
  assert.deepEqual(parseTranscript("0:000秒钟You know that\n1:051分钟5秒钟will not, retorted"), want);
  assert.deepEqual(parseTranscript("0:000秒鐘You know that\n1:051分鐘5秒鐘will not, retorted"), want);
  // Copied straight from YouTube's transcript panel: time, label and text on their own lines
  assert.deepEqual(parseTranscript("0:00\n0秒钟\nYou know that\n1:05\n1分钟5秒钟\nwill not, retorted"), want);
  assert.deepEqual(parseTranscript("0:00\n0秒\nYou know that\n1:05\n1分鐘5秒\nwill not, retorted"), want);
  assert.deepEqual(parseTranscript("0:00\n0 seconds\nYou know that\n1:05\n1 minute, 5 seconds\nwill not, retorted"), want);
  // Text without any times cannot be matched to cards
  assert.deepEqual(parseTranscript("You know that\nwill not, retorted"), []);
});

test("随手记: splitWord separates the word from its meaning", () => {
  assert.deepEqual(splitWord("tornado 龙卷风"), { text: "tornado", mean: "龙卷风" });
  assert.deepEqual(splitWord("  tornado = 龙卷风 "), { text: "tornado", mean: "龙卷风" });
  assert.deepEqual(splitWord("hold on to： 抓紧"), { text: "hold on to", mean: "抓紧" });
  assert.deepEqual(splitWord("make up: invent"), { text: "make up", mean: "invent" });
  assert.deepEqual(splitWord("tornado"), { text: "tornado", mean: "" });
  assert.deepEqual(splitWord("龙卷风"), { text: "龙卷风", mean: "" });
});

test("随手记: jotRange plays the bit just before a word/sentence, or the whole paragraph", () => {
  assert.deepEqual(jotRange({ id: "a", kind: "w", text: "x", at: 65, t: "" }), { start: 61, end: 66 });
  assert.deepEqual(jotRange({ id: "a", kind: "s", text: "x", at: 3, t: "" }), { start: 0, end: 4 });
  assert.deepEqual(jotRange({ id: "a", kind: "p", text: "x", at: 250, end: 272, t: "" }), { start: 249, end: 273 });
  assert.equal(jotRange({ id: "a", kind: "w", text: "x", t: "" }), null);
});

test("随手记: jots merge per entry (newer edit wins, deletions win, AI note kept), sorted by video time", () => {
  const a = newPart("hUVab77Hrao", 14, "", T("00"));
  a.jots = [{ id: "j1", kind: "w", text: "tornado", at: 65, t: T("01").toISOString() },
    { id: "j2", kind: "s", text: "over the rainbow", at: 30, t: T("02").toISOString() }];
  const b = structuredClone(a);
  b.jots[0] = { ...b.jots[0], ai: { note: "龙卷风", t: T("03").toISOString() } };
  a.jots[0] = { ...a.jots[0], mean: "龙卷风", t: T("05").toISOString() };
  b.jots.push({ id: "j3", kind: "p", text: "para", t: T("04").toISOString() });
  b.deleted = { j2: T("06").toISOString() };
  for (const m of [mergeParts(a, b), mergeParts(b, a)]) {
    assert.deepEqual(m.jots.map((j) => j.id), ["j1", "j3"]);
    assert.equal(m.jots[0].mean, "龙卷风");
    assert.equal(m.jots[0].ai.note, "龙卷风");
  }
  assert.deepEqual(sortJots([{ id: "x", kind: "w", text: "", t: T("01").toISOString() }, { id: "y", kind: "w", text: "", at: 5, t: T("09").toISOString() }]).map((j) => j.id), ["y", "x"]);
  assert.deepEqual(validatePart(mergeParts(a, b)), []);
  const bad = { ...structuredClone(a), jots: [{ id: "j1", kind: "x", text: 3, at: -1, t: "no" }] };
  assert.equal(validatePart(bad).length, 4);
});
