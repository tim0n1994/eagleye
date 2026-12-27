#!/usr/bin/env python3
"""Bounded, read-only Eagleye checks. No backup, ingestion, or remediation."""
import argparse
import ast
from contextlib import closing
import datetime as dt
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import time
import urllib.parse
import urllib.request

UTC = dt.timezone.utc
TIMERS = ("argus-eagleye-drain.timer", "argus-eagleye-outbox-drain.timer",
          "argus-eagleye-kg-drain.timer", "argus-eagleye-x-following.timer")


def monitor_workload(db, release, backend):
    # This monitor is also installed by itself under ~/.local/bin. Load the
    # calculator shipped with the app release that produced this snapshot.
    scripts = release / "scripts"
    if not (scripts / "kg_workload_report.py").is_file():
        return None
    sys.path.insert(0, str(scripts))
    try:
        from kg_workload_report import workload_totals
        return workload_totals(db, backend)
    except (ImportError, OSError):
        return None
    finally:
        sys.path.remove(str(scripts))


def epoch(value):
    if not value:
        return 0
    parsed = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    return parsed.replace(tzinfo=UTC).timestamp() if parsed.tzinfo is None else parsed.timestamp()


def pipeline_stage_metrics(result):
    stages = (result or {}).get("stages") or []
    failed_stages = (result or {}).get("failed_stages") or []
    degraded = []
    for stage in stages:
        if stage.get("status") != "degraded":
            continue
        detail = stage.get("detail") or {}
        degraded.append({
            "stage": stage.get("key") or stage.get("label") or "unknown",
            "warning": detail.get("warning") or detail.get("error") or "",
        })
    return {
        # Degraded is an accepted terminal state for partial source/translation
        # failures. It stays separate from failed_stages so visibility does not
        # turn a deliberately resumed pipeline into a false completion alarm.
        "pipeline_stages_complete": bool(stages) and all(
            stage.get("status") in ("completed", "skipped", "degraded") for stage in stages),
        "pipeline_failed_stages": len(failed_stages),
        "pipeline_degraded_stages": degraded,
    }


def pipeline_degraded_warnings(metrics):
    warnings = []
    for item in metrics.get("pipeline_degraded_stages") or []:
        warning = item.get("warning")
        text = "pipeline_degraded:" + str(item.get("stage") or "unknown")
        if warning:
            text += ": " + str(warning)
        warnings.append(text)
    return warnings


def config(path):
    result = {}
    for node in ast.parse(Path(path).read_text()).body:
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name) and target.id in ("DB", "BASE", "VALID", "THRESHOLD"):
                    result[target.id] = ast.literal_eval(node.value)
    if set(result) != {"DB", "BASE", "VALID", "THRESHOLD"}:
        raise ValueError("Missing drainer constants")
    return result


def connect_ro(path):
    db = sqlite3.connect(Path(path).resolve().as_uri() + "?mode=ro", uri=True, timeout=3)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA query_only=ON")
    deadline = time.monotonic() + 25
    db.set_progress_handler(lambda: int(time.monotonic() > deadline), 10000)
    return db


def unit_property(unit, prop):
    result = subprocess.run(["systemctl", "--user", "show", unit, "--property=" + prop,
                             "--value"], capture_output=True, text=True, timeout=8, check=True)
    return result.stdout.strip()


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def read_api(base, key, path):
    request = urllib.request.Request(base.rstrip("/") + path,
                                     headers={"Authorization": "Bearer " + key})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    with opener.open(request, timeout=12) as response:
        data = response.read(2 * 1024 * 1024 + 1)
        if response.status != 200 or len(data) > 2 * 1024 * 1024:
            raise ValueError("Invalid monitored response")
        return json.loads(data)


