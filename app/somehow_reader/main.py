from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
import time
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import llm
from .config import settings
from .db import DB
from .document import Document, render
from .sources import aozora, gutenberg

log = logging.getLogger("somehow-reader")
STATIC_DIR = Path(__file__).resolve().parent / "static"
DATA = settings.data_dir
WORKS_DIR = DATA / "works"
AUDIO_DIR = DATA / "audio"

db = DB(DATA / "reader.db")


def _work_path(work_id: str) -> Path:
    if not re.fullmatch(r"[a-z]+-[0-9A-Za-z_]+", work_id):
        raise HTTPException(400, "bad work id")
    return WORKS_DIR / f"{work_id}.json"


def load_doc(work_id: str) -> Document:
    p = _work_path(work_id)
    if not p.exists():
        raise HTTPException(404, "work not found")
    return Document.from_json(json.loads(p.read_text(encoding="utf-8")))


converter = llm.Converter(db, load_doc)
http: httpx.AsyncClient


@asynccontextmanager
async def lifespan(app: FastAPI):
    global http
    WORKS_DIR.mkdir(parents=True, exist_ok=True)
    AUDIO_DIR.mkdir(parents=True, exist_ok=True)
    http = httpx.AsyncClient(
        timeout=httpx.Timeout(120, connect=15),
        headers={"User-Agent": settings.user_agent},
        follow_redirects=True,
    )
    yield
    await http.aclose()


app = FastAPI(title="Somehow Reader", lifespan=lifespan)


@app.middleware("http")
async def same_origin_writes(request: Request, call_next):
    # The app is meant for localhost only; still refuse cross-site state changes.
    if request.method not in ("GET", "HEAD", "OPTIONS"):
        origin = request.headers.get("origin")
        host = request.headers.get("host", "")
        if origin and origin.split("://", 1)[-1] != host:
            return Response("cross-origin request refused", status_code=403)
    return await call_next(request)


# ---------------------------------------------------------------- status


async def _tts_health() -> dict:
    try:
        r = await http.get(f"{settings.tts_url}/health", timeout=3)
        return r.json()
    except Exception as e:  # noqa: BLE001
        return {"status": "unreachable", "error": f"{type(e).__name__}: {e}", "url": settings.tts_url}


@app.get("/api/status")
async def status() -> dict:
    catalogs = {r["source"]: r for r in db.query("SELECT * FROM catalog_meta")}
    return {
        "tts": await _tts_health(),
        "llm": {
            "configured": bool(settings.openrouter_api_key),
            "default_model": settings.default_model,
            "suggested_models": settings.suggested_models,
            "modes": {k: {"label": v["label"], "chunk_chars": v["chunk_chars"]} for k, v in llm.MODES.items()},
        },
        "catalogs": catalogs,
    }


# ---------------------------------------------------------------- catalogs

_catalog_locks = {"aozora": asyncio.Lock(), "gutenberg": asyncio.Lock()}


async def refresh_catalog(source: str) -> int:
    async with _catalog_locks[source]:
        if source == "aozora":
            r = await http.get(aozora.CATALOG_URL)
            r.raise_for_status()
            works, persons = await asyncio.to_thread(aozora.parse_catalog, r.content)
            db.replace_catalog("aozora", {"aozora_catalog": works, "aozora_persons": persons})
            return len(works)
        r = await http.get(gutenberg.CATALOG_URL)
        r.raise_for_status()
        rows = await asyncio.to_thread(gutenberg.parse_catalog, r.content)
        db.replace_catalog("gutenberg", {"gutenberg_catalog": rows})
        return len(rows)


async def ensure_catalog(source: str) -> None:
    _check_source(source)
    if not db.one("SELECT 1 FROM catalog_meta WHERE source=?", (source,)):
        await refresh_catalog(source)


def _check_source(source: str) -> None:
    if source not in ("aozora", "gutenberg"):
        raise HTTPException(400, "unknown source")


@app.post("/api/catalog/{source}/refresh")
async def catalog_refresh(source: str) -> dict:
    _check_source(source)
    return {"count": await refresh_catalog(source)}


