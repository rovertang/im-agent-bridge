from __future__ import annotations

import sqlite3
from dataclasses import dataclass
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS links (
  url_hash TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  final_url TEXT,
  title TEXT,
  path TEXT,
  source TEXT,
  status TEXT,
  saved_at TEXT,
  words INTEGER DEFAULT 0,
  images INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_links_saved_at ON links(saved_at);
"""


@dataclass
class IndexEntry:
    url_hash: str
    url: str
    final_url: str
    title: str
    path: str
    source: str
    status: str
    saved_at: str
    words: int
    images: int


class Index:
    def __init__(self, path: Path):
        self.path = path
        path.parent.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(path)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(SCHEMA)
        self.conn.commit()

    def close(self) -> None:
        self.conn.close()

    def get(self, url_hash: str) -> IndexEntry | None:
        row = self.conn.execute(
            "SELECT * FROM links WHERE url_hash = ?", (url_hash,)
        ).fetchone()
        if not row:
            return None
        return IndexEntry(**dict(row))

    def upsert(self, entry: IndexEntry) -> None:
        self.conn.execute(
            """
            INSERT INTO links (url_hash, url, final_url, title, path, source, status, saved_at, words, images)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(url_hash) DO UPDATE SET
              url=excluded.url, final_url=excluded.final_url, title=excluded.title,
              path=excluded.path, source=excluded.source, status=excluded.status,
              saved_at=excluded.saved_at, words=excluded.words, images=excluded.images
            """,
            (
                entry.url_hash,
                entry.url,
                entry.final_url,
                entry.title,
                entry.path,
                entry.source,
                entry.status,
                entry.saved_at,
                entry.words,
                entry.images,
            ),
        )
        self.conn.commit()

    def list(self, limit: int = 20) -> list[IndexEntry]:
        rows = self.conn.execute(
            "SELECT * FROM links ORDER BY saved_at DESC LIMIT ?", (limit,)
        ).fetchall()
        return [IndexEntry(**dict(row)) for row in rows]