def for_you_metrics(db, valid, release, environment):
    # Load the writer's account normalization and config from the same release.
    # Only the aggregate counts leave this function.
    blocklist = next((entry.partition(b"=")[2].decode() for entry in environment
                      if entry.startswith(b"X_FOLLOWING_BLOCKLIST=")), "")
    node = str(release.with_name("exe")) if release.name == "cwd" else "node"
    blocked_json = subprocess.run(
        [node,
         "-e", "process.stdout.write(JSON.stringify(require('./server/services/x-following-config')"
               ".getBlocklistArray().flatMap(h => [h, '@' + h])))"],
        cwd=release, env={"X_FOLLOWING_BLOCKLIST": blocklist, "PATH": os.defpath, "HOME": str(Path.home())},
        capture_output=True, text=True, timeout=4, check=True).stdout
    row = db.execute("""
        SELECT count(*) AS for_you_items, count(ss.alpha_score) AS for_you_scored,
               count(CASE WHEN ss.alpha_score IS NULL AND EXISTS (
                 SELECT 1 FROM ai_summaries s WHERE s.item_id=i.id AND """ + valid + """
               ) THEN 1 END) AS for_you_pending, max(ss.scored_at) AS for_you_latest_score_at
        FROM information_items i INDEXED BY idx_items_digest_date
        JOIN sources src ON src.id=i.source_id
        LEFT JOIN signal_scores ss ON ss.item_id=i.id
        WHERE i.duplicate_of IS NULL
          AND i.digest_date BETWEEN date('now','localtime','-3 days') AND date('now','localtime')
          AND (src.slug != 'x-following' OR coalesce(i.author,'') COLLATE NOCASE NOT IN
               (SELECT value FROM json_each(?)))
    """, (blocked_json,)).fetchone()
    metrics = dict(row)
    jobs = db.execute("""
        SELECT status, completed_at FROM background_jobs
        WHERE job_type='score-signals' AND json_valid(params)
          AND json_extract(params,'$.backfillRecent')=1 AND status IN ('failed','completed','cancelled')
        ORDER BY datetime(completed_at) DESC, rowid DESC LIMIT 2
    """).fetchall()
    metrics["for_you_last_backfill_at"] = jobs[0]["completed_at"] if jobs else None
    metrics["for_you_repeat_failures"] = len(jobs) == 2 and all(j["status"] == "failed" for j in jobs)
    return metrics