@app.get("/api/search")
async def search(
    source: str,
    q: str = "",
    lang: str = "",
    ndc: str = "",
    shelf: str = "",
    person: str = "",
    initial: str = "",
    offset: int = 0,
    limit: int = 100,
) -> dict:
    """Keyword search and the browse lists (by NDC, bookshelf, person, initial of the title)."""
    await ensure_catalog(source)
    limit = max(1, min(limit, 500))
    offset = max(0, offset)
    terms = [t for t in re.split(r"\s+", q.strip()) if t]
    where, params = [], []
    if source == "aozora":
        for t in terms:
            where.append("(title LIKE ? OR author LIKE ? OR title_yomi LIKE ? OR author_yomi LIKE ?)")
            params += [f"%{t}%"] * 2 + [f"%{aozora.to_hiragana(t)}%"] * 2
        if ndc:
            # codes are space separated, e.g. "NDC 913" or "NDC K913 914"
            where.append("(' ' || ndc || ' ') LIKE ?")
            params.append(f"% {ndc} %")
        if person:
            where.append("work_id IN (SELECT work_id FROM aozora_persons WHERE name = ?)")
            params.append(person)
        if initial:
            chars = aozora.KANA_ROWS.get(initial, initial)
            where.append("substr(title_yomi, 1, 1) IN (%s)" % ",".join("?" * len(chars)))
            params += list(chars)
        sql = "SELECT * FROM aozora_catalog"
        order = " ORDER BY title_yomi, work_id" if (initial or person) else " ORDER BY author_yomi, title_yomi"
    else:
        for t in terms:
            where.append("(title LIKE ? OR author LIKE ? OR subjects LIKE ?)")
            params += [f"%{t}%"] * 3
        if lang:
            where.append("lang = ?")
            params.append(lang)
        if shelf:
            where.append("('; ' || bookshelves || ';') LIKE ?")
            params.append(f"%; {shelf};%")
        sql = "SELECT * FROM gutenberg_catalog"
        order = " ORDER BY CAST(work_id AS INTEGER)"
    if where:
        sql += " WHERE " + " AND ".join(where)
    total = db.one(sql.replace("SELECT *", "SELECT COUNT(*) AS n", 1), tuple(params))["n"]
    rows = db.query(sql + order + f" LIMIT {limit} OFFSET {offset}", tuple(params))
    if person and source == "aozora":
        roles = {
            r["work_id"]: r["role"]
            for r in db.query("SELECT work_id, role FROM aozora_persons WHERE name=?", (person,))
        }
        for r in rows:
            r["role"] = roles.get(r["work_id"], "")
    return {"results": rows, "total": total, "offset": offset, "more": offset + len(rows) < total}


@app.get("/api/browse/aozora/persons")
async def browse_persons(initial: str = "あ", role: str = "著者") -> list[dict]:
    """Persons whose reading starts with a kana row (あ, か, ...; 他 for the rest)."""
    await ensure_catalog("aozora")
    if initial in aozora.KANA_ROWS:
        chars = list(aozora.KANA_ROWS[initial])
        cond = "substr(yomi, 1, 1) IN (%s)" % ",".join("?" * len(chars))
    else:
        chars = [c for row in aozora.KANA_ROWS.values() for c in row]
        cond = "substr(yomi, 1, 1) NOT IN (%s)" % ",".join("?" * len(chars))
    return db.query(
        f"SELECT name, yomi, MAX(born) AS born, MAX(died) AS died, COUNT(DISTINCT work_id) AS count"
        f" FROM aozora_persons WHERE role = ? AND {cond} GROUP BY name, yomi ORDER BY yomi",
        (role, *chars),
    )


@app.get("/api/browse/aozora/ndc")
async def browse_ndc() -> list[dict]:
    await ensure_catalog("aozora")
    counts: dict[str, int] = {}
    for r in db.query("SELECT ndc FROM aozora_catalog"):
        for code in re.findall(r"K?\d{3}", r["ndc"] or ""):
            counts[code] = counts.get(code, 0) + 1
    out = [{"code": c, "label": aozora.ndc_label(c), "count": n} for c, n in counts.items() if n >= 3]
    out.sort(key=lambda x: (x["code"].startswith("K"), x["code"].lstrip("K")))
    return out


