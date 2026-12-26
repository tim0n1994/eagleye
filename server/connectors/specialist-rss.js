const { RSSConnector } = require('./rss');
const { fetchFeedCurl } = require('./rss-curl');
const catalog = require('../services/specialist-sources');
const AI_TOPIC = /\b(?:ai|llms?|gpt|chatgpt|artificial intelligence|generative|intelligent tutor|machine learning)\b|人工智能|大模型|智能辅导/i;
const CROSSREF_PAGE_SIZE = 100;
const CROSSREF_MAX_PAGES = 10;

async function fetchNatureDeposits(connector, date, opts, primaryError) {
  const now = Date.now();
  const since = new Date(now - 30 * 86400000).toISOString().slice(0, 10);
  const until = new Date(now).toISOString().slice(0, 10);
  const url = new URL('https://api.crossref.org/journals/1097-6256/works');
  url.search = new URLSearchParams({
    sort: 'published-online', order: 'desc', rows: String(CROSSREF_PAGE_SIZE), select: 'DOI,published-online,title',
    filter: `from-online-pub-date:${since},until-online-pub-date:${until}`,
  }).toString();
  const feedUrl = url.href;
  const entries = [];
  let offset = 0;
  let total;
  let pages = 0;
  do {
    if (++pages > CROSSREF_MAX_PAGES) throw new Error('Crossref journal pagination exceeded its limit', { cause: primaryError });
    opts.signal?.throwIfAborted();
    url.searchParams.set('offset', String(offset));
    const { body } = await fetchFeedCurl(url.href, { ...opts, headers: { Accept: 'application/json' } });
    const response = JSON.parse(body);
    const works = response.message?.items;
    total = response.message?.['total-results'];
    if (response.status !== 'ok' || !Array.isArray(works) || !works.length || !Number.isSafeInteger(total)
        || total < offset + works.length || total > CROSSREF_PAGE_SIZE * CROSSREF_MAX_PAGES) {
      throw new Error('Incomplete Crossref journal response', { cause: primaryError });
    }
    for (const work of works) {
      const parts = work['published-online']?.['date-parts']?.[0];
      if (!/^10\.1038\/s41593-[\w-]+$/i.test(work.DOI) || !work.title?.[0] || parts?.length !== 3) continue;
      const published = parts.map(part => String(part).padStart(2, '0')).join('-');
      if (!Number.isFinite(Date.parse(published)) || published < since || published > until) continue;
      entries.push({ title: work.title[0], link: 'https://www.nature.com/articles/' + work.DOI.split('/')[1],
        guid: work.DOI, pubDate: published });
    }
    offset += works.length;
  } while (offset < total);
  if (!entries.length) throw new Error('Crossref returned no usable dated Nature Neuroscience articles', { cause: primaryError });
  const items = connector.buildItems(entries, date, feedUrl);
  const latest = entries[0]?.pubDate || null;
  if (opts.stats) {
    opts.stats.requestSucceeded = true;
    opts.stats.parsed = true;
    (opts.stats.fallbacks ||= []).push({ source: connector.slug, via: 'crossref', items: items.length,
      primary_status: primaryError.upstreamStatus, latest_published_at: latest,
      from_date: since, through_date: until, registry_records: offset });
  }
  console.warn(`[${connector.slug}] Primary RSS failed (${primaryError.message}); Crossref returned ${items.length} journal articles, latest ${latest || 'none'}`);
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
    let items;
    try {
      items = await super.fetch(date, opts);
    } catch (error) {
      opts.signal?.throwIfAborted();
      if (this.slug !== 'neuroscience-nature') throw error;
      items = await fetchNatureDeposits(this, date, opts, error);
    }
    return items.filter(item => this.slug !== 'education-openedx-community'
      || AI_TOPIC.test(`${JSON.parse(item.source_payload).original_title} ${item.original_summary}`));
  }
}
module.exports = { SpecialistRSSConnector };