def database_metrics(db, valid):
    def count(sql):
        return db.execute(sql).fetchone()[0]
    metrics = {
        "items_total": count("SELECT COUNT(*) FROM information_items"),
        "latest_item": count("SELECT MAX(created_at) FROM information_items"),
        "items_24h": count("SELECT COUNT(*) FROM information_items WHERE created_at>=datetime('now','-24 hours')"),
        "valid_items_24h": count("SELECT COUNT(*) FROM information_items i WHERE i.created_at>=datetime('now','-24 hours') "
                                "AND EXISTS(SELECT 1 FROM ai_summaries s WHERE s.item_id=i.id AND " + valid + ")"),
        "summaries_total": count("SELECT COUNT(*) FROM ai_summaries s WHERE " + valid),
        "enrich_pending": count("SELECT COUNT(*) FROM information_items i WHERE COALESCE(i.enrichment_attempts,0)<3 "
                                "AND NOT EXISTS(SELECT 1 FROM ai_summaries s WHERE s.item_id=i.id AND " + valid + ")"),
        "enrich_exhausted_24h": count("SELECT COUNT(*) FROM information_items i WHERE i.created_at>=datetime('now','-24 hours') "
                                    "AND COALESCE(i.enrichment_attempts,0)>=3 AND NOT EXISTS"
                                    "(SELECT 1 FROM ai_summaries s WHERE s.item_id=i.id AND " + valid + ")"),
        "outbox_pending": count("SELECT COUNT(*) FROM outbox WHERE dispatched_at IS NULL"),
        "outbox_oldest": count("SELECT MIN(created_at) FROM outbox WHERE dispatched_at IS NULL"),
        "active_jobs": count("SELECT COUNT(*) FROM background_jobs WHERE status IN ('running','queued','pending')"),
        "jobs_stuck_6h": count("SELECT COUNT(*) FROM background_jobs WHERE status IN ('running','queued','pending') "
                               "AND COALESCE(started_at,created_at)<datetime('now','-6 hours')"),
    }
    row = db.execute("SELECT completed_at,result FROM background_jobs WHERE job_type='full-pipeline' "
                     "AND status='completed' ORDER BY completed_at DESC LIMIT 1").fetchone()
    metrics["pipeline_completed_at"] = row["completed_at"] if row else None
    result = json.loads(row["result"] or "{}") if row else {}
    metrics.update(pipeline_stage_metrics(result))
    row = db.execute("SELECT MAX(completed_at) FROM background_jobs "
                     "WHERE job_type='full-pipeline' AND status='failed'").fetchone()
    metrics["pipeline_failed_at"] = row[0]
    row = db.execute("SELECT value FROM user_data WHERE key='scheduler_config' AND user_id=''").fetchone()
    schedule = json.loads(row[0] or "{}") if row else {}
    metrics["scheduler_enabled"] = schedule.get("enabled", False)
    metrics["scheduler_task"] = schedule.get("task", "pipeline")
    metrics["digest_completed_at"] = count("SELECT MAX(completed_at) FROM background_jobs "
                                           "WHERE job_type='build-digest' AND status='completed'")
    metrics["collection_errors"] = [dict(r) for r in db.execute("""
        SELECT s.slug,s.last_error_class,s.last_success_at,c.failures,c.next_due_at
        FROM sources s LEFT JOIN source_collection_state c USING(slug)
        WHERE s.is_active=1 AND s.last_error_class IS NOT NULL""")]
    metrics["collection_active"] = count("SELECT count(*) FROM sources WHERE is_active=1")
    # A successful retry on the primary clears the warning. Skipped rounds do not.
    deliveries = [dict(r) for r in db.execute("""
        WITH recent AS (
          SELECT CASE WHEN job_type='fetch-source' THEN json_array(json(result))
                      ELSE json_extract(result,'$.fetch') END AS rounds,
                 completed_at, rowid AS job_row
          FROM background_jobs WHERE job_type IN ('fetch-all','fetch-source')
            AND status IN ('completed','failed') AND json_valid(result)
            AND completed_at >= datetime('now','-3 days') ORDER BY completed_at DESC, rowid DESC LIMIT 512
        ), attempts AS (
          SELECT json_extract(f.value,'$.source') slug, f.value AS receipt,
                 row_number() OVER (PARTITION BY json_extract(f.value,'$.source')
                                    ORDER BY r.completed_at DESC, r.job_row DESC) attempt
          FROM recent r, json_each(r.rounds) f
          WHERE json_extract(f.value,'$.skipped_by') IS NULL
        )
        SELECT a.slug, k.value AS role, json_extract(b.value,'$.via') via,
               json_extract(b.value,'$.items') AS items,json_extract(b.value,'$.latest_published_at') latest,
               json_extract(b.value,'$.primary_status') primary_status,
               json_extract(b.value,'$.primary_error') primary_error,
               json_extract(b.value,'$.next_retry_at') next_retry_at
          FROM attempts a JOIN sources s USING(slug),json_each('["primaries","fallbacks"]') k,
               json_each(a.receipt,'$.' || k.value) b
          WHERE a.attempt=1 AND s.is_active=1 AND json_type(b.value,'$.via')='text'
    """)]
    for role in ("primaries", "fallbacks"):
        metrics["collection_" + role] = [row for row in deliveries if row["role"] == role]
    metrics["collection_overdue"] = [r[0] for r in db.execute(
        "SELECT s.slug FROM sources s LEFT JOIN source_collection_state c ON c.slug=s.slug "
        "WHERE s.is_active=1 AND s.slug!='x-following' AND "
        "(c.slug IS NULL OR datetime(c.next_due_at)<datetime('now','-2 hours'))")]
    metrics["sources"] = {r["slug"]: {"active": bool(r["is_active"]),
                                     "last_success": r["last_success_at"]}
                          for r in db.execute("SELECT slug,is_active,last_success_at FROM sources "
                                              "WHERE slug IN ('reddit','x-following')")}
    row = db.execute("SELECT result FROM background_jobs WHERE job_type='enrich-items' "
                     "AND status='completed' ORDER BY completed_at DESC LIMIT 1").fetchone()
    result = json.loads(row[0] or "{}") if row else {}
    metrics["last_enrich"] = {key: result.get(key) for key in ("enriched", "failed", "deferred", "total")}
    return metrics


