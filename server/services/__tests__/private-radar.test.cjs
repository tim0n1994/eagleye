const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { createHash, randomBytes } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { parse } = require('node:url');
const Database = require('better-sqlite3');
const { handlePrivateRadar, isPrivateRadarMember, sendUnavailable } = require('../../routes/private-radar');

function pdfFixture(label) {
  const stream = 'BT /F1 12 Tf 20 100 Td (' + label + ') Tj ET\n';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 160] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + 'endstream',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
    return String(offset).padStart(10, '0') + ' 00000 n \n';
  });
  const xref = pdf.length;
  pdf += 'xref\n0 6\n0000000000 65535 f \n' + offsets.join('') +
    'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  return Buffer.from(pdf);
}

test('private radar over HTTP: pending auth, account allowlist, write-only producer, replay and filters', async t => {
  const db = new Database(':memory:');
  db.exec(readFileSync(require.resolve('../../migrations/064_private_radar_radar.sql'), 'utf8'));
  db.exec(readFileSync(require.resolve('../../migrations/065_private_radar_digest_pdf.sql'), 'utf8'));
  const token = randomBytes(32).toString('base64url');
  const env = { EAGLEYE_PRIVATE_RADAR_MEMBER_IDS: 'reader-one,reader-two',
    EAGLEYE_PRIVATE_RADAR_WRITER_SHA256: createHash('sha256').update(token).digest('hex') };
  const actualUser = id => ({ id, status: id === 'disabled' ? 'disabled' : 'active',
    email_verified: id !== 'unverified', role: id === 'other-admin' ? 'admin' : 'reader' });
  const getUser = req => req.headers.cookie ? actualUser(req.headers.cookie.slice('test='.length)) : null;
  assert.equal(isPrivateRadarMember(actualUser('reader-one'), {}), false);
  assert.equal(isPrivateRadarMember(actualUser('reader-one'), { EAGLEYE_PRIVATE_RADAR_MEMBER_IDS: 'reader-one,reader-one' }), false);
  assert.equal(isPrivateRadarMember(actualUser('unverified'), { EAGLEYE_PRIVATE_RADAR_MEMBER_IDS: 'reader-one,unverified' }), false);
  assert.equal(isPrivateRadarMember(actualUser('disabled'), { EAGLEYE_PRIVATE_RADAR_MEMBER_IDS: 'reader-one,disabled' }), false);
  const server = http.createServer((req, res) => handlePrivateRadar(req, res, parse(req.url, true),
    { getUser, env, db: () => db, preview: req.headers['x-test-preview'] === 'on' })
    .catch(error => {
      // Mirror server.js so a rejected handler cannot leave fetch waiting forever.
      t.diagnostic(error.message);
      return sendUnavailable(req, res);
    }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); db.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const get = (path = '', id, headers = {}) => fetch(origin + '/api/private-radar' + path,
    { headers: { ...(id ? { cookie: 'test=' + id } : {}), ...headers } });
  const ingest = (data, headers = {}, suffix = '') => fetch(origin + '/api/private-radar/ingest' + suffix, {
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
  const pdf = pdfFixture('First edition');
  const digest = { day: item.day, title: 'Digest', pdf_base64: pdf.toString('base64') };
  const getPdf = (id, suffix = '', headers = {}, method = 'GET') => fetch(origin + '/api/private-radar/digest-pdf?day=' + item.day + suffix, {
    method, headers: { ...(id ? { cookie: 'test=' + id } : {}), ...headers },
  });
  assert.equal((await ingest({ ...item, kind: 'digest' })).status, 422);
  assert.equal((await ingest(digest, { authorization: '' }, '/pdf')).status, 404);
  assert.equal((await ingest({ ...digest, pdf_base64: Buffer.from('%PDF-1.4\n%%EOF\n').toString('base64') }, {}, '/pdf')).status, 422);
  assert.equal((await getPdf('reader-one')).status, 404);
  assert.equal((await ingest(digest, {}, '/pdf')).status, 201);
  assert.equal((await ingest({ ...digest, pdf_base64: pdfFixture('Replay').toString('base64') }, {}, '/pdf')).status, 200);
  for (const denied of [null, 'other-admin', 'reader-three']) assert.equal((await getPdf(denied)).status, 404);
  assert.equal((await getPdf(null, '', { authorization: 'Bearer ' + token })).status, 404);
  for (const id of ['reader-one', 'reader-two']) {
    const result = await get('?kind=alert&day=2026-11-29', id);
    assert.equal(result.status, 200);
    assert.match(result.headers.get('cache-control'), /no-store/);
    const { entries } = await result.json();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].body, item.body);
    assert.equal(entries[0].has_pdf, false);
    const preview = await getPdf(id);
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get('content-type'), 'application/pdf');
    assert.match(preview.headers.get('content-disposition'), /^inline;/);
    assert.match(preview.headers.get('cache-control'), /no-store/);
    assert.equal(preview.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.deepEqual(Buffer.from(await preview.arrayBuffer()), pdf);
    const download = await getPdf(id, '&download=1', {}, 'HEAD');
    assert.equal(download.status, 200);
    assert.match(download.headers.get('content-disposition'), /^attachment;/);
    assert.equal(Number(download.headers.get('content-length')), pdf.length);
  }
  const digestList = await get('?kind=digest', 'reader-one');
  assert.equal(digestList.status, 200);
  const { entries } = await digestList.json();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].has_pdf, true);
  assert.equal((await get('?kind=other', 'reader-one')).status, 400);
});
