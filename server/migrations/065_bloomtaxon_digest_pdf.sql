CREATE TABLE bloomtaxon_digest_pdf (
  event_key TEXT PRIMARY KEY NOT NULL REFERENCES bloomtaxon_radar(event_key) ON DELETE CASCADE,
  pdf BLOB NOT NULL CHECK(typeof(pdf) = 'blob' AND length(pdf) BETWEEN 1 AND 8388608)
);
