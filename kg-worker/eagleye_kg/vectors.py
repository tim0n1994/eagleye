from __future__ import annotations

import json
import hashlib
import math
import re
import sqlite3
import time
from collections import Counter

from .db import begin_write
from .pipeline import create_run, finish_run
from .selection import fair_items, resolve_sources, hash_inputs
from .text import content_hash, tokenize


HASH_VECTOR_DIM = 256
HASH_VECTOR_MODEL = "eagleye-hash-v1"
FASTEMBED_MODEL = "BAAI/bge-small-en-v1.5"
FASTEMBED_VECTOR_TYPE = "semantic-fastembed"
HASH_EMBED_VECTOR_TYPE = "semantic-hash"


def load_vector_items(conn: sqlite3.Connection, sources: list[str], limit: int,
                      model_name: str, vector_type: str, max_chars: int, force: bool,
                      order: str | None = None, *, alternative: tuple[str, str] | None = None) -> list[sqlite3.Row]:
    models = [(vector_type, model_name)]
    if alternative:
        models.append(alternative)
    model_filter = "(" + " OR ".join("(v.vector_type = ? AND v.model_name = ?)" for _ in models) + ")"
    params = tuple(value for pair in models for value in pair)
    completed_count = "COUNT(DISTINCT v.item_id)" if alternative else "COUNT(*)"
    completed_by_source = dict(conn.execute(f"""SELECT s.slug, {completed_count} FROM item_vectors v
        JOIN information_items i ON i.id = v.item_id JOIN sources s ON s.id = i.source_id
        WHERE i.duplicate_of IS NULL AND {model_filter} GROUP BY s.slug""", params))
    conn.create_function("kg_vectors_done", 1, lambda slug: completed_by_source.get(slug, 0), deterministic=True)
    conn.create_function("kg_vector_hash", 5, lambda *parts: hash_inputs(*parts, str(max_chars)), deterministic=True)
    pending = f"""NOT EXISTS (SELECT 1 FROM item_vectors v WHERE v.item_id = i.id AND {model_filter}
                  AND v.content_hash = kg_vector_hash(CAST(i.title AS BLOB), CAST(i.original_summary AS BLOB),
                      CAST(i.content_text AS BLOB), CAST(i.canonical_url AS BLOB), v.model_name))"""
    return fair_items(conn, sources, limit, pending="1=1" if force else pending, params=() if force else params,
                      completed="kg_vectors_done(s.slug)", order=order)


def feature_terms(text: str, extra_terms: list[str] | None = None) -> list[str]:
    terms = [term.lower() for term in tokenize(text, limit=80)]
    for term in extra_terms or []:
        clean = str(term or "").lower().strip()
        if clean:
            terms.append(clean[:80])
    return terms


def hash_vector(terms: list[str], dimension: int = HASH_VECTOR_DIM) -> list[float]:
    values = [0.0] * dimension
    for term in terms:
        if not term:
            continue
        digest = hashlib.blake2b(term.encode("utf-8", errors="ignore"), digest_size=8).digest()
        bucket = int.from_bytes(digest[:4], "big") % dimension
        sign = 1.0 if digest[4] & 1 else -1.0
        weight = 1.35 if re.search(r"[\u4e00-\u9fff]", term) else 1.0
        values[bucket] += sign * weight
    norm = math.sqrt(sum(value * value for value in values))
    if norm <= 0:
        return values
    return [round(value / norm, 6) for value in values]


def item_embedding_text(item: sqlite3.Row, max_chars: int = 1200) -> str:
    parts = [
        f"source: {item['source_slug']}",
        item["title"] or "",
        item["original_summary"] or "",
        item["content_text"] or "",
        item["canonical_url"] or "",
    ]
    text = "\n".join(part for part in parts if part).strip()
    return text[:max_chars]


def vector_row(item_id: str, vector_type: str, model_name: str, vector, chash: str) -> tuple:
    encoded = json.dumps([round(float(value), 6) for value in vector], separators=(",", ":"))
    return (item_id, vector_type, model_name, len(vector), encoded, chash)


def write_vectors(conn: sqlite3.Connection, rows: list[tuple]) -> None:
    conn.executemany(
        """
        INSERT OR REPLACE INTO item_vectors
          (item_id, vector_type, model_name, dimension, vector_json, content_hash)
        VALUES (?, ?, ?, ?, ?, ?)
        """, rows,
    )