def directory_coverage(db, now):
    # A local read is evidence for the specific public page only. It can never
    # prove that the cloud checked it or that a new listing was reviewed.
    local = {}
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bloomtaxon_directory_checks'").fetchone():
        return local
    for row in db.execute("""
            SELECT source_id,success_at,changed_at,scanned,entries FROM bloomtaxon_directory_checks
            WHERE failures=0 AND success_at BETWEEN ? AND ?""", (now - 4 * 3600000, now)):
        entries = json.loads(row["entries"])
        if row["scanned"] > 0:
            local[row["source_id"]] = {"success_at": row["success_at"], "changed_at": row["changed_at"],
                                       "listed": len(entries), "scanned": row["scanned"],
                                       "latest": max((entry["day"] for entry in entries), default=None)}
    return local


def cloud_metrics(db):
    now = int(time.time() * 1000)
    local = directory_coverage(db, now)
    row = db.execute("""
        SELECT count(*) AS cloud_runs_24h,
               count(*) FILTER (WHERE json_extract(report,'$.new_events')=0
                 AND json_extract(report,'$.zero_reason') IS NULL) AS cloud_unexplained_24h,
               count(*) FILTER (WHERE status!='ok') AS cloud_degraded_24h
        FROM bloomtaxon_cloud_runs WHERE received_at >= (strftime('%s','now')-86400)*1000
    """).fetchone()
    result = dict(row)
    # Queued receipts can arrive together after downtime. Measure the quiet
    # period by observation time and keep digest findings separate from events.
    result.update(dict(db.execute("""
        SELECT datetime(max(finished_at)/1000,'unixepoch') AS cloud_last_run,
               datetime(max(finished_at) FILTER (WHERE json_extract(report,'$.new_events')>0)/1000,
                        'unixepoch') AS cloud_last_event
        FROM bloomtaxon_cloud_runs
    """).fetchone()))
    result.update(dict(db.execute("""
        SELECT count(*) AS cloud_zero_72h,
               count(*) FILTER (WHERE json_extract(report,'$.zero_reason')='unchanged') AS cloud_unchanged_72h,
               count(*) FILTER (WHERE json_extract(report,'$.zero_reason') IS NULL) AS cloud_unexplained_72h
        FROM bloomtaxon_cloud_runs WHERE finished_at >= (strftime('%s','now')-259200)*1000
          AND json_extract(report,'$.new_events')=0
    """).fetchone()))
    result["cloud_digest_findings_72h"] = db.execute("""
        SELECT count(*) FROM bloomtaxon_cloud_findings f JOIN bloomtaxon_digest_pdf p ON p.event_key=f.delivery_key
        WHERE delivery_key LIKE 'digest:%' AND observed_at >= (strftime('%s','now')-259200)*1000
    """).fetchone()[0]
    # An authenticated digest with cited findings and recent reasoned checks
    # constitute delivery even when nothing merits a breaking alert.
    latest = [json.loads(r[0]) for r in db.execute("""
        SELECT report FROM bloomtaxon_cloud_runs WHERE finished_at>=? ORDER BY finished_at DESC LIMIT 3
    """, (now - 4 * 3600000,))]
    result["cloud_recent_explained"] = sum(
        run["status"] == "ok" and run["sources_checked"] > 0 and run.get("zero_reason")
        in ("unchanged", "duplicate", "out_of_scope", "digest_only") for run in latest)
    # A successful check of an unrelated directory cannot clear a specific failure.
    known = {"https://www.csia.org.cn/front/branch/10": "csia-notices",
             "https://aise.csia.org.cn/news": "aise-news",
             "https://aise.csia.org.cn/": "aise-home",
             "https://www.imast.org.cn/": "imast-home",
             "https://www.bjsc.net.cn/bjsc/bgxx/xwzx/index.html": "bjsc-news",
             "https://ggzyfw.beijing.gov.cn/jyxxcggg/": "bj-procurement",
             "https://ggzyfw.beijing.gov.cn/jyxxzbjggg/": "bj-awards",
             "https://www.rdfz.cn/xwzx/tzgg.htm": "rdfz-notices",
             "https://www.gse.pku.edu.cn/syxw/kyxx/index.htm": "pku-education"}
    # A rolling count is historical. Only a strictly newer check of the
    # same publisher can resolve a failure. Preserve unlabelled incidents.
    states, recovered, causes, pending = {}, {}, {}, {}
    unresolved = uncovered = 0

    def independent_read(key, failed_at):
        # Only these two homepages have bounded, complete listing checks.
        # Never close a gap on a partial archive or a same-day publication.
        page = local.get(key)
        if key not in ("aise-home", "imast-home") or not page or not page["latest"] or page["success_at"] <= failed_at:
            return False
        day = dt.datetime.fromtimestamp(failed_at / 1000, UTC).astimezone(dt.timezone(dt.timedelta(hours=8))).date()
        return page["latest"] < day.isoformat() and (page["changed_at"] or 0) < failed_at

    for row in db.execute("""
            SELECT report,finished_at,received_at >= (strftime('%s','now')-86400)*1000 AS recent
            FROM bloomtaxon_cloud_runs ORDER BY finished_at DESC, received_at DESC LIMIT 512"""):
        report = json.loads(row["report"])
        checks = report.get("source_checks", [])
        failures = {known.get(label, label) for label in report.get("failed_sources", [])}
        failures.update(check["id"] for check in checks if check["status"] == "failed")
        gaps = [key for key in failures if recovered.get(key, 0) <= row["finished_at"]]
        if row["recent"] and report["status"] != "ok" and (not failures or gaps):
            unresolved += 1
            if not failures or any(not independent_read(key, row["finished_at"]) for key in gaps):
                uncovered += 1
        for key in failures:
            if key in known.values():
                if recovered.get(key, 0) <= row["finished_at"]:
                    pending[key] = row["finished_at"]  # oldest unresolved check
                    states[key] = "failed"
                    causes.setdefault(key, next((check.get("failure_reason", "unknown") for check in checks
                                                if check["id"] == key and check["status"] == "failed"), "unknown"))
        for check in checks:
            key = check["id"]
            if key in known.values() and key not in failures and check["status"] == "ok" and check["listed"] > 0:
                states.setdefault(key, "ok")
                recovered.setdefault(key, row["finished_at"])
    result["cloud_unresolved_24h"] = unresolved
    result["cloud_uncovered_24h"] = uncovered
    result["cloud_pending_rechecks"] = len(pending)
    result["directory_checks"] = local
    result["directory_checks_stale"] = len(set(known.values()) - local.keys())
    result["directory_reviews_overdue"] = db.execute("""
        SELECT count(*) FROM bloomtaxon_directory_checks WHERE review_since<=?
    """, (now - 24 * 3600000,)).fetchone()[0] if local else 0
    result["cloud_independent_coverage"] = sorted(key for key, failed_at in pending.items()
                                                  if independent_read(key, failed_at))
    result["cloud_overdue_rechecks"] = sorted(key for key, failed_at in pending.items()
                                              if now - failed_at >= 24 * 3600000)
    result["cloud_sources"] = states
    result["cloud_failure_reasons"] = causes
    return result


