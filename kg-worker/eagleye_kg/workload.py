"""Read KG coverage and structural workload using the shared SQL contracts."""

from __future__ import annotations

import os
import sqlite3
from importlib.resources import files


def embedding_backend(backend: str | None = None, *, default: str = "hash") -> str:
    if backend is None:
        backend = os.environ.get("KG_EMBED_BACKEND") or default
    if backend not in ("hash", "fastembed", "auto"):
        raise ValueError(f"unsupported embedding backend: {backend!r}")
    return backend


def _query(conn: sqlite3.Connection, filename: str, params: dict | None = None) -> list[dict]:
    sql = files(__package__).joinpath("sql").joinpath(filename).read_text(encoding="utf-8")
    cursor = conn.cursor()
    try:
        cursor.row_factory = sqlite3.Row
        return [dict(row) for row in cursor.execute(sql, params or {})]
    finally:
        cursor.close()


def read_coverage(conn: sqlite3.Connection) -> list[dict]:
    return _query(conn, "kg-coverage.sql")


def read_workload(conn: sqlite3.Connection, backend: str | None = None) -> dict:
    backend = embedding_backend(backend)
    rows = _query(conn, "kg-workload.sql", {"backend": backend})
    counts = ("eligible", "missing_features", "missing_embeddings", "missing_topic_vectors",
              "missing_dynamic_assignments", "missing_topics", "pending", "ready")
    totals = {key: sum(row[key] for row in rows) for key in counts}
    return {"backend": backend, **totals, "by_source": rows}