def embed_hash(
    conn: sqlite3.Connection,
    sources: list[str] | None = None,
    limit: int = 100,
    batch_size: int = 64,
    force: bool = False,
    max_chars: int = 1200,
    fallback_reason: str | None = None,
    order: str | None = None,
    *, alternative_model: str | None = None,
) -> dict:
    chosen_sources = resolve_sources(conn, sources)
    run_id = create_run(
        conn,
        "embedding",
        ",".join(chosen_sources),
        {
            "sources": chosen_sources,
            "limit": limit,
            "batch_size": batch_size,
            "backend": "hash",
            "model": HASH_VECTOR_MODEL,
            "force": force,
            "max_chars": max_chars,
            "fallback_reason": fallback_reason,
            "order": order,
        },
    )
    start = time.time()
    metrics = {
        "run_id": run_id,
        "processed": 0,
        "vectors": 0,
        "skipped": 0,
        "total": 0,
        "backend": "hash",
        "model": HASH_VECTOR_MODEL,
        "vector_type": HASH_EMBED_VECTOR_TYPE,
    }
    if fallback_reason:
        metrics["fallback_reason"] = fallback_reason[:500]

    try:
        items = load_vector_items(conn, chosen_sources, limit, HASH_VECTOR_MODEL, HASH_EMBED_VECTOR_TYPE,
                                  max_chars, force, order=order,
                                  alternative=(FASTEMBED_VECTOR_TYPE, alternative_model) if alternative_model else None)
        metrics["total"] = len(items)
        metrics["selection"] = "source-balanced-model-gaps" if not force else "source-balanced-force"
        metrics["by_source"] = dict(Counter(item["source_slug"] for item in items))
        for index in range(0, len(items), batch_size):
            batch = items[index : index + batch_size]
            rows = []
            for item in batch:
                text = item_embedding_text(item, max_chars=max_chars)
                chash = content_hash(
                    item["title"],
                    item["original_summary"],
                    item["content_text"],
                    item["canonical_url"],
                    HASH_VECTOR_MODEL,
                    str(max_chars),
                )
                if not force:
                    existing = conn.execute(
                        """
                        SELECT 1
                        FROM item_vectors
                        WHERE item_id = ? AND vector_type = ? AND model_name = ? AND content_hash = ?
                        """,
                        (item["id"], HASH_EMBED_VECTOR_TYPE, HASH_VECTOR_MODEL, chash),
                    ).fetchone()
                    if existing:
                        metrics["processed"] += 1
                        metrics["skipped"] += 1
                        continue
                rows.append(vector_row(str(item["id"]), HASH_EMBED_VECTOR_TYPE, HASH_VECTOR_MODEL,
                                       hash_vector(feature_terms(text)), chash))
            if rows:
                with conn:
                    begin_write(conn, metrics)
                    write_vectors(conn, rows)
            metrics["processed"] += len(rows)
            metrics["vectors"] += len(rows)
            print(
                json.dumps(
                    {
                        "phase": "embed",
                        **metrics,
                        "items_per_sec": round(metrics["processed"] / max(time.time() - start, 0.001), 2),
                    },
                    ensure_ascii=False,
                ),
                flush=True,
            )

        metrics["seconds"] = round(time.time() - start, 3)
        metrics["items_per_sec"] = round(metrics["processed"] / max(time.time() - start, 0.001), 2)
        finish_run(conn, run_id, "completed", metrics)
        print(json.dumps({"phase": "done", **metrics}, ensure_ascii=False), flush=True)
        return metrics
    except Exception as exc:
        conn.rollback()
        metrics["seconds"] = round(time.time() - start, 3)
        finish_run(conn, run_id, "failed", metrics, str(exc))
        raise


