// Daily Reading — page logic. Pure logic lives in lib.js (tested); this file is DOM, player and sync.
import { parseVideoId, partFromTitle, fmtTime, parseTime, parseTranscript, textForRange, newPart, newCard, clampRange, sortCards, deleteCard, mergeParts,
  partStats, partPath, validatePart, splitWord, jotRange, sortJots } from "./lib.js";

const NOTES_REPO = "skot-chen/daily-reading-notes";

// ---------- storage (this browser) ----------
let storageBroken = false;
const store = {
  get(k, d) {
    let raw = null;
    try { raw = localStorage.getItem("dr." + k); } catch { return d; }
    if (raw == null) return d;
    try { return JSON.parse(raw); } catch {
      // Never overwrite unreadable data: keep a copy aside so nothing is lost.
      try { localStorage.setItem("dr." + k + ".broken-" + Date.now(), raw); } catch { /* full */ }
      storageBroken = true;
      return d;
    }
  },
  /** @returns {boolean} false if the browser refused to save (full / private mode) */
  set(k, v) { try { localStorage.setItem("dr." + k, JSON.stringify(v)); return true; } catch { return false; } },
};
/** @type {Record<string, any>} video id → Part */
let parts = store.get("parts", {});
/** @type {Record<string, string>} video id → `updated` value last pushed/pulled */
let synced = store.get("synced", {});
let shas = store.get("shas", {});
/** @type {Record<string, string>} video id → when the learner deleted the whole Part (removed from the repo on next sync) */
let deletedParts = store.get("deletedParts", {});
let warnedFull = false;
function persist() {
  const ok = store.set("parts", parts) && store.set("synced", synced) && store.set("shas", shas);
  if (!ok && !warnedFull) { warnedFull = true; toast("⚠️ 这个浏览器存不下了，刚才的修改可能会丢。Storage is full — connect sync or free space."); }
  if (ok) warnedFull = false;
}
/** Save a Part. If the page still holds an older copy (a sync replaced it meanwhile), merge instead of overwriting. */
function savePart(p) {
  p.updated = new Date().toISOString();
  const cur = parts[p.video];
  parts[p.video] = cur && cur !== p ? mergeParts(cur, p) : p;
  persist(); scheduleSync();
}function uid() { return "c_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

// ---------- tiny DOM helper ----------
function el(tag, attrs, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (k === "class") n.className = v;
    else n.setAttribute(k, v === true ? "" : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) n.append(c);
  return n;
}
const $app = document.getElementById("app");
function toast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.h); toast.h = setTimeout(() => { t.hidden = true; }, 3200);
}

// ---------- YouTube player (a fresh one per page view) ----------
let player = null, playerReady = false, currentVideo = null, rangeEnd = null, rangeTimer = null;
const ytReady = new Promise((resolve) => {
  window.onYouTubeIframeAPIReady = resolve;
  const s = document.createElement("script");
  s.src = "https://www.youtube.com/iframe_api";
  s.onerror = () => toast("YouTube 播放器加载失败，检查网络。Couldn't load the YouTube player.");
  document.head.append(s);
});
/** Create a fresh player inside `host` (moving an iframe in the page reloads it and breaks the API link). */
let playerGen = 0, playerWatch = null, ctlTimer = null;
/** Clean video: YouTube's own buttons/progress bar are off (they linger over the picture); our bar below the video replaces them. */
function cleanVideo() { return store.get("cleanVideo", true) !== false; }
async function showVideo(video, host, attempt = 1) {
  dropPlayer();
  const gen = ++playerGen;
  host.querySelectorAll(".player-box, .player-retry, .vctl").forEach((n) => n.remove());
  const box = el("div", { class: "player-box" }, el("div", {}));
  const clean = cleanVideo();
  host.append(box);
  if (clean) {
    // A clear layer over the picture: clicks play/pause here, and YouTube never sees the mouse, so it shows no overlay.
    box.append(el("div", { class: "player-cover", title: "点击播放/暂停 Click to play/pause", onclick: () => togglePlay() }));
    host.append(videoControls(gen));
  }
  await ytReady;
  if (!box.isConnected || gen !== playerGen) return; // the learner already left this page
  currentVideo = video;
  // Sometimes YouTube never answers (slow network, a stale page). Rebuild once by itself, then offer a button.
  clearTimeout(playerWatch);
  playerWatch = setTimeout(() => {
    if (playerReady || gen !== playerGen || !box.isConnected) return;
    if (attempt < 2) { showVideo(video, host, attempt + 1); return; }
    host.append(el("p", { class: "player-retry" }, "视频没有加载出来。Video didn't load. ",
      el("button", { class: "btn sm", onclick: () => showVideo(video, host, 1) }, "↻ 重新加载视频 Reload video")));
  }, 8000);
  player = new YT.Player(box.firstChild, {
    videoId: video, playerVars: { playsinline: 1, rel: 0, cc_load_policy: 0, origin: location.origin,
      controls: clean ? 0 : 1, disablekb: clean ? 1 : 0, iv_load_policy: 3, fs: clean ? 0 : 1 },
    events: {
      onReady: () => {
        if (gen !== playerGen) return;
        playerReady = true; clearTimeout(playerWatch);
        host.querySelectorAll(".player-retry").forEach((n) => n.remove());
        learnTitle();
      },
      onStateChange: (e) => {
        if (e.data === YT.PlayerState.PLAYING || e.data === YT.PlayerState.CUED) learnTitle();
        // Listen without subtitles: YouTube turns captions back on after a pause, so switch them off on every play.
        if (e.data === YT.PlayerState.PLAYING) {
          try { player.unloadModule("captions"); player.unloadModule("cc"); } catch { /* not available */ }
        }
      },
    },
  });
}
/** Our own control bar under the video (clean mode): play/pause, ±5 s, progress, speed. */
function videoControls(gen) {
  const playBtn = el("button", { class: "btn sm", "aria-label": "播放/暂停 Play/Pause", onclick: () => togglePlay() }, "▶");
  const time = el("span", { class: "vctl-time" }, "00:00 / 00:00");
  const seek = el("input", { type: "range", min: "0", max: "1000", value: "0", step: "1", "aria-label": "进度 Progress" });
  let seeking = false;
  seek.addEventListener("input", () => { seeking = true; if (playerReady) time.textContent = fmtTime(seek.value / 1000 * player.getDuration()) + " / " + fmtTime(player.getDuration()); });
  seek.addEventListener("change", () => { if (playerReady) { stopRange(); player.seekTo(seek.value / 1000 * player.getDuration(), true); } seeking = false; });
  const rate = el("select", { "aria-label": "速度 Speed", onchange: (e) => { if (playerReady) player.setPlaybackRate(Number(e.target.value)); } },
    [0.75, 1, 1.25].map((r) => el("option", { value: r, selected: r === 1 }, r + "×")));
  const bar = el("div", { class: "vctl" }, playBtn,
    el("button", { class: "btn sm", "aria-label": "后退 5 秒 Back 5 s", onclick: () => nudge(-5) }, "↺ 5s"),
    el("button", { class: "btn sm", "aria-label": "前进 5 秒 Forward 5 s", onclick: () => nudge(5) }, "5s ↻"),
    seek, time, rate);
  clearInterval(ctlTimer);
  ctlTimer = setInterval(() => {
    if (gen !== playerGen || !bar.isConnected) { clearInterval(ctlTimer); return; }
    if (!playerReady) return;
    const d = player.getDuration() || 0, t = player.getCurrentTime() || 0;
    playBtn.textContent = player.getPlayerState() === YT.PlayerState.PLAYING ? "⏸" : "▶";
    if (!seeking) { seek.value = String(d ? Math.round(t / d * 1000) : 0); time.textContent = fmtTime(t) + " / " + fmtTime(d); }
    if (document.activeElement !== rate) rate.value = String(player.getPlaybackRate());
  }, 250);
  return bar;
}
function togglePlay() {
  if (!playerReady) return;
  if (player.getPlayerState() === YT.PlayerState.PLAYING) { player.pauseVideo(); stopRange(); } else player.playVideo();
}
function nudge(sec) { if (!playerReady) return; stopRange(); player.seekTo(Math.max(0, player.getCurrentTime() + sec), true); }
// After a click on the video, the keyboard belongs to YouTube's frame (and its overlay lingers). Take focus back so
// M / Space / ← → keep working and the picture stays clean.
window.addEventListener("blur", () => setTimeout(() => {
  const a = document.activeElement;
  if (cleanVideo() && a && a.tagName === "IFRAME" && a.closest(".player-box")) { a.blur(); window.focus(); }
}, 0));
function dropPlayer() {
  stopRange(); clearTimeout(playerWatch); clearInterval(ctlTimer); playerGen++;
  if (player) { try { player.destroy(); } catch { /* already gone */ } }
  player = null; playerReady = false; currentVideo = null;
}
/** Fill in title / Part number from the video once YouTube knows it. */
function learnTitle() {
  const p = parts[currentVideo];
  const d = player && player.getVideoData && player.getVideoData();
  if (!p || !d || !d.title || d.video_id !== p.video) return;
  let changed = false;
  if (!p.title) { p.title = d.title; changed = true; }
  if (p.part == null && partFromTitle(d.title)) { p.part = partFromTitle(d.title); changed = true; }
  if (changed) { savePart(p); if (route().view === "part") renderPartHead(p); }
}
function stopRange() { rangeEnd = null; clearInterval(rangeTimer); }
function playRange(video, start, end, rate) {
  if (!playerReady) return toast("播放器还在加载… Player is loading…");
  if (currentVideo !== video) { player.loadVideoById({ videoId: video, startSeconds: start }); currentVideo = video; }
  else player.seekTo(start, true);
  player.setPlaybackRate(rate || 1);
  player.playVideo();
  stopRange();
  rangeEnd = end;
  rangeTimer = setInterval(() => {
    if (rangeEnd != null && player.getCurrentTime() >= rangeEnd) {
      player.pauseVideo(); player.setPlaybackRate(1); stopRange();
    }
  }, 100);
}

