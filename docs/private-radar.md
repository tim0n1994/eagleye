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
