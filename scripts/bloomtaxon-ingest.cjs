/* global AbortSignal, URL, console, fetch, process */
// Usage: node scripts/bloomtaxon-ingest.cjs < payload.json
// Set the trusted origin and a private local path to a scoped writer key.
const { readFileSync, statSync } = require('node:fs');
const INGEST = '/api/bloomtaxon/ingest';
const PDF_BODY_BYTES = Math.ceil((8 * 1024 * 1024) / 3) * 4 + 64 * 1024;
async function main() {
  const site = new URL(process.env.EAGLEYE_BLOOMTAXON_ORIGIN || '');
  if (site.protocol !== 'https:' || site.username || site.password || site.pathname !== '/' || site.search || site.hash) {
    throw new Error('Expected an HTTPS origin');
  }
  const option = process.argv[2];
  if (option && !['--contract','--context','--weekly'].includes(option)) throw new Error('Unknown option');
  const path = option === '--context' ? process.env.EAGLEYE_BLOOMTAXON_CONTEXT_FILE : process.env.EAGLEYE_BLOOMTAXON_WRITER_FILE;
  if (!path || !statSync(path).isFile() || (statSync(path).mode & 0o077)) throw new Error('Key file must have mode 0600');
  const token = readFileSync(path, 'utf8').trim();
  if (!/^[a-zA-Z0-9_-]{43,128}$/.test(token)) throw new Error('Invalid key format');
  if (option) {
    let route = option === '--context' ? '/api/bloomtaxon/research-context' : '/api/bloomtaxon/producer-contract';
    if (option === '--weekly') {
      const ref = process.argv[3] ?? '0';
      route = '/api/bloomtaxon/weekly-research?' + (/^\d+$/.test(ref) ? 'after=' : 'week_end=') + encodeURIComponent(ref);
    }
    const result = await fetch(new URL(route,site), { redirect:'error', signal:AbortSignal.timeout(15000),
      headers:{ Authorization:'Bearer ' + token } });
    if (!result.ok) throw new Error('Read failed; HTTP ' + result.status);
    process.stdout.write(JSON.stringify(await result.json()) + '\n');
    return;
  }
  const body = readFileSync(0);
  if (body.length > PDF_BODY_BYTES) throw new Error('Payload is too large');
  const payload = JSON.parse(body.toString('utf8'));
  const withPdf = typeof payload?.pdf_base64 === 'string';
  if (!withPdf && body.length > 64 * 1024) throw new Error('Alert payload exceeds 64 KiB');
  const result = await fetch(new URL(withPdf ? INGEST + '/pdf' : INGEST, site), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000), body,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
  });
  if (!result.ok) throw new Error('Ingest failed; HTTP ' + result.status);
  const receipt = await result.json();
  if (!['created', 'already_present'].includes(receipt.status)) throw new Error('Unexpected receipt');
  const { status, key, producer_notice, research_mode, handover_acknowledged,
    receipt_guide, source_recovery, directory_evidence, run_receipt } = receipt;
  process.stdout.write(JSON.stringify({ status, key, producer_notice, research_mode, handover_acknowledged,
    receipt_guide, source_recovery, directory_evidence, run_receipt }) + '\n');
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
