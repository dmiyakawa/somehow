"""Project Gutenberg: catalog (pg_catalog.csv.gz) and plain-text parser."""

from __future__ import annotations

import csv
import gzip
import io
import re

from ..document import Block, Document

CATALOG_URL = "https://www.gutenberg.org/cache/epub/feeds/pg_catalog.csv.gz"


def text_url(book_id: str) -> str:
    return f"https://www.gutenberg.org/cache/epub/{book_id}/pg{book_id}.txt"


def display_author(authors: str) -> str:
    """'Carroll, Lewis, 1832-1898; Tenniel, John' -> 'Lewis Carroll, John Tenniel'."""
    out = []
    for a in authors.split(";"):
        parts = [p.strip() for p in a.split(",") if p.strip() and not re.search(r"\d", p)]
        parts = [p for p in parts if not p.startswith("[")]
        if len(parts) >= 2:
            out.append(f"{parts[1]} {parts[0]}")
        elif parts:
            out.append(parts[0])
    return ", ".join(out)


def parse_catalog(gz_bytes: bytes) -> list[dict]:
    text = gzip.decompress(gz_bytes).decode("utf-8")
    out = []
    for row in csv.DictReader(io.StringIO(text)):
        if row.get("Type") != "Text":
            continue
        out.append(
            {
                "work_id": row["Text#"],
                "title": " ".join(row["Title"].split()),
                "author": display_author(row["Authors"]),
                "lang": row["Language"],
                "subjects": row["Subjects"],
                "bookshelves": "; ".join(
                    b.strip().removeprefix("Category: ") for b in row.get("Bookshelves", "").split(";") if b.strip()
                ),
                "issued": row["Issued"],
            }
        )
    return out


_START = re.compile(r"^\*\*\* ?START OF (THE|THIS) PROJECT GUTENBERG.*$", re.M)
_END = re.compile(r"^\*\*\* ?END OF (THE|THIS) PROJECT GUTENBERG.*$", re.M)
_HEADING = re.compile(
    r"^(CHAPTER|BOOK|PART|VOLUME|ACT|SCENE|STAVE|LETTER|EPILOGUE|PROLOGUE|PREFACE|INTRODUCTION)\b.{0,60}$"
    r"|^[IVXLC]+\.?$",
    re.I,
)


def parse_text(text: str, *, title: str, author: str, lang: str) -> Document:
    text = text.replace("\r\n", "\n").replace("\r", "\n").lstrip("\ufeff")
    m = _START.search(text)
    if m:
        text = text[m.end() :]
    m = _END.search(text)
    if m:
        text = text[: m.start()]
    text = re.sub(r"\[Illustration[^\]]*\]", "", text)
    blocks: list[Block] = []
    for para in re.split(r"\n\s*\n", text):
        lines = [l.strip() for l in para.split("\n") if l.strip()]
        if not lines:
            continue
        # tables of contents and verse: keep short lines as separate blocks
        groups = [[l] for l in lines] if len(lines) >= 3 and max(map(len, lines)) < 55 else [lines]
        for g in groups:
            joined = re.sub(r"_(.+?)_", r"\1", " ".join(g))  # _italics_
            joined = re.sub(r"\s{2,}", " ", joined)
            if len(joined) < 70 and _HEADING.match(joined):
                blocks.append(Block("h", [("t", joined)], level=2))
            elif re.fullmatch(r"[*\s.]+", joined):
                blocks.append(Block("break"))
            else:
                blocks.append(Block("p", [("t", joined)]))
    return Document(title=title, author=author, lang=lang or "en", blocks=blocks)