// ---------- routing: #/  #/v/<id>  #/review ----------
function route() {
  const h = location.hash.replace(/^#\/?/, "");
  if (h.startsWith("v/")) return { view: "part", video: h.slice(2) };
  if (h.startsWith("review")) return { view: "review", video: h.split("/")[1] || "" };
  return { view: "shelf" };
}
window.addEventListener("hashchange", render);
function render() {
  dropPlayer();
  rec = null; clearInterval(recTimer); recBtn = null; clearInterval(followTimer);
  const r = route();
  document.body.classList.toggle("wide", r.view === "part");
  document.querySelectorAll("[data-nav]").forEach((a) => a.setAttribute("aria-current", a.dataset.nav === r.view ? "page" : "false"));
  $app.replaceChildren();
  if (r.view === "part" && parts[r.video]) renderPart(parts[r.video]);
  else if (r.view === "review") renderReview(r.video);
  else renderShelf();
  window.scrollTo(0, 0);
}

// ---------- shelf ----------
function sortedParts() {
  return Object.values(parts).sort((a, b) => (b.part ?? -1) - (a.part ?? -1) || (b.created > a.created ? 1 : -1));
}
function renderShelf() {
  const link = el("input", { type: "url", placeholder: "https://www.youtube.com/watch?v=…", "aria-label": "YouTube link 视频链接", required: true });
  const num = el("input", { type: "number", min: "1", max: "999", placeholder: "14", "aria-label": "Part number 第几集", class: "num" });
  const err = el("p", { class: "err", role: "alert" });
  link.addEventListener("input", () => { err.textContent = ""; });
  const form = el("form", { class: "start", onsubmit: (e) => {
    e.preventDefault();
    const id = parseVideoId(link.value);
    if (!id) { err.textContent = "这不是 YouTube 链接。Paste a YouTube video link."; link.focus(); return; }
    if (!parts[id]) {
      const n = parseInt(num.value, 10);
      parts[id] = newPart(id, n > 0 ? n : null, "", new Date());
      savePart(parts[id]);
    }
    location.hash = "#/v/" + id;
  } },
  el("label", { class: "lbl" }, "新的一集 New part"),
  el("div", { class: "row" }, link, num, el("button", { class: "btn primary", type: "submit" }, "开始 Start")),
  el("p", { class: "hint" }, "粘贴视频链接；第几集会从标题里自动识别，也可以自己填。"), err);

  const list = sortedParts();
  $app.append(
    el("section", { class: "page" }, form),
    el("section", { class: "page shelf" },
      el("h2", {}, "书架 Shelf"),
      list.length ? el("ul", { class: "parts" }, list.map((p) => {
        const s = partStats(p);
        return el("li", {}, el("a", { href: "#/v/" + p.video },
          el("span", { class: "pn" }, p.part ? "Part " + p.part : "Part ?"),
          el("span", { class: "pt" }, shortTitle(p.title) || p.video),
          el("span", { class: "ps" }, s.cards + " 句 sentences · ", el("b", { class: "red" }, s.q + " ❓"), s.again ? " · " + s.again + " 🔁" : "", s.jots ? " · " + s.jots + " 📝" : "", " · " + s.reviewed + " 已批改 reviewed · " + p.created)),
          el("button", { class: "delbtn", "aria-label": "从书架删除这一集 Remove this part from the shelf", title: "从书架删除这一集 Remove part",
            onclick: () => removePart(p) }, "✕"));
      })) : el("p", { class: "hint" }, gh.token ? "还没有内容。Nothing here yet — start a new part above." :
        "还没有内容。这个浏览器里的练习只存在本机；到页面底部连接 GitHub 就能同步到其他设备。")),
    renderSyncPanel());
}
function shortTitle(t) { const m = String(t || "").split("|").map((x) => x.trim()); return m.length > 2 ? m[1] : t; }

// ---------- part page ----------
let headEl = null, listEl = null, recBtn = null;
/** While a sentence is being recorded: { video, id }. Start pressed → End not yet pressed. */
let rec = null, recTimer = null;
function renderPart(p) {
  rec = null; clearInterval(recTimer);
  headEl = el("div", { class: "part-head" });
  renderPartHead(p);
  const host = el("div", { class: "player-host" });
  recBtn = el("button", { class: "btn mark", onclick: () => toggleRec(p) });
  drawRecBtn();
  const back = el("select", { "aria-label": "开始时往前倒几秒 Start a little earlier",
    onchange: (e) => store.set("back", Number(e.target.value)) },
    [0, 1, 2, 3, 4, 5, 8, 10].map((s) => el("option", { value: s, selected: s === markBack() }, s ? "开始时往前倒 " + s + " 秒" : "开始时不往前倒")));
  const theater = el("button", { class: "btn sm theater-btn", "aria-pressed": store.get("theater", false) ? "true" : "false",
    onclick: () => { const on = !store.get("theater", false); store.set("theater", on); section.classList.toggle("theater", on); theater.setAttribute("aria-pressed", on ? "true" : "false"); layoutNotebook(); requestAnimationFrame(() => { autosizeAll(section); layoutNotebook(); }); } },
    "⤢ 大视频 Big video");
  // The notebook: one panel with two tabs, beside the video (never longer than the screen on wide screens).
  openId = null; nowId = null;
  cardTabEl = el("button", { class: "nb-tab", role: "tab", type: "button", onclick: () => setNbTab("cards") });
  const jotTab = el("button", { class: "nb-tab", role: "tab", type: "button", onclick: () => setNbTab("jots") });
  cardBar = el("div", { class: "nb-tools" });
  const fold = collapseBtn("notes"); fold.classList.add("when-float");
  const notes = el("div", { class: "notes notebook" },
    el("div", { class: "float-bar nb-bar", title: "浮动时按住这里拖动 Drag to move when floating" },
      el("div", { class: "nb-tabs", role: "tablist", "aria-label": "笔记本 Notebook" }, cardTabEl, jotTab),
      el("span", { class: "nb-grip", "aria-hidden": "true" }, "✥ 拖动 Drag"),
      el("button", { class: "btn sm when-dock", type: "button", title: "变成可以拖动的小窗口 Make the notebook a floating window",
        onclick: () => setFloat(true) }, "🗗 浮动 Float"),
      el("button", { class: "btn sm when-float", type: "button", title: "放到视频旁边的空位 Put it beside the video", onclick: () => arrangeFloats() }, "▤ 排整齐"),
      fold,
      el("button", { class: "btn sm when-float", type: "button", onclick: () => setFloat(false) }, "放回 Dock")),
    el("div", { class: "nb-pane cards-pane", role: "tabpanel" }, cardBar,
      el("div", { class: "nb-scroll" }, listEl = el("div", { class: "cards" }), renderSummary(p))),
    el("div", { class: "nb-pane jots-pane", role: "tabpanel" }, ...jotPanel(p, (n) => { jotTab.textContent = "📝 随手记 " + n; })));
  if (isCollapsed("notes")) notes.classList.add("collapsed");
  // Page links stay on the page (they are not part of the notes, so they never float with them).
  const links = el("div", { class: "page-links" },
    el("p", { class: "back" }, el("a", { href: "#/" }, "← 书架 Shelf"), " · ", el("a", { href: "#/review/" + p.video }, "复习这一集 Review ❓ 🔁")),
    el("p", { class: "back" }, el("button", { class: "btn sm danger", onclick: () => clearCards(p) }, "清空这一集的卡片 Clear all cards")));
  const setFloat = (on) => {
    store.set("float", on);
    section.classList.toggle("floating", on);
    layoutNotebook();
    if (on) { if (store.get("floatBox", null)) placeFloat(notes, "floatBox"); else arrangeFloats(); }
    requestAnimationFrame(() => autosizeAll(notes));
  };
  makeDraggable(notes, "floatBox");
  // Docked: the corner handle (CSS resize) sets an inline height → remember it as the notebook height.
  let nbT = null;
  new ResizeObserver(() => {
    if (isFloating(notes) || !notes.style.height) return;
    clearTimeout(nbT); nbT = setTimeout(() => {
      if (isFloating(notes) || !notes.style.height) return;
      store.set("nbH", Math.round(notes.getBoundingClientRect().height));
      notes.style.height = ""; notes.style.width = "";
      layoutNotebook();
    }, 300);
  }).observe(notes);
  const subsBtn = el("button", { class: "btn sm subs-btn", title: "导入这一集的字幕，卡片的英文就能自动填 Import this part's subtitles",
    onclick: async () => { await importSubs(p.video); drawSubsBtn(); } });
  const drawSubsBtn = () => { const n = getSubs(p.video).length; subsBtn.textContent = n ? "📄 字幕 " + n + " 句 Subtitles" : "📄 导入字幕 Import subtitles"; subsBtn.setAttribute("aria-pressed", String(!!n)); };
  drawSubsBtn();
  const cleanBtn = el("button", { class: "btn sm", "aria-pressed": String(cleanVideo()),
    title: "隐藏 YouTube 自带的按钮和进度条，用视频下面的控制条 Hide YouTube's own controls",
    onclick: () => { store.set("cleanVideo", !cleanVideo()); cleanBtn.setAttribute("aria-pressed", String(cleanVideo())); showVideo(p.video, host); } },
    "🎬 简洁视频 Clean video");
  // Big video: put the video anywhere (drag its bar), any size (drag its corner), or use the quick buttons.
  const PRESET = [[0, "⇤ 靠左"], [0.5, "居中"], [1, "靠右 ⇥"]];
  const alignBox = el("div", { class: "align-group", role: "group", "aria-label": "视频位置 Video position" },
    el("span", {}, "视频位置"),
    PRESET.map(([x, label]) => el("button", { class: "btn sm", "data-x": x, onclick: () => setVideoBox({ x }) }, label)),
    el("button", { class: "btn sm", title: "恢复默认大小和位置 Reset size and position", onclick: () => setVideoBox({ x: 0.5, w: null }) }, "↺ 默认"));
  const setVideoBox = (patch, quiet) => {
    const box = Object.assign(videoBox(), patch);
    store.set("vBox", box);
    applyVideoBox(section, box);
    alignBox.querySelectorAll("[data-x]").forEach((btn) => btn.setAttribute("aria-pressed", String(Number(btn.dataset.x) === box.x)));
    layoutNotebook();
    if (!quiet) setTimeout(() => arrangeFloats(), 0);
  };
  const videoBar = el("div", { class: "video-bar", title: "按住拖动视频 Drag to move the video" },
    el("span", {}, "✥ 按住这里拖动视频"), el("small", {}, "右下角 ◢ 拖动改大小 · Drag to move, corner to resize"));
  const sizeGrip = el("div", { class: "video-grip", title: "拖动改视频大小 Drag to resize", "aria-hidden": "true" });
  host.append(sizeGrip);
  const split = el("div", { class: "splitter", role: "separator", "aria-orientation": "vertical", tabindex: "0",
    title: "左右拖动，调整视频和笔记的宽度 Drag to resize", "aria-label": "调整视频和笔记的宽度 Resize video and notes" });
  const section = el("section", { class: "page part" + (store.get("theater", false) ? " theater" : "") + (store.get("float", false) ? " floating" : "") }, headEl,
    el("div", { class: "stage" }, videoBar, host,
      el("div", { class: "mark-row" }, recBtn),
      el("ol", { class: "steps" },
        el("li", {}, "听到难的句子，点 ", el("b", {}, "开始 Start"), "（视频继续播放）"),
        el("li", {}, "这句话说完，点 ", el("b", {}, "结束 End"), "（视频暂停）"),
        el("li", {}, "中间这一段就存成一张卡片。键盘：M")),
      el("div", { class: "row tools" }, back, theater, cleanBtn, subsBtn, alignBox)),
    split, notes, links);
  section.style.setProperty("--vcol", videoShare() + "%");
  makeSplitter(split, section);
  makeVideoMovable(section, videoBar, sizeGrip, setVideoBox);
  $app.append(section);
  setVideoBox({}, true);
  if (store.get("float", false)) placeFloat(notes, "floatBox");
  setNbTab(store.get("nbTab", "cards"));
  showVideo(p.video, host);
  renderCards(p);
  layoutNotebook(); requestAnimationFrame(() => layoutNotebook());
  startFollow();
}
/** Show one tab of the notebook: "cards" or "jots" (remembered). */
function setNbTab(t) {
  t = t === "jots" ? "jots" : "cards";
  store.set("nbTab", t);
  const nb = document.querySelector(".page.part .notes");
  if (!nb) return;
  nb.dataset.tab = t;
  nb.querySelectorAll(".nb-tab").forEach((b, i) => b.setAttribute("aria-selected", String((i === 0) === (t === "cards"))));
  requestAnimationFrame(() => autosizeAll(nb));
}
/** Big video: put the docked notebook into the bigger free side beside the video (≥ 340 px), as tall as the screen;
 * no room → right under the video, as wide as the video. Small video and phones use CSS only. */
function layoutNotebook() {
  const section = document.querySelector(".page.part");
  if (!section) return;
  section.classList.remove("nb-side", "nb-below");
  section.style.minHeight = "";
  if (section.classList.contains("floating") || innerWidth < 1100) return;
  const stage = section.querySelector(".stage").getBoundingClientRect(), sec = section.getBoundingClientRect();
  // Docked height: the size the learner dragged it to (corner handle), else it ends at the bottom of the screen.
  const dockH = (topOnScreen) => {
    const max = innerHeight - 24, saved = store.get("nbH", null);
    return Math.round(Math.min(max, Math.max(saved ? 300 : 360, saved || innerHeight - topOnScreen - 16)));
  };
  const stageTop = stage.top + scrollY; // where the video starts with the page scrolled to the top
  section.style.setProperty("--nb-dh", dockH(stageTop) + "px");
  if (!section.classList.contains("theater")) return;
  const cs = getComputedStyle(section), padL = parseFloat(cs.paddingLeft), padR = parseFloat(cs.paddingRight), gap = 18;
  const leftFree = stage.left - sec.left - padL - gap, rightFree = sec.right - padR - stage.right - gap;
  const top = stage.top - sec.top;
  if (Math.max(leftFree, rightFree) >= 340) {
    const right = rightFree >= leftFree, w = Math.min(right ? rightFree : leftFree, 760);
    const h = dockH(stageTop);
    section.classList.add("nb-side");
    section.style.setProperty("--nb-left", Math.round(right ? sec.width - padR - w : padL) + "px");
    section.style.setProperty("--nb-top", Math.round(top) + "px");
    section.style.setProperty("--nb-w", Math.round(w) + "px");
    section.style.setProperty("--nb-h", h + "px");
    section.style.minHeight = Math.round(top + h + parseFloat(cs.paddingBottom) + 70) + "px";
  } else {
    section.classList.add("nb-below");
    section.style.setProperty("--nb-dh", dockH(12) + "px"); // under the video: you scroll down to it, so it may use the whole screen
    section.style.setProperty("--nb-left", Math.round(stage.left - sec.left - padL) + "px");
    section.style.setProperty("--nb-w", Math.round(stage.width) + "px");
  }
}
// ---------- floating notes panel (wide screens): drag by its bar, resize from the corner, position remembered ----------
/** Put the panel where it was last time (or at the right edge), kept inside the window.
 * key: "floatBox" (my notes) or "memoBox" (随手记). */
function placeFloat(panel, key) {
  const f = store.get(key, null) || (key === "memoBox" ? { x: innerWidth - 500, y: innerHeight - 400, w: 460, h: 380 }
    : { x: innerWidth - 500, y: 90, w: 460, h: innerHeight - 120 });
  const w = Math.min(Math.max(320, f.w), innerWidth - 16), h = Math.min(Math.max(220, f.h), innerHeight - 16);
  const x = Math.min(Math.max(8, f.x), innerWidth - w - 8), y = Math.min(Math.max(8, f.y), innerHeight - 60);
  Object.entries({ "--fx": x, "--fy": y, "--fw": w, "--fh": h }).forEach(([k, v]) => panel.style.setProperty(k, Math.round(v) + "px"));
}
function saveFloat(panel, key) {
  const r = panel.getBoundingClientRect();
  if (!r.width) return;
  const old = store.get(key, null);
  // a collapsed panel is only its bar: keep the open height for later
  store.set(key, { x: r.left, y: r.top, w: r.width, h: panel.classList.contains("collapsed") && old ? old.h : r.height });
}
/** Floating = shown as a window right now (wide screens only; CSS decides). */
function isFloating(panel) { return panel.isConnected && getComputedStyle(panel).position === "fixed"; }
function floatingPanels() { return [...document.querySelectorAll(".page.part .notes, .page.part .memo")].filter(isFloating); }
let zTop = 6;
const SNAP = 14;
/** Snap a dragged window to the window edges and to the other floating window's edges. */
function snapTo(panel, x, y, w, h) {
  const xs = [8, innerWidth - w - 8], ys = [8, innerHeight - h - 8];
  for (const o of floatingPanels()) {
    if (o === panel) continue;
    const r = o.getBoundingClientRect();
    xs.push(r.left, r.right - w, r.right + 10, r.left - w - 10);
    ys.push(r.top, r.bottom - h, r.bottom + 10, r.top - h - 10);
  }
  const near = (v, list) => { let best = v, d = SNAP; for (const c of list) if (Math.abs(c - v) < d) { d = Math.abs(c - v); best = c; } return best; };
  return { x: near(x, xs), y: near(y, ys) };
}
function makeDraggable(panel, key) {
  const bar = panel.querySelector(".float-bar");
  let start = null;
  panel.addEventListener("pointerdown", () => { if (isFloating(panel)) panel.style.zIndex = String(++zTop); });
  bar.addEventListener("pointerdown", (e) => {
    if (e.target.closest("button") || !isFloating(panel)) return;
    const r = panel.getBoundingClientRect();
    start = { px: e.clientX, py: e.clientY, x: r.left, y: r.top };
    bar.setPointerCapture(e.pointerId); panel.classList.add("dragging"); e.preventDefault();
  });
  bar.addEventListener("pointermove", (e) => {
    if (!start) return;
    const r = panel.getBoundingClientRect();
    let x = Math.min(Math.max(0, start.x + e.clientX - start.px), innerWidth - r.width);
    let y = Math.min(Math.max(0, start.y + e.clientY - start.py), innerHeight - 48);
    ({ x, y } = snapTo(panel, x, y, r.width, r.height));
    panel.style.setProperty("--fx", Math.round(x) + "px"); panel.style.setProperty("--fy", Math.round(y) + "px");
  });
  const end = () => { if (!start) return; start = null; panel.classList.remove("dragging"); saveFloat(panel, key); };
  bar.addEventListener("pointerup", end); bar.addEventListener("pointercancel", end);
  // Resizing with the corner handle (CSS resize) → remember the size.
  let t = null;
  new ResizeObserver(() => {
    if (!isFloating(panel) || start || panel.classList.contains("collapsed")) return;
    clearTimeout(t); t = setTimeout(() => {
      autosizeAll(panel);
      const r = panel.getBoundingClientRect();
      panel.style.setProperty("--fw", Math.round(r.width) + "px"); panel.style.setProperty("--fh", Math.round(r.height) + "px");
      saveFloat(panel, key);
    }, 300);
  }).observe(panel);
}
/** — / ＋ on a window's bar: fold it to just its bar (remembered per window). */
function isCollapsed(name) { return !!(store.get("collapsed", {}) || {})[name]; }
function collapseBtn(name) {
  const b = el("button", { class: "btn sm fold-btn", onclick: () => {
    const on = !isCollapsed(name);
    store.set("collapsed", Object.assign({}, store.get("collapsed", {}), { [name]: on }));
    const panel = b.closest(".notes, .memo");
    panel.classList.toggle("collapsed", on); draw();
    if (isFloating(panel)) { const k = name === "notes" ? "floatBox" : "memoBox"; if (on) saveFloat(panel, k); placeFloat(panel, k); }
    requestAnimationFrame(() => autosizeAll(panel));
  } });
  const draw = () => { const on = isCollapsed(name); b.textContent = on ? "＋" : "—"; b.title = on ? "展开 Open" : "收起 Fold"; b.setAttribute("aria-label", b.title); };
  draw();
  return b;
}
/** Big-video box: x = 0 (left) … 1 (right) of the free space, w = width in px (null = fit the window height). */
function videoBox() {
  const b = store.get("vBox", null);
  if (b && typeof b.x === "number") return { x: Math.min(1, Math.max(0, b.x)), w: typeof b.w === "number" ? b.w : null };
  const old = store.get("vAlign", "center"); // earlier left/center/right setting
  return { x: old === "left" ? 0 : old === "right" ? 1 : 0.5, w: null };
}
function applyVideoBox(section, box) {
  section.style.setProperty("--vx", String(box.x));
  if (box.w) section.style.setProperty("--vw", Math.round(box.w) + "px"); else section.style.removeProperty("--vw");
}
/** Drag the bar above the video to move it left/right; drag the corner grip to change its size. */
function makeVideoMovable(section, bar, grip, setVideoBox) {
  const stage = () => section.querySelector(".stage");
  let drag = null;
  const begin = (e, mode) => {
    if (!section.classList.contains("theater") || e.button > 0) return;
    const st = stage().getBoundingClientRect(), area = section.getBoundingClientRect();
    const padL = parseFloat(getComputedStyle(section).paddingLeft), padR = parseFloat(getComputedStyle(section).paddingRight);
    drag = { mode, px: e.clientX, py: e.clientY, left: st.left - area.left - padL, width: st.width, inner: area.width - padL - padR };
    e.target.setPointerCapture(e.pointerId); section.classList.add("resizing"); e.preventDefault();
  };
  const move = (e) => {
    if (!drag) return;
    if (drag.mode === "move") {
      const free = drag.inner - drag.width;
      if (free <= 0) return;
      const x = Math.min(1, Math.max(0, (drag.left + e.clientX - drag.px) / free));
      setVideoBox({ x: Math.round(x * 1000) / 1000 }, true);
    } else {
      const dx = e.clientX - drag.px, dy = (e.clientY - drag.py) * 16 / 9;
      const w = Math.min(drag.inner, Math.max(420, drag.width + (Math.abs(dx) > Math.abs(dy) ? dx : dy)));
      setVideoBox({ w }, true);
    }
  };
  const end = () => {
    if (!drag) return;
    drag = null; section.classList.remove("resizing");
    setVideoBox({}); // remember + move floating notes into the free space
  };
  bar.addEventListener("pointerdown", (e) => begin(e, "move"));
  grip.addEventListener("pointerdown", (e) => begin(e, "size"));
  for (const n of [bar, grip]) { n.addEventListener("pointermove", move); n.addEventListener("pointerup", end); n.addEventListener("pointercancel", end); }
}
/** Share of the width for the video in the side-by-side layout, in % (35–80). */
function videoShare() { const v = Number(store.get("vShare", 62)); return v >= 35 && v <= 80 ? v : 62; }
/** ▤ 排整齐: stack the floating windows (my notes on top, 随手记 under it) in the bigger free space beside the video.
 * Folded windows only take their bar; the open ones share the rest (notes 60 %, 随手记 40 %). */
function arrangeFloats() {
  const host = document.querySelector(".page.part .player-host");
  const panels = floatingPanels().sort((a, b) => (a.classList.contains("notes") ? 0 : 1) - (b.classList.contains("notes") ? 0 : 1));
  if (!host || !panels.length) return;
  const v = (host.querySelector(".player-box") || host).getBoundingClientRect(), gap = 12;
  const rightSpace = innerWidth - v.right - 2 * gap, leftSpace = v.left - 2 * gap;
  const toRight = rightSpace >= leftSpace;
  let w = Math.min(640, toRight ? rightSpace : leftSpace), x = toRight ? innerWidth - gap - w : gap;
  if (w < 320) { w = 420; x = innerWidth - w - gap; } // no free side: right edge, over the video's edge
  let y = Math.min(Math.max(8, v.top), 120);
  const barH = Math.max(40, ...panels.filter((n) => n.classList.contains("collapsed")).map((n) => Math.ceil(n.getBoundingClientRect().height)));
  const folded = panels.filter((n) => n.classList.contains("collapsed")).length;
  const open = panels.length - folded;
  const room = innerHeight - y - gap - gap * (panels.length - 1) - barH * folded;
  for (const n of panels) {
    const isNotes = n.classList.contains("notes"), key = isNotes ? "floatBox" : "memoBox";
    const h = n.classList.contains("collapsed") ? barH : open === 2 ? Math.round(room * (isNotes ? 0.6 : 0.4)) : room;
    store.set(key, { x, y, w, h: Math.max(220, h) });
    placeFloat(n, key);
    y += (n.classList.contains("collapsed") ? barH : Math.max(220, h)) + gap;
  }
}
/** Drag the bar between video and notes to share the width; arrow keys work too. */
function makeSplitter(bar, section) {
  const set = (pct) => {
    pct = Math.round(Math.min(80, Math.max(35, pct)));
    section.style.setProperty("--vcol", pct + "%"); store.set("vShare", pct);
  };
  let on = false;
  bar.addEventListener("pointerdown", (e) => { on = true; bar.setPointerCapture(e.pointerId); section.classList.add("resizing"); e.preventDefault(); });
  bar.addEventListener("pointermove", (e) => {
    if (!on) return;
    const r = section.getBoundingClientRect();
    set(((e.clientX - r.left) / r.width) * 100);
  });
  const end = () => { if (!on) return; on = false; section.classList.remove("resizing"); if (listEl) autosizeAll(listEl); };
  bar.addEventListener("pointerup", end); bar.addEventListener("pointercancel", end);
  bar.addEventListener("keydown", (e) => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); set(videoShare() + (e.key === "ArrowLeft" ? -3 : 3)); if (listEl) autosizeAll(listEl); }
  });
  bar.addEventListener("dblclick", () => { set(62); if (listEl) autosizeAll(listEl); });
}
window.addEventListener("resize", () => {
  for (const n of floatingPanels()) placeFloat(n, n.classList.contains("notes") ? "floatBox" : "memoBox");
  layoutNotebook();
  if (listEl && listEl.isConnected) autosizeAll(listEl);
});
function drawRecBtn() {
  if (!recBtn) return;
  if (rec) {
    const c = parts[rec.video]?.cards.find((x) => x.id === rec.id);
    const now = playerReady ? player.getCurrentTime() : c ? c.start : 0;
    recBtn.classList.add("recording");
    recBtn.replaceChildren("■ 结束 End", el("small", {}, "正在记录 " + fmtTime(c ? c.start : 0) + " → " + fmtTime(now) + " · 这句说完就点"));
  } else {
    recBtn.classList.remove("recording");
    recBtn.replaceChildren("● 开始 Start", el("small", {}, "听到难的句子就点 · 键盘 M"));
  }
}
function renderPartHead(p) {
  if (!headEl) return;
  const num = el("input", { type: "number", min: "1", class: "num", value: p.part ?? "", "aria-label": "Part number 第几集",
    onchange: (e) => { const n = parseInt(e.target.value, 10); p.part = n > 0 ? n : null; savePart(p); } });
  headEl.replaceChildren(el("h2", {}, "Part ", num), el("p", { class: "title" }, p.title || "…"));
}
function toggleRec(p) { if (rec) endRec(); else startRec(p); }
/** Start: a new card begins now (minus the chosen lead-in); the video keeps playing. */
function startRec(p) {
  if (!playerReady) return toast("播放器还在加载… Player is loading…");
  const t = player.getCurrentTime();
  stopRange();
  p = parts[p.video];
  const c = newCard(t, new Date(), uid(), markBack());
  c.end = clampRange(c.start, t + 5).end; // until End is pressed
  const near = p.cards.find((x) => Math.abs(x.start - c.start) < 1);
  if (near) return toast("这里已经有一张卡片了。There's already a card here.");
  p.cards = sortCards(p.cards.concat(c));
  savePart(p);
  openId = c.id;
  if (cardFilter() !== "all") store.set("cardFilter", "all");
  setNbTab("cards");
  renderCards(parts[p.video]);
  rec = { video: p.video, id: c.id };
  if (player.getPlayerState() !== YT.PlayerState.PLAYING) player.playVideo();
  const n = listEl.querySelector('[data-id="' + c.id + '"]');
  if (n) n.classList.add("recording");
  revealCard(c.id, { flash: true });
  drawRecBtn();
  clearInterval(recTimer); recTimer = setInterval(drawRecBtn, 250);
}
/** End: the card ends now; the video pauses so you can write. */
function endRec() {
  const r = rec; rec = null; clearInterval(recTimer);
  drawRecBtn();
  if (!r || !playerReady) return;
  const t = player.getCurrentTime();
  player.pauseVideo();
  const P = parts[r.video], c = P && P.cards.find((x) => x.id === r.id);
  if (!c) return;
  Object.assign(c, clampRange(c.start, t)); c.t = new Date().toISOString();
  if (!c.en.trim()) { const text = textForRange(getSubs(r.video), c.start, c.end); if (text) c.en = text; } // subtitles imported → English fills itself
  savePart(P); renderCards(parts[r.video]);
  const n = listEl.querySelector('[data-id="' + c.id + '"]');
  if (n) revealCard(c.id, { center: true, flash: true });
  toast("存好了 " + fmtTime(c.start) + "–" + fmtTime(c.end) + "。Saved.");
}
function markBack() { const v = Number(store.get("back", 2)); return v >= 0 && v <= 60 ? v : 2; }
document.addEventListener("keydown", (e) => {
  const k = e.key.toLowerCase();
  if (e.ctrlKey || e.metaKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || "")) return;
  const onButton = document.activeElement?.tagName === "BUTTON" || document.activeElement?.getAttribute("role") === "separator";
  if (player && !onButton && (e.key === " " || e.key === "ArrowLeft" || e.key === "ArrowRight") && route().view !== "shelf") {
    e.preventDefault();
    if (e.key === " ") togglePlay(); else nudge(e.key === "ArrowLeft" ? -5 : 5);
    return;
  }
  if (k !== "m" && k !== "e") return;
  const r = route();
  if (r.view !== "part" || !parts[r.video]) return;
  e.preventDefault();
  if (k === "m") toggleRec(parts[r.video]); else if (rec) endRec();
});
/** Remove every card of a Part but keep the Part (video, number, AI summary). */
function clearCards(p) {
  const P = parts[p.video];
  const n = P ? P.cards.length : 0;
  if (!n) return toast("这一集还没有卡片。No cards to clear.");
  if (!confirm("清空这一集的 " + n + " 张卡片？视频和这一集会保留。删除的卡片找不回来。\n"
    + "Delete all " + n + " cards? The video and this part stay. This can't be undone.")) return;
  const now = new Date();
  if (rec && rec.video === p.video) { rec = null; clearInterval(recTimer); drawRecBtn(); }
  for (const c of P.cards.slice()) deleteCard(P, c.id, now);
  savePart(P); renderCards(parts[p.video]);
  toast("已清空 " + n + " 张卡片。Cleared.");
}
/** Delete a whole Part from the shelf (here and, with sync, in the notes repo). */
function removePart(p) {
  const n = parts[p.video] ? parts[p.video].cards.length : 0;
  if (!confirm("从书架删除「" + (p.part ? "Part " + p.part : shortTitle(p.title) || p.video) + "」和它的 " + n + " 张卡片？删除后找不回来。\n"
    + "Remove this part and its " + n + " cards from the shelf? This can't be undone.")) return;
  delete parts[p.video]; delete synced[p.video];
  deletedParts[p.video] = new Date().toISOString();
  store.set("deletedParts", deletedParts);
  persist(); scheduleSync();
  if (route().view === "shelf") render(); else location.hash = "#/";
  toast("已删除。Deleted.");
}
// ---------- 随手记 quick notes: words / sentences / paragraphs, each with the video time it is about ----------
const JOT_KINDS = { w: ["词", "单词 Word", "单词和意思，如 tornado 龙卷风 ⏎ 保存"], s: ["句", "句子 Sentence", "听到的句子 ⏎ 保存"],
  p: ["段", "段落 Paragraph", "一段话（Shift+⏎ 换行，⏎ 保存）"] };
