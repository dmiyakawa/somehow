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
  if (view === "search") { $("#view-search").hidden = false; if (!B.inited) { B.inited = true; showTab("keyword"); } }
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

// ------------------------------------------------------------ search & browse
const currentSource = () => document.querySelector("input[name=source]:checked").value;
const B = { tab: "keyword", lastQuery: null, offset: 0, aiSeen: [] };
const KANA = ["あ", "か", "さ", "た", "な", "は", "ま", "や", "ら", "わ", "他"];

function showTab(tab) {
  const src = currentSource();
  const btn = document.querySelector(`#browse-tabs button[data-tab="${tab}"]`);
  if (!btn || (btn.dataset.src && btn.dataset.src !== src)) tab = "keyword";
  B.tab = tab;
  document.querySelectorAll("#browse-tabs button").forEach((b) => {
    b.hidden = !!b.dataset.src && b.dataset.src !== src;
    b.classList.toggle("active", b.dataset.tab === tab);
  });
  document.querySelectorAll(".tab-pane").forEach((p) => (p.hidden = p.dataset.pane !== tab));
  clearResults();
  if (tab === "persons") loadPersons();
  if (tab === "ndc") loadNdc();
  if (tab === "shelves") loadShelves();
  if (tab === "ai") prepareAi();
}
$("#browse-tabs").addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-tab]");
  if (b) showTab(b.dataset.tab);
});
document.querySelectorAll("input[name=source]").forEach((r) => r.addEventListener("change", () => {
  const src = currentSource();
  $("#search-lang").hidden = src !== "gutenberg";
  $("#search-q").placeholder = src === "aozora" ? "作品名・著者名（ひらがな可）" : "Title, author or subject";
  $("#ai-results").innerHTML = "";
  B.aiSeen = [];
  showTab(B.tab);
  refreshStatus();
}));
$("#search-lang").addEventListener("change", () => { if (B.tab === "shelves") loadShelves(); if (B.lastQuery) runQuery(B.lastQuery); });

function kanaButtons(el, onPick) {
  el.innerHTML = KANA.map((k) => `<button type="button" data-k="${k}">${k}</button>`).join("");
  el.onclick = (ev) => {
    const b = ev.target.closest("button[data-k]");
    if (!b) return;
    el.querySelectorAll("button").forEach((x) => x.classList.toggle("active", x === b));
    onPick(b.dataset.k);
  };
}
kanaButtons($("#person-rows"), (k) => { B.personRow = k; loadPersons(); });
kanaButtons($("#title-rows"), (k) => runQuery({ initial: k }, `作品名：${k}行`));
$("#person-translators").addEventListener("change", () => loadPersons());

async function loadPersons() {
  const k = B.personRow || "あ";
  if (!B.personRow) $("#person-rows button").classList.add("active");
  const role = $("#person-translators").checked ? "翻訳者" : "著者";
  $("#person-list").innerHTML = `<li class="muted">読み込んでいます…</li>`;
  const persons = await api(`/api/browse/aozora/persons?initial=${encodeURIComponent(k)}&role=${encodeURIComponent(role)}`);
  $("#person-list").innerHTML = persons.map((p) => {
    const life = p.born || p.died ? ` <span class="n">${esc(p.born)}–${esc(p.died)}</span>` : "";
    return `<li><a href="#" data-person="${esc(p.name)}">${esc(p.name)}<span class="n">${p.count}</span>${life}</a></li>`;
  }).join("") || `<li class="muted">いません</li>`;
}
$("#person-list").addEventListener("click", (ev) => {
  const a = ev.target.closest("a[data-person]");
  if (!a) return;
  ev.preventDefault();
  $("#person-list").querySelectorAll("li").forEach((li) => li.classList.toggle("active", li.contains(a)));
  runQuery({ person: a.dataset.person }, `${a.dataset.person} の作品`);
});

async function loadNdc() {
  const list = await api("/api/browse/aozora/ndc");
  $("#ndc-list").innerHTML = list.map((c) =>
    `<li><a href="#" data-ndc="${esc(c.code)}">${esc(c.code)} ${esc(c.label)}<span class="n">${c.count}</span></a></li>`).join("");
}
$("#ndc-list").addEventListener("click", (ev) => {
  const a = ev.target.closest("a[data-ndc]");
  if (!a) return;
  ev.preventDefault();
  $("#ndc-list").querySelectorAll("li").forEach((li) => li.classList.toggle("active", li.contains(a)));
  runQuery({ ndc: a.dataset.ndc }, `分類 ${a.textContent.replace(/\d+$/, "")}`);
});

