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
4. Turn off writing by removing the server hash; turn off reading by removing
   the member IDs. Migration 064 is additive; don't drop production history
   during rollback. Clear any reverse-proxy caching on these paths.

## Producer contract

Run `node scripts/bloomtaxon-ingest.cjs < payload.json`. Send only the
forwardable body and its public sources, without private chat, attachments,
account data or credentials. Fields:

- `kind`: `alert` or `digest`
- `day`: Beijing calendar date, YYYY-MM-DD
- `title`, `body`: plain text
- `sources`: HTTP(S) URLs and labels, e.g. an array of `{ "label": "Source", "url": "https://example.org/" }`
- `key`: SHA-256 hex of the stable alert identity (canonical source URL, entity
  and specific change). Digests ignore this and key by date.

A 201 receipt means created; 200 `already_present` means replay; existing
content is never silently overwritten. A timeout is not a receipt: repeat
the same key if delivery remained uncertain. Don't treat a failed Eagleye
delivery as a failed chat delivery. Keep both outcomes separate. The tab is
not connected to sitewide collections, recommendations, search or export.