let jotRedraw = null;
/** The 随手记 tab: [filters, scrolling list, new-note row]. onCount(n) updates the tab label. */
function jotPanel(p, onCount) {
  const P = () => parts[p.video] || p;
  // older version: one free text box → keep it as one paragraph note
  const P0 = P();
  if (P0.memo && P0.memo.trim()) {
    const iso = new Date().toISOString();
    P0.jots = sortJots((P0.jots || []).concat({ id: "j_" + uid().slice(2), kind: "p", text: P0.memo.trim(), t: P0.memoT || iso }));
    P0.memo = ""; P0.memoT = iso; savePart(P0);
  }
  let kind = ["w", "s", "p"].includes(store.get("jotKind", "s")) ? store.get("jotKind", "s") : "s";
  let filter = ["all", "w", "s", "p"].includes(store.get("jotFilter", "all")) ? store.get("jotFilter", "all") : "all";
  let startAt = null; // video time when typing of this note began
  const vt = () => playerReady ? Math.round(player.getCurrentTime() * 10) / 10 : null;
  const filters = el("div", { class: "jot-filters", role: "group", "aria-label": "只看哪一种 Show" });
  const list = el("div", { class: "jot-list" });
  const kindBtns = el("div", { class: "jot-kinds", role: "group", "aria-label": "这一条是什么 Kind of note" });
  const input = el("textarea", { class: "jot-input", rows: "1", "aria-label": "写一条随手记 New note",
    oninput: (e) => { if (!e.target.value.trim()) startAt = null; else if (startAt == null) startAt = vt(); autosize(e.target); },
    onkeydown: (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); add(); } } });
  const saveBtn = el("button", { class: "btn sm", type: "button", onclick: () => add() }, "⏎ 记下 Save");
  const drawKinds = () => {
    kindBtns.replaceChildren(...Object.entries(JOT_KINDS).map(([k, [short, long]]) =>
      el("button", { class: "jot-kind k-" + k, type: "button", title: long, "aria-pressed": String(k === kind),
        onclick: () => { kind = k; store.set("jotKind", k); drawKinds(); input.focus(); } }, short)));
    input.placeholder = JOT_KINDS[kind][2];
  };
  const add = () => {
    const raw = input.value.trim();
    if (!raw) return;
    const j = { id: "j_" + uid().slice(2), kind, text: raw, t: new Date().toISOString() };
    if (kind === "w") { const w = splitWord(raw); j.text = w.text; if (w.mean) j.mean = w.mean; }
    const at = startAt ?? vt();
    if (at != null) j.at = at;
    if (kind === "p") { const e = vt(); if (at != null && e != null && e > at + 1) j.end = e; }
    const T = P(); T.jots = sortJots((T.jots || []).concat(j)); savePart(T);
    input.value = ""; startAt = null; autosize(input);
    if (filter !== "all" && filter !== kind) { filter = "all"; store.set("jotFilter", "all"); }
    draw();
  };
  const change = (j, patch) => {
    const T = P(), x = (T.jots || []).find((y) => y.id === j.id);
    if (!x) return;
    if (patch) Object.assign(x, patch); else { T.jots = T.jots.filter((y) => y.id !== j.id); T.deleted = Object.assign({}, T.deleted, { [j.id]: new Date().toISOString() }); }
    if (patch) x.t = new Date().toISOString();
    savePart(T); draw();
  };
  const toCard = (j) => {
    const r = jotRange(j);
    if (!r) return toast("这一条没有时间，没法变成卡片。This note has no video time.");
    const T = P();
    const c = { ...newCard(0, new Date(), uid(), 0), ...r };
    if (/[A-Za-z]/.test(j.text)) c.en = j.text; else c.zh = j.text;
    T.cards = sortCards(T.cards.concat(c));
    openId = c.id;
    change(j, { card: c.id });
    renderCards(parts[p.video]);
    toast("变成卡片了 " + fmtTime(c.start) + "–" + fmtTime(c.end) + "，时间不准可以在卡片上改。Card added.");
  };
  const jotEl = (j) => {
    const r = jotRange(j);
    const play = r ? el("button", { class: "jot-play", type: "button", title: "重播这一段 Replay this part of the video",
      onclick: () => playRange(p.video, r.start, r.end, 1) }, "▶ " + fmtTime(j.at) + (j.kind === "p" && j.end ? "–" + fmtTime(j.end) : "")) : null;
    const edit = el("button", { class: "jot-icon", type: "button", title: "修改 Edit", "aria-label": "修改 Edit", onclick: () => {
      const v = prompt("修改这一条 Edit this note", j.kind === "w" && j.mean ? j.text + " " + j.mean : j.text);
      if (v == null || !v.trim()) return;
      if (j.kind === "w") { const w = splitWord(v); change(j, { text: w.text, mean: w.mean }); } else change(j, { text: v.trim() });
    } }, "✎");
    const del = el("button", { class: "jot-icon", type: "button", title: "删除 Delete", "aria-label": "删除这一条 Delete", onclick: () => {
      if (confirm("删除这一条随手记？Delete this note?\n\n" + j.text.slice(0, 80))) change(j, null);
    } }, "✕");
    const ai = j.ai && j.ai.note ? el("div", { class: "jot-ai" }, "AI：" + j.ai.note) : null;
    if (j.kind === "w") return el("span", { class: "jot jot-w" }, el("b", {}, j.text), j.mean ? el("span", { class: "jot-mean" }, j.mean) : null, play, edit, del, ai);
    const card = j.kind !== "s" ? null : j.card && P().cards.some((c) => c.id === j.card) ? el("span", { class: "jot-done" }, "✓ 已是卡片")
      : el("button", { class: "jot-link", type: "button", title: "变成一张句子卡片，可以填英文、说中文、让 AI 批改 Make it a sentence card", onclick: () => toCard(j) }, "→ 变成卡片 Card");
    return el("div", { class: "jot jot-" + j.kind }, el("p", { class: "jot-text" }, j.text),
      el("div", { class: "jot-tools" }, play, card, edit, del), ai);
  };
  const draw = () => {
    const all = P().jots || [];
    const n = { all: all.length, w: 0, s: 0, p: 0 };
    for (const j of all) n[j.kind]++;
    onCount(n.all);
    filters.replaceChildren(...[["all", "全部 All"], ["w", "单词"], ["s", "句子"], ["p", "段落"]].map(([k, label]) =>
      el("button", { class: "jot-filter k-" + k, type: "button", "aria-pressed": String(k === filter),
        onclick: () => { filter = k; store.set("jotFilter", k); draw(); } }, label + (n[k] ? " " + n[k] : ""))));
    const shown = all.filter((j) => filter === "all" || j.kind === filter);
    // words next to each other sit in one row of tags
    const nodes = [];
    for (const j of shown) {
      if (j.kind === "w") { let row = nodes[nodes.length - 1]; if (!row || !row.classList.contains("jot-words")) nodes.push(row = el("div", { class: "jot-words" })); row.append(jotEl(j)); }
      else nodes.push(jotEl(j));
    }
    list.replaceChildren(...(nodes.length ? nodes : [el("p", { class: "hint jot-empty" },
      all.length ? "这一类还没有。Nothing of this kind yet." : "边听边记：先选「词 / 句 / 段」，写完按 ⏎。每条会自动记下视频时间，点 ▶ 就能回去重听。")]));
  };
  jotRedraw = draw;
  drawKinds(); draw();
  return [filters, el("div", { class: "nb-scroll" }, list), el("div", { class: "jot-new" }, kindBtns, input, saveBtn)];
}
let cardBar = null, cardTabEl = null, openId = null, nowId = null, followTimer = null;
const CARD_FILTERS = [["all", "全部 All"], ["q", "❓ 不确定"], ["again", "🔁 再听"], ["nozh", "没写中文"]];
function cardFilter() { const f = store.get("cardFilter", "all"); return CARD_FILTERS.some(([k]) => k === f) ? f : "all"; }
function cardKept(c, f) { return f === "all" || (f === "q" && c.mark === "q") || (f === "again" && !!c.again) || (f === "nozh" && !c.zh.trim()); }
function followOn() { return store.get("follow", true) !== false; }
/** The bar above the cards: filters with counts + 跟着视频. Also the tab label. */
function drawCardBar() {
  const p = parts[route().video];
  if (!p || !cardBar) return;
  const f = cardFilter();
  if (cardTabEl) cardTabEl.textContent = "🃏 卡片 " + p.cards.length;
  cardBar.replaceChildren(
    el("div", { class: "jot-filters", role: "group", "aria-label": "只看哪些卡片 Show cards" },
      CARD_FILTERS.map(([k, label]) => el("button", { class: "jot-filter", type: "button", "aria-pressed": String(k === f),
        onclick: () => { store.set("cardFilter", k); renderCards(parts[route().video]); } }, label + " " + p.cards.filter((c) => cardKept(c, k)).length))),
    el("button", { class: "jot-filter follow-btn", type: "button", "aria-pressed": String(followOn()),
      title: "播放时，自动滚到视频正在播的那张卡片 While playing, scroll to the card being played",
      onclick: () => { store.set("follow", !followOn()); drawCardBar(); } }, "🎯 跟着视频 Follow"));
}
function renderCards(p) {
  drawCardBar();
  const f = cardFilter();
  const shown = p.cards.filter((c) => c.id === openId || cardKept(c, f));
  listEl.replaceChildren(...(shown.length ? shown.map((c) => cardNode(p, c)) :
    [el("p", { class: "hint empty" }, p.cards.length ? "这一类没有卡片。No cards of this kind."
      : "播放视频，不看字幕听。听不懂的地方点「● 开始 Start」，这里会出现一张句子卡片。")]));
}
function cardNode(p, c) { return c.id === openId ? cardEl(p, c) : cardRow(p, c); }
/** A folded card: one line. Click to open it (only one card is open at a time). */
function cardRow(p, c) {
  const zh = !!c.zh.trim();
  return el("button", { class: "card-row " + (c.mark === "q" ? "q" : "ok") + (c.id === nowId ? " now" : ""), type: "button", "data-id": c.id,
    title: "点一下展开这张卡片 Open this card", onclick: () => setOpen(c.id) },
    el("span", { class: "time" }, fmtTime(c.start)),
    el("span", { class: "row-en" + (c.en.trim() ? "" : " none") }, c.en.trim() || "（还没有英文 no English yet）"),
    el("span", { class: "row-flags" },
      el("span", { title: c.mark === "q" ? "不确定 Not sure" : "懂了 Got it" }, c.mark === "q" ? "❓" : "✅"),
      c.again ? el("span", { title: "再听 Listen again" }, "🔁") : null,
      el("span", { class: "f-zh" + (zh ? " yes" : ""), title: zh ? "已经写了中文 Chinese written" : "还没写中文 No Chinese yet" }, zh ? "中文✓" : "中文…"),
      c.review && c.review.ref ? el("span", { class: "f-ai", title: "AI 已批改 Reviewed by AI" }, "AI✓") : null));
}
/** Open one card (null = fold the open one). */
function setOpen(id) {
  const p = parts[route().video];
  if (!p || !listEl) return;
  const prev = openId; openId = id;
  if (cardFilter() !== "all") renderCards(p);
  else for (const x of new Set([prev, id])) {
    const n = x && listEl.querySelector('[data-id="' + x + '"]'), c = x && p.cards.find((y) => y.id === x);
    if (n && c) n.replaceWith(cardNode(p, c));
  }
  if (id) revealCard(id, { flash: false });
}
/** Scroll a card into view inside the notebook (wide screens) or the page (phones). */
function revealCard(id, o = {}) {
  const n = listEl && listEl.querySelector('[data-id="' + id + '"]');
  if (!n) return;
  if (o.flash) n.classList.add("new");
  const box = listEl.closest(".nb-scroll");
  const inner = box && /auto|scroll/.test(getComputedStyle(box).overflowY) && box.scrollHeight > box.clientHeight + 2;
  if (inner) {
    const r = n.getBoundingClientRect(), b = box.getBoundingClientRect();
    if (!o.center && r.top >= b.top && r.bottom <= b.bottom) return;
    box.scrollTo({ top: box.scrollTop + r.top - b.top - (o.center ? Math.max(0, (b.height - r.height) / 2) : 12), behavior: "smooth" });
  } else if (!o.innerOnly) n.scrollIntoView({ block: o.center ? "center" : "nearest", behavior: "smooth" });
}
/** 跟着视频: mark the card the video is playing; while playing, keep it in view inside the notebook. */
function startFollow() {
  clearInterval(followTimer);
  followTimer = setInterval(() => {
    if (!listEl || !listEl.isConnected) return clearInterval(followTimer);
    const p = parts[route().video];
    if (!playerReady || !p) return;
    const t = player.getCurrentTime();
    const c = p.cards.find((x) => t >= x.start - 0.2 && t <= x.end + 0.3);
    const id = c ? c.id : null;
    if (id === nowId) return;
    if (nowId) listEl.querySelector('[data-id="' + nowId + '"]')?.classList.remove("now");
    nowId = id;
    const n = id && listEl.querySelector('[data-id="' + id + '"]');
    if (!n) return;
    n.classList.add("now");
    const playing = player.getPlayerState() === YT.PlayerState.PLAYING;
    if (followOn() && playing && !rec && !/^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName || "")) revealCard(id, { innerOnly: true });
  }, 400);
}
/**
 * A small in-page dialog with several choices (confirm() only has two). Esc / backdrop = "cancel".
 * @param {{title: string, body: (string|null)[], buttons: {value: string, label: string, sub?: string, primary?: boolean}[]}} o
 * @returns {Promise<string>}
 */
