# Independent collection and processing

Enable `COLLECTION_SCHEDULE_ENABLED=1` in the private application environment
and keep scheduler_config enabled. Set its daily task to `digest` (01:00 local)
to stop running the full analysis pipeline on every collection. Manual full
pipelines remain available. Reverting to task=pipeline and disabling the env
flag restores daily orchestration without removing data or checkpoints.

Default cadence (overridable by sources.expected_interval_hours): news 6h,
release feeds 12h, papers and Xiaohongshu 24h, Startup Archive 168h. X remains
owned by its existing independent 2h timer. source_collection_state persists
next_due_at, last request/parse/commit, outcome and latest counts. Failures retry
after 5m, then 15m, 30m, 1h, 2h, 4h, 8h and 16h, capped at the source interval.
Sources on a 12h+ cadence carry a fixed per-source offset of up to 20m so feeds
sharing a host land in different rounds. Partial upstream
failures use the same backoff, retain available items, and report `partial` rather
than healthy. Manual bounded samples retry after 5m. Neither kind of partial round
advances the full-feed commit checkpoint.

Shared connector admission: 4 source rounds, 1 per source, 2 requests per host,
500ms spacing per host. export.arxiv.org is pinned to 1 request at a time with
3s spacing (the arXiv API terms), a 60s request idle timeout (ARXIV_TIMEOUT_MS,
capped at 120s) and 429 as a retryable status. Tune COLLECTION_CONCURRENCY,
COLLECTION_HOST_CONCURRENCY and COLLECTION_HOST_SPACING_MS. Host limits apply
to shared HTTP/RSS transports; browser/CLI adapters retain their own pacing.
These are process-local limits, not distributed locks.

RSS validators use a new v2 key and commit only after successful parsing and
storage of the complete returned set. Old early-written validators are ignored
once so retained feed entries can be recovered. Feed entries are no longer
truncated by a 36h cutoff or release/archive slice. Intentional relevance filters
still apply. API connectors using the shared date-window contract expand their
lookback from last successful commit with 24h overlap (initial 7d, max 30d).
Publisher feed retention and API pagination limits still bound recoverable
history: this is not a complete historical archive.

Successful empty and 304 rounds refresh availability, but do not invent new
content timestamps. /api/sources includes the collection object; source cards
show latest outcome, inserted/duplicate counts and next due time.

Raw saved items are immediately readable. Existing bounded enrichment and KG
queue drainers stay enabled; translations have an independent hourly batch of
50 and yield to active enrichment. Summaries prioritize the three specialist
source families. Daily digest also refreshes cheap source profiles/entity
statistics. Topic graph and tag hierarchy run separately weekly when idle;
the first run is scheduled a week after enabling. No new model or broker is
required. Cross-publication semantic event merging remains a separate feature;
URL/content deduplication and source quality profiles continue to be used.

Verification: syntax/lint, production migration/startup, authenticated source
API and one real feed round. No synthetic tests or load benchmark are required
for this delivery; content acceptance belongs to the operator.

The read-only monitor in `eagleye-monitor.py` checks source errors/overdue rounds
and daily digest freshness when independent collection is enabled. The legacy
36-hour full-pipeline completion rule applies only when that pipeline is scheduled.
Install it at `~/.local/bin/eagleye-monitor.py` with the existing monitor timer.
Retire `argus-eagleye-backfill.service` if its historical controller has been
removed; the independent enrichment, KG and outbox drainers remain enabled.

Humanoid company feeds use the current official endpoints: Tesla's Chinese
blog mirror, 1X Discover, Agility press releases, Apptronik press releases,
Fourier's public newsroom API, and Engineered Arts' official WordPress RSS.
Listing entries without a publication date retain an unknown date. Fourier
may legitimately return an empty news list; HTTP/schema failures remain visible.

## Publisher indexes and directory coverage

Nature Neuroscience uses the Crossref journal index for both electronic and
issue dates. A Crossref failure selects Europe PMC for recent electronic
publications. The Robot Report uses the publisher-specific Bing News index
and reconciles original URLs against the rolling Feedly archive. A ranked
index has no completeness guarantee. Reject a substitute that trails the
most recent known publication or exceeds the freshness window. Successful
jobs retain primary and fallback receipts, including the newest article day.

In external research mode, Eagleye checks first-party directories at startup
and every three hours. Failures back off from five minutes. Public evidence
uses a separate table from authenticated Sage receipts. Beijing school
procurement and award pages retain independent cursors and overlap. The
first pass scans five calendar days. Rechecks retain seven days of candidates.
Directory matches need a review of the original notice before publication.

The monitor retains the number of failed cloud checks, pending rechecks and
the 72-hour absence of new events. A fresh complete AISE or IMAST homepage
read can cover a failed period when the newest listing predates the failure
day and the page has no subsequent changes. Cloud confirmation stays pending.
The warning returns on loss of coverage or after 24 hours without confirmation.
Changes to school and procurement directories also require a source-specific
receipt within 24 hours. Empty, stale or failed reads cannot prove recovery.

When no breaking event has arrived for 72 hours, the monitor also checks
the three latest runs within four hours, actual PDF-linked findings from
the past 72 hours and directory coverage. Local review cards do not count
as cloud deliveries. A stale producer, missing evidence or overdue recheck
remains actionable. The private BloomTaxon page shows the two sets of checks
separately.
