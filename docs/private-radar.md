# Private project radar

The project appears as an Eagleye tab only for two explicitly named active,
verified accounts. Use their **existing user IDs**, not names, email guesses,
admin status or subscription plans. A missing, malformed, duplicate or
wrong-size list denies everyone. The page and JSON require browser sessions;
there is no public RSS link, reader token or external indexing.

## Private operator setup

1. Use the validated release process in `deploy/thinkpad/README.md` and first
   rehearse on a separate database. Resolve and confirm the two existing
   accounts from the application's account directory. Put their immutable,
   distinct IDs in the private service environment as
   `EAGLEYE_BLOOMTAXON_MEMBER_IDS=user-id-1,user-id-2`. Do not commit them.
2. Provision a separate high-entropy base64url key (32 random bytes), limited
   to this producer. Set its lowercase SHA-256 digest (no newline hashed) as
   `EAGLEYE_BLOOMTAXON_WRITER_SHA256` on the server. Retain the raw key only
   in the trusted producer's private file or secret manager. Do not put the
   key in a schedule prompt, URL, report, Git, or shell command history.
3. Set `EAGLEYE_BLOOMTAXON_ORIGIN` to the validated Eagleye HTTPS origin
   and `EAGLEYE_BLOOMTAXON_WRITER_FILE` to the 0600 secret file in the producer
   runtime. Do not enable automated delivery before verifying both allowed
   reader accounts, a denied third account, and a writer receipt.
4. Turn off writing by removing the server hash. Turn off reading by removing
   the member IDs. Migrations 064 and 065 are additive. Keep the original
   database and previous application release available for rollback.
5. The Eagleye service needs Poppler `pdfinfo`. If it is outside the service's
   PATH, set its executable path in `EAGLEYE_BLOOMTAXON_PDFINFO`. PDF parsing runs
   locally with a bounded input, timeout and output.

## Producer contract

Run `node scripts/bloomtaxon-ingest.cjs < payload.json`. The helper chooses the
PDF endpoint when `pdf_base64` is present. Both endpoints use the same scoped
Bearer credential and `Content-Type: application/json`. Send only the approved
content and its public sources.

| Delivery | Production endpoint | Fields |
| --- | --- | --- |
| Alert | `POST /api/bloomtaxon/ingest` | `kind: "alert"`, `day`, `title`, `body`, `sources`, `key` |
| PDF digest | `POST /api/bloomtaxon/ingest/pdf` | `day`, `title`, `pdf_base64` required. Plain-text `body` and `sources` optional. |

- `day` is the Beijing calendar date in YYYY-MM-DD. `title` and `body` are
  limited to 240 and 16,000 characters. `sources` accepts up to 20 HTTP(S)
  URLs with labels as `{ "label": "Source", "url": "https://example.org/" }`.
- Alert `key` is the SHA-256 hex of its stable identity (canonical source URL,
  entity and change). Alert JSON is limited to 64 KiB.
- `pdf_base64` is the standard padded base64 of a valid PDF without a
  password, JavaScript or interactive forms. The raw PDF limit is 8 MiB and
  the JSON request limit is 11,250,348 bytes.
- A `201 created` receipt means the entry or first PDF is stored. A
  `200 already_present` receipt means a replay. A digest is keyed by day. If
  a legacy text digest exists for that date, its first PDF is attached to
  the same row. Both the digest and PDF are committed together.
- An oversized request returns `413`. Invalid PDF or text-only digest
  uploads return `422`. A timeout is an unknown outcome. Retry the same
  alert key or digest date to fetch its receipt without overwriting content.

The two allowlisted browser sessions can preview a PDF at
`GET /api/bloomtaxon/digest-pdf?day=YYYY-MM-DD`. Add `&download=1` for an
attachment. HEAD is also supported. The endpoint uses private cache headers
and same-origin embedding. Feed lists carry only a `has_pdf` flag for PDFs.

## Active tracking

The private tab opens with BloomTaxon's decision cards and first-party
evidence. The server starts the first ecosystem cycle automatically. Each
subsequent Beijing day it selects an agenda from the project mandate and
previous evidence at 06:00 or the next available heartbeat. A persistent
lease prevents duplicate runs and allows recovery after an interruption.
The ecosystem cycle uses the existing Eagleye model route. It searches
Google News RSS in Chinese and English using short public research queries,
then reads first-party directories and related documents. Search results
remain leads. Government, university and registered first-party pages can
support a decision card after literal evidence validation.

Each card distinguishes the observed facts, implications for BloomTaxon,
a next step and an unresolved question. Older cases and standing mechanisms
are labeled as landscape evidence. Verified dated updates continue through
the existing watch worker. The ecosystem cycle schedules its own follow-ups
in five lanes, including funding, Beijing pilots, competitors, partners and
real research. The manually submitted topic and trigger contracts remain
available for explicit investigations.

The default directory covers Beijing education notices, Beijing science and
technology funding and research notices, and the CodeAI newsroom. Coverage is
bounded by those origins. An operator can replace it with a private JSON
catalog via EAGLEYE_BLOOMTAXON_SOURCES_FILE. Entries need label, HTTPS url and
a focus array. Supported focus values are beijing, funding, pilot, research
and competitor. Optional fields include links and article as CSS selectors,
feed as a boolean and path as a URL prefix. Approved RSS or Atom hosts must
also host the authoritative articles they link to.

An optional team-controlled SearXNG search endpoint can be configured in
EAGLEYE_BLOOMTAXON_SEARXNG_URL. Only the explicit topic and conditions are
sent in the search. Candidate results still need a registered first-party
origin and corroborating publication metadata or a related official document.
The server opens official pages and follows a bounded related link when
available. For a linked official PDF it reads the first four pages with
pdftotext. Old Word attachments are linked from the original notice and
require human review. Unreachable checks remain visible in tracking status.

Set EAGLEYE_BLOOMTAXON_RESEARCH_MODE=shadow for production comparison.
Findings and shadow editions are available only inside the two-reader private
tab. The official Feed continues to accept the existing Sage writes. At
09:00 Asia/Shanghai, the worker compiles verified developments from the
preceding 24 hours and the day's evidence-backed analysis into a numbered
English PDF when there are findings. Rendering uses the locally installed Chromium
command configured by EAGLEYE_BLOOMTAXON_CHROME and the existing Poppler
validation. The absent or off setting disables tracking, leaving the existing
Feed available.

### Sage topic trigger

Send JSON to POST /api/bloomtaxon/trigger with topic, optional scope and
optional focus. The endpoint assigns a six-hour cadence and a 14-day window.
It accepts up to 4 KiB of JSON and requires an Idempotency-Key header of
12–128 URL-safe characters. Send the same key when retrying a request.

This route requires its own high-entropy Bearer credential. Configure only
its SHA-256 digest as EAGLEYE_BLOOMTAXON_TRIGGER_SHA256 through the private
service environment. The previous Feed writer key cannot submit topics.
The new key cannot read topics, Feed entries or PDFs. A valid submission or
replay returns 202 with an acceptance status. A different intent using the
same idempotency key returns 409. More than six distinct submissions per hour
or reaching the workspace limit of twelve unexpired topics returns 429.

### Switching the producer

Review the natural shadow runs alongside the two Sage schedules through at
least one 09:00 Beijing edition. Compare first-party coverage, material
changes, false positives and source failures. Arrange the changeover only
after both reader accounts verify the output and the project owner confirms
the switch. Stop Sage's two Feed writers before enabling publish mode. The
existing Feed and PDFs stay in place. Shadow results are retained for
comparison and are never replayed as formal entries after the switch.