@app.get("/api/browse/gutenberg/shelves")
async def browse_shelves(lang: str = "") -> list[dict]:
    await ensure_catalog("gutenberg")
    counts: dict[str, int] = {}
    sql = "SELECT bookshelves FROM gutenberg_catalog"
    params: tuple = ()
    if lang:
        sql += " WHERE lang = ?"
        params = (lang,)
    for r in db.query(sql, params):
        for b in (r["bookshelves"] or "").split(";"):
            b = b.strip()
            if b:
                counts[b] = counts.get(b, 0) + 1
    return sorted(({"name": k, "count": v} for k, v in counts.items()), key=lambda x: x["name"])


class RecommendBody(BaseModel):
    source: str
    request: str = Field(min_length=1, max_length=2000)
    model: str = Field(min_length=1, max_length=200)
    exclude: list[str] = Field(default_factory=list, max_length=100)


def _norm(s: str) -> str:
    return re.sub(r"[\s　「」『』・,.，．:：;；'\"’”“()（）\-—]", "", s or "").lower()


def _match_recommendation(source: str, item: dict) -> list[dict]:
    """Find catalog rows for an LLM suggestion; titles must match, authors must overlap."""
    title = item["title"]
    if source == "aozora":
        yomi = aozora.to_hiragana(_norm(item.get("yomi", "")))
        rows = db.query(
            "SELECT * FROM aozora_catalog WHERE title LIKE ? OR (? != '' AND title_yomi = ?) LIMIT 50",
            (f"%{title.strip()}%", yomi, yomi),
        )
        nt = _norm(title)
        # the same title, or the same reading written differently (団栗 / どんぐり, むじな / 貉)
        rows = [r for r in rows if _norm(r["title"]).startswith(nt) or (yomi and r["title_yomi"] == yomi)]
        na = _norm(item["author"])
        if na:
            rows = [r for r in rows if na in _norm(r["author"] + r["others"]) or _norm(r["author"])[:2] in na]
        pref = {"新字新仮名": 0, "新字旧仮名": 1, "旧字新仮名": 2, "旧字旧仮名": 3}
        rows.sort(key=lambda r: (pref.get(r["kana_type"], 9), len(r["title"])))
    else:
        rows = db.query(
            "SELECT * FROM gutenberg_catalog WHERE title LIKE ? LIMIT 80", (f"%{title.strip()}%",)
        )
        surname = (item["author"].split() or [""])[-1].lower()
        if surname:
            rows = [r for r in rows if surname in r["author"].lower()]
        nt = _norm(title)
        rows.sort(key=lambda r: (not _norm(r["title"]).startswith(nt), r["lang"] != "en", int(r["work_id"])))
    return rows[:3]


@app.post("/api/recommend")
async def recommend(body: RecommendBody) -> dict:
    await ensure_catalog(body.source)
    if not settings.openrouter_api_key:
        raise HTTPException(400, "OPENROUTER_API_KEY が設定されていません")
    try:
        items, usage = await llm.recommend(body.source, body.request, body.model, body.exclude)
    except llm.LLMError as e:
        raise HTTPException(502, str(e)) from e
    found, missing = [], []
    for it in items:
        rows = _match_recommendation(body.source, it)
        (found if rows else missing).append({**it, "matches": rows})
    return {"found": found, "missing": missing, "cost": usage.get("cost")}


# ---------------------------------------------------------------- works


class ImportBody(BaseModel):
    source: str
    source_id: str = Field(pattern=r"^[0-9]+$")


def _work_row(work_id: str) -> dict:
    w = db.one("SELECT * FROM works WHERE id=?", (work_id,))
    if not w:
        raise HTTPException(404, "work not found")
    w["position"] = json.loads(w["position"]) if w["position"] else None
    w["variants"] = db.query(
        "SELECT * FROM variants WHERE work_id=? ORDER BY id", (work_id,)
    )
    for v in w["variants"]:
        v["mode_label"] = llm.MODES.get(v["mode"], {}).get("label", v["mode"])
    return w


@app.get("/api/works")
def list_works() -> list[dict]:
    rows = db.query("SELECT id FROM works ORDER BY COALESCE(opened_at, added_at) DESC")
    return [_work_row(r["id"]) for r in rows]