let SHELVES = [];
async function loadShelves() {
  $("#shelf-list").innerHTML = `<li class="muted">読み込んでいます…</li>`;
  SHELVES = await api(`/api/browse/gutenberg/shelves?lang=${$("#search-lang").value}`);
  renderShelves();
}
function renderShelves() {
  const f = $("#shelf-filter").value.toLowerCase();
  $("#shelf-list").innerHTML = SHELVES.filter((x) => !f || x.name.toLowerCase().includes(f)).map((x) =>
    `<li><a href="#" data-shelf="${esc(x.name)}">${esc(x.name)}<span class="n">${x.count}</span></a></li>`).join("");
}
$("#shelf-filter").addEventListener("input", renderShelves);
$("#shelf-list").addEventListener("click", (ev) => {
  const a = ev.target.closest("a[data-shelf]");
  if (!a) return;
  ev.preventDefault();
  $("#shelf-list").querySelectorAll("li").forEach((li) => li.classList.toggle("active", li.contains(a)));
  runQuery({ shelf: a.dataset.shelf }, `書棚：${a.dataset.shelf}`);
});

function clearResults() {
  B.lastQuery = null;
  $("#search-results").innerHTML = "";
  $("#results-title").hidden = true;
  $("#search-count").textContent = "";
  $("#search-more").hidden = true;
}

function resultRow(src, r) {
  const role = r.role && r.role !== "著者" ? `<span class="badge">${esc(r.role)}</span>` : "";
  const card = r.card_url ? ` <a class="small" href="${esc(r.card_url)}" target="_blank" rel="noreferrer">図書カード</a>` : "";
  const extra = src === "gutenberg" && r.bookshelves ? `<div class="muted small">${esc(r.bookshelves.split(";").slice(0, 3).join(" / "))}</div>` : "";
  return `<tr>
    <td>${esc(r.title)}${card}${extra}</td>
    <td>${esc(r.author)}${role}${r.others ? `<div class="muted small">${esc(r.others)}</div>` : ""}</td>
    <td class="muted small">${esc(r.kana_type || r.lang || "")}</td>
    <td class="act"><button data-src="${src}" data-id="${esc(r.work_id)}">読む</button></td>
  </tr>`;
}

async function runQuery(params, title, append = false) {
  const src = currentSource();
  if (!append) { B.offset = 0; B.lastQuery = params; B.lastTitle = title; }
  const qs = new URLSearchParams({ source: src, offset: B.offset, limit: 100, ...params });
  if (src === "gutenberg") qs.set("lang", $("#search-lang").value);
  if (!append) $("#search-results").innerHTML = `<tr><td class="muted">読み込んでいます…</td></tr>`;
  try {
    const res = await api("/api/search?" + qs);
    const html = res.results.map((r) => resultRow(src, r)).join("");
    if (append) $("#search-results").insertAdjacentHTML("beforeend", html);
    else $("#search-results").innerHTML = html || `<tr><td class="muted">見つかりませんでした</td></tr>`;
    B.offset = res.offset + res.results.length;
    $("#results-title").hidden = !B.lastTitle;
    $("#results-title").textContent = B.lastTitle || "";
    $("#search-count").textContent = res.total ? `${res.total.toLocaleString()} 件中 ${B.offset.toLocaleString()} 件を表示` : "";
    $("#search-more").hidden = !res.more;
    refreshStatus();
  } catch (e) {
    $("#search-results").innerHTML = `<tr><td class="msg err">${esc(e.message)}</td></tr>`;
  }
}
$("#search-more").addEventListener("click", () => B.lastQuery && runQuery(B.lastQuery, B.lastTitle, true));
$("#search-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  runQuery({ q: $("#search-q").value }, "");
});

async function importAndOpen(btn, src, id) {
  btn.disabled = true;
  btn.textContent = "取得中…";
  try {
    const w = await api("/api/works", { method: "POST", json: { source: src, source_id: id } });
    location.hash = "#/reader/" + encodeURIComponent(w.id);
  } catch (e) {
    btn.textContent = "失敗";
    alert(e.message);
  }
}
$("#search-results").addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-id]");
  if (b) importAndOpen(b, b.dataset.src, b.dataset.id);
});

