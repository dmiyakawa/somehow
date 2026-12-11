"use strict";

// ------------------------------------------------------------ helpers
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function api(path, opts = {}) {
  const o = { ...opts, headers: { ...(opts.headers || {}) } };
  if (o.json !== undefined) {
    o.body = JSON.stringify(o.json);
    o.headers["Content-Type"] = "application/json";
    delete o.json;
  }
  const r = await fetch(path, o);
  if (!r.ok) {
    let msg = await r.text();
    try { msg = JSON.parse(msg).detail || msg; } catch { /* plain text */ }
    throw new Error(typeof msg === "string" ? msg : JSON.stringify(msg));
  }
  const ct = r.headers.get("content-type") || "";
  return ct.includes("json") ? r.json() : r;
}

const store = {
  get(k, d) { try { const v = localStorage.getItem("sr." + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { localStorage.setItem("sr." + k, JSON.stringify(v)); },
};

const settings = {
  voice: store.get("voice", ""),
  caption: store.get("caption", "落ち着いた声の女性が、聞き取りやすく穏やかに朗読している。"),
  steps: store.get("steps", ""),
  seed: store.get("seed", 1234),
  ruby: store.get("ruby", "auto"),
  prefetch: store.get("prefetch", 3),
  rate: store.get("rate", 1),
  fontSize: store.get("fontSize", 19),
  vertical: store.get("vertical", false),
  model: store.get("model", ""),
};
function saveSetting(k, v) { settings[k] = v; store.set(k, v); }

let STATUS = null;

// ------------------------------------------------------------ routing
function route() {
  const h = location.hash || "#/library";
  const [, view, arg] = h.match(/^#\/(\w+)\/?(.*)$/) || [null, "library", ""];
  document.querySelectorAll(".view").forEach((v) => (v.hidden = true));
  document.querySelectorAll("[data-nav]").forEach((a) => a.classList.toggle("active", a.dataset.nav === view));
  if (view !== "reader") $("#player").hidden = true;
  if (view === "search") { $("#view-search").hidden = false; }
  else if (view === "settings") { $("#view-settings").hidden = false; loadSettingsView(); }
  else if (view === "reader" && arg) { $("#view-reader").hidden = false; $("#player").hidden = false; openReader(decodeURIComponent(arg)); }
  else { $("#view-library").hidden = false; loadLibrary(); }
}
window.addEventListener("hashchange", route);

// ------------------------------------------------------------ status
async function refreshStatus() {
  try {
    STATUS = await api("/api/status");
  } catch (e) {
    STATUS = null;
  }
  const tts = STATUS?.tts?.status;
  $("#st-tts").className = "dot " + (tts === "ok" ? "ok" : tts === "loading" ? "warn" : "ng");
  $("#st-tts").title = "TTS: " + (tts || "?") + (STATUS?.tts?.error ? " — " + STATUS.tts.error : "");
  $("#st-llm").className = "dot " + (STATUS?.llm?.configured ? "ok" : "ng");
  $("#st-llm").title = STATUS?.llm?.configured ? "OpenRouter: 設定済み" : "OpenRouter: OPENROUTER_API_KEY 未設定";
  const meta = STATUS?.catalogs || {};
  const src = currentSource();
  $("#catalog-info").innerHTML = meta[src]
    ? `カタログ ${meta[src].count.toLocaleString()} 件（${new Date(meta[src].fetched_at * 1000).toLocaleString()} 取得） <a href="#" id="catalog-refresh">更新</a>`
    : "初回の検索時にカタログを取得します（数秒〜十数秒）。";
  $("#catalog-refresh")?.addEventListener("click", async (ev) => {
    ev.preventDefault();
    $("#catalog-info").textContent = "カタログを更新しています…";
    await api(`/api/catalog/${src}/refresh`, { method: "POST" });
    refreshStatus();
  });
  if (!$("#view-settings").hidden) $("#status-detail").textContent = JSON.stringify(STATUS, null, 2);
}

// ------------------------------------------------------------ library
async function loadLibrary() {
  const works = await api("/api/works");
  $("#library-empty").hidden = works.length > 0;
  $("#library-list").innerHTML = works.map((w) => {
    const pos = w.position?.sentence ?? 0;
    const pct = w.sentence_count ? Math.round((pos / w.sentence_count) * 100) : 0;
    const badges = [
      `<span class="badge">${w.source === "aozora" ? "青空文庫" : "Gutenberg"}</span>`,
      w.kana_type ? `<span class="badge">${esc(w.kana_type)}</span>` : `<span class="badge">${esc(w.lang)}</span>`,
      ...w.variants.map((v) => `<span class="badge">${esc(v.mode_label)}${v.status === "done" ? "" : ` ${v.done_chunks}/${v.total_chunks}`}</span>`),
    ].join("");
    return `<li data-id="${esc(w.id)}">
      <div class="t">${esc(w.title)}</div>
      <div class="muted">${esc(w.author)}</div>
      <div>${badges}</div>
      <div class="muted small">${pos > 0 ? `読みかけ ${pct}%` : "未読"}</div>
      <div class="actions"><button data-act="del">削除</button><button data-act="open">開く</button></div>
    </li>`;
  }).join("");
}
$("#library-list").addEventListener("click", async (ev) => {
  const li = ev.target.closest("li[data-id]");
  if (!li) return;
  const act = ev.target.dataset.act || (ev.target.classList.contains("t") ? "open" : null);
  if (act === "open") location.hash = "#/reader/" + encodeURIComponent(li.dataset.id);
  if (act === "del" && confirm("書棚から削除しますか？（変換結果も消えます）")) {
    await api("/api/works/" + li.dataset.id, { method: "DELETE" });
    loadLibrary();
  }
});

// ------------------------------------------------------------ search
const currentSource = () => document.querySelector("input[name=source]:checked").value;
document.querySelectorAll("input[name=source]").forEach((r) => r.addEventListener("change", () => {
  $("#search-lang").hidden = currentSource() !== "gutenberg";
  $("#search-q").placeholder = currentSource() === "aozora" ? "作品名・著者名（ひらがな可）" : "Title, author or subject";
  $("#search-results").innerHTML = "";
  refreshStatus();
}));
$("#search-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const src = currentSource();
  const q = $("#search-q").value;
  const lang = src === "gutenberg" ? $("#search-lang").value : "";
  $("#search-results").innerHTML = `<tr><td class="muted">検索しています…</td></tr>`;
  try {
    const res = await api(`/api/search?source=${src}&q=${encodeURIComponent(q)}&lang=${lang}`);
    $("#search-more").hidden = !res.more;
    $("#search-results").innerHTML = res.results.length
      ? res.results.map((r) => `<tr>
          <td>${esc(r.title)}${r.card_url ? ` <a class="small" href="${esc(r.card_url)}" target="_blank" rel="noreferrer">図書カード</a>` : ""}</td>
          <td>${esc(r.author)}${r.others ? `<div class="muted small">${esc(r.others)}</div>` : ""}</td>
          <td class="muted small">${esc(r.kana_type || r.lang || "")}</td>
          <td class="act"><button data-src="${src}" data-id="${esc(r.work_id)}">読む</button></td>
        </tr>`).join("")
      : `<tr><td class="muted">見つかりませんでした</td></tr>`;
    refreshStatus();
  } catch (e) {
    $("#search-results").innerHTML = `<tr><td class="msg err">${esc(e.message)}</td></tr>`;
  }
});
$("#search-results").addEventListener("click", async (ev) => {
  const b = ev.target.closest("button[data-id]");
  if (!b) return;
  b.disabled = true;
  b.textContent = "取得中…";
  try {
    const w = await api("/api/works", { method: "POST", json: { source: b.dataset.src, source_id: b.dataset.id } });
    location.hash = "#/reader/" + encodeURIComponent(w.id);
  } catch (e) {
    b.textContent = "失敗";
    alert(e.message);
  }
});

// ------------------------------------------------------------ settings & voices
let VOICES = [];
async function loadVoices() {
  try { VOICES = await api("/api/voices"); } catch { VOICES = []; }
  const opts = `<option value="">（声の説明だけで読む）</option>` + VOICES.map((v) => `<option value="${esc(v.id)}">${esc(v.name)}</option>`).join("");
  for (const sel of [$("#set-voice"), $("#p-voice")]) {
    sel.innerHTML = opts;
    sel.value = VOICES.some((v) => v.id === settings.voice) ? settings.voice : "";
  }
  $("#voice-list").innerHTML = VOICES.map((v) => `<li data-id="${esc(v.id)}">
    <strong>${esc(v.name)}</strong><span class="cap">${esc(v.caption || "（アップロード）")}</span>
    <button data-act="play">見本</button><button data-act="del">削除</button></li>`).join("");
}
function loadSettingsView() {
  $("#set-caption").value = settings.caption;
  $("#set-steps").value = settings.steps;
  $("#set-seed").value = settings.seed;
  $("#set-ruby").value = settings.ruby;
  $("#set-prefetch").value = settings.prefetch;
  loadVoices();
  refreshStatus();
}
$("#set-voice").addEventListener("change", (e) => { saveSetting("voice", e.target.value); $("#p-voice").value = e.target.value; });
$("#p-voice").addEventListener("change", (e) => { saveSetting("voice", e.target.value); $("#set-voice").value = e.target.value; player.invalidate(); });
$("#set-caption").addEventListener("change", (e) => saveSetting("caption", e.target.value));
$("#set-steps").addEventListener("change", (e) => saveSetting("steps", e.target.value));
$("#set-seed").addEventListener("change", (e) => saveSetting("seed", e.target.value === "" ? null : Number(e.target.value)));
$("#set-ruby").addEventListener("change", (e) => saveSetting("ruby", e.target.value));
$("#set-prefetch").addEventListener("change", (e) => saveSetting("prefetch", Math.max(1, Math.min(10, Number(e.target.value) || 3))));
$("#vd-presets").addEventListener("change", (e) => { if (e.target.value) $("#vd-caption").value = e.target.value; });
$("#voice-design").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const btn = ev.target.querySelector("button");
  btn.disabled = true; btn.textContent = "作成中…";
  try {
    const seed = $("#vd-seed").value;
    const v = await api("/api/voices", { method: "POST", json: {
      name: $("#vd-name").value, caption: $("#vd-caption").value,
      sample_text: $("#vd-sample").value || null, seed: seed === "" ? null : Number(seed),
    } });
    saveSetting("voice", v.id);
    await loadVoices();
    new Audio(`/api/voices/${v.id}/sample.wav`).play();
  } catch (e) { alert(e.message); }
  btn.disabled = false; btn.textContent = "作成";
});
$("#voice-upload").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const fd = new FormData();
  fd.append("name", $("#vu-name").value);
  fd.append("caption", "");
  fd.append("file", $("#vu-file").files[0]);
  try {
    const v = await api("/api/voices/upload", { method: "POST", body: fd });
    saveSetting("voice", v.id);
    await loadVoices();
  } catch (e) { alert(e.message); }
});
$("#voice-list").addEventListener("click", async (ev) => {
  const li = ev.target.closest("li[data-id]");
  if (!li) return;
  if (ev.target.dataset.act === "play") new Audio(`/api/voices/${li.dataset.id}/sample.wav`).play();
  if (ev.target.dataset.act === "del" && confirm("この声を削除しますか？")) {
    await api(`/api/voices/${li.dataset.id}`, { method: "DELETE" });
    loadVoices();
  }
});