@app.post("/api/works")
async def import_work(body: ImportBody) -> dict:
    _check_source(body.source)
    work_id = f"{body.source}-{body.source_id}"
    if db.one("SELECT 1 FROM works WHERE id=?", (work_id,)):
        return _work_row(work_id)
    if body.source == "aozora":
        meta = db.one("SELECT * FROM aozora_catalog WHERE work_id=?", (body.source_id,))
        if not meta:
            raise HTTPException(404, "not in catalog")
        r = await http.get(meta["text_url"])
        r.raise_for_status()
        if meta["text_url"].lower().endswith(".zip"):
            text = aozora.extract_text(r.content, meta["text_encoding"])
        else:
            text = aozora.decode_bytes(r.content, meta["text_encoding"])
        doc = aozora.parse_text(text, title=meta["title"], author=meta["author"])
        kana_type, url, card_url, lang = meta["kana_type"], meta["text_url"], meta["card_url"], "ja"
    else:
        meta = db.one("SELECT * FROM gutenberg_catalog WHERE work_id=?", (body.source_id,))
        if not meta:
            raise HTTPException(404, "not in catalog")
        url = gutenberg.text_url(body.source_id)
        r = await http.get(url)
        r.raise_for_status()
        lang = (meta["lang"] or "en").split(";")[0].strip()
        doc = gutenberg.parse_text(
            r.content.decode("utf-8", errors="replace"),
            title=meta["title"],
            author=meta["author"],
            lang=lang,
        )
        kana_type = ""
        card_url = f"https://www.gutenberg.org/ebooks/{body.source_id}"
    rendered = render(doc)
    _work_path(work_id).write_text(json.dumps(doc.to_json(), ensure_ascii=False), encoding="utf-8")
    db.execute(
        "INSERT INTO works (id, source, source_id, title, author, lang, kana_type, url, card_url,"
        " added_at, sentence_count) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        (
            work_id, body.source, body.source_id, doc.title, doc.author, lang, kana_type,
            url, card_url, time.time(), rendered["sentence_count"],
        ),
    )
    return _work_row(work_id)


@app.get("/api/works/{work_id}")
def get_work(work_id: str) -> dict:
    db.execute("UPDATE works SET opened_at=? WHERE id=?", (time.time(), work_id))
    return _work_row(work_id)


@app.delete("/api/works/{work_id}")
async def delete_work(work_id: str) -> dict:
    _work_row(work_id)
    for v in db.query("SELECT id FROM variants WHERE work_id=?", (work_id,)):
        converter.stop(v["id"])
        db.execute("DELETE FROM variant_chunks WHERE variant_id=?", (v["id"],))
    db.execute("DELETE FROM variants WHERE work_id=?", (work_id,))
    db.execute("DELETE FROM pron_dict WHERE work_id=?", (work_id,))
    db.execute("DELETE FROM works WHERE id=?", (work_id,))
    _work_path(work_id).unlink(missing_ok=True)
    return {"deleted": work_id}


@app.get("/api/works/{work_id}/doc")
def get_doc(work_id: str, variant: int | None = None) -> dict:
    doc = load_doc(work_id)
    if variant is None:
        return render(doc)
    v = db.one("SELECT * FROM variants WHERE id=? AND work_id=?", (variant, work_id))
    if not v:
        raise HTTPException(404, "variant not found")
    rows = db.query("SELECT * FROM variant_chunks WHERE variant_id=?", (variant,))
    return render(llm.variant_document(doc, v, rows))


class PositionBody(BaseModel):
    view: str = "original"
    sentence: int = 0


@app.put("/api/works/{work_id}/position")
def put_position(work_id: str, body: PositionBody) -> dict:
    db.execute(
        "UPDATE works SET position=? WHERE id=?",
        (json.dumps(body.model_dump()), work_id),
    )
    return {"ok": True}


# ---------------------------------------------------------------- variants (LLM)


class VariantBody(BaseModel):
    mode: str
    model: str = Field(min_length=1, max_length=200)
    instructions: str = Field(default="", max_length=2000)


@app.post("/api/works/{work_id}/variants")
async def create_variant(work_id: str, body: VariantBody) -> dict:
    _work_row(work_id)
    if body.mode not in llm.MODES:
        raise HTTPException(400, "unknown mode")
    if not settings.openrouter_api_key:
        raise HTTPException(400, "OPENROUTER_API_KEY が設定されていません（.env を確認してください）")
    vid = converter.create(work_id, body.mode, body.model, body.instructions)
    converter.start(vid)
    return db.one("SELECT * FROM variants WHERE id=?", (vid,))