def source_warnings(metrics, now):
    warnings = []
    if metrics.get("independent_collection"):
        for row in metrics.get("collection_errors", []):
            warnings.append("source_error:" + row["slug"] + ":" + row["last_error_class"])
            if (row.get("failures") or 0) >= 3:
                warnings.append("source_repeated:" + row["slug"])
        for row in metrics.get("collection_fallbacks", []):
            warnings.append("source_fallback:" + row["slug"] + ":" + row["via"])
    if "cloud_runs_24h" in metrics:
        if not metrics["cloud_runs_24h"]:
            warnings.append("cloud_no_reports_24h")
        elif metrics["cloud_uncovered_24h"]:
            warnings.append("cloud_degraded_24h")
        supplied = metrics["cloud_independent_coverage"]
        missing = [name for name, status in metrics["cloud_sources"].items() if status == "failed"
                   and (name not in supplied or name in metrics["cloud_overdue_rechecks"])]
        if not metrics["cloud_last_run"] or now - epoch(metrics["cloud_last_run"]) >= 4 * 3600:
            warnings.append("cloud_stale_4h")
        if metrics["directory_checks_stale"]:
            warnings.append("directory_check_stale")
        if metrics["directory_reviews_overdue"]:
            warnings.append("directory_review_overdue")
        quiet = bool(metrics["cloud_last_event"] and now - epoch(metrics["cloud_last_event"]) >= 72 * 3600)
        metrics["cloud_no_events_72h"] = quiet
        metrics["cloud_research_active_72h"] = bool(not missing and not metrics["cloud_uncovered_24h"]
                                                   and not metrics["directory_checks_stale"]
                                                   and not metrics["directory_reviews_overdue"]
                                                   and metrics["cloud_recent_explained"] == 3
                                                   and metrics["cloud_digest_findings_72h"] > 0)
        if quiet and not metrics["cloud_research_active_72h"]:
            warnings.append("cloud_no_events_72h")
        for name in missing:
            warnings.append("cloud_source_failed:" + name)
    return warnings


