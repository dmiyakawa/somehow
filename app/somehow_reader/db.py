from __future__ import annotations

import json
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any

SCHEMA = """
CREATE TABLE IF NOT EXISTS catalog_meta (
  source TEXT PRIMARY KEY, fetched_at REAL, count INTEGER
);
CREATE TABLE IF NOT EXISTS aozora_catalog (
  work_id TEXT PRIMARY KEY, title TEXT, title_yomi TEXT, author TEXT, author_yomi TEXT,
  others TEXT, kana_type TEXT, ndc TEXT, text_url TEXT, text_encoding TEXT,
  card_url TEXT, published TEXT
);
CREATE TABLE IF NOT EXISTS aozora_persons (
  work_id TEXT, name TEXT, yomi TEXT, role TEXT, born TEXT, died TEXT
);
CREATE INDEX IF NOT EXISTS aozora_persons_name ON aozora_persons (name);
CREATE TABLE IF NOT EXISTS gutenberg_catalog (
  work_id TEXT PRIMARY KEY, title TEXT, author TEXT, lang TEXT, subjects TEXT, issued TEXT,
  bookshelves TEXT
);
CREATE TABLE IF NOT EXISTS works (
  id TEXT PRIMARY KEY, source TEXT, source_id TEXT, title TEXT, author TEXT, lang TEXT,
  kana_type TEXT, url TEXT, card_url TEXT, added_at REAL, opened_at REAL,
  position TEXT, sentence_count INTEGER
);
CREATE TABLE IF NOT EXISTS variants (
  id INTEGER PRIMARY KEY AUTOINCREMENT, work_id TEXT, mode TEXT, model TEXT,
  instructions TEXT, status TEXT, error TEXT, chunk_chars INTEGER,
  total_chunks INTEGER, done_chunks INTEGER, created_at REAL, updated_at REAL,
  prompt_tokens INTEGER DEFAULT 0, completion_tokens INTEGER DEFAULT 0, cost REAL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS pron_dict (
  id INTEGER PRIMARY KEY AUTOINCREMENT, work_id TEXT NOT NULL DEFAULT '',
  surface TEXT NOT NULL, reading TEXT NOT NULL, created_at REAL,
  UNIQUE (work_id, surface)
);
CREATE TABLE IF NOT EXISTS variant_chunks (
  variant_id INTEGER, idx INTEGER, block_from INTEGER, block_to INTEGER, text TEXT,
  PRIMARY KEY (variant_id, idx)
);
"""


class DB:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.lock = threading.RLock()
        with self.lock:
            self._migrate_catalogs()
            self.conn.executescript(SCHEMA)
            # a restart interrupts running conversions
            self.conn.execute(
                "UPDATE variants SET status='paused' WHERE status IN ('running','queued')"
            )
            self.conn.commit()

    def _migrate_catalogs(self) -> None:
        """Catalogs are caches: drop the ones made by older versions so they are fetched again."""
        cols = {r[1] for r in self.conn.execute("PRAGMA table_info(gutenberg_catalog)")}
        if cols and "bookshelves" not in cols:
            self.conn.execute("DROP TABLE gutenberg_catalog")
            self.conn.execute("DELETE FROM catalog_meta WHERE source='gutenberg'")
        has_persons = self.conn.execute(
            "SELECT 1 FROM sqlite_master WHERE name='aozora_persons'"
        ).fetchone()
        has_meta = self.conn.execute("SELECT 1 FROM sqlite_master WHERE name='catalog_meta'").fetchone()
        if has_meta and not has_persons:
            self.conn.execute("DELETE FROM catalog_meta WHERE source='aozora'")
        self.conn.commit()

    def query(self, sql: str, params: tuple | dict = ()) -> list[dict[str, Any]]:
        with self.lock:
            return [dict(r) for r in self.conn.execute(sql, params).fetchall()]

    def one(self, sql: str, params: tuple | dict = ()) -> dict[str, Any] | None:
        rows = self.query(sql, params)
        return rows[0] if rows else None

    def execute(self, sql: str, params: tuple | dict = ()) -> int:
        with self.lock:
            cur = self.conn.execute(sql, params)
            self.conn.commit()
            return cur.lastrowid

    def replace_catalog(self, source: str, tables: dict[str, list[dict]]) -> None:
        with self.lock:
            for table, rows in tables.items():
                self.conn.execute(f"DELETE FROM {table}")
                if not rows:
                    continue
                cols = list(rows[0].keys())
                sql = f"INSERT INTO {table} ({','.join(cols)}) VALUES ({','.join('?' * len(cols))})"
                self.conn.executemany(sql, [tuple(r[c] for c in cols) for r in rows])
            rows = next(iter(tables.values()))
            self.conn.execute(
                "INSERT OR REPLACE INTO catalog_meta VALUES (?,?,?)", (source, time.time(), len(rows))
            )
            self.conn.commit()


def dumps(x: Any) -> str:
    return json.dumps(x, ensure_ascii=False)