// ------------------------------------------------------------ reader
const R = { work: null, view: "original", doc: null, sents: [], pollTimer: null };

async function openReader(workId) {
  player.stop();
  R.work = await api("/api/works/" + encodeURIComponent(workId));
  $("#r-title").textContent = R.work.title;
  $("#r-author").textContent = R.work.author;
  applyTextStyle();
  await loadVoices();
  const pos = R.work.position || { view: "original", sentence: 0 };
  R.view = R.work.variants.some((v) => "v" + v.id === pos.view) ? pos.view : "original";
  fillViewSelect();
  await loadDoc();
  player.setCurrent(Math.min(pos.sentence || 0, Math.max(0, R.sents.length - 1)), true);
}

function fillViewSelect() {
  $("#r-view").innerHTML = `<option value="original">原文</option>` + R.work.variants.map((v) =>
    `<option value="v${v.id}">${esc(v.mode_label)}（${esc(v.model.split("/").pop())}）${v.status === "done" ? "" : ` ${v.done_chunks}/${v.total_chunks}`}</option>`).join("");
  $("#r-view").value = R.view;
}

function rubyForSpeech() {
  if (R.view !== "original") return false;
  if (settings.ruby === "on") return true;
  if (settings.ruby === "off") return false;
  return /新仮名/.test(R.work.kana_type || "");
}