def collect(cfg, previous_issues=()):
    metrics, faults = {}, []
    for unit in ("argus-eagleye.service",) + TIMERS:
        try:
            if unit_property(unit, "ActiveState") != "active":
                faults.append("inactive:" + unit)
        except Exception:
            faults.append("unknown:" + unit)
            if "inactive:" + unit in previous_issues:
                faults.append("inactive:" + unit)
    for prop, expected, issue in (
        ("UnitFileState", "masked", "snapshot_not_masked"),
        ("ActiveState", "inactive", "snapshot_timer_active"),
    ):
        try:
            if unit_property("eagleye-snapshot.timer", prop) != expected:
                faults.append(issue)
        except Exception:
            faults.append("snapshot_state_unknown")
            if issue in previous_issues:
                faults.append(issue)
    metrics["free_gib"] = round(shutil.disk_usage(Path(cfg["DB"]).parent).free / 2**30, 2)
    try:
        file = Path(str(cfg["DB"]) + ".kg-metrics.json")
        if file.stat().st_size > 2 * 1024 * 1024:
            raise ValueError("Oversized snapshot")
        metrics["kg_snapshot_at"] = json.loads(file.read_text())["computed_at"]
        if epoch(metrics["kg_snapshot_at"]) > time.time() + 300:
            raise ValueError("Future snapshot")
    except (OSError, ValueError, TypeError, AttributeError, KeyError):
        metrics["kg_snapshot_at"] = None
    pid = int(unit_property("argus-eagleye.service", "MainPID") or 0)
    # Read only the flags used by the monitor. Never persist the environment.
    environment = Path("/proc", str(pid), "environ").read_bytes().split(b"\0") if pid else []
    backend = os.environ.get("KG_EMBED_BACKEND") or next(
        (entry.partition(b"=")[2].decode("ascii", errors="replace")
         for entry in environment if entry.startswith(b"KG_EMBED_BACKEND=")), None) or None
    release = Path("/proc", str(pid), "cwd") if pid else Path(__file__).resolve().parents[2]
    with closing(connect_ro(cfg["DB"])) as db:
        key = None
        try:
            key = db.execute("SELECT k.key FROM api_keys k JOIN users u ON u.id=k.user_id "
                             "WHERE k.active=1 AND u.status='active' AND u.role='admin' "
                             "AND (k.expires_at IS NULL OR datetime(k.expires_at)>datetime('now')) LIMIT 1").fetchone()
            health = read_api(cfg["BASE"], key[0], "/api/health") if key else {}
            if health.get("status") != "ok" or health.get("database") != "connected":
                faults.append("authenticated_health_failed")
        except Exception:
            faults.append("authenticated_health_failed")
        try:
            feed = read_api(cfg["BASE"], key[0], "/api/for-you?sinceDays=3&limit=60")
            items, mode = feed["items"], feed["ranking_mode"]
            if (not isinstance(items, list) or len(items) > 60 or mode not in ("scored", "recent", "empty")
                    or bool(items) != (mode != "empty")):
                raise ValueError("Invalid feed")
            metrics.update(for_you_returned=len(items), for_you_ranking_mode=mode)
        except Exception:
            faults.append("for_you_api_failed")
    with closing(connect_ro(cfg["DB"])) as db:
        db.execute("BEGIN")
        try:
            metrics.update(for_you_metrics(db, cfg["VALID"], release, environment))
        except (sqlite3.Error, OSError, subprocess.SubprocessError):
            faults.append("for_you_metrics_unavailable")
        metrics.update(database_metrics(db, cfg["VALID"]))
        if b"EAGLEYE_BLOOMTAXON_RESEARCH_MODE=external" in environment:
            metrics.update(cloud_metrics(db))
        workload = monitor_workload(db, release, backend)
        metrics["kg_workload"] = workload
        metrics["kg_pending"] = workload["pending"] if workload is not None else None
    metrics["independent_collection"] = b"COLLECTION_SCHEDULE_ENABLED=1" in environment
    return metrics, faults


