const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { createHash, randomBytes } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { parse } = require('node:url');
const Database = require('better-sqlite3');
const { handleBloomTaxon, isBloomTaxonMember } = require('../../routes/bloomtaxon');

test('private radar over HTTP: pending auth, account allowlist, write-only producer, replay and filters', async t => {
  const db = new Database(':memory:');
  db.exec(readFileSync(require.resolve('../../migrations/064_bloomtaxon_radar.sql'), 'utf8'));
  const token = randomBytes(32).toString('base64url');
  const env = { EAGLEYE_BLOOMTAXON_MEMBER_IDS: 'reader-one,reader-two',
    EAGLEYE_BLOOMTAXON_WRITER_SHA256: createHash('sha256').update(token).digest('hex') };
  const actualUser = id => ({ id, status: id === 'disabled' ? 'disabled' : 'active',
    email_verified: id !== 'unverified', role: id === 'other-admin' ? 'admin' : 'reader' });
  const getUser = req => req.headers.cookie ? actualUser(req.headers.cookie.slice('test='.length)) : null;
  assert.equal(isBloomTaxonMember(actualUser('reader-one'), {}), false);
  assert.equal(isBloomTaxonMember(actualUser('reader-one'), { EAGLEYE_BLOOMTAXON_MEMBER_IDS: 'reader-one,reader-one' }), false);
  assert.equal(isBloomTaxonMember(actualUser('unverified'), { EAGLEYE_BLOOMTAXON_MEMBER_IDS: 'reader-one,unverified' }), false);
  assert.equal(isBloomTaxonMember(actualUser('disabled'), { EAGLEYE_BLOOMTAXON_MEMBER_IDS: 'reader-one,disabled' }), false);
  const server = http.createServer((req, res) => handleBloomTaxon(req, res, parse(req.url, true),
    { getUser, env, db: () => db, preview: req.headers['x-test-preview'] === 'on' }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); db.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const get = (path = '', id, headers = {}) => fetch(origin + '/api/bloomtaxon' + path,
    { headers: { ...(id ? { cookie: 'test=' + id } : {}), ...headers } });
  const ingest = (data, headers = {}) => fetch(origin + '/api/bloomtaxon/ingest', {
    method: 'POST', body: JSON.stringify(data),
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, ...headers },
  });
  const item = { kind: 'alert', day: '2026-11-29', key: 'b'.repeat(64), title: 'One',
    body: '<script>private text</script>', sources: [{ label: 'official', url: 'https://example.org/' }] };
  assert.equal((await get()).status, 404);
  for (const user of ['other-admin', 'reader-three']) assert.equal((await get('', user)).status, 404);
  assert.equal((await get('?key=' + token)).status, 404);
  assert.equal((await get('', null, { authorization: 'Bearer ' + token })).status, 404);
  assert.equal((await ingest(item,{ authorization: '', cookie: 'test=reader-one' })).status, 404);
  assert.equal((await ingest(item, { 'x-test-preview': 'on' })).status, 404);
  assert.equal((await ingest({ ...item, day: '2026-02-30' })).status, 400);
  assert.equal((await ingest({ ...item, sources: [{ label: 'bad', url: 'javascript:alert(1)' }] })).status, 400);
  assert.equal((await ingest({ ...item, body: 'x'.repeat(65536) })).status, 413);
  assert.equal((await ingest(item)).status, 201);
  const replay = await ingest({ ...item, body: 'must not overwrite existing' });
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).status, 'already_present');
  const digest = { ...item, kind: 'digest', title: 'Digest' };
  assert.equal((await ingest(digest)).status, 201);
  assert.equal((await ingest(digest)).status, 200);
  for (const id of ['reader-one', 'reader-two']) {
    const result = await get('?kind=alert&day=2026-11-29', id);
    assert.equal(result.status, 200);
    assert.match(result.headers.get('cache-control'), /no-store/);
    const { entries } = await result.json();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].body, item.body);
  }
  assert.equal((await get('?kind=digest', 'reader-one')).status, 200);
  assert.equal((await get('?kind=other', 'reader-one')).status, 400);
});