async function loadDoc() {
  const q = R.view === "original" ? "" : "?variant=" + R.view.slice(1);
  R.doc = await api(`/api/works/${encodeURIComponent(R.work.id)}/doc${q}`);
  renderDoc();
  updateProgress();
}

function segsHtml(segs) {
  return segs.map((s) => s[0] === "r" ? `<ruby>${esc(s[1])}<rt>${esc(s[2])}</rt></ruby>` : esc(s[1])).join("");
}

function renderDoc() {
  const out = [];
  R.sents = [];
  const lang = R.doc.lang || "ja";
  R.doc.blocks.forEach((b, bi) => {
    if (b.kind === "break") { out.push("<hr>"); return; }
    if (b.kind === "pending") { out.push(`<p class="pending">${esc(b.text)}</p>`); return; }
    const inner = b.sents.map((s) => {
      if (s.i === null) return segsHtml(s.segs);
      R.sents[s.i] = { plain: s.plain, reading: s.reading, block: bi, src: b.src };
      return `<span class="s" data-i="${s.i}">${segsHtml(s.segs)}</span>${lang === "ja" ? "" : " "}`;
    }).join("");
    out.push(b.kind === "h" ? `<h${b.level + 1}>${inner}</h${b.level + 1}>` : `<p>${inner}</p>`);
  });
  if (R.doc.colophon) out.push(`<div class="colophon">${esc(R.doc.colophon)}</div>`);
  const el = $("#r-text");
  el.lang = lang.slice(0, 2);
  el.classList.toggle("latin", !lang.startsWith("ja"));
  el.innerHTML = out.join("");
  player.highlight(player.cur, false);
}