def evaluate(metrics, previous, now, fire_floor):
    issues, progress = [], {}
    def age(value):
        return now - epoch(value)
    if metrics["free_gib"] < 10:
        issues.append("disk_free_below_10gib")
    # Allow a missed two-hour periodic refresh and the next retry.
    if "kg_snapshot_at" in metrics and age(metrics["kg_snapshot_at"]) > 5 * 3600:
        issues.append("kg_snapshot_stale")
    independent = metrics.get("independent_collection", False)
    if independent:
        if not metrics.get("scheduler_enabled"):
            issues.append("collection_scheduler_disabled")
        issues.extend("collection_overdue:" + slug for slug in metrics.get("collection_overdue", []))
        failed = sum(row["last_error_class"] != "partial" for row in metrics.get("collection_errors", []))
        if failed >= 3 and failed * 2 >= metrics.get("collection_active", 0):
            issues.append("collection_widespread_failure")
        if metrics.get("scheduler_task") == "digest" and age(metrics.get("digest_completed_at")) > 36 * 3600:
            issues.append("digest_no_completion_36h")
    if not independent or metrics.get("scheduler_task") == "pipeline":
        if age(metrics["pipeline_completed_at"]) > 36 * 3600:
            issues.append("pipeline_no_completion_36h")
        if not metrics["pipeline_stages_complete"] or metrics["pipeline_failed_stages"]:
            issues.append("pipeline_incomplete")
        if epoch(metrics["pipeline_failed_at"]) > epoch(metrics["pipeline_completed_at"]) and not metrics["active_jobs"]:
            issues.append("pipeline_failed_without_successful_resume")
    if age(metrics["latest_item"]) > 48 * 3600:
        issues.append("no_new_items_48h")
    if metrics["outbox_pending"] and age(metrics["outbox_oldest"]) > 2 * 3600:
        issues.append("outbox_undispatched_2h")
    if metrics["jobs_stuck_6h"]:
        issues.append("jobs_stuck_6h")
    for slug in ("reddit", "x-following"):
        source = metrics["sources"].get(slug)
        if not source:
            issues.append("source_missing:" + slug)
        elif source["active"] and age(source["last_success"]) > 48 * 3600:
            issues.append("source_no_success_48h:" + slug)
    old_metrics = previous.get("metrics", {})
    if (metrics.get("for_you_ranking_mode") == "recent"
            or (metrics.get("for_you_pending", 0) and metrics.get("for_you_scored") == 0)):
        issues.append("for_you_ranked_feed_unavailable")
    if metrics.get("for_you_returned") == 0 and metrics.get("for_you_scored", 0) > 0:
        issues.append("for_you_empty_with_scores")
    pending = metrics.get("for_you_pending", 0)
    if pending and metrics.get("for_you_repeat_failures"):
        issues.append("for_you_backfill_failed_twice")
    last_progress = previous.get("progress", {}).get("for_you", now)
    if (not old_metrics.get("for_you_pending") or not pending or pending < old_metrics["for_you_pending"]
            or epoch(metrics.get("for_you_latest_score_at")) > epoch(old_metrics.get("for_you_latest_score_at"))):
        last_progress = now
    progress["for_you"] = last_progress
    if pending and now - last_progress >= 7200:
        issues.append("for_you_backlog_stalled_2h")
    for kind, floor in (("enrich", fire_floor), ("kg", 200)):
        pending = metrics[kind + "_pending"]
        if kind == "kg" and pending is None:
            issues.append("kg_workload_unavailable")
            continue
        old_pending = old_metrics.get(kind + "_pending", pending)
        last_progress = previous.get("progress", {}).get(kind, now)
        if kind == "kg":
            backend = (metrics.get("kg_workload") or {}).get("backend", "hash")
            old_backend = (old_metrics.get("kg_workload") or {}).get("backend", "hash")
            if backend != old_backend:
                last_progress = now
        if old_pending is None or pending < floor or pending < old_pending:
            last_progress = now
        if kind == "enrich" and metrics["summaries_total"] > old_metrics.get("summaries_total", metrics["summaries_total"]):
            last_progress = now
        progress[kind] = last_progress
        if pending >= floor and now - last_progress >= 6 * 3600:
            issues.append(kind + "_backlog_stalled_6h")
    return issues, progress


