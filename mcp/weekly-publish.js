const fs = require('node:fs');
const http = require('node:http');
const { networkInterfaces } = require('node:os');
const { z } = require('zod');

const MAX_BYTES = 192 * 1024;
const SHA256 = /^[a-f0-9]{64}$/;
const text = max => z.string().min(1).max(max).refine(value => !!value.trim(), 'Nonblank text required');

function isSunday(value) {
  const date = new Date(value + 'T00:00:00Z');
  return /^\d{4}-\d\d-\d\d$/.test(value) && date.getUTCDay() === 0 && date.toISOString().startsWith(value + 'T');
}

function publicHttps(value) {
  try {
    const url = new URL(value);
    const hostname = url.hostname.replace(/\.$/, '');
    return /^https:\/\//i.test(value) && !/[\s\\]/u.test(value) && url.protocol === 'https:' &&
      !url.username && !url.password && hostname.includes('.') && !/^[\d.]+$/.test(hostname) &&
      !/(^|\.)(localhost|local|internal|lan|home|arpa|invalid|test|onion)$/.test(hostname) &&
      ![...url.searchParams.keys()].some(key => /token|secret|authorization|password|credential|signature|^sig$|^(api[-_]?)?key$/i.test(key));
  } catch {
    return false;
  }
}

const inputSchema = {
  week_end: z.string().refine(isSunday, 'Expected a Sunday date in YYYY-MM-DD'),
  revision: z.number().int().min(1).max(99),
  summary: text(1200),
  report: text(48000).describe('The complete Chinese weekly report in Markdown'),
  findings: z.array(z.object({
    topic_id: z.string().min(1).max(100).regex(/^[A-Za-z0-9._:/-]+$/),
    title: text(240),
    delta: text(1600),
    urls: z.array(z.string().max(2048).refine(publicHttps, 'Public HTTPS evidence URL required')).min(1).max(6),
    related_ids: z.array(text(160)).max(12).optional(),
  })).max(40),
  supersedes: z.string().regex(SHA256).optional().describe('Previous receipt SHA-256 for a revised edition'),
};

function publisherKey() {
  let fd;
  try {
    fd = fs.openSync(process.env.EAGLEYE_MCP_WEEKLY_PUBLISH_KEY_FILE,
      fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.size > 132) throw new Error();
    const key = fs.readFileSync(fd, 'utf8').trim();
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(key)) throw new Error();
    return key;
  } catch {
    throw new Error('Weekly publisher credential unavailable or invalid (regular file, mode 0600 required)');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function publish(input) {
  if ((input.revision > 1) !== (input.supersedes !== undefined)) {
    throw new Error('Revision 1 omits supersedes; a correction requires the prior receipt SHA-256');
  }
  const body = Buffer.from(JSON.stringify(input), 'utf8');
  if (body.length >= MAX_BYTES) throw new Error('Weekly publication must be smaller than 192 KiB');
  const hostname = process.env.EAGLEYE_MCP_WEEKLY_LOCAL_IP || '127.0.0.1';
  if (!Object.values(networkInterfaces()).flat().some(ip => ip.family === 'IPv4' && ip.address === hostname)) {
    throw new Error('Eagleye weekly destination must be a local IPv4 address');
  }
  const auth = 'Bearer ' + publisherKey();
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname, port: 3019, path: '/api/bloomtaxon/weekly-research', method: 'POST',
      agent: false, signal: AbortSignal.timeout(12000),
      headers: { Authorization: auth, 'Content-Type': 'application/json', 'Content-Length': body.length },
    }, res => {
      if (![200, 201].includes(res.statusCode)) {
        res.resume();
        const hint = res.statusCode === 409 ? ' Retrieve the latest edition before retrying a correction.' : '';
        reject(new Error('Eagleye weekly publication returned HTTP ' + res.statusCode + '.' + hint));
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('error', () => reject(new Error('Weekly receipt interrupted; retry the identical payload')));
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 16384) {
          res.destroy();
          reject(new Error('Oversized weekly receipt; publication status unknown'));
        } else {
          chunks.push(chunk);
        }
      });
      res.on('end', () => {
        try {
          const receipt = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const expected = res.statusCode === 201 ? 'created' : 'already_present';
          if (receipt?.status !== expected || receipt.week_end !== input.week_end ||
              receipt.revision !== input.revision || !SHA256.test(receipt.sha256)) throw new Error();
          resolve({ status: receipt.status, week_end: receipt.week_end, revision: receipt.revision, sha256: receipt.sha256 });
        } catch {
          reject(new Error('Invalid weekly receipt; retry the identical payload'));
        }
      });
    });
    req.on('error', err => {
      const stage = err.code === 'ABORT_ERR' ? 'timed out' : 'could not complete the local request';
      reject(new Error('Weekly publication ' + stage + '; retry the identical payload'));
    });
    req.end(body);
  });
}

module.exports = { inputSchema, publish };
