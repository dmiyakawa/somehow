"""Modern-Japanese rendering, translation, abridgement and summaries via OpenRouter."""

from __future__ import annotations

import asyncio
import logging
import json
import re
import time

import httpx

from .config import settings
from .db import DB
from .document import Block, Document, paragraphs_of

log = logging.getLogger(__name__)

MODES: dict[str, dict] = {
    "modern": {
        "label": "現代語訳",
        "chunk_chars": 1500,
        "task": (
            "原文の内容・語り口・段落の区切りをできるだけ保ったまま、現代の日本語"
            "（新字体・現代仮名遣い・現代の語彙）に訳してください。省略や要約はしないでください。"
            "原文がすでに現代の日本語に近い場合も、旧字・旧仮名・難読語は現代の表記に改めてください。"
        ),
    },
    "translate": {
        "label": "日本語訳（全訳）",
        "chunk_chars": 3000,
        "task": (
            "原文を自然で読みやすい日本語に全訳してください。省略や要約はせず、段落の区切りを保ってください。"
        ),
    },
    "abridge": {
        "label": "抄訳",
        "chunk_chars": 4000,
        "task": (
            "筋の流れと重要な描写・台詞を残しつつ、分量を原文のおよそ三分の一に縮めた抄訳を、"
            "現代の日本語で書いてください。原文が外国語の場合も日本語で書いてください。"
        ),
    },
    "summary": {
        "label": "要約",
        "chunk_chars": 8000,
        "task": (
            "この部分で起きたこと・述べられていることを、現代の日本語で一〜三段落程度に要約してください。"
            "原文が外国語の場合も日本語で書いてください。"
        ),
    },
}

HEADING_MARK = "■"


def system_prompt(doc: Document, mode: str, instructions: str) -> str:
    m = MODES[mode]
    rules = [
        f"作品『{doc.title}』（{doc.author}）の本文の一部が、先頭から順に渡されます。",
        m["task"],
        "出力は書き直した本文だけにしてください。前置き・後書き・訳注・Markdown の記法は付けません。",
        "段落と段落の間は空行で区切ります。",
        f"「{HEADING_MARK}」で始まる行は見出しです。出力でも行頭に「{HEADING_MARK}」を付けて独立した行にしてください。",
        "出力は音声で読み上げられます。括弧書きの読み仮名や補足、記号の多用は避けてください。",
    ]
    if instructions.strip():
        rules.append("追加の指示: " + instructions.strip())
    return "あなたは古典・近代文学を現代の読者に届ける翻訳者・編集者です。\n" + "\n".join(
        f"- {r}" for r in rules
    )


def make_chunks(doc: Document, chunk_chars: int) -> list[tuple[int, int, str]]:
    """Group consecutive blocks into chunks: (first block, last block, input text)."""
    chunks: list[tuple[int, int, str]] = []
    cur: list[tuple[int, str]] = []
    size = 0
    for i, text in paragraphs_of(doc):
        b = doc.blocks[i]
        line = f"{HEADING_MARK}{text}" if b.kind == "h" else text
        if cur and size + len(line) > chunk_chars:
            chunks.append((cur[0][0], cur[-1][0], "\n\n".join(t for _, t in cur)))
            cur, size = [], 0
        cur.append((i, line))
        size += len(line)
    if cur:
        chunks.append((cur[0][0], cur[-1][0], "\n\n".join(t for _, t in cur)))
    return chunks


def output_blocks(text: str) -> list[Block]:
    blocks = []
    for para in re.split(r"\n\s*\n|\n", text.strip()):
        para = para.strip()
        if not para:
            continue
        if para.startswith(HEADING_MARK):
            blocks.append(Block("h", [("t", para.lstrip(HEADING_MARK).strip())], level=2))
        elif para.startswith("#"):
            blocks.append(Block("h", [("t", para.lstrip("#").strip())], level=2))
        else:
            blocks.append(Block("p", [("t", para)]))
    return blocks


class LLMError(Exception):
    pass