def persist(directory, state, previous):
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    encoded = json.dumps(state, ensure_ascii=False, sort_keys=True)
    if len(encoded.encode()) + 1 > 65536:
        raise ValueError("State exceeds size limit")
    temporary = directory / "latest.tmp"
    temporary.write_text(encoded + "\n")
    temporary.replace(directory / "latest.json")
    old, new = set(previous.get("issues", [])), set(state["issues"])
    old_warnings, warnings = set(previous.get("warnings", [])), set(state["warnings"])
    if old == new and old_warnings == warnings:
        return None
    # Never copy raw pipeline diagnostics into the journal.
    def public_warnings(values):
        return sorted({v.split(":", 2)[0] if v.startswith("pipeline_degraded:") else v for v in values})
    event = {"at": state["checked_at"], "new_issues": sorted(new-old),
             "resolved_issues": sorted(old-new), "issues": sorted(new),
             "new_warnings": public_warnings(warnings-old_warnings),
             "resolved_warnings": public_warnings(old_warnings-warnings)}
    record = json.dumps(event, ensure_ascii=False) + "\n"
    log = directory / "changes.jsonl"
    if log.exists() and log.stat().st_size + len(record.encode()) > 65536:
        log.replace(directory / "changes.previous.jsonl")
    with log.open("a") as output:
        output.write(record)
    return event


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument("--drainer", default=str(Path.home() / ".local/bin/eagleye-drain.py"))
    parser.add_argument("--state-dir", default=str(Path.home() / ".local/state/eagleye-monitor"))
    parser.add_argument("--print-status", action="store_true")
    args = parser.parse_args()
    directory = Path(args.state_dir)
    previous, issues, metrics, progress = {}, [], {}, {}
    warnings = []
    path = directory / "latest.json"
    if path.exists():
        try:
            if path.stat().st_size > 65536:
                raise ValueError("Oversized state")
            previous = json.loads(path.read_text())
            if not isinstance(previous, dict):
                raise ValueError("Invalid state")
            if not isinstance(previous.get("metrics", {}), dict) or not isinstance(previous.get("progress", {}), dict):
                raise ValueError("Invalid metrics or progress")
            for field in ("issues", "warnings"):
                if not isinstance(previous.get(field, []), list) or not all(isinstance(x, str) for x in previous.get(field, [])):
                    raise ValueError("Invalid alerts")
        except Exception:
            previous = {}
            issues.append("monitor_state_unreadable")
    progress = previous.get("progress", {}) if isinstance(previous.get("progress", {}), dict) else {}
    now = time.time()
    try:
        cfg = config(args.drainer)
        metrics, faults = collect(cfg, previous.get("issues", []))
        issues.extend(faults)
        warnings.extend(source_warnings(metrics, now))
        if not metrics.get("independent_collection") or metrics.get("scheduler_task") == "pipeline":
            warnings.extend(pipeline_degraded_warnings(metrics))
        derived, progress = evaluate(metrics, previous, now, cfg["THRESHOLD"])
        issues.extend(derived)
    except Exception as error:
        # Never expose exceptions containing a URL, API key or database content.
        issues.append("monitor_check_failed:" + type(error).__name__)
        # A failed sample cannot confirm recovery of previously observed faults.
        issues.extend(issue for issue in previous.get("issues", []) if not issue.startswith("monitor_"))
        warnings = previous.get("warnings", [])
    state = {"checked_at": dt.datetime.fromtimestamp(now, UTC).isoformat(),
             "issues": sorted(set(issues)), "warnings": sorted(set(warnings)),
             "metrics": metrics, "progress": progress}
    try:
        event = persist(directory, state, previous)
    except Exception as error:
        # A failed state disk must still produce a visible, sanitized failure.
        print(json.dumps({"checked_at": state["checked_at"],
                          "issues": sorted(set(issues + ["monitor_state_write_failed:" + type(error).__name__]))}))
        return 1
    if args.print_status:
        print(json.dumps(state, ensure_ascii=False))
    elif event:
        print(json.dumps(event, ensure_ascii=False))
    return 1 if issues else 0


if __name__ == "__main__":
    raise SystemExit(main())
