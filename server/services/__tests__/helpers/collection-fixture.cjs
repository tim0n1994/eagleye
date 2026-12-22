// Bind scheduler checkpoints to the same SQLite fixture used by a connector.
// Each registry gets the real admission gates and a separate module instance.
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

function collectionControlFor(db) {
  const filename = require.resolve('../../collection-control');
  const localRequire = Module.createRequire(filename);
  const subject = new Module(filename, module);
  subject.filename = filename;
  // Admission records its scheduler checkpoint through the shared write
  // wrapper, so the fixture keeps the real wrapper bound to the test DB.
  const connection = { getDB: () => db, writeTransaction: localRequire('../db/connection').writeTransaction };
  subject.require = id => id === '../db/connection' ? connection : localRequire(id);
  subject._compile(fs.readFileSync(filename, 'utf8'), filename);
  return subject.exports;
}

function installCollectionState(db) {
  const file = path.join(__dirname, '../../../migrations/055_collection_state.sql');
  db.exec(fs.readFileSync(file, 'utf8'));
}

module.exports = { collectionControlFor, installCollectionState };
