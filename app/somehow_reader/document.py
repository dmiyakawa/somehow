"""Document model shared by all sources, and sentence splitting for read-aloud.

A segment is ("t", text) or ("r", base, ruby).  A block is a paragraph ("p"),
a heading ("h") or a section break ("break").  Sentences are the unit the
player reads and highlights.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Union

Seg = Union[tuple[str, str], tuple[str, str, str]]


@dataclass
class Block:
    kind: str  # p | h | break | pending (not yet converted)
    segs: list[Seg] = field(default_factory=list)
    level: int = 0
    src: int = -1  # index of the corresponding block in the original text


@dataclass
class Document:
    title: str
    author: str
    lang: str
    blocks: list[Block]
    colophon: str = ""

    def to_json(self) -> dict:
        return {
            "title": self.title,
            "author": self.author,
            "lang": self.lang,
            "colophon": self.colophon,
            "blocks": [
                {"kind": b.kind, "level": b.level, "segs": [list(s) for s in b.segs]}
                for b in self.blocks
            ],
        }

    @classmethod
    def from_json(cls, d: dict) -> Document:
        return cls(
            title=d["title"],
            author=d["author"],
            lang=d["lang"],
            colophon=d.get("colophon", ""),
            blocks=[
                Block(b["kind"], [tuple(s) for s in b["segs"]], b.get("level", 0))
                for b in d["blocks"]
            ],
        )


def plain_text(segs: list[Seg]) -> str:
    return "".join(s[1] for s in segs)


def reading_text(segs: list[Seg]) -> str:
    return "".join(s[2] if s[0] == "r" else s[1] for s in segs)


# ---------------------------------------------------------------- sentences

_OPEN = "「『（(〔［【“‘"
_CLOSE = "」』）)〕］】”’"
_JA_END = "。！？!?"
_SOFT_LIMIT = 90  # split inside quotes once a sentence gets this long
_HARD_LIMIT = 140  # split at a comma once a sentence gets this long
_MAX_LEN = 200  # split anywhere beyond this (e.g. kanbun-style letters without punctuation)
_EN_END = re.compile(r"[.!?][\"'”’)]*\s")


def _cut_points_ja(text: str, start_len: int, depth: int) -> tuple[list[int], int]:
    """Offsets in `text` after which a sentence may end."""
    cuts = []
    length = start_len
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        length += 1
        if ch in _OPEN:
            depth += 1
        elif ch in _CLOSE:
            depth = max(0, depth - 1)
        if ch in _JA_END and (depth == 0 or length >= _SOFT_LIMIT):
            j = i + 1
            while j < n and (text[j] in _JA_END or text[j] in _CLOSE):
                if text[j] in _CLOSE:
                    depth = max(0, depth - 1)
                j += 1
            cuts.append(j)
            length = 0
            i = j
            continue
        if ch in _CLOSE and depth == 0 and i + 1 < n and text[i + 1] in _OPEN:
            # 「…」「…」: consecutive quotes are separate utterances
            cuts.append(i + 1)
            length = 0
        elif (ch in "、，," and length >= _HARD_LIMIT) or length >= _MAX_LEN:
            cuts.append(i + 1)
            length = 0
        i += 1
    return cuts, depth


def split_sentences(segs: list[Seg], lang: str = "ja") -> list[list[Seg]]:
    sentences: list[list[Seg]] = []
    cur: list[Seg] = []
    cur_len = 0
    depth = 0
    for seg in segs:
        if seg[0] == "r":
            cur.append(seg)
            cur_len += len(seg[1])
            continue
        text = seg[1]
        if lang == "ja":
            cuts, depth = _cut_points_ja(text, cur_len, depth)
        else:
            cuts = [m.end() for m in _EN_END.finditer(text)]
        pos = 0
        for c in cuts:
            piece = text[pos:c]
            if piece and lang != "ja":
                piece = piece.rstrip()
            if piece:
                cur.append(("t", piece))
            if cur:
                sentences.append(cur)
            cur = []
            cur_len = 0
            pos = c
        rest = text[pos:]
        if lang != "ja" and not cur:
            rest = rest.lstrip()
        if rest:
            cur.append(("t", rest))
            cur_len += len(rest)
    if cur:
        sentences.append(cur)
    # drop whitespace-only sentences by merging them into the previous one
    out: list[list[Seg]] = []
    for s in sentences:
        if out and not plain_text(s).strip():
            out[-1].extend(s)
        else:
            out.append(s)
    return out


_SPEAKABLE = re.compile(r"[0-9A-Za-z０-９Ａ-Ｚａ-ｚ぀-ヿ㐀-鿿豈-﫿]")


def speech_text(s: str) -> str:
    s = s.replace("〓", "")
    s = re.sub(r"―{2,}|—{2,}|─{2,}", "、", s)
    s = re.sub(r"…+|‥+", "…", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s


def render(doc: Document) -> dict:
    """JSON for the reader: blocks with sentences, each with a global index."""
    idx = 0
    blocks = []
    for bi, b in enumerate(doc.blocks):
        src = b.src if b.src >= 0 else bi
        if b.kind in ("break", "pending"):
            blocks.append({"kind": b.kind, "src": src, "text": plain_text(b.segs)})
            continue
        sents = []
        for s in split_sentences(b.segs, doc.lang):
            plain = speech_text(plain_text(s))
            reading = speech_text(reading_text(s))
            speakable = bool(_SPEAKABLE.search(plain))
            sents.append(
                {
                    "i": idx if speakable else None,
                    "segs": [list(x) for x in s],
                    "plain": plain,
                    "reading": reading,
                }
            )
            if speakable:
                idx += 1
        blocks.append({"kind": b.kind, "level": b.level, "src": src, "sents": sents})
    return {
        "title": doc.title,
        "author": doc.author,
        "lang": doc.lang,
        "colophon": doc.colophon,
        "blocks": blocks,
        "sentence_count": idx,
    }


def paragraphs_of(doc: Document) -> list[tuple[int, str]]:
    """(block index, text) for blocks that carry text; used for LLM chunking."""
    return [(i, plain_text(b.segs)) for i, b in enumerate(doc.blocks) if b.kind != "break"]