function updateProgress() {
  clearTimeout(R.pollTimer);
  const v = R.work.variants.find((x) => "v" + x.id === R.view);
  const box = $("#r-progress");
  if (!v) {
    const foreign = !(R.work.lang || "ja").startsWith("ja");
    box.hidden = !foreign;
    box.textContent = foreign ? "読み上げは日本語向けです。「現代語訳・翻訳…」で日本語訳・抄訳を作ると、それを読み上げられます。" : "";
    return;
  }
  box.hidden = false;
  const cost = v.cost ? ` ／ 費用 $${v.cost.toFixed(4)}` : "";
  const state = { queued: "待機中", running: "処理中", done: "完了", paused: "一時停止", error: "エラー" }[v.status] || v.status;
  box.innerHTML = `${esc(v.mode_label)}（${esc(v.model)}）: ${state} ${v.done_chunks}/${v.total_chunks}${cost}` +
    (v.error ? ` <span class="msg err">${esc(v.error)}</span>` : "") +
    (["paused", "error"].includes(v.status) ? ` <button id="r-resume">再開</button>` : "");
  $("#r-resume")?.addEventListener("click", async () => {
    await api(`/api/variants/${v.id}/start`, { method: "POST" });
    pollVariant();
  });
  if (["queued", "running"].includes(v.status)) R.pollTimer = setTimeout(pollVariant, 4000);
}