def embed_fastembed(
    conn: sqlite3.Connection,
    sources: list[str] | None = None,
    limit: int = 100,
    batch_size: int = 64,
    model_name: str = FASTEMBED_MODEL,
    threads: int | None = None,
    parallel: int | None = None,
    force: bool = False,
    max_chars: int = 1200,
    backend: str = "auto",
    order: str | None = None,
) -> dict:
    if backend == "hash":
        return embed_hash(conn, sources, limit, batch_size, force, max_chars, order=order)

    def fallback(reason: str) -> dict:
        return embed_hash(conn, sources, limit, batch_size, force, max_chars, reason,
                          order=order, alternative_model=model_name)

    try:
        from fastembed import TextEmbedding
    except Exception as exc:
        if backend == "auto":
            return fallback(f"fastembed import failed: {exc}")
        raise RuntimeError("fastembed is not installed; run `uv sync --project kg-worker` first") from exc

    chosen_sources = resolve_sources(conn, sources)
    run_id = create_run(
        conn,
        "embedding",
        ",".join(chosen_sources),
        {
            "sources": chosen_sources,
            "limit": limit,
            "batch_size": batch_size,
            "model": model_name,
            "threads": threads,
            "parallel": parallel,
            "force": force,
            "max_chars": max_chars,
            "backend": backend,
            "order": order,
        },
    )
    start = time.time()
    metrics = {"run_id": run_id, "processed": 0, "vectors": 0, "skipped": 0, "total": 0, "model": model_name}
    try:
        items = load_vector_items(conn, chosen_sources, limit, model_name, FASTEMBED_VECTOR_TYPE,
                                  max_chars, force, order=order,
                                  alternative=(HASH_EMBED_VECTOR_TYPE, HASH_VECTOR_MODEL) if backend == "auto" else None)
        metrics["total"] = len(items)
        metrics["selection"] = "source-balanced-model-gaps" if not force else "source-balanced-force"
        metrics["by_source"] = dict(Counter(item["source_slug"] for item in items))
        if not items:
            finish_run(conn, run_id, "completed", metrics)
            return metrics
        try:
            model = TextEmbedding(model_name=model_name, threads=threads)
        except Exception as exc:
            if backend == "auto":
                finish_run(conn, run_id, "failed", metrics, str(exc))
                print(
                    json.dumps(
                        {
                            "phase": "embed_fallback",
                            "from_backend": "fastembed",
                            "to_backend": "hash",
                            "reason": str(exc)[:500],
                        },
                        ensure_ascii=False,
                    ),
                    flush=True,
                )
                return fallback(str(exc))
            raise

        for index in range(0, len(items), batch_size):
            batch = items[index : index + batch_size]
            to_embed: list[tuple[sqlite3.Row, str, str]] = []
            for item in batch:
                chash = content_hash(
                    item["title"],
                    item["original_summary"],
                    item["content_text"],
                    item["canonical_url"],
                    model_name,
                    str(max_chars),
                )
                if not force:
                    existing = conn.execute(
                        """
                        SELECT 1
                        FROM item_vectors
                        WHERE item_id = ? AND vector_type = ? AND model_name = ? AND content_hash = ?
                        """,
                        (item["id"], FASTEMBED_VECTOR_TYPE, model_name, chash),
                    ).fetchone()
                    if existing:
                        metrics["processed"] += 1
                        metrics["skipped"] += 1
                        continue
                to_embed.append((item, item_embedding_text(item, max_chars=max_chars), chash))

            try:
                vectors = list(model.embed([text for _, text, _ in to_embed], batch_size=batch_size, parallel=parallel)) if to_embed else []
            except Exception as exc:
                if backend == "auto":
                    finish_run(conn, run_id, "failed", metrics, str(exc))
                    print(
                        json.dumps(
                            {
                                "phase": "embed_fallback",
                                "from_backend": "fastembed",
                                "to_backend": "hash",
                                "reason": str(exc)[:500],
                            },
                            ensure_ascii=False,
                        ),
                        flush=True,
                    )
                    return fallback(str(exc))
                raise
            rows = [vector_row(str(item["id"]), FASTEMBED_VECTOR_TYPE, model_name, vector, chash)
                    for (item, _, chash), vector in zip(to_embed, vectors, strict=True)]
            if rows:
                with conn:
                    begin_write(conn, metrics)
                    write_vectors(conn, rows)
            metrics["processed"] += len(rows)
            metrics["vectors"] += len(rows)
            print(
                json.dumps(
                    {
                        "phase": "embed",
                        **metrics,
                        "items_per_sec": round(metrics["processed"] / max(time.time() - start, 0.001), 2),
                    },
                    ensure_ascii=False,
                ),
                flush=True,
            )

        metrics["seconds"] = round(time.time() - start, 3)
        metrics["items_per_sec"] = round(metrics["processed"] / max(time.time() - start, 0.001), 2)
        finish_run(conn, run_id, "completed", metrics)
        print(json.dumps({"phase": "done", **metrics}, ensure_ascii=False), flush=True)
        return metrics
    except Exception as exc:
        conn.rollback()
        metrics["seconds"] = round(time.time() - start, 3)
        finish_run(conn, run_id, "failed", metrics, str(exc))
        raise