async def chat(model: str, system: str, user: str, temperature: float = 0.3) -> tuple[str, dict]:
    if not settings.openrouter_api_key:
        raise LLMError("OPENROUTER_API_KEY が設定されていません")
    async with httpx.AsyncClient(timeout=httpx.Timeout(300, connect=20)) as client:
        for attempt in range(4):
            r = await client.post(
                f"{settings.openrouter_base}/chat/completions",
                headers={
                    "Authorization": f"Bearer {settings.openrouter_api_key}",
                    "X-Title": "Somehow Reader",
                },
                json={
                    "model": model,
                    "messages": [
                        {"role": "system", "content": system},
                        {"role": "user", "content": user},
                    ],
                    "temperature": temperature,
                    "usage": {"include": True},
                },
            )
            if r.status_code in (429, 500, 502, 503, 504) and attempt < 3:
                await asyncio.sleep(5 * (attempt + 1))
                continue
            if r.status_code >= 400:
                raise LLMError(f"OpenRouter {r.status_code}: {r.text[:300]}")
            data = r.json()
            if "error" in data:
                raise LLMError(f"OpenRouter error: {data['error']}")
            content = data["choices"][0]["message"].get("content") or ""
            if not content.strip():
                if attempt < 3:
                    continue
                raise LLMError("空の応答が返りました")
            return content, data.get("usage") or {}
    raise LLMError("retry exhausted")


class Converter:
    """Runs one background task per variant."""

    def __init__(self, db: DB, load_doc):
        self.db = db
        self.load_doc = load_doc
        self.tasks: dict[int, asyncio.Task] = {}

    def create(self, work_id: str, mode: str, model: str, instructions: str) -> int:
        doc = self.load_doc(work_id)
        chunk_chars = MODES[mode]["chunk_chars"]
        chunks = make_chunks(doc, chunk_chars)
        now = time.time()
        vid = self.db.execute(
            "INSERT INTO variants (work_id, mode, model, instructions, status, chunk_chars,"
            " total_chunks, done_chunks, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
            (work_id, mode, model, instructions, "queued", chunk_chars, len(chunks), 0, now, now),
        )
        return vid

    def start(self, vid: int) -> None:
        t = self.tasks.get(vid)
        if t and not t.done():
            return
        self.db.execute("UPDATE variants SET status='queued', error=NULL WHERE id=?", (vid,))
        self.tasks[vid] = asyncio.create_task(self._run(vid))

    def stop(self, vid: int) -> None:
        t = self.tasks.get(vid)
        if t and not t.done():
            t.cancel()
        self.db.execute(
            "UPDATE variants SET status='paused' WHERE id=? AND status IN ('queued','running')",
            (vid,),
        )

    async def _run(self, vid: int) -> None:
        v = self.db.one("SELECT * FROM variants WHERE id=?", (vid,))
        if not v:
            return
        try:
            doc = self.load_doc(v["work_id"])
            chunks = make_chunks(doc, v["chunk_chars"])
            done = {
                r["idx"]: r["text"]
                for r in self.db.query("SELECT idx, text FROM variant_chunks WHERE variant_id=?", (vid,))
            }
            system = system_prompt(doc, v["mode"], v["instructions"] or "")
            self.db.execute(
                "UPDATE variants SET status='running', total_chunks=?, updated_at=? WHERE id=?",
                (len(chunks), time.time(), vid),
            )
            prev_out = ""
            for idx, (b_from, b_to, text) in enumerate(chunks):
                if idx in done:
                    prev_out = done[idx]
                    continue
                user = ""
                if prev_out:
                    user += (
                        "（参考：直前の部分のあなたの出力の末尾。繰り返さないでください）\n"
                        + prev_out[-400:]
                        + "\n\n――――\n\n"
                    )
                user += f"（{idx + 1}/{len(chunks)} 番目の部分）\n\n{text}"
                out, usage = await chat(v["model"], system, user)
                out = out.strip()
                self.db.execute(
                    "INSERT OR REPLACE INTO variant_chunks VALUES (?,?,?,?,?)",
                    (vid, idx, b_from, b_to, out),
                )
                self.db.execute(
                    "UPDATE variants SET done_chunks=done_chunks+1, updated_at=?,"
                    " prompt_tokens=prompt_tokens+?, completion_tokens=completion_tokens+?,"
                    " cost=cost+? WHERE id=?",
                    (
                        time.time(),
                        int(usage.get("prompt_tokens") or 0),
                        int(usage.get("completion_tokens") or 0),
                        float(usage.get("cost") or 0),
                        vid,
                    ),
                )
                prev_out = out
            self.db.execute("UPDATE variants SET status='done', updated_at=? WHERE id=?", (time.time(), vid))
        except asyncio.CancelledError:
            self.db.execute("UPDATE variants SET status='paused' WHERE id=?", (vid,))
            raise
        except Exception as e:  # noqa: BLE001
            log.exception("variant %s failed", vid)
            self.db.execute(
                "UPDATE variants SET status='error', error=?, updated_at=? WHERE id=?",
                (str(e)[:500], time.time(), vid),
            )