async function pollVariant() {
  const before = R.work.variants.find((x) => "v" + x.id === R.view);
  R.work = await api("/api/works/" + encodeURIComponent(R.work.id));
  const after = R.work.variants.find((x) => "v" + x.id === R.view);
  fillViewSelect();
  if (after && before && after.done_chunks !== before.done_chunks) {
    R.doc = await api(`/api/works/${encodeURIComponent(R.work.id)}/doc?variant=${after.id}`);
    renderDoc();
  }
  updateProgress();
}

$("#r-view").addEventListener("change", async (e) => {
  const oldSents = R.sents.filter(Boolean);
  const cur = R.sents[player.cur];
  const wasPlaying = player.playing;
  player.stop();
  R.view = e.target.value;
  await loadDoc();
  player.setCurrent(correspondingSentence(oldSents, cur), true);
  if (wasPlaying) player.playFrom(player.cur);
});

// Map a sentence to the other view. Both views tag sentences with the original block
// index ("src"); converted text only knows the first block of each chunk, so match the
// chunk first and then the relative position inside it.
function correspondingSentence(oldSents, cur) {
  const newSents = R.sents.map((s, i) => s && { ...s, i }).filter(Boolean);
  if (!cur || !newSents.length) return 0;
  const srcSet = (arr) => [...new Set(arr.map((s) => s.src))].sort((a, b) => a - b);
  const a = srcSet(oldSents), b = srcSet(newSents);
  const coarse = a.length <= b.length ? a : b;
  const lo = coarse.filter((x) => x <= cur.src).pop() ?? coarse[0];
  const hi = coarse.find((x) => x > lo) ?? Infinity;
  const inRange = (s) => s.src >= lo && s.src < hi;
  const oldGroup = oldSents.filter(inRange), newGroup = newSents.filter(inRange);
  if (!newGroup.length) return newSents[0].i;
  const ratio = Math.max(0, oldGroup.indexOf(cur)) / Math.max(1, oldGroup.length);
  return newGroup[Math.min(newGroup.length - 1, Math.floor(ratio * newGroup.length))].i;
}

function applyTextStyle() {
  document.documentElement.style.setProperty("--font-size", settings.fontSize + "px");
  $("#r-text").classList.toggle("vertical", !!settings.vertical);
}
$("#r-vertical").addEventListener("click", () => { saveSetting("vertical", !settings.vertical); applyTextStyle(); player.highlight(player.cur, true); });
$("#r-smaller").addEventListener("click", () => { saveSetting("fontSize", Math.max(13, settings.fontSize - 2)); applyTextStyle(); });
$("#r-larger").addEventListener("click", () => { saveSetting("fontSize", Math.min(40, settings.fontSize + 2)); applyTextStyle(); });
$("#r-text").addEventListener("click", (ev) => {
  const s = ev.target.closest(".s");
  if (s) player.playFrom(Number(s.dataset.i));
});

function scrollToSentence(el) {
  const box = $("#r-text");
  if (box.classList.contains("vertical")) {
    // scroll only the text box horizontally; scrollIntoView would also move the window
    const r = el.getBoundingClientRect(), b = box.getBoundingClientRect();
    box.scrollBy({ left: r.left + r.width / 2 - (b.left + b.width / 2), behavior: "smooth" });
    const top = box.getBoundingClientRect().top + window.scrollY - 70;
    if (Math.abs(window.scrollY - top) > 4) window.scrollTo({ top, behavior: "smooth" });
  } else {
    el.scrollIntoView({ block: "center", inline: "nearest", behavior: "smooth" });
  }
}

