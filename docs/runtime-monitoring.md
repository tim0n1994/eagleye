# Optional runtime evidence in MCP

An operator can set EAGLEYE_MCP_MONITOR_PATH to an existing local monitor JSON
file. The authenticated system_overview tool then includes runtime_monitor;
the same evidence is included by fetch for system:overview. With no path,
the status is not_configured and no file is read.

The file must contain checked_at (a UTC/offset timestamp), issues (an array of
monitor issue codes), and metrics (an object). Only allowlisted numeric counts,
disk space, timestamps and fixed issue codes are returned. Raw state, file paths,
exception text, endpoints, model names and credentials are never returned. Callers
cannot supply a path through MCP. Symlinks and non-regular files are rejected,
and reads are capped at 64 KiB.

Evidence older than 90 minutes is stale; unreadable or invalid state is
unavailable. Neither is healthy. A cloud notifier should compare incident sets,
send on new actionable issues or recovery, retain delivery IDs to avoid duplicate
notifications, and alert when the expected local monitor stops refreshing.
No configured notifier or successful future delivery is implied by this reader.

This bridge is read-only. It does not fetch data, change production settings,
restart services, copy the database, or enable backups. Monitoring a disabled
snapshot policy never requires enabling a daily full database backup.

With independent collection, individual fetch errors, three consecutive
failures and active fallback channels appear in warnings. Failed checks that
affect at least half of enabled sources (minimum three hard failures) raise
an issue. Overdue scheduling and missing core feeds retain their own alarms.
The monitor exits nonzero for issues and records changes to both lists in
changes.jsonl. MCP reports degraded for either list and removes source names.

External BloomTaxon reports distinguish a quiet 72 hours from an absence of
reports for 24 hours. The rolling degraded count includes recovered incidents.
The unresolved count requires a later successful, nonempty check of each
failed directory to clear an incident. Unlabelled failures remain unresolved
for the full window. A successful delivery about another source does not
confirm recovery. The directory evidence in writer receipts is advisory and
does not create alerts or findings. The writer can verify the stored reason
and directory IDs in run_receipt, including on an idempotent retry.
