const { RSSConnector } = require('./rss');
const { fetchFeedCurl } = require('./rss-curl');
const catalog = require('../services/specialist-sources');
const AI_TOPIC = /\b(?:ai|llms?|gpt|chatgpt|artificial intelligence|generative|intelligent tutor|machine learning)\b|人工智能|大模型|智能辅导/i;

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
      const since = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
      const url = 'https://api.crossref.org/journals/1097-6256/works?sort=published&order=desc&rows=50&select=DOI,published,title&filter=from-pub-date:' + since;
      const { body } = await fetchFeedCurl(url, { ...opts, headers: { Accept: 'application/json' } });
      const response = JSON.parse(body);
      if (response.status !== 'ok' || !Array.isArray(response.message?.items)) throw new Error('Invalid Crossref journal response', { cause: error });
      const entries = [];
      for (const work of response.message.items) {
        const parts = work.published?.['date-parts']?.[0];
        if (!/^10\.1038\/s41593-[\w-]+$/i.test(work.DOI) || !work.title?.[0] || parts?.length !== 3) continue;
        const published = parts.map(part => String(part).padStart(2, '0')).join('-');
        if (!Number.isFinite(Date.parse(published)) || Date.parse(published) > Date.now()) continue;
        entries.push({ title: work.title[0], link: 'https://www.nature.com/articles/' + work.DOI.split('/')[1],
          guid: work.DOI, pubDate: published });
      }
      if (!entries.length) throw new Error('Crossref returned no dated Nature Neuroscience articles', { cause: error });
      items = this.buildItems(entries, date, url);
      if (opts.stats) {
        opts.stats.requestSucceeded = true;
        opts.stats.parsed = true;
        (opts.stats.fallbacks ||= []).push({ source: this.slug, via: 'crossref', items: items.length,
          primary_status: error.upstreamStatus, latest_published_at: entries[0].pubDate });
      }
      console.warn(`[${this.slug}] Primary RSS failed (${error.message}); Crossref returned ${items.length} journal articles, latest ${entries[0].pubDate}`);
    }
    return items.filter(item => this.slug !== 'education-openedx-community'
      || AI_TOPIC.test(`${JSON.parse(item.source_payload).original_title} ${item.original_summary}`));
  }
}
module.exports = { SpecialistRSSConnector };
