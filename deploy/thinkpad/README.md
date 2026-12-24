# ThinkPad operations

## Remote development

Select your application host and checkout in Codex Desktop. Keep its SSH alias,
network addresses, credentials and model selections in private host configuration.
Shell access uses your own SSH identity:

```sh
ssh "$EAGLEYE_SSH_HOST"
export PATH="$HOME/.local/bin:$PATH"
cd "$HOME/projects/eagleye"
```

The API, MCP, proxy and drain units are pinned to the validated release
directory by one fixed drop-in each: `<unit>.service.d/` followed by 60 `z` and
`-release.conf`. Every deploy rewrites that file in place. Never add another
release drop-in: drop-ins apply in filename order, so old ones pile up and a
wrongly named one silently wins. Feature settings keep their own drop-ins and
sort before the release file.
Inspect `systemctl --user show argus-eagleye.service -p WorkingDirectory -p ExecStart`
instead of treating the development checkout as the running release. The live
database is selected by the private `EAGLEYE_DB_PATH` setting. Make feature changes in
a separate worktree, with an isolated database and port; merge and deploy after checks.
Do not restart the API while a collection or backfill job is active.

Switch releases with the helper shipped in the new release. It carries the unit
commands over from the current release file, refuses to rewrite a file that
holds settings a deploy does not own, backs up the previous file and verifies
the loaded pin. It restarts nothing: drain jobs, then restart each unit with a
probe. `--restore` puts the previous release files back.

```sh
python3 -B "$NEW/deploy/thinkpad/pin-release.py" --release "$NEW" --previous "$OLD" --db "$EAGLEYE_DB_PATH" --log "$LOG" --apply
python3 -B "$NEW/deploy/thinkpad/pin-release.py" --restore "$LOG" --previous "$OLD"
```

```sh
git worktree add -b codex/my-change "$HOME/worktrees/eagleye-my-change" main
```

Code, jobs, dependencies and data stay on the ThinkPad SSD. Historical WDC HDD
mounts remain read-only and must not be used for new backups or runtime state.

## Writer and reporting configuration

Deploy the graph timer and server from the same release. Point all SQLite
writers at the same `EAGLEYE_DB_PATH`. On Linux, graph jobs use util-linux
`flock` on `heavy.lock` beside the resolved database file. If a maintenance
gate already owns another lock path, set `EAGLEYE_HEAVY_LOCK` to its absolute
path for every participating process. Keep the lock file in place during runs.
The default write wait is 5000 ms (`EAGLEYE_SQLITE_BUSY_TIMEOUT_MS`).

Include both `073_digest_rank.sql` and `074_kg_vector_inventory.sql`. Allow
disk space and startup time for both indexes. Keep the private
`<database>.pending/` directory beside the database across releases. It holds
job outcomes awaiting SQLite write access. Never serve it as a static asset.
Inspect `[job-outcome]` logs before reverting to a release without replay support. Ship `kg-worker/eagleye_kg/sql/`, `workload.py` and
`scripts/kg_workload_report.py` with the application. Update the installed
copy of `eagleye-monitor.py` too. Its query helper is loaded from the running
application's working directory. Set the same `KG_EMBED_BACKEND` in the
timer, server and monitor environments, especially when the server reads
its configuration from a dotenv file. An unavailable query produces an
unknown workload. Historical coverage keeps its original denominator.

