"""Read active-source KG totals for operator reports using the caller's connection."""
import json
from pathlib import Path
import sqlite3
import sys


def workload_totals(conn, backend=None):
    worker = Path(__file__).resolve().parents[1] / "kg-worker"
    sys.path.insert(0, str(worker))
    try:
        from eagleye_kg.workload import read_workload
        workload = read_workload(conn, backend=backend)
        return {key: value for key, value in workload.items() if key != "by_source"}
    except (ImportError, OSError, sqlite3.Error, ValueError):
        # Optional evidence. Old releases and databases can still report the
        # historical SLOs when the shared query or its input tables are absent.
        return None
    finally:
        sys.path.remove(str(worker))


def workload_report(conn):
    workload = workload_totals(conn)
    if workload is None:
        return "KG_PENDING=NA\nKG_WORKLOAD=NA"
    return "KG_PENDING=%d\nKG_WORKLOAD=%s" % (
        workload["pending"], json.dumps(workload, separators=(",", ":")))
