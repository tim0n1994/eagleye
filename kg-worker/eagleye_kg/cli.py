from __future__ import annotations

import argparse
import json
from contextlib import closing
from datetime import datetime, timezone

from .db import connect, table_count
from .pipeline import extract
from .topics import discover_topics
from .vectors import FASTEMBED_MODEL, embed_fastembed
from .workload import embedding_backend, read_coverage, read_workload


def split_sources(value: str | None) -> list[str] | None:
    if not value:
        return None
    return [part.strip() for part in value.split(",") if part.strip()]


def cmd_status(args: argparse.Namespace) -> int:
    tables = [
        "information_items",
        "ai_summaries",
        "topic_taxonomy",
        "item_features",
        "kg_tags",
        "item_tag_assignments",
        "entity_mentions",
        "canonical_entities",
        "dynamic_topics",
        "item_topic_assignments",
        "kg_edges",
    ]
    with closing(connect(args.db, readonly=True)) as conn, conn:
        conn.execute("BEGIN")
        result = {table: table_count(conn, table) for table in tables}
        result["coverage_by_source"] = read_coverage(conn)
        result["workload"] = read_workload(conn, args.backend)
        result["computed_at"] = datetime.now(timezone.utc).isoformat()
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


def cmd_extract(args: argparse.Namespace) -> int:
    conn = connect(args.db)
    metrics = extract(conn, split_sources(args.sources), args.limit, order=args.order)
    print(json.dumps({"status": "ok", **metrics}, ensure_ascii=False, indent=2))
    return 0


def cmd_topics(args: argparse.Namespace) -> int:
    conn = connect(args.db)
    metrics = discover_topics(conn, split_sources(args.sources), args.limit, args.min_items,
                              pending=args.pending, order=args.order)
    print(json.dumps({"status": "ok", **metrics}, ensure_ascii=False, indent=2))
    return 0


def cmd_embed(args: argparse.Namespace) -> int:
    conn = connect(args.db)
    metrics = embed_fastembed(
        conn,
        split_sources(args.sources),
        args.limit,
        args.batch_size,
        args.model,
        args.threads,
        args.parallel,
        args.force,
        args.max_chars,
        embedding_backend(args.backend, default="auto"),
        order=args.order,
    )
    print(json.dumps({"status": "ok", **metrics}, ensure_ascii=False, indent=2))
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="eagleye-kg")
    parser.add_argument("--db", default=None, help="Path to eagleye.db")
    sub = parser.add_subparsers(dest="command", required=True)

    status = sub.add_parser("status", help="Show KG v2 status and coverage")
    status.add_argument("--backend", choices=["auto", "fastembed", "hash"],
                        help="Backend for workload counts. Defaults to KG_EMBED_BACKEND or hash.")
    status.set_defaults(func=cmd_status)

    extract_parser = sub.add_parser("extract", help="Run deterministic KG extraction")
    extract_parser.add_argument("--sources", default=None, help="Comma-separated source slugs")
    extract_parser.add_argument("--limit", type=int, default=100)
    extract_parser.add_argument("--order", choices=["newest-first", "oldest-first"], default=None,
                                help="R3 drainer: drain ordering (default keeps the score-first selection)")
    extract_parser.set_defaults(func=cmd_extract)

    topics_parser = sub.add_parser("topics", help="Run semantic-lite vectorization and dynamic topic discovery")
    topics_parser.add_argument("--sources", default=None, help="Comma-separated source slugs")
    topics_parser.add_argument("--limit", type=int, default=5000)
    topics_parser.add_argument("--min-items", type=int, default=5)
    topics_parser.add_argument("--pending", action="store_true",
                               help="R3 drainer: converging selection — only items still missing a semantic-lite "
                                    "vector or a dynamic-topic assignment (R3.1 C: lite alone is not done)")
    topics_parser.add_argument("--order", choices=["newest-first", "oldest-first"], default=None,
                               help="R3 drainer: drain ordering (default keeps the score-first selection)")
    topics_parser.set_defaults(func=cmd_topics)

    embed_parser = sub.add_parser("embed", help="Generate dense item vectors")
    embed_parser.add_argument("--sources", default=None, help="Comma-separated source slugs")
    embed_parser.add_argument("--limit", type=int, default=100)
    embed_parser.add_argument("--batch-size", type=int, default=64)
    embed_parser.add_argument("--model", default=FASTEMBED_MODEL)
    embed_parser.add_argument(
        "--backend",
        choices=["auto", "fastembed", "hash"],
        help="Defaults to KG_EMBED_BACKEND or auto. auto tries FastEmbed and falls back to hash.",
    )
    embed_parser.add_argument("--threads", type=int, default=None)
    embed_parser.add_argument("--parallel", type=int, default=None)
    embed_parser.add_argument("--max-chars", type=int, default=1200)
    embed_parser.add_argument("--force", action="store_true", help="Recompute vectors even if content hash matches")
    embed_parser.add_argument("--order", choices=["newest-first", "oldest-first"], default=None,
                              help="R3 drainer: drain ordering (default keeps the score-first selection)")
    embed_parser.set_defaults(func=cmd_embed)

    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