def variant_document(doc: Document, variant: dict, chunk_rows: list[dict]) -> Document:
    """The converted text as a Document; unconverted ranges become 'pending' blocks."""
    chunks = make_chunks(doc, variant["chunk_chars"])
    by_idx = {r["idx"]: r for r in chunk_rows}
    blocks: list[Block] = []
    for idx, (b_from, b_to, _) in enumerate(chunks):
        row = by_idx.get(idx)
        if row:
            out = output_blocks(row["text"])
        else:
            out = [Block("pending", [("t", f"（未変換：{idx + 1}/{len(chunks)} 番目の部分）")])]
        for b in out:
            b.src = b_from
        blocks.extend(out)
    title = f"{doc.title}（{MODES[variant['mode']]['label']}）"
    return Document(title=title, author=doc.author, lang="ja", blocks=blocks, colophon=doc.colophon)


# ---------------------------------------------------------------- recommendations

RECOMMEND_SOURCES = {
    "aozora": (
        "青空文庫（日本の著作権切れ作品を中心とする電子図書館。翻訳作品も一部ある）",
        "作品名と著者名は青空文庫での表記（日本語）で書いてください。",
    ),
    "gutenberg": (
        "Project Gutenberg（主に英語圏の著作権切れ作品の電子図書館。他言語の作品もある）",
        "作品名と著者名は Project Gutenberg での原語の表記（英語の作品なら英語）で書いてください。",
    ),
}


def parse_json_object(text: str) -> dict:
    m = re.search(r"\{.*\}", text, re.S)
    if not m:
        raise LLMError("JSON が返りませんでした")
    try:
        return json.loads(m.group(0))
    except json.JSONDecodeError as e:
        raise LLMError(f"JSON を解釈できませんでした: {e}") from e


async def recommend(source: str, request: str, model: str, exclude: list[str]) -> tuple[list[dict], dict]:
    lib, naming = RECOMMEND_SOURCES[source]
    system = (
        f"あなたは{lib}に詳しい司書です。利用者の希望に合う作品を、実際にそこで公開されているものから選んで勧めます。\n"
        "- 12 作品ほど挙げます。有名作に偏らず、希望に沿うなら知られざる良作も混ぜてください。\n"
        f"- {naming}\n"
        "- 公開されているか自信のない作品は挙げないでください。\n"
        "- reason は、その作品が希望にどう合うかを日本語で 1〜2 文で書きます。\n"
        "- 日本語の作品名には、読みをひらがなで yomi に書きます（照合に使います）。\n"
        '- 出力は JSON だけにします: {"items": [{"title": "...", "yomi": "...", "author": "...", "reason": "..."}]}'
    )
    user = f"希望: {request.strip()}"
    if exclude:
        user += "\n\n次の作品はすでに挙がったので除いてください: " + "、".join(exclude[:60])
    text, usage = await chat(model, system, user, temperature=0.7)
    items = parse_json_object(text).get("items") or []
    out = []
    for it in items:
        if isinstance(it, dict) and it.get("title"):
            out.append({k: str(it.get(k) or "").strip() for k in ("title", "yomi", "author", "reason")})
    return out, usage


async def suggest_readings(text: str, model: str) -> tuple[list[dict], dict]:
    system = (
        "あなたは日本語の朗読の指導者です。音声合成は難読語・当て字・古い言い回しの漢字を読み誤りやすいので、"
        "渡された文章の中から、音声合成が読み誤りそうな語を選び、文脈に合った読みをひらがなで示してください。\n"
        "- surface は文章中の表記をそのまま（前後の送り仮名も含めて、文中に現れる形で）書きます。\n"
        "- 一般的な常用漢字の語など、誤読の心配がない語は挙げません。多くても 15 語までにします。\n"
        '- 出力は JSON だけにします: {"items": [{"surface": "蟋蟀", "reading": "こおろぎ", "note": "短い説明"}]}'
    )
    out_text, usage = await chat(model, system, text, temperature=0.2)
    items = parse_json_object(out_text).get("items") or []
    out = []
    for it in items:
        if not isinstance(it, dict):
            continue
        surface = str(it.get("surface") or "").strip()
        reading = str(it.get("reading") or "").strip()
        if surface and reading and surface in text and surface != reading:
            out.append({"surface": surface, "reading": reading, "note": str(it.get("note") or "")})
    return out, usage