@app.get("/api/works/{work_id}/estimate")
def estimate(work_id: str, mode: str) -> dict:
    if mode not in llm.MODES:
        raise HTTPException(400, "unknown mode")
    doc = load_doc(work_id)
    chunks = llm.make_chunks(doc, llm.MODES[mode]["chunk_chars"])
    return {"chunks": len(chunks), "chars": sum(len(c[2]) for c in chunks)}


@app.post("/api/variants/{vid}/start")
async def start_variant(vid: int) -> dict:
    if not db.one("SELECT 1 FROM variants WHERE id=?", (vid,)):
        raise HTTPException(404, "variant not found")
    converter.start(vid)
    return {"ok": True}


@app.post("/api/variants/{vid}/stop")
async def stop_variant(vid: int) -> dict:
    converter.stop(vid)
    return {"ok": True}


@app.delete("/api/variants/{vid}")
async def delete_variant(vid: int) -> dict:
    converter.stop(vid)
    db.execute("DELETE FROM variant_chunks WHERE variant_id=?", (vid,))
    db.execute("DELETE FROM variants WHERE id=?", (vid,))
    return {"deleted": vid}


_models_cache: dict = {"at": 0, "data": []}


@app.get("/api/llm/models")
async def llm_models() -> list[dict]:
    if time.time() - _models_cache["at"] > 3600:
        r = await http.get(f"{settings.openrouter_base}/models")
        r.raise_for_status()
        out = []
        for m in r.json().get("data", []):
            p = m.get("pricing") or {}
            try:
                prompt = float(p.get("prompt") or 0) * 1e6
                completion = float(p.get("completion") or 0) * 1e6
            except ValueError:
                prompt = completion = 0
            out.append(
                {
                    "id": m["id"],
                    "name": m.get("name", m["id"]),
                    "prompt_per_m": prompt,
                    "completion_per_m": completion,
                    "context": m.get("context_length"),
                }
            )
        out.sort(key=lambda m: m["id"])
        _models_cache.update(at=time.time(), data=out)
    return _models_cache["data"]


# ---------------------------------------------------------------- reading corrections


class PronBody(BaseModel):
    work_id: str = Field(default="", max_length=100)  # "" applies to every work
    surface: str = Field(min_length=1, max_length=60)
    reading: str = Field(min_length=1, max_length=120)


@app.get("/api/pron")
def list_pron(work_id: str | None = None) -> list[dict]:
    """Corrections for one work (its own plus the global ones), or all of them."""
    if work_id is None:
        return db.query(
            "SELECT p.*, w.title FROM pron_dict p LEFT JOIN works w ON w.id = p.work_id"
            " ORDER BY p.work_id, p.surface"
        )
    return db.query(
        "SELECT * FROM pron_dict WHERE work_id IN ('', ?) ORDER BY work_id, surface", (work_id,)
    )


@app.post("/api/pron")
def add_pron(body: PronBody) -> dict:
    if body.work_id:
        _work_row(body.work_id)
    db.execute(
        "INSERT INTO pron_dict (work_id, surface, reading, created_at) VALUES (?,?,?,?)"
        " ON CONFLICT (work_id, surface) DO UPDATE SET reading=excluded.reading",
        (body.work_id, body.surface.strip(), body.reading.strip(), time.time()),
    )
    return db.one(
        "SELECT * FROM pron_dict WHERE work_id=? AND surface=?", (body.work_id, body.surface.strip())
    )


@app.delete("/api/pron/{pid}")
def delete_pron(pid: int) -> dict:
    db.execute("DELETE FROM pron_dict WHERE id=?", (pid,))
    return {"deleted": pid}


class PronSuggestBody(BaseModel):
    text: str = Field(min_length=1, max_length=4000)
    model: str = Field(min_length=1, max_length=200)


@app.post("/api/pron/suggest")
async def suggest_pron(body: PronSuggestBody) -> dict:
    if not settings.openrouter_api_key:
        raise HTTPException(400, "OPENROUTER_API_KEY が設定されていません")
    try:
        items, usage = await llm.suggest_readings(body.text, body.model)
    except llm.LLMError as e:
        raise HTTPException(502, str(e)) from e
    return {"items": items, "cost": usage.get("cost")}