See [the architecture review](../../docs/architecture-axiomatic.zh.md#第二轮实施记录)
for counters, scope, recovery behavior and rollout limits.

## Service checks

```sh
systemctl --user is-active argus-eagleye.service argus-eagleye-mcp.service argus-eagleye-mcp-proxy.service argus-eagleye-xhs.service
loginctl show-user "$USER" -p Linger
curl --fail "${EAGLEYE_API_BASE_URL:?set your private API URL}/" -o /dev/null
curl --fail http://127.0.0.1:3020/health
```

Cloudflare, model gateways and network egress are host infrastructure outside
this repository. Do not stop a shared tunnel based on an application name.
Check the active host ingress unit rather than assuming a historical unit name.

## SSD policy and daily incremental collection

The ThinkPad uses independent source schedules and a daily **01:00 Asia/Shanghai**
briefing. See [collection configuration](README-collection.md) for cadence,
checkpoint semantics and rollout/rollback. Keep the existing Outbox, enrichment,
X and KG drain jobs. Do not add a second full-pipeline timer. The public default
scheduler remains disabled; private host configuration enables the policy.

Daily full-database snapshots are **disabled and masked**. Reapplying this policy
preserves the mask, so enabling timers during deployment cannot silently restore
daily database copies. The installer preserves an old timer definition as a
small `.timer.disabled` file. It does not delete the existing recovery snapshot.
There is no daily database-copy task or automated business-data deletion.

Deployment backups are created only when required by a deployment/migration;
the daily 04:45 retention task creates no backups and keeps the newest one.
It fails closed if that backup lacks a valid integrity manifest or its size does
not match the manifest. In-use backups and historical migration/relocation
archives remain protected. The two deployment backup roots are
`~/.local/share/argus/eagleye-backups` and `~/projects/eagleye-backups`.

At 04:15, a read-only growth report records UTC-window 24-hour ingestion, DB/WAL
sizes, free SSD space and queue counts. It keeps only 365 small JSONL observations
in `~/.local/share/argus/eagleye-growth/observations.jsonl`. Deltas are between
observations; use `elapsed_seconds` before treating a partial interval as a day.
No database copies are made. Backfills and old business-record retention require
a separate bounded plan; avoid replacing new-data collection with history replay.

Apply the tracked policy from the checkout containing these files:

```sh
python3 -B deploy/thinkpad/install-storage-policy.py          # read-only preflight
python3 -B deploy/thinkpad/install-storage-policy.py --apply  # install/enable accounting and retention
systemctl --user is-enabled eagleye-snapshot.timer           # must print masked (nonzero exit)
systemctl --user is-active eagleye-snapshot.service          # must print inactive
systemctl --user start eagleye-growth-report.service         # read-only DB metrics
~/.local/bin/eagleye-backup-prune.sh --dry-run
```

The installer requires an existing migrated DB, preserves scheduler run IDs and
retry receipts, and does not run or restart the API/pipeline. Restore collector
sessions and other credentials separately; they must never be committed.
The API process uses the host's Asia/Shanghai timezone for its 01:00 schedule.
Storage timers specify Asia/Shanghai explicitly.

## LLM task routing recovery

The October 29 production policy routes all seven task types to the configured
primary model (four slots, matching the global concurrency limit). A separately
configured model is a bounded one-slot fallback for every task. Duplicate
routes are disabled; their private configuration is preserved.
This prevents normal translation concurrency from overflowing onto the
reasoning model, and gives digest/classify/graph an alternative route.

After restoring private credentials and verified endpoints, copy
`deploy/thinkpad/deployment.example.json` outside the checkout, set mode `600`,
and fill its host, live database path, API bind address, endpoint IDs and model
identities locally. Never commit the filled file. Inspect and explicitly apply
the policy through the running API:

```sh
node scripts/apply-thinkpad-llm-policy.js --db "$EAGLEYE_DB_PATH" --config "$HOME/.config/eagleye/deployment.json"
node scripts/apply-thinkpad-llm-policy.js --db "$EAGLEYE_DB_PATH" --config "$HOME/.config/eagleye/deployment.json" --apply
```

The installer uses a read-only database connection to obtain an existing admin
credential, then uses the application's authenticated configuration API. It
preserves masked credentials, disabled routes and timeout/queue settings, refuses
unrecognized active routes, and refuses changes while jobs are active. It checks
the host and live DB path, so a backup cannot authorize a production change.
It neither restarts the API nor copies the database. Run bounded real
translation, digest and hierarchy jobs after applying; a tiny endpoint probe is
not sufficient acceptance evidence.

Both routes still share the local LiteLLM gateway. This policy provides model
fallback, not independent gateway availability. Upstream HTTP failures on
October 27–28 were recorded only as `HTTP_ERROR`, so their original status/body
cannot be reconstructed from Eagleye telemetry. After the October 29 gateway
catalog sync, real requests succeeded again. Historical `TRUNCATED` failures
also show why the reasoning model remains a fallback: its reasoning consumes the same
output budget as the requested JSON. Keep monitoring fallback outcomes.

Production acceptance on October 29: 100/100 translations, a persisted 25-item
daily digest, and hierarchy coverage of 240/240 selected tags (7 domains,
23 topics, 71 subtopics). One primary translation hit `TRUNCATED`; the same
trace completed on fallback attempt 2, with zero failed translation items.

## On-demand backup and restore verification

The existing backup utility uses SQLite's online backup API. It captures WAL
changes consistently while the production service continues running.

```sh
umask 077
mkdir -p "$HOME/.local/share/argus/eagleye-backups"
node scripts/backup-eagleye.js --db "$EAGLEYE_DB_PATH" --out "$HOME/.local/share/argus/eagleye-backups"
node scripts/restore-verify.js --backup "$HOME/.local/share/argus/eagleye-backups/CHOSEN-BACKUP.db"
sha256sum "$HOME/.local/share/argus/eagleye-backups/CHOSEN-BACKUP.db"
```

Require an integrity result of `ok`, a present manifest, exact table-count
matches and no mismatches. Verification works on a disposable copy and does not
replace the live database. A successful restore check is not authorization to
overwrite production. Preserve newer data and arrange a maintenance window
before a real replacement.

Local SSD backups protect against accidental edits; they do not protect against
loss of the SSD. Keep an encrypted copy on a separately chosen device or storage
service. Never upload the database or credentials into the Git repository.

## Rebuild on another Linux host

1. Clone the repository and select the validated commit.
2. Install a supported Node release, Python 3.12 and uv; run `npm ci` and
   `uv sync --locked --project kg-worker`.
3. Restore a verified database snapshot to the intended SSD path. Check that the
   file exists and is nonempty before starting any service; an omitted database
   path can otherwise create an empty database.
4. Restore external configuration through the private administrative channel.
   Required categories include application authentication, model gateway access,
   MCP credentials, collector sessions, Cloudflare credentials and service unit
   configuration. These are intentionally absent from Git.
5. Adapt the existing systemd user units to the new user's paths. Set an explicit
   Node/uv PATH and database path, enable user lingering, then enable the API,
   MCP, proxy and collector services.
   Apply `deploy/thinkpad/install-storage-policy.py --apply` after restoring the
   database. Do not enable daily snapshot jobs. Inspect that the scheduler is
   enabled for 01:00 and that the snapshot timer remains masked.
6. Validate authenticated business reads, a bounded real pipeline job, persisted
   graph/briefing output, the scheduler and the public hostnames. Keep HTTP,
   automated tests and real pipeline acceptance as separate results.

## Historical backlog

Backfill state is outside Git in
`~/.local/share/argus/eagleye-backfill/`.
Inspect the current job and persisted request ID before resuming it; never
create a duplicate job after an unknown response. The daily scheduler is paused
during backlog processing and is restored by the controller on successful
completion. Inspect actual database gaps and stage receipts before declaring
completion. A model label in a state file does not prove which endpoint handled
the requests.

Historical graph data includes previously identified dangling entity relations.
The endpoint-generation fix prevents new malformed links; it does not repair
every historical relation automatically.