// ---------- subtitles: pasted once per part, kept only in this browser (never uploaded) ----------
function getSubs(video) { const v = store.get("subs." + video, []); return Array.isArray(v) ? v : []; }
/** Ask for the transcript text, parse it, keep it. Resolves true when subtitles were saved. */
function importSubs(video) {
  return new Promise((resolve) => {
    const have = getSubs(video).length;
    const ta = el("textarea", { class: "subs-input", rows: "10", placeholder: "0:03\nso she blew upon a silver whistle\n0:07\nthat hung around her neck…",
      "aria-label": "字幕文字 Transcript text" });
    const msg = el("p", { class: "hint", role: "status" });
    const preview = () => {
      const subs = parseTranscript(ta.value);
      msg.textContent = !ta.value.trim() ? "" : subs.length ? "✓ 识别到 " + subs.length + " 句，最后一句在 " + fmtTime(subs[subs.length - 1].t) + "。Found " + subs.length + " lines."
        : "✗ 没找到时间（如 0:03）。只有文字、没有时间的字幕没法对上卡片：请从 YouTube 右边的转写稿复制，或用带时间的 Obsidian 剪藏。No timestamps found.";
    };
    ta.addEventListener("input", preview);
    const d = el("dialog", { class: "ask subs-dlg", "aria-labelledby": "subs-title" },
      el("h3", { id: "subs-title" }, "导入字幕 Import subtitles"),
      el("ol", { class: "steps" },
        el("li", {}, "在 YouTube 视频下面点「…更多」→「显示转写稿 Show transcript」"),
        el("li", {}, "在右边的转写稿里全选（从第一句拖到最后一句）并复制"),
        el("li", {}, "粘贴到下面。")),
      el("p", { class: "hint" }, "或者：把 Obsidian 剪藏的这一集笔记整篇复制过来（Cmd+A 全选 → 复制）。只会读里面带时间（如 0:03）的字幕，其他内容会被忽略。"),
      ta, msg,
      el("p", { class: "hint" }, "字幕只存在这个浏览器里，不会上传。卡片里填好的英文会照常同步。Kept on this device only."),
      el("div", { class: "ask-btns" },
        el("button", { class: "btn primary", onclick: () => {
          const subs = parseTranscript(ta.value);
          if (!subs.length) { preview(); if (!ta.value.trim()) msg.textContent = "先粘贴字幕。Paste the transcript first."; ta.focus(); return; }
          store.set("subs." + video, subs); d.close("ok");
          toast("导入了 " + subs.length + " 句字幕。现在点卡片上的「⤓ 字幕填入」。Imported.");
        } }, "导入 Import"),
        have ? el("button", { class: "btn danger", onclick: () => {
          if (!confirm("删掉这一集已导入的字幕？卡片里的英文不受影响。Remove the imported subtitles?")) return;
          try { localStorage.removeItem("dr.subs." + video); } catch { /* */ } d.close("cleared");
        } }, "删除字幕 Remove") : null,
        el("button", { class: "btn", onclick: () => d.close("cancel") }, "取消 Cancel")));
    d.addEventListener("close", () => { resolve(d.returnValue === "ok"); d.remove(); });
    document.body.append(d);
    d.showModal(); ta.focus();
  });
}
function ask(o) {
  return new Promise((resolve) => {
    const d = el("dialog", { class: "ask", "aria-labelledby": "ask-title" },
      el("h3", { id: "ask-title" }, o.title),
      o.body.filter(Boolean).map((line) => el("p", {}, line)),
      el("div", { class: "ask-btns" }, o.buttons.map((b) => el("button", {
        class: "btn" + (b.primary ? " primary" : ""), value: b.value,
        onclick: () => { d.close(b.value); } }, b.label, b.sub ? el("small", {}, b.sub) : null))));
    d.addEventListener("close", () => { resolve(d.returnValue || "cancel"); d.remove(); });
    d.addEventListener("click", (e) => { if (e.target === d) d.close("cancel"); });
    document.body.append(d);
    d.showModal();
    d.querySelector(".btn.primary")?.focus();
  });
}
/** One Start/End row: a free time field + ±1 s + "use the video's current time". */
function adjRow(label, value, set) {
  const err = el("span", { class: "err", role: "alert" });
  const inp = el("input", { type: "text", inputmode: "decimal", class: "tm", value: fmtTime(value, true), "aria-label": label,
    onchange: (e) => {
      const v = parseTime(e.target.value);
      if (v == null) { err.textContent = "格式：5:28 或 328 · Use m:ss"; e.target.focus(); return; }
      set(v);
    },
    oninput: () => { err.textContent = ""; } });
  return el("div", { class: "adj-row" }, el("span", {}, label), inp,
    el("button", { class: "btn sm", onclick: () => set(value - 1) }, "−1s"),
    el("button", { class: "btn sm", onclick: () => set(value + 1) }, "+1s"),
    el("button", { class: "btn sm", onclick: () => { if (playerReady) set(player.getCurrentTime()); else toast("播放器还在加载… Player is loading…"); } },
      "用现在的时间 Now"), err);
}
/** Text boxes grow with their text; re-measure after the width changes. @param {Element} root */
function autosizeAll(root) { root.querySelectorAll("textarea").forEach((t) => autosize(t)); }
function autosize(t) { t.style.height = "auto"; t.style.height = t.scrollHeight + 2 + "px"; }
function cardEl(p, c) {
  const touch = () => { c.t = new Date().toISOString(); savePart(p); drawCardBar(); };
  const area = (field, label, ph) => {
    const t = el("textarea", { class: field, rows: "1", placeholder: ph, "aria-label": label,
      oninput: (e) => { c[field] = e.target.value; autosize(e.target); touch(); } });
    t.value = c[field] || "";
    requestAnimationFrame(() => autosize(t));
    return t;
  };
  const zh = area("zh", "我的中文 My Chinese", "说出或写下中文 Say it in Chinese");
  const range = () => fmtTime(c.start) + "–" + fmtTime(c.end);
  const openEdit = (n) => { const b = n.querySelector(".edit-time"); if (b) { b.hidden = false; n.querySelector("button.range").setAttribute("aria-expanded", "true"); } };
  const setRange = async (s, e) => {
    const next = clampRange(s, e);
    const overlapsOld = next.start < c.end && next.end > c.start;
    if (!overlapsOld) {
      // The new time is a different place in the video: ask instead of silently moving the card.
      const others = parts[p.video].cards.filter((x) => x.id !== c.id && next.start < x.end && next.end > x.start);
      const choice = await ask({
        title: "新的时间不在这张卡片原来的区间里",
        body: [
          "原来 Before：" + fmtTime(c.start, true) + "–" + fmtTime(c.end, true),
          "新的 New：" + fmtTime(next.start, true) + "–" + fmtTime(next.end, true),
          others.length ? "⚠️ 和已有的卡片重叠 Overlaps: " + others.map((x) => fmtTime(x.start) + "–" + fmtTime(x.end)).join("，") : null,
          "要怎么做？ What should happen?",
        ],
        buttons: [
          { value: "new", label: "新建一张卡片", sub: "New card · 这张不变", primary: true },
          { value: "move", label: "移动这张卡片", sub: "Move · 英文和中文跟着走" },
          { value: "cancel", label: "取消", sub: "Cancel" },
        ],
      });
      if (choice === "cancel") { const n = cardEl(parts[p.video], c); node.replaceWith(n); openEdit(n); return; }
      if (choice === "new") {
        const P0 = parts[p.video];
        const nc = { ...newCard(next.start, new Date(), uid(), 0), ...next };
        P0.cards = sortCards(P0.cards.concat(nc));
        openId = nc.id;
        savePart(P0); renderCards(parts[p.video]);
        revealCard(nc.id, { center: true, flash: true });
        toast("新建了 " + fmtTime(nc.start) + "–" + fmtTime(nc.end) + "，原来的卡片不变。New card added.");
        return;
      }
    }
    Object.assign(c, next); touch();
    const P = parts[p.video];
    const order = P.cards.map((x) => x.id).join();
    P.cards = sortCards(P.cards);
    if (P.cards.map((x) => x.id).join() !== order) { // moved past another card: redraw in time order, keep Adjust open
      persist(); renderCards(P);
      const n = listEl.querySelector('[data-id="' + c.id + '"]');
      if (n) { openEdit(n); revealCard(c.id, { center: true, flash: true }); }
      toast("卡片移到了 " + fmtTime(c.start) + "，按时间排好了。Card moved.");
    } else { const n = cardEl(P, c); node.replaceWith(n); openEdit(n); }
  };
  const enArea = area("en", "English sentence", "点上面的「⤓ 字幕填入」自动填，或自己粘贴 Fill from subtitles, or paste");
  const editBox = el("div", { class: "edit-time", hidden: true },
    // Moving one edge past the other keeps the sentence length (a jump to another place in the video).
    adjRow("开始 Start", c.start, (v) => setRange(v, v >= c.end ? v + (c.end - c.start) : c.end)),
    adjRow("结束 End", c.end, (v) => setRange(v <= c.start ? v - (c.end - c.start) : c.start, v)),
    el("p", { class: "hint" }, "直接改时间（如 5:28 或 5:28.5），或者把视频播到想要的位置，点「用现在的时间」。"));
  const rangeBtn = el("button", { class: "range", "aria-expanded": "false", title: "修改时间 Edit time",
    onclick: () => { const open = editBox.hidden; editBox.hidden = !open; rangeBtn.setAttribute("aria-expanded", String(open));
      if (open) editBox.querySelector("input")?.focus(); } }, range(), " ✎");
  const node = el("article", { class: "card open " + (c.mark === "q" ? "q" : "ok") + (c.id === nowId ? " now" : ""), "data-id": c.id },
    el("div", { class: "card-top" },
      el("button", { class: "time", title: "重播 Replay", onclick: () => playRange(p.video, c.start, c.end, 1) }, fmtTime(c.start)),
      rangeBtn,
      el("button", { class: "markbtn", "aria-pressed": c.mark === "ok" ? "true" : "false",
        onclick: () => { c.mark = c.mark === "q" ? "ok" : "q"; touch(); node.replaceWith(cardEl(p, c)); } },
        c.mark === "q" ? "❓ 不确定 Not sure" : "✅ 懂了 Got it"),
      el("button", { class: "againbtn", "aria-pressed": String(!!c.again), title: "下次再听这一段 Listen to this again later",
        onclick: (e) => { if (c.again) delete c.again; else c.again = true; touch(); e.currentTarget.setAttribute("aria-pressed", String(!!c.again)); } },
        "🔁 再听 Again"),
      el("button", { class: "foldbtn", type: "button", title: "收起这张卡片 Fold this card", onclick: () => setOpen(null) }, "▲ 收起"),
      el("button", { class: "delbtn", "aria-label": "删除这张卡片 Delete this card", title: "删除 Delete", onclick: () => {
        if (!confirm("删除这张卡片？Delete this card?\n" + fmtTime(c.start) + "–" + fmtTime(c.end) + (c.en ? "  " + c.en.slice(0, 60) : ""))) return;
        if (rec && rec.id === c.id) { rec = null; clearInterval(recTimer); drawRecBtn(); }
        deleteCard(p, c.id, new Date()); savePart(p); renderCards(parts[p.video]); toast("已删除。Deleted.");
      } }, "✕")),
    editBox,
    el("div", { class: "lbl-row" }, el("label", { class: "lbl" }, "English"),
      el("button", { class: "btn sm fill-btn", title: "用这一段时间的字幕填入英文 Fill the English from the subtitles of this time range",
        onclick: async () => {
          if (!getSubs(p.video).length && !(await importSubs(p.video))) return;
          const text = textForRange(getSubs(p.video), c.start, c.end);
          if (!text) return toast("这一段时间（" + fmtTime(c.start) + "–" + fmtTime(c.end) + "）没有找到字幕。No subtitles in this range.");
          if (c.en.trim() && c.en.trim() !== text && !confirm("用字幕替换现在的英文？Replace the English with the subtitles?\n\n" + text)) return;
          c.en = text; enArea.value = text; autosize(enArea); touch();
        } }, "⤓ 字幕填入 Fill from subtitles")),
    enArea,
    el("label", { class: "lbl" }, "我的中文"),
    el("div", { class: "zh-row" }, zh, micButton(zh, (v) => { c.zh = v; touch(); })),
    el("div", { class: "actions" },
      el("button", { class: "btn", onclick: () => playRange(p.video, c.start, c.end, 1) }, "▶ 重播 Replay"),
      el("button", { class: "btn", onclick: () => playRange(p.video, c.start, c.end, 0.75) }, "🐢 慢放 0.75×")),
    reviewEl(c));
  return node;
}
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
function micButton(textarea, onText) {
  let rec = null;
  const b = el("button", { class: "btn mic", type: "button", "aria-label": "说中文 Speak Chinese", title: "说中文 Speak Chinese",
    onclick: () => {
      if (!SR) return toast("这个浏览器不能用 🎤。Mac：按两下 Fn 用系统听写；iPhone：键盘上的 🎤。");
      if (rec) { rec.stop(); return; }
      rec = new SR(); rec.lang = "zh-CN"; rec.interimResults = false; rec.continuous = false;
      rec.onresult = (e) => {
        const said = Array.from(e.results).map((r) => r[0].transcript).join("");
        textarea.value = (textarea.value ? textarea.value + " " : "") + said;
        autosize(textarea); onText(textarea.value);
      };
      rec.onerror = (e) => toast(e.error === "not-allowed" ? "麦克风没有权限。Allow the microphone first." : "没听清，再试一次。Didn't catch that.");
      rec.onend = () => { rec = null; b.classList.remove("on"); };
      b.classList.add("on"); rec.start();
    } });
  b.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">'
    + '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>';
  return b;
}
const VERDICT = { ok: "✅ 意思对 Right", close: "⚠️ 小偏差 Close", wrong: "❌ 理解错了 Missed it" };
function reviewEl(c) {
  const r = c.review;
  if (!r || !r.ref) return null;
  return el("details", { class: "review" }, el("summary", {}, "AI 批改 Review"),
    el("p", {}, el("b", {}, "参考翻译 "), r.ref),
    r.verdict || r.note ? el("p", {}, el("b", {}, VERDICT[r.verdict] || ""), r.note ? " — " + r.note : "") : null,
    r.point ? el("p", {}, el("b", {}, "难点 "), r.point) : null);
}
function renderSummary(p) {
  const s = p.summary;
  if (!s) return null;
  return el("section", { class: "summary" }, el("h3", {}, "AI 总结 Summary"),
    s.stuck ? el("p", {}, el("b", {}, "主要卡在 "), s.stuck) : null,
    s.patterns && s.patterns.length ? el("ul", {}, s.patterns.map((x) => el("li", {}, x))) : null,
    s.next ? el("p", {}, el("b", {}, "下次注意 "), s.next) : null);
}

