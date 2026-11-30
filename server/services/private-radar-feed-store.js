function insertEntry(db, entry) {
  return db.prepare('INSERT INTO private_radar_radar (event_key,kind,day,title,body,sources_json) '
    + 'VALUES (@event_key,@kind,@day,@title,@body,@sources_json) ON CONFLICT(event_key) DO NOTHING').run(entry);
}

function insertDigest(db, entry, pdf) {
  return db.transaction(() => {
    insertEntry(db, entry);
    return db.prepare('INSERT INTO private_radar_digest_pdf(event_key,pdf) VALUES (?,?) '
      + 'ON CONFLICT(event_key) DO NOTHING').run(entry.event_key, pdf);
  })();
}

module.exports = { insertEntry, insertDigest };