// ------------------------------------------------------------ player
const player = {
  audio: new Audio(),
  cur: -1,
  playing: false,
  gen: 0,
  cache: new Map(), // key -> Promise<objectURL>
  endResolve: null,
  saveTimer: null,

  params() {
    const p = { seed: settings.seed, num_steps: settings.steps ? Number(settings.steps) : null };
    if (settings.voice) p.voice_id = settings.voice; else p.caption = settings.caption;
    return p;
  },
  text(i) {
    const s = R.sents[i];
    if (!s) return "";
    return rubyForSpeech() ? s.reading : s.plain;
  },
  fetch(i) {
    const text = this.text(i);
    if (!text) return Promise.reject(new Error("no text"));
    const body = { ...this.params(), text };
    const key = JSON.stringify(body);
    if (!this.cache.has(key)) {
      const p = api("/api/tts", { method: "POST", json: body })
        .then((r) => r.blob())
        .then((b) => URL.createObjectURL(b));
      p.catch(() => this.cache.delete(key));
      this.cache.set(key, p);
      if (this.cache.size > 40) {
        const [k, old] = this.cache.entries().next().value;
        this.cache.delete(k);
        old.then((u) => URL.revokeObjectURL(u)).catch(() => {});
      }
    }
    return this.cache.get(key);
  },
  invalidate() { /* new params produce new cache keys; restart the current sentence */
    if (this.playing) this.playFrom(this.cur);
  },
  highlight(i, scroll = true) {
    document.querySelectorAll("#r-text .s.cur").forEach((e) => e.classList.remove("cur"));
    const el = document.querySelector(`#r-text .s[data-i="${i}"]`);
    if (el) {
      el.classList.add("cur");
      if (scroll) scrollToSentence(el);
    }
    $("#p-pos").textContent = R.sents.length ? `${Math.max(i, 0) + 1} / ${R.sents.length}` : "";
  },
  setCurrent(i, scroll) {
    this.cur = i;
    this.highlight(i, scroll);
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      if (R.work) api(`/api/works/${encodeURIComponent(R.work.id)}/position`, { method: "PUT", json: { view: R.view, sentence: this.cur } }).catch(() => {});
    }, 800);
  },
  msg(text, err = false) {
    $("#p-msg").textContent = text || "";
    $("#p-msg").classList.toggle("err", err);
  },
  async playFrom(i) {
    const gen = ++this.gen;
    this.audio.pause();
    if (this.endResolve) this.endResolve();
    this.playing = true;
    this.updateButton();
    while (gen === this.gen && i < R.sents.length) {
      if (!R.sents[i]) { i++; continue; }
      this.setCurrent(i, true);
      for (let k = 1; k <= settings.prefetch; k++) if (R.sents[i + k]) this.fetch(i + k).catch(() => {});
      let url;
      const slow = setTimeout(() => gen === this.gen && this.msg("音声を生成しています…"), 400);
      try {
        url = await this.fetch(i);
      } catch (e) {
        clearTimeout(slow);
        if (gen !== this.gen) return;
        this.msg("読み上げに失敗しました: " + e.message, true);
        this.playing = false;
        this.updateButton();
        return;
      }
      clearTimeout(slow);
      if (gen !== this.gen) return;
      this.msg("");
      this.audio.src = url;
      this.audio.playbackRate = settings.rate;
      this.audio.preservesPitch = true;
      const ended = new Promise((res) => { this.endResolve = res; this.audio.onended = res; });
      try { await this.audio.play(); } catch (e) { if (gen === this.gen) { this.msg(e.message, true); this.stop(); } return; }
      await ended;
      if (gen !== this.gen) return;
      i++;
    }
    if (gen === this.gen) {
      this.playing = false;
      this.updateButton();
      const pending = R.doc?.blocks.some((b) => b.kind === "pending");
      this.msg(pending ? "変換済みの部分の終わりまで読みました" : "最後まで読みました");
    }
  },
  pause() {
    this.audio.pause();
    this.playing = false;
    this.updateButton();
  },
  resume() {
    if (this.audio.src && !this.audio.ended && this.audio.currentTime > 0 && this.gen > 0 && this.endResolve) {
      this.playing = true;
      this.audio.play();
      this.updateButton();
    } else {
      this.playFrom(Math.max(0, this.cur));
    }
  },
  toggle() { this.playing ? this.pause() : this.resume(); },
  stop() {
    this.gen++;
    this.audio.pause();
    this.audio.removeAttribute("src");
    if (this.endResolve) this.endResolve();
    this.endResolve = null;
    this.playing = false;
    this.updateButton();
    this.msg("");
  },
  step(d) {
    const n = Math.max(0, Math.min(R.sents.length - 1, this.cur + d));
    if (this.playing) this.playFrom(n); else { this.stop(); this.setCurrent(n, true); }
  },
  updateButton() {
    $("#p-play").textContent = this.playing ? "⏸" : "▶";
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = this.playing ? "playing" : "paused";
  },
};