// ---------- review mode (phone friendly) ----------
function renderReview(only) {
  const again = store.get("rvMode", "q") === "again";
  const pool = sortedParts().filter((p) => !only || p.video === only)
    .flatMap((p) => p.cards.filter((c) => again ? c.again : c.mark === "q").map((c) => ({ p, c })));
  const modes = el("div", { class: "rv-modes", role: "group", "aria-label": "复习哪些句子 Which sentences" },
    [["q", "❓ 没懂的 Not sure"], ["again", "🔁 再听的 Listen again"]].map(([m, label]) =>
      el("button", { class: "btn sm", "aria-pressed": String((m === "again") === again),
        onclick: () => { store.set("rvMode", m); render(); } }, label)));
  const sel = el("select", { "aria-label": "Which part 哪一集", onchange: (e) => { location.hash = "#/review" + (e.target.value ? "/" + e.target.value : ""); } },
    el("option", { value: "" }, "全部 All parts"),
    sortedParts().map((p) => el("option", { value: p.video, selected: p.video === only }, p.part ? "Part " + p.part : shortTitle(p.title) || p.video)));
  const host = el("div", { class: "player-host small" });
  const box = el("div", { class: "rv" });
  $app.append(el("section", { class: "page review-page" }, el("h2", {}, "复习 Review"), modes, sel, host, box));
  if (!pool.length) {
    box.append(el("p", { class: "hint" }, again ? "没有 🔁 句子。在卡片上点「🔁 再听」，它就会出现在这里。No 🔁 sentences yet."
      : "没有 ❓ 句子。No ❓ sentences here — great!"));
    return;
  }
  let i = 0, step = 0;
  const show = () => {
    const { p, c } = pool[i];
    if (!player) showVideo(p.video, host);
    else if (currentVideo !== p.video && playerReady) { player.cueVideoById(p.video); currentVideo = p.video; }
    const play = (rate) => playRange(p.video, c.start, c.end, rate);
    const done = () => box.replaceChildren(el("p", { class: "hint" }, again ? "听完了！没有剩下的 🔁 句子。All done — no 🔁 left." : "复习完了！没有剩下的 ❓ 句子。All done — no ❓ left."));
    box.replaceChildren(...[
      el("p", { class: "rv-count" }, (i + 1) + " / " + pool.length + " · " + (p.part ? "Part " + p.part : "") + " · " + fmtTime(c.start)),
      el("div", { class: "actions big" },
        el("button", { class: "btn primary", onclick: () => play(1) }, "▶ 听 Listen"),
        el("button", { class: "btn", onclick: () => play(0.75) }, "🐢 0.75×")),
      step >= 1 ? el("p", { class: "rv-en" }, c.en || "（没有英文 no English yet）") :
        el("button", { class: "btn wide", onclick: () => { step = 1; show(); } }, "显示英文 Show English"),
      step >= 2 ? el("div", { class: "rv-zh" }, el("p", {}, el("b", {}, "我的中文 "), c.zh || "—"), reviewEl(c)) :
        step === 1 ? el("button", { class: "btn wide", onclick: () => { step = 2; show(); } }, "显示中文和批改 Show my Chinese") : null,
      el("div", { class: "actions" },
        el("button", { class: "btn", disabled: i === 0, onclick: () => { i--; step = 0; show(); } }, "← 上一句"),
        el("button", { class: "btn", onclick: () => {
          if (again) { delete c.again; toast("取消了 🔁。Removed from listen again."); }
          else { c.mark = "ok"; toast("改成 ✅ 了。Marked as got it."); }
          c.t = new Date().toISOString(); savePart(p);
          pool.splice(i, 1); step = 0;
          if (!pool.length) return done();
          if (i >= pool.length) i = pool.length - 1;
          show();
        } }, again ? "✔ 听好了 Done" : "✅ 懂了 Got it"),
        el("button", { class: "btn primary", onclick: () => { if (i < pool.length - 1) { i++; step = 0; show(); } else toast("这是最后一句。That was the last one."); } }, "下一句 Next →")),
    ].filter(Boolean));
    const det = box.querySelector("details.review"); if (det) det.open = true;
  };
  show();
}