// AI recommendations
async function ensureModels() {
  if (MODELS) return;
  try { MODELS = await api("/api/llm/models"); } catch { MODELS = []; }
  const suggested = STATUS?.llm?.suggested_models || [];
  const ordered = [...suggested.map((id) => MODELS.find((m) => m.id === id) || { id }), ...MODELS.filter((m) => !suggested.includes(m.id))];
  $("#cv-models").innerHTML = ordered.map((m) => `<option value="${esc(m.id)}">${m.prompt_per_m !== undefined ? `$${m.prompt_per_m.toFixed(2)} / $${m.completion_per_m.toFixed(2)} per 1M` : ""}</option>`).join("");
}
function prepareAi() {
  $("#ai-model").value = settings.model || STATUS?.llm?.default_model || "";
  ensureModels();
  if (!STATUS?.llm?.configured) $("#ai-info").innerHTML = `<span class="msg err">OPENROUTER_API_KEY が設定されていません</span>`;
}
async function askAi(more) {
  const src = currentSource();
  const request = $("#ai-request").value.trim();
  if (!request) return;
  saveSetting("model", $("#ai-model").value);
  if (!more) { B.aiSeen = []; $("#ai-results").innerHTML = ""; }
  $("#ai-submit").disabled = $("#ai-more").disabled = true;
  $("#ai-info").textContent = "考えています…（数十秒かかることがあります）";
  try {
    const res = await api("/api/recommend", { method: "POST", json: { source: src, request, model: $("#ai-model").value, exclude: B.aiSeen } });
    for (const it of [...res.found, ...res.missing]) B.aiSeen.push(it.title);
    const html = res.found.map((it) => {
      const [first, ...others] = it.matches;
      const alt = others.length ? `<span class="muted small">（ほかの版: ${others.map((m) => `<a href="#" data-src="${src}" data-id="${esc(m.work_id)}">${esc(m.kana_type || m.lang || m.work_id)}</a>`).join("、")}）</span>` : "";
      return `<li>
        <div><strong>${esc(first.title)}</strong> — ${esc(first.author)} <span class="badge">${esc(first.kana_type || first.lang || "")}</span>
          <button data-src="${src}" data-id="${esc(first.work_id)}">読む</button> ${alt}</div>
        <div class="reason">${esc(it.reason)}</div>
      </li>`;
    }).join("") + (res.missing.length ? `<li class="missing small">カタログで見つからなかった提案: ${res.missing.map((m) => esc(`${m.title}（${m.author}）`)).join("、")}</li>` : "");
    $("#ai-results").insertAdjacentHTML("beforeend", html);
    $("#ai-info").textContent = `${res.found.length} 件見つかりました` + (res.cost ? `（費用 $${Number(res.cost).toFixed(4)}）` : "");
    $("#ai-more").hidden = false;
  } catch (e) {
    $("#ai-info").innerHTML = `<span class="msg err">${esc(e.message)}</span>`;
  }
  $("#ai-submit").disabled = $("#ai-more").disabled = false;
}
$("#ai-form").addEventListener("submit", (ev) => { ev.preventDefault(); askAi(false); });
$("#ai-more").addEventListener("click", () => askAi(true));
$("#ai-results").addEventListener("click", (ev) => {
  const el = ev.target.closest("[data-id]");
  if (!el) return;
  ev.preventDefault();
  importAndOpen(el, el.dataset.src, el.dataset.id);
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
async function loadPronAll() {
  const all = await api("/api/pron");
  $("#pron-all").innerHTML = all.length ? `<tr><th>表記</th><th>読み</th><th>範囲</th><th></th></tr>` + all.map((p) => `<tr>
      <td>${esc(p.surface)}</td><td>${esc(p.reading)}</td><td class="muted">${p.work_id ? esc(p.title || p.work_id) : "すべての作品"}</td>
      <td class="act"><button data-del="${p.id}">削除</button></td></tr>`).join("") : "";
}
$("#pron-all").addEventListener("click", async (ev) => {
  const b = ev.target.closest("button[data-del]");
  if (!b) return;
  await api(`/api/pron/${b.dataset.del}`, { method: "DELETE" });
  loadPronAll();
});
$("#pron-global").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  await api("/api/pron", { method: "POST", json: { work_id: "", surface: $("#pg-surface").value, reading: $("#pg-reading").value } });
  $("#pg-surface").value = $("#pg-reading").value = "";
  loadPronAll();
});

