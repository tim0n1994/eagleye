from __future__ import annotations

import os
import sqlite3
import time
from pathlib import Path

from .config import DEFAULT_DB_PATH


def busy_timeout_ms() -> int:
    raw = os.environ.get("EAGLEYE_SQLITE_BUSY_TIMEOUT_MS", "").strip().lstrip("0")
    if not (1 <= len(raw) <= 5 and raw.isascii() and raw.isdecimal()):
        return 5000
    value = int(raw)
    return value if value <= 30000 else 5000


def connect(db_path: str | Path | None = None, *, readonly: bool = False) -> sqlite3.Connection:
    path = Path(db_path or os.environ.get("EAGLEYE_DB_PATH", "").strip() or DEFAULT_DB_PATH)
    conn = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True) if readonly else sqlite3.connect(path)
    conn.execute(f"PRAGMA busy_timeout={busy_timeout_ms()}")
    conn.row_factory = sqlite3.Row
    conn.text_factory = lambda value: value.decode("utf-8", errors="replace")
    if not readonly:
        conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def begin_write(conn: sqlite3.Connection, metrics: dict) -> None:
    """Measure the reservation separately from computation and publication.

    The caller owns commit/rollback, including atomic topic replacement.
    """
    stats = metrics.setdefault("sqlite_writer", {"attempts": 0, "busy": 0, "max_wait_ms": 0})
    stats["attempts"] += 1
    start = time.monotonic()
    try:
        conn.execute("BEGIN IMMEDIATE")
    except sqlite3.Error as exc:
        if getattr(exc, "sqlite_errorname", "").startswith(("SQLITE_BUSY", "SQLITE_LOCKED")):
            stats["busy"] += 1
        raise
    finally:
        stats["max_wait_ms"] = max(stats["max_wait_ms"], round((time.monotonic() - start) * 1000))


def table_count(conn: sqlite3.Connection, table: str) -> int:
    row = conn.execute(f"SELECT COUNT(*) AS c FROM {table}").fetchone()
    return int(row["c"] if row else 0)
