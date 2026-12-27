const { RSSConnector } = require('./rss');
const { classifyFetchError } = require('./base');
const { currentFetchDeadline } = require('../services/utils');
const { publicationWindow, fetchCrossrefJournal, fetchEuropePmcJournal } = require('./nature-journal');
const catalog = require('../services/specialist-sources');
const AI_TOPIC = /\b(?:ai|llms?|gpt|chatgpt|artificial intelligence|generative|intelligent tutor|machine learning)\b|人工智能|大模型|智能辅导/i;

async function fetchNatureJournal(connector, date, opts) {
  const window = publicationWindow();
  const remaining = (currentFetchDeadline() ?? Date.now() + 120000) - Date.now();
  const timeout = AbortSignal.timeout(Math.max(1, Math.min(75000, Math.floor(remaining * 0.65))));
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  let via = 'crossref', result, failure;
  try {
    result = await fetchCrossrefJournal(window, { ...opts, signal });
  } catch (error) {
    opts.signal?.throwIfAborted();
    const curlReason = { 6: 'dns', 7: 'network', 28: 'timeout', 35: 'tls', 56: 'network' }[error.code];
    failure = { primary: via, primary_status: error.upstreamStatus,
      primary_error: timeout.aborted ? 'timeout' : curlReason || classifyFetchError(error) };
    console.warn(`[${connector.slug}] Crossref journal failed: ${error.message}; checking Europe PMC`);
    via = 'europe-pmc';
    result = await fetchEuropePmcJournal(window, opts);
  }
  result.entries.sort((a, b) => (b.day || '').localeCompare(a.day || '') || a.guid.localeCompare(b.guid));
  const items = result.entries.map(entry => connector.normalize({
    id: entry.guid, title: entry.title, url: entry.url, publishedAt: entry.day, digestDate: date,
    sourcePayload: { guid: entry.guid, via, ...entry.properties },
  }));
  if (opts.stats) {
    opts.stats.requestSucceeded = true;
    opts.stats.parsed = true;
    const key = failure ? 'fallbacks' : 'primaries';
    (opts.stats[key] ||= []).push({ source: connector.slug, via, items: items.length,
      latest_published_at: result.entries[0].day, from_date: window.since, through_date: window.until,
      ...result.counts, ...failure });
  }
  return items;
}

// Reuse conditional requests, time windows, retries and ingestion deduplication.
class SpecialistRSSConnector extends RSSConnector {
  constructor(slug) { super(slug); this.transport = catalog[slug]?.transport; }
  normalize(raw) {
    const source = catalog[this.slug];
    return super.normalize({ ...raw,
      title: `${source.context} — ${raw.title}`,
      sourcePayload: { ...raw.sourcePayload, original_title: raw.title,
        source_kind: source.kind, publisher_url: source.homepage },
    });
  }
  async fetch(date, opts = {}) {
    if (this.slug === 'neuroscience-nature') return fetchNatureJournal(this, date, opts);
    const items = await super.fetch(date, opts);
    return items.filter(item => this.slug !== 'education-openedx-community'
      || AI_TOPIC.test(`${JSON.parse(item.source_payload).original_title} ${item.original_summary}`));
  }
}
module.exports = { SpecialistRSSConnector };