function loadSettingsView() {
  loadPronAll();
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
  const token = (R.openToken = (R.openToken || 0) + 1);
  $("#r-text").innerHTML = "";
  $("#r-title").textContent = $("#r-author").textContent = "";
  $("#r-progress").hidden = true;
  R.sents = [];
  const work = await api("/api/works/" + encodeURIComponent(workId));
  if (token !== R.openToken) return; // another work was opened meanwhile
  R.work = work;
  await loadPron();
  $("#r-title").textContent = R.work.title;
  $("#r-author").textContent = R.work.author;
  applyTextStyle();
  await loadVoices();
  const pos = R.work.position || { view: "original", sentence: 0 };
  R.view = R.work.variants.some((v) => "v" + v.id === pos.view) ? pos.view : "original";
  fillViewSelect();
  await loadDoc();
  if (token !== R.openToken) return;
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
  const workId = R.work.id;
  const doc = await api(`/api/works/${encodeURIComponent(workId)}/doc${q}`);
  if (R.work.id !== workId) return;
  R.doc = doc;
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

// ------------------------------------------------------------ table of contents
$("#r-toc").addEventListener("click", () => {
  const items = [];
  R.doc.blocks.forEach((b) => {
    if (b.kind !== "h") return;
    const first = b.sents.find((x) => x.i !== null);
    let i = first ? first.i : null;
    if (i === null) return;
    items.push({ i, level: b.level, text: b.sents.map((x) => x.plain).join(" ") });
  });
  $("#toc-list").innerHTML = items.map((it) =>
    `<li class="l${Math.min(it.level, 3)}"><a href="#" data-i="${it.i}">${esc(it.text)}</a></li>`).join("");
  $("#toc-empty").hidden = items.length > 0;
  $("#toc-dialog").showModal();
});
$("#toc-list").addEventListener("click", (ev) => {
  const a = ev.target.closest("a[data-i]");
  if (!a) return;
  ev.preventDefault();
  $("#toc-dialog").close();
  const i = Number(a.dataset.i);
  if (player.playing) player.playFrom(i); else player.setCurrent(i, true);
});

// ------------------------------------------------------------ reading corrections
R.pron = [];
async function loadPron() {
  R.pron = await api(`/api/pron?work_id=${encodeURIComponent(R.work.id)}`);
}
// Replace surfaces with readings, longest first; entries of this work win over global ones.
function applyPron(text, extra) {
  const map = new Map();
  for (const p of R.pron) if (!p.work_id) map.set(p.surface, p.reading);
  for (const p of R.pron) if (p.work_id) map.set(p.surface, p.reading);
  if (extra) map.set(extra.surface, extra.reading);
  const keys = [...map.keys()].filter(Boolean).sort((a, b) => b.length - a.length);
  if (!keys.length || !text) return text;
  const re = new RegExp(keys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  return text.replace(re, (m) => map.get(m));
}

const PR = { i: -1 };
function selectionText() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return "";
  const frag = sel.getRangeAt(0).cloneContents();
  frag.querySelectorAll("rt, rp").forEach((e) => e.remove());
  return frag.textContent.replace(/\s+/g, "").trim();
}
function sentenceOfSelection() {
  const sel = window.getSelection();
  const node = sel?.anchorNode;
  const el = node && (node.nodeType === 1 ? node : node.parentElement)?.closest(".s");
  return el ? Number(el.dataset.i) : player.cur;
}
document.addEventListener("selectionchange", () => {
  const btn = $("#sel-pron");
  const t = selectionText();
  const sel = window.getSelection();
  const inText = sel?.anchorNode && $("#r-text").contains(sel.anchorNode);
  if (!t || !inText || t.length > 30 || $("#view-reader").hidden) { btn.hidden = true; return; }
  const r = sel.getRangeAt(0).getBoundingClientRect();
  btn.style.left = `${r.left + window.scrollX}px`;
  btn.style.top = `${r.bottom + window.scrollY + 6}px`;
  btn.hidden = false;
});
$("#sel-pron").addEventListener("mousedown", (ev) => ev.preventDefault()); // keep the selection
$("#sel-pron").addEventListener("click", () => {
  const surface = selectionText();
  openPronDialog(sentenceOfSelection(), surface);
  $("#sel-pron").hidden = true;
});
$("#p-pron").addEventListener("click", () => openPronDialog(Math.max(0, player.cur), ""));

function rubyReadingFor(i, surface) {
  // if the selection is exactly a ruby base in this sentence, offer its ruby as the reading
  const el = document.querySelector(`#r-text .s[data-i="${i}"]`);
  for (const rb of el ? el.querySelectorAll("ruby") : []) {
    const base = [...rb.childNodes].filter((n) => n.nodeName !== "RT").map((n) => n.textContent).join("");
    if (base === surface) return rb.querySelector("rt")?.textContent || "";
  }
  return "";
}

function pendingPron() {
  const surface = $("#pr-surface").value.trim(), reading = $("#pr-reading").value.trim();
  return surface && reading ? { surface, reading } : null;
}
function renderPronPreview() {
  const base = R.sents[PR.i] ? (rubyForSpeech() ? R.sents[PR.i].reading : R.sents[PR.i].plain) : "";
  const p = pendingPron();
  const out = applyPron(base, p);
  $("#pr-sentence").innerHTML = p && p.reading ? esc(out).split(esc(p.reading)).join(`<mark>${esc(p.reading)}</mark>`) : esc(out);
}
function renderPronList() {
  $("#pr-list").innerHTML = R.pron.map((p) => `<li data-id="${p.id}">
      <span class="info">${esc(p.surface)} → ${esc(p.reading)} <span class="badge">${p.work_id ? "この作品" : "すべて"}</span></span>
      <button type="button" data-act="del">削除</button></li>`).join("") || `<li class="muted">まだありません</li>`;
}
function openPronDialog(i, surface) {
  PR.i = i;
  $("#pr-surface").value = surface;
  $("#pr-reading").value = surface ? rubyReadingFor(i, surface) : "";
  $("#pr-msg").textContent = "";
  $("#pr-suggestions").innerHTML = "";
  renderPronPreview();
  renderPronList();
  $("#pron-dialog").showModal();
  (surface ? $("#pr-reading") : $("#pr-surface")).focus();
}
$("#pr-surface").addEventListener("input", renderPronPreview);
$("#pr-reading").addEventListener("input", renderPronPreview);
$("#pr-listen").addEventListener("click", async () => {
  const s = R.sents[PR.i];
  if (!s) return;
  const text = applyPron(rubyForSpeech() ? s.reading : s.plain, pendingPron());
  $("#pr-msg").textContent = "合成しています…";
  try {
    const r = await api("/api/tts", { method: "POST", json: { ...player.params(), text } });
    const url = URL.createObjectURL(await r.blob());
    player.pause();
    const a = new Audio(url);
    a.playbackRate = settings.rate;
    a.play();
    a.onended = () => URL.revokeObjectURL(url);
    $("#pr-msg").textContent = "";
  } catch (e) { $("#pr-msg").textContent = e.message; }
});
async function savePron(surface, reading, scope) {
  await api("/api/pron", { method: "POST", json: { work_id: scope === "work" ? R.work.id : "", surface, reading } });
  await loadPron();
  renderPronList();
  renderPronPreview();
}
$("#pr-save").addEventListener("click", async () => {
  const p = pendingPron();
  if (!p) { $("#pr-msg").textContent = "表記と読みを入れてください"; return; }
  try {
    await savePron(p.surface, p.reading, $("#pr-scope").value);
    $("#pr-msg").textContent = "登録しました";
  } catch (e) { $("#pr-msg").textContent = e.message; }
});
$("#pr-list").addEventListener("click", async (ev) => {
  const li = ev.target.closest("li[data-id]");
  if (!li || ev.target.dataset.act !== "del") return;
  await api(`/api/pron/${li.dataset.id}`, { method: "DELETE" });
  await loadPron();
  renderPronList();
  renderPronPreview();
});
$("#pr-suggest").addEventListener("click", async () => {
  const s = R.sents[PR.i];
  if (!s) return;
  // the whole paragraph gives the model some context
  const block = R.doc.blocks[s.block];
  const text = block.sents.map((x) => x.plain).join("");
  $("#pr-suggestions").innerHTML = `<li class="muted">調べています…</li>`;
  try {
    const res = await api("/api/pron/suggest", { method: "POST", json: { text, model: settings.model || STATUS?.llm?.default_model } });
    const known = new Set(R.pron.map((p) => p.surface));
    $("#pr-suggestions").innerHTML = res.items.map((it) => `<li>
        <span class="info">${esc(it.surface)} → <strong>${esc(it.reading)}</strong> <span class="muted small">${esc(it.note)}</span></span>
        ${known.has(it.surface) ? `<span class="muted small">登録済み</span>` : `<button type="button" data-s="${esc(it.surface)}" data-r="${esc(it.reading)}">使う</button>`}
      </li>`).join("") || `<li class="muted">気になる語は見つかりませんでした</li>`;
    if (res.cost) $("#pr-msg").textContent = `費用 $${Number(res.cost).toFixed(4)}`;
  } catch (e) {
    $("#pr-suggestions").innerHTML = `<li class="msg err">${esc(e.message)}</li>`;
  }
});
$("#pr-suggestions").addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-s]");
  if (!b) return;
  $("#pr-surface").value = b.dataset.s;
  $("#pr-reading").value = b.dataset.r;
  renderPronPreview();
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
    return applyPron(rubyForSpeech() ? s.reading : s.plain);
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
  await ensureModels();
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