// ---------- sync with the private notes repo ----------
const gh = { token: store.get("token", ""), busy: false, timer: null, again: false, fails: 0, gen: 0 };
function b64e(s) { const b = new TextEncoder().encode(s); let x = ""; for (const c of b) x += String.fromCharCode(c); return btoa(x); }
function b64d(s) { const x = atob(s.replace(/\s/g, "")); return new TextDecoder().decode(Uint8Array.from(x, (c) => c.charCodeAt(0))); }
function api(path, method, body) {
  return fetch("https://api.github.com/repos/" + NOTES_REPO + path, { method: method || "GET", cache: "no-store",
    headers: { Authorization: "Bearer " + gh.token, Accept: "application/vnd.github+json" },
    body: body ? JSON.stringify(body) : undefined });
}
function syncMsg(m) { const x = document.getElementById("sync-msg"); if (x) x.textContent = m; store.set("syncMsg", m); }
function isRateLimit(e) { return e instanceof Response && (e.status === 429 || (e.status === 403 && e.headers.get("x-ratelimit-remaining") === "0")); }
function ghError(e) {
  const s = e && e.status;
  if (isRateLimit(e)) return "✗ GitHub 暂时限制了请求，稍后自动再试。Rate limited, will retry.";
  if (s === 401) return "✗ 钥匙无效或已过期。Token invalid or expired.";
  if (s === 403 || s === 404) return "✗ 钥匙不能读写 " + NOTES_REPO + "（Contents 要选 Read and write）。";
  if (s) return "✗ 同步失败 (" + s + ")，稍后自动再试。Sync failed, will retry.";
  return "✗ 连不上 GitHub（网络？），稍后自动再试。Offline? Will retry.";
}
/** Token problems need the learner; everything else is retried with a growing wait. */
function needsLearner(e) { return !!e && !isRateLimit(e) && (e.status === 401 || e.status === 403 || e.status === 404); }
function pending() { return Object.values(parts).filter((p) => synced[p.video] !== p.updated); }
function scheduleSync(delay) {
  if (!gh.token) return;
  clearTimeout(gh.timer);
  gh.timer = setTimeout(() => sync(), delay || 3000);
}
function backoff() { return Math.min(300000, 3000 * 2 ** Math.min(gh.fails, 7)); } // 3 s … 5 min
async function readRemote(video) {
  const r = await api("/contents/parts/" + video + ".json?ref=main");
  if (r.status === 404) return null;
  if (!r.ok) throw r;
  const j = await r.json();
  let part;
  try { part = JSON.parse(b64d(j.content)); } catch { part = null; }
  const errs = part ? validatePart(part) : ["not valid JSON"];
  return { sha: j.sha, part: errs.length ? null : part, errs };
}
/** Pull every Part from the repo, merge, then push what this browser changed. One bad file never blocks the rest. */
async function sync() {
  if (!gh.token) return;
  if (gh.busy) { gh.again = true; return; }
  const gen = gh.gen;
  gh.busy = true; syncMsg("⏳ 正在同步… Syncing…");
  let pulled = 0, pushed = 0, fatal = null;
  const bad = [], failed = [];
  try {
    const r = await api("/contents/parts?ref=main");
    if (!r.ok && r.status !== 404) throw r;
    const files = r.status === 404 ? [] : await r.json();
    for (const f of files) {
      if (gen !== gh.gen) break;
      if (!/^[\w-]{11}\.json$/.test(f.name)) continue;
      const video = f.name.slice(0, 11);
      if (deletedParts[video]) continue;
      if (shas[video] === f.sha && parts[video]) continue;
      const remote = await readRemote(video);
      if (!remote) continue;
      if (!remote.part) { bad.push(f.name); continue; }
      const local = parts[video];
      const wasPending = local && synced[video] !== local.updated;
      const merged = local ? mergeParts(local, remote.part) : remote.part;
      parts[video] = merged; shas[video] = remote.sha;
      // Not pending: we now equal the repo — unless the merge kept something the repo lacks (then push it back).
      if (!wasPending) synced[video] = JSON.stringify(merged) === JSON.stringify(remote.part) ? merged.updated : "";
      pulled++;
    }
    for (const video of Object.keys(deletedParts)) {
      if (gen !== gh.gen) break;
      try {
        const remote = await readRemote(video);
        if (remote) {
          const del = await api("/contents/parts/" + video + ".json", "DELETE", { branch: "main", message: "Delete part " + video, sha: remote.sha });
          if (!del.ok && del.status !== 404) throw del;
        }
        delete deletedParts[video]; delete shas[video]; store.set("deletedParts", deletedParts);
      } catch (e) {
        if (needsLearner(e)) throw e;
        failed.push(e);
      }
    }
    for (const p of pending()) {
      if (gen !== gh.gen) break;
      const before = p.updated;
      try {
        const remote = await readRemote(p.video);
        if (remote && !remote.part) { bad.push(p.video + ".json"); continue; }
        const merged = remote ? mergeParts(p, remote.part) : { ...p, cards: p.cards.slice() };
        const put = await api("/contents/" + partPath(p), "PUT", { branch: "main",
          message: "Practice " + (merged.part ? "Part " + merged.part : merged.video) + " (" + merged.cards.length + " cards)",
          content: b64e(JSON.stringify(merged, null, 2) + "\n"), sha: remote ? remote.sha : undefined });
        if (!put.ok) throw put;
        const j = await put.json();
        shas[p.video] = j.content.sha;
        if (parts[p.video] === p && p.updated === before) { parts[p.video] = merged; synced[p.video] = merged.updated; }
        else { parts[p.video] = mergeParts(parts[p.video], merged); gh.again = true; } // edited while uploading: stays pending
        pushed++;
      } catch (e) {
        if (needsLearner(e)) throw e;
        if (e instanceof Response && (e.status === 409 || e.status === 422)) gh.again = true; // someone pushed meanwhile
        failed.push(e);
      }
    }
  } catch (e) { fatal = e; }
  persist();
  gh.busy = false;
  if (gen !== gh.gen) return;
  const err = fatal || failed[0];
  if (err) {
    syncMsg(ghError(err));
    if (!needsLearner(err)) { gh.fails++; scheduleSync(backoff()); }
  } else {
    gh.fails = 0;
    syncMsg("✓ 已同步 Synced " + new Date().toTimeString().slice(0, 5) + (pulled || pushed ? "（下载 " + pulled + "，上传 " + pushed + "）" : "")
      + (bad.length ? " · ⚠️ 格式有问题的文件已跳过 skipped broken file: " + bad.join(", ") : ""));
    if (gh.again) { gh.again = false; scheduleSync(); }
  }
  if (pulled) refreshAfterPull();
}
/** After pulling: redraw, but never under the learner's fingers (typing) and never restart the video. */
function refreshAfterPull() {
  const r = route();
  if (r.view === "shelf") return render();
  if (r.view !== "part" || !parts[r.video]) return;
  if (!listEl || !listEl.isConnected) return render(); // the Part arrived after the page was opened
  if (/^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName || "")) return;
  const p = parts[r.video];
  renderPartHead(p); renderCards(p);
  if (jotRedraw) jotRedraw();
  const s = renderSummary(p), old = document.querySelector(".summary");
  if (old) old.replaceWith(s || ""); else if (s) listEl.after(s);
}
// The sync settings are locked with a password on this page. This only stops someone who uses this device from
// changing or removing the token; the notes themselves are protected by the private repo + the token.
// Only a slow salted hash is stored here, never the password.
const SYNC_LOCK = { salt: "dr-sync-lock-f27b5cd0d070a622", hash: "4c126e7a47a2431b0e51cee57ab42abf2cb96305eea90b9ebbad5824dae17154", rounds: 300000 };
async function checkSyncPassword(pw) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pw), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(SYNC_LOCK.salt), iterations: SYNC_LOCK.rounds }, key, 256);
  return Array.from(new Uint8Array(bits), (b) => b.toString(16).padStart(2, "0")).join("") === SYNC_LOCK.hash;
}
function syncUnlocked() { try { return sessionStorage.getItem("dr.syncUnlocked") === "1"; } catch { return false; } }
function renderSyncPanel() {
  const box = el("section", { class: "page sync" });
  const drawLocked = () => {
    const pw = el("input", { type: "password", autocomplete: "off", placeholder: "密码 Password", "aria-label": "同步设置密码 Sync settings password" });
    const err = el("p", { class: "err", role: "alert" });
    pw.addEventListener("input", () => { err.textContent = ""; });
    const unlock = async () => {
      if (!pw.value) { err.textContent = "先输入密码。Enter the password."; pw.focus(); return; }
      if (await checkSyncPassword(pw.value)) { try { sessionStorage.setItem("dr.syncUnlocked", "1"); } catch { /* private mode */ } draw(); }
      else { err.textContent = "密码不对。Wrong password."; pw.select(); }
    };
    pw.addEventListener("keydown", (e) => { if (e.key === "Enter") unlock(); });
    box.replaceChildren(...[el("h2", {}, "☁ 同步 Sync 🔒"),
      el("p", { class: "hint" }, gh.token ? "已连接，正在自动同步。修改同步设置需要密码。Connected and syncing. Settings need the password."
        : "同步设置已上锁。输入密码后才能连接 GitHub。Sync settings are locked."),
      gh.token ? el("p", { id: "sync-msg", class: "hint", role: "status" }, store.get("syncMsg", "")) : null,
      el("div", { class: "row" }, pw, el("button", { class: "btn primary", onclick: unlock }, "🔓 解锁 Unlock")), err].filter(Boolean));
  };
  const draw = () => {
    if (!syncUnlocked()) return drawLocked();
    const tokenIn = el("input", { type: "password", autocomplete: "off", placeholder: "github_pat_…", "aria-label": "GitHub token 钥匙" });
    box.replaceChildren(el("div", { class: "sync-head" }, el("h2", {}, "☁ 同步 Sync"),
      el("button", { class: "btn sm", onclick: () => { try { sessionStorage.removeItem("dr.syncUnlocked"); } catch { /* */ } draw(); } }, "🔒 锁上 Lock")), ...(
      gh.token ? [
        el("p", {}, "已连接 Connected → ", el("code", {}, NOTES_REPO), "（私密仓库，别人看不到 private）"),
        el("p", { id: "sync-msg", class: "hint", role: "status" }, store.get("syncMsg", "")),
        el("div", { class: "row" },
          el("button", { class: "btn", onclick: () => { gh.fails = 0; sync(); } }, "↻ 现在同步 Sync now"),
          el("button", { class: "btn danger", onclick: () => {
            if (!confirm("在这个浏览器里删掉钥匙？练习不会被删除。Forget the token on this device?")) return;
            gh.gen++; clearTimeout(gh.timer); gh.token = ""; store.set("token", ""); store.set("syncMsg", ""); draw();
          } }, "🔑 删掉钥匙 Forget token")),
      ] : [
        el("p", { class: "hint" }, "现在只存在这个浏览器。粘贴 GitHub 钥匙后，会同步到私密仓库 ", el("code", {}, NOTES_REPO),
          "，手机和电脑都能用，Mac 上的 AI 也能批改。钥匙只保存在这个浏览器里。"),
        el("p", { class: "hint" }, "新建钥匙：", el("a", { href: "https://github.com/settings/personal-access-tokens/new", target: "_blank", rel: "noopener" },
          "GitHub → Fine-grained token"), " → Repository access 只选 daily-reading-notes → Permissions: Contents = Read and write。"),
        el("p", { id: "sync-msg", class: "hint", role: "status" }),
        el("div", { class: "row" }, tokenIn, el("button", { class: "btn primary", onclick: async () => {
          const t = tokenIn.value.trim(); if (!t) { syncMsg("先粘贴钥匙。Paste the token first."); tokenIn.focus(); return; }
          gh.token = t; syncMsg("⏳ 检查钥匙… Checking…");
          try {
            const r = await api("");
            if (!r.ok) throw r;
            // Read access is proven here; missing write access shows a clear message on the first upload.
            gh.fails = 0; store.set("token", t); store.set("syncMsg", ""); draw(); sync();
          } catch (e) {
            gh.token = "";
            syncMsg(e && e.status ? ghError(e).replace("稍后自动再试", "请再试一次").replace("will retry", "try again")
              : "✗ 连不上 GitHub（网络？），请再试一次。Offline? Try again.");
          }
        } }, "连接 Connect")),
      ]));
  };
  draw();
  return box;
}

// ---------- start ----------
render();
if (storageBroken) toast("⚠️ 本机保存的数据有一部分读不出来，已另存一份备份。Some saved data was unreadable; a backup copy was kept.");
if (gh.token) sync();
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") sync(); });

// ---------- updates: the browser may keep an old copy of this page for ~10 min after a new version is published ----------
async function checkForUpdate() {
  const mine = document.querySelector('meta[name="build"]')?.getAttribute("content");
  if (!mine || mine === "dev") return;
  try {
    const html = await (await fetch(location.pathname, { cache: "reload" })).text(); // also refreshes the browser's copy
    const live = (html.match(/<meta name="build" content="([^"]+)"/) || [])[1];
    if (!live || live === mine) return;
    if (sessionStorage.getItem("dr.reloadedFor") === live) return; // never loop
    sessionStorage.setItem("dr.reloadedFor", live);
    if (route().view === "part" && rec) return; // don't interrupt a Start→End recording
    location.reload();
  } catch { /* offline: keep the current version */ }
}
checkForUpdate();
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && route().view === "shelf") checkForUpdate(); });
