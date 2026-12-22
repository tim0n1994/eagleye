const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { decodePdf, validatePdf } = require('./bloomtaxon-pdf');
const { insertDigest } = require('./bloomtaxon-feed-store');
const { DAY, HOUR } = require('./bloomtaxon-topics');
const { classify, LABELS } = require('./bloomtaxon-market');
const { activeOpportunities, details } = require('./bloomtaxon-opportunities');

function beijingDay(now) {
  return new Date(now + 8 * HOUR).toISOString().slice(0, 10);
}

function dueEdition(now) {
  const today = beijingDay(now);
  const thisCut = Date.parse(today + 'T09:00:00+08:00');
  const cutoff = thisCut > now ? thisCut - DAY : thisCut;
  return { day: beijingDay(cutoff), cutoff };
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g,
    ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

function findingBody(finding) {
  if (finding.opportunity) {
    return [...details(finding), '公告日期　' + finding.official_date,
      finding.facts, finding.impact, finding.next].join('\n');
  }
  const date = finding.event_date ? ' · Event date ' + finding.event_date : '';
  return [
    'FACTS', finding.facts, 'Official publication ' + finding.official_date + date,
    'First found ' + finding.first_found,
    'WHY IT MATTERS', finding.impact, 'NEXT STEP', finding.next,
  ].join('\n');
}

async function renderEdition(day, findings, env = process.env) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eagleye-bloomtaxon-'));
  try {
    const e = escapeHtml;
    const html = '<!DOCTYPE html><html lang="en"><meta charset="utf-8">'
      + '<meta http-equiv="Content-Security-Policy" content="default-src \'none\';style-src \'unsafe-inline\'">'
      + '<title>BloomTaxon briefing ' + e(day) + '</title>'
      + '<style>@page{size:A4;margin:18mm}body{font:11pt Arial,sans-serif;color:#16251d}h1{font-size:27pt;margin:.2em 0}'
      + 'article{break-inside:avoid;border-top:1px solid #9caea4;padding:11pt 0}p{line-height:1.45}small{color:#365949}'
      + 'a{color:#245441;overflow-wrap:anywhere}li{padding:2pt 0}</style>'
      + '<body><header><small>PRIVATE BRIEFING · 09:00 ASIA/SHANGHAI</small>'
      + '<h1>BloomTaxon Morning Brief</h1><p>Edition ' + e(day) + ' · ' + findings.length + ' evidence-backed findings</p></header>'
      + findings.map((item, index) => '<article><h2>' + (index + 1) + '. ' + e(item.title) + '</h2>'
        + (item.role && !item.opportunity ? '<strong>' + e(LABELS[item.role]) + '</strong> · ' : '')
        + details(item).map(line => '<p><strong>' + e(line) + '</strong></p>').join('')
        + '<small>' + (item.official_date ? 'Official publication ' + e(item.official_date) + ' · ' : '')
        + (item.freshness && item.freshness !== 'development' ? 'Landscape evidence · Checked ' : 'First found ') + e(item.first_found)
        + (item.method === 'source_rule' ? ' · Source-based assessment' : '')
        + (item.event_date ? ' · Event date ' + e(item.event_date) : '') + '</small>'
        + '<p><strong>Facts.</strong> ' + e(item.facts) + '</p><p><strong>Why it matters.</strong> ' + e(item.impact)
        + '</p><p><strong>Next step.</strong> ' + e(item.next) + '</p>'
        + (item.gap ? '<p><strong>What is uncertain.</strong> ' + e(item.gap) + '</p>' : '') + '<ul>'
        + item.sources.map(source => '<li><a href="' + e(source.url) + '">' + e(source.label) + '</a></li>').join('')
        + '</ul></article>').join('') + '</body></html>';
    const htmlPath = path.join(dir, 'edition.html');
    const pdfPath = path.join(dir, 'edition.pdf');
    await fs.writeFile(htmlPath, html, { mode: 0o600 });
    await promisify(execFile)(env.EAGLEYE_BLOOMTAXON_CHROME || 'chrome-headless-nosandbox', [
      '--headless', '--disable-background-networking', '--disable-component-update', '--disable-javascript',
      '--no-pdf-header-footer', '--no-first-run', '--user-data-dir=' + path.join(dir, 'profile'),
      '--print-to-pdf=' + pdfPath, 'file://' + htmlPath,
    ], { env: { PATH: env.PATH, HOME: env.HOME, LC_ALL: 'C.UTF-8' }, timeout: 25_000, maxBuffer: 128 * 1024 });
    const pdf = await fs.readFile(pdfPath);
    if (!decodePdf(pdf.toString('base64')) || !await validatePdf(pdf)) throw new Error('invalid_generated_pdf');
    return pdf;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function completeEdition(db, now, mode, env, render = renderEdition) {
  if (mode !== 'shadow' && mode !== 'publish') return;
  const { day, cutoff } = dueEdition(now);
  const existing = db.prepare('SELECT entry_count FROM bloomtaxon_research_editions WHERE day=? AND mode=?').get(day,mode);
  if (existing?.entry_count) return;
  const cycle = db.prepare('SELECT report FROM bloomtaxon_ecosystem_runs WHERE day=? AND report IS NOT NULL').get(day);
  if (!cycle && (existing || !db.prepare('SELECT 1 FROM bloomtaxon_topics WHERE created_at<? LIMIT 1').get(cutoff))) return;
  const records = db.prepare('SELECT record FROM bloomtaxon_research_events WHERE mode=? AND found_at>=? AND found_at<? '
    + 'ORDER BY found_at DESC LIMIT 30').all(mode, cutoff - DAY, cutoff).map(row => JSON.parse(row.record));
  const ranks = ['funding', 'pilot', 'competitor', 'learning', 'research', 'beijing'];
  const landscape = cycle ? JSON.parse(cycle.report).findings : [];
  const opportunities = activeOpportunities(db, day, mode, cutoff).slice(0, 3);
  const changes = records.filter(item => !item.opportunity).sort((a, b) => ranks.indexOf(a.focus) - ranks.indexOf(b.focus));
  const items = [...opportunities, ...changes.slice(0, 3), ...landscape].slice(0, 8).map(classify);
  if (existing && !items.length) return;
  const pdf = items.length ? await render(day, items, env) : null;
  return db.transaction(() => {
    const inserted = db.prepare('INSERT INTO bloomtaxon_research_editions VALUES (?,?,?,?,?) ON CONFLICT(day) DO UPDATE SET '
      + 'pdf=excluded.pdf,entry_count=excluded.entry_count,completed_at=excluded.completed_at '
      + 'WHERE bloomtaxon_research_editions.entry_count=0 AND excluded.entry_count>0 '
      + 'AND bloomtaxon_research_editions.mode=excluded.mode')
      .run(day, mode, mode === 'shadow' ? pdf : null, items.length, now);
    if (inserted.changes && pdf && mode === 'publish') {
      const sources = [...new Map(items.flatMap(item => item.sources).map(source => [source.url, source])).values()].slice(0, 20);
      insertDigest(db, { event_key: 'digest:' + day, kind: 'digest', day, title: 'BloomTaxon Morning Brief · ' + day,
        body: items.map(item => [item.title, ...details(item)].join('\n')).join('\n'), sources_json: JSON.stringify(sources) }, pdf);
    }
    return { day, count: items.length, created: !!inserted.changes };
  }).immediate();
}

module.exports = { beijingDay, findingBody, completeEdition, renderEdition };