$("#p-play").addEventListener("click", () => player.toggle());
$("#p-prev").addEventListener("click", () => player.step(-1));
$("#p-next").addEventListener("click", () => player.step(1));
$("#p-rate").value = settings.rate;
$("#p-rate-v").textContent = Number(settings.rate).toFixed(2);
$("#p-rate").addEventListener("input", (e) => {
  saveSetting("rate", Number(e.target.value));
  $("#p-rate-v").textContent = Number(e.target.value).toFixed(2);
  player.audio.playbackRate = settings.rate;
});
document.addEventListener("keydown", (ev) => {
  if ($("#view-reader").hidden || ev.target.closest("input, textarea, select, dialog")) return;
  if (ev.code === "Space") { ev.preventDefault(); player.toggle(); }
  if (ev.key === "ArrowLeft" && !settings.vertical) player.step(-1);
  if (ev.key === "ArrowRight" && !settings.vertical) player.step(1);
  if (ev.key === "ArrowUp" && settings.vertical) { ev.preventDefault(); player.step(-1); }
  if (ev.key === "ArrowDown" && settings.vertical) { ev.preventDefault(); player.step(1); }
});
if ("mediaSession" in navigator) {
  navigator.mediaSession.setActionHandler("play", () => player.resume());
  navigator.mediaSession.setActionHandler("pause", () => player.pause());
  navigator.mediaSession.setActionHandler("previoustrack", () => player.step(-1));
  navigator.mediaSession.setActionHandler("nexttrack", () => player.step(1));
}