# ---------------------------------------------------------------- TTS


class TTSBody(BaseModel):
    text: str = Field(min_length=1, max_length=400)
    voice_id: str | None = None
    caption: str | None = None
    seed: int | None = 1234
    num_steps: int | None = Field(default=None, ge=1, le=100)
    duration_scale: float = Field(default=1.0, ge=0.5, le=2.0)


_tts_locks: dict[str, asyncio.Lock] = {}


@app.post("/api/tts")
async def tts(body: TTSBody) -> Response:
    """Synthesize through the TTS server; results are cached on disk by request."""
    payload = body.model_dump()
    key = hashlib.sha256(json.dumps(payload, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
    path = AUDIO_DIR / key[:2] / f"{key}.wav"
    if path.exists():
        return FileResponse(path, media_type="audio/wav", headers={"X-Cache": "hit"})
    lock = _tts_locks.setdefault(key, asyncio.Lock())
    try:
        async with lock:  # concurrent requests for the same sentence synthesize once
            if not path.exists():
                try:
                    r = await http.post(f"{settings.tts_url}/v1/synthesize", json=payload)
                except httpx.HTTPError as e:
                    raise HTTPException(502, f"TTS サーバーに接続できません: {e}") from e
                if r.status_code != 200:
                    raise HTTPException(502 if r.status_code < 400 else r.status_code, r.text[:300])
                path.parent.mkdir(parents=True, exist_ok=True)
                tmp = path.with_suffix(".tmp")
                tmp.write_bytes(r.content)
                os.replace(tmp, path)
    finally:
        if not lock.locked():
            _tts_locks.pop(key, None)
    return FileResponse(path, media_type="audio/wav", headers={"X-Cache": "miss"})


async def _tts_proxy(method: str, path: str, **kw) -> Response:
    try:
        r = await http.request(method, f"{settings.tts_url}{path}", **kw)
    except httpx.HTTPError as e:
        raise HTTPException(502, f"TTS サーバーに接続できません: {e}") from e
    return Response(r.content, status_code=r.status_code, media_type=r.headers.get("content-type"))


@app.get("/api/voices")
async def voices() -> Response:
    return await _tts_proxy("GET", "/v1/voices")


class VoiceDesignBody(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    caption: str = Field(min_length=1, max_length=300)
    sample_text: str | None = Field(default=None, max_length=300)
    seed: int | None = None


@app.post("/api/voices")
async def design_voice(body: VoiceDesignBody) -> Response:
    return await _tts_proxy("POST", "/v1/voices", json=body.model_dump(exclude_none=True))


@app.post("/api/voices/upload")
async def upload_voice(name: str = Form(...), caption: str = Form(""), file: UploadFile = File(...)) -> Response:
    data = await file.read()
    return await _tts_proxy(
        "POST",
        "/v1/voices/upload",
        data={"name": name, "caption": caption},
        files={"file": (file.filename or "ref.wav", data, file.content_type or "application/octet-stream")},
    )


@app.get("/api/voices/{voice_id}/sample.wav")
async def voice_sample(voice_id: str) -> Response:
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", voice_id):
        raise HTTPException(400, "bad voice id")
    return await _tts_proxy("GET", f"/v1/voices/{voice_id}/sample.wav")


@app.delete("/api/voices/{voice_id}")
async def delete_voice(voice_id: str) -> Response:
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", voice_id):
        raise HTTPException(400, "bad voice id")
    return await _tts_proxy("DELETE", f"/v1/voices/{voice_id}")


# ---------------------------------------------------------------- static


@app.get("/")
def index() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/favicon.ico", include_in_schema=False)
def favicon() -> FileResponse:
    return FileResponse(STATIC_DIR / "favicon.svg", media_type="image/svg+xml")


app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


def run() -> None:
    import uvicorn

    logging.basicConfig(level=logging.INFO)
    uvicorn.run(
        app,
        host=os.environ.get("APP_HOST", "127.0.0.1"),
        port=int(os.environ.get("APP_PORT", "8770")),
    )


if __name__ == "__main__":
    run()