// ------------------------------------------------------------ conversion dialog
let MODELS = null;
async function openConvertDialog() {
  const dlg = $("#convert-dialog");
  const modes = STATUS?.llm?.modes || {};
  $("#cv-mode").innerHTML = Object.entries(modes).map(([k, m]) => `<option value="${k}">${esc(m.label)}</option>`).join("");
  $("#cv-mode").value = R.work.lang === "ja" ? "modern" : "translate";
  $("#cv-model").value = settings.model || STATUS?.llm?.default_model || "";
  if (!MODELS) {
    try { MODELS = await api("/api/llm/models"); } catch { MODELS = []; }
    const suggested = STATUS?.llm?.suggested_models || [];
    const ordered = [...suggested.map((id) => MODELS.find((m) => m.id === id) || { id }), ...MODELS.filter((m) => !suggested.includes(m.id))];
    $("#cv-models").innerHTML = ordered.map((m) => `<option value="${esc(m.id)}">${m.prompt_per_m !== undefined ? `$${m.prompt_per_m.toFixed(2)} / $${m.completion_per_m.toFixed(2)} per 1M` : ""}</option>`).join("");
  }
  renderVariantList();
  updateEstimate();
  if (!STATUS?.llm?.configured) $("#cv-estimate").innerHTML = `<span class="msg err">OPENROUTER_API_KEY が設定されていません。.env に設定してから再起動してください。</span>`;
  dlg.showModal();
}
async function updateEstimate() {
  const mode = $("#cv-mode").value;
  const m = MODELS?.find((x) => x.id === $("#cv-model").value);
  $("#cv-price").textContent = m ? `入力 $${m.prompt_per_m.toFixed(2)} ／ 出力 $${m.completion_per_m.toFixed(2)}（100万トークンあたり）` : "";
  try {
    const est = await api(`/api/works/${encodeURIComponent(R.work.id)}/estimate?mode=${mode}`);
    // Rough, calibrated on 羅生門 with claude-haiku-5.5 (input ≈ 1.4 tok/char + prompt per
    // chunk, Japanese output ≈ 2.5 tok/char). Tokenizers differ, so treat it as an order of magnitude.
    const ja = (R.work.lang || "ja").startsWith("ja");
    const inTok = (ja ? est.chars * 1.4 : est.chars / 4) + est.chunks * 600;
    const outRatio = { modern: 1.0, translate: 1.0, abridge: 0.35, summary: 0.1 }[mode] || 1;
    const outTok = (ja ? est.chars : est.chars * 0.5) * 2.5 * outRatio;
    const cost = m ? (inTok * m.prompt_per_m + outTok * m.completion_per_m) / 1e6 : null;
    if (STATUS?.llm?.configured) {
      $("#cv-estimate").textContent = `${est.chunks} 回に分けて処理（約 ${est.chars.toLocaleString()} 字）` +
        (cost !== null ? ` ／ 費用の目安 約 $${cost.toFixed(cost < 1 ? 3 : 2)}（モデルにより上下します）` : "");
    }
  } catch (e) { $("#cv-estimate").textContent = e.message; }
}
function renderVariantList() {
  const vs = R.work.variants;
  $("#cv-variants").innerHTML = vs.length ? vs.map((v) => `<li data-id="${v.id}">
      <span class="info">${esc(v.mode_label)} — ${esc(v.model)} — ${v.done_chunks}/${v.total_chunks} ${esc(v.status)}${v.cost ? ` $${v.cost.toFixed(4)}` : ""}</span>
      ${["running", "queued"].includes(v.status) ? `<button type="button" data-act="stop">停止</button>` : ""}
      ${["paused", "error"].includes(v.status) ? `<button type="button" data-act="start">再開</button>` : ""}
      <button type="button" data-act="del">削除</button></li>`).join("")
    : `<li class="muted">まだありません</li>`;
}
$("#cv-variants").addEventListener("click", async (ev) => {
  const li = ev.target.closest("li[data-id]");
  const act = ev.target.dataset.act;
  if (!li || !act) return;
  const id = li.dataset.id;
  if (act === "del" && !confirm("この変換結果を削除しますか？")) return;
  if (act === "del") await api(`/api/variants/${id}`, { method: "DELETE" });
  else await api(`/api/variants/${id}/${act}`, { method: "POST" });
  R.work = await api("/api/works/" + encodeURIComponent(R.work.id));
  if (act === "del" && R.view === "v" + id) { R.view = "original"; await loadDoc(); }
  fillViewSelect();
  renderVariantList();
  updateProgress();
});
$("#cv-mode").addEventListener("change", updateEstimate);
$("#cv-model").addEventListener("change", updateEstimate);
$("#r-convert").addEventListener("click", openConvertDialog);
$("#convert-form").addEventListener("submit", async (ev) => {
  if (ev.submitter?.value !== "start") return;
  ev.preventDefault();
  saveSetting("model", $("#cv-model").value);
  try {
    const v = await api(`/api/works/${encodeURIComponent(R.work.id)}/variants`, { method: "POST", json: {
      mode: $("#cv-mode").value, model: $("#cv-model").value, instructions: $("#cv-inst").value,
    } });
    $("#convert-dialog").close();
    R.work = await api("/api/works/" + encodeURIComponent(R.work.id));
    R.view = "v" + v.id;
    fillViewSelect();
    player.stop();
    await loadDoc();
    player.setCurrent(0, true);
  } catch (e) { alert(e.message); }
});

// ------------------------------------------------------------ boot
refreshStatus();
setInterval(refreshStatus, 30000);
route();
