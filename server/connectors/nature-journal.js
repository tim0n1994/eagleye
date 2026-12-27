'use strict';

const { fetchFeedCurl } = require('./rss-curl');
const source = require('../services/specialist-sources')['neuroscience-nature'];

const ISSN = '1097-6256';
const PAGE_SIZE = 100;
const MAX_RECORDS = 1000;
const DAY = 86400000;

function publicationWindow(now = Date.now()) {
  return { since: new Date(now - 30 * DAY).toISOString().slice(0, 10), until: new Date(now).toISOString().slice(0, 10) };
}

function validDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function dateParts(field) {
  const parts = field?.['date-parts']?.[0];
  if (!Array.isArray(parts) || !parts.length || parts.length > 3 || !parts.every(Number.isSafeInteger)) return null;
  return parts.map(part => String(part).padStart(2, '0')).join('-');
}

function article(doi, title, day, properties) {
  if (typeof doi !== 'string' || !/^10\.1038\/s41593-[a-z0-9-]+$/i.test(doi) || typeof title !== 'string' || !title.trim()) {
    throw new Error('Invalid Nature Neuroscience DOI or title');
  }
  const guid = doi.toLowerCase();
  return { guid, title: title.trim(), url: 'https://www.nature.com/articles/' + guid.slice('10.1038/'.length),
    day, properties };
}

async function readPage(url, opts) {
  const { body } = await fetchFeedCurl(url.href, { ...opts, headers: { Accept: 'application/json' } });
  return JSON.parse(body);
}

function checkPage(records, total, offset) {
  if (!Array.isArray(records) || !Number.isSafeInteger(total) || total < 0 || total > MAX_RECORDS
      || records.length > PAGE_SIZE || offset + records.length > total || (offset < total && !records.length)) {
    throw new Error('Incomplete Nature Neuroscience index page');
  }
}

async function crossrefDates(field, { since, until }, opts) {
  const url = new URL(source.feed);
  url.search = new URLSearchParams({ sort: 'published-online', order: 'desc', rows: String(PAGE_SIZE),
    select: 'DOI,published-online,published-print,title', filter: `from-${field}-pub-date:${since},until-${field}-pub-date:${until}` });
  const feedUrl = url.href;
  const works = new Map();
  let total;
  do {
    url.searchParams.set('offset', String(works.size));
    const response = await readPage(url, opts);
    const records = response.message?.items;
    const count = response.message?.['total-results'];
    if (response.status !== 'ok' || (total !== undefined && count !== total)) throw new Error('Crossref journal result set changed');
    total = count;
    checkPage(records, total, works.size);
    for (const record of records) {
      const online = dateParts(record['published-online']);
      const print = dateParts(record['published-print']);
      const day = validDay(online) ? online : validDay(print) ? print : null;
      if (field === 'online' && (!validDay(online) || online < since || online > until)) throw new Error('Invalid Crossref online date');
      const item = article(record.DOI, record.title?.[0], day, { feedUrl, published_online: online, published_print: print });
      if (works.has(item.guid)) throw new Error('Repeated Crossref journal record during pagination');
      works.set(item.guid, item);
    }
  } while (works.size < total);
  return works;
}

async function fetchCrossrefJournal(window, opts) {
  // Articles may first appear online months before assignment to this month's issue.
  const online = await crossrefDates('online', window, opts);
  const print = await crossrefDates('print', window, opts);
  const merged = new Map([...print, ...online]);
  if (!merged.size) throw new Error('Crossref returned no articles for either journal window');
  return { entries: [...merged.values()], counts: { online_records: online.size, issue_records: print.size } };
}

async function fetchEuropePmcJournal({ since, until }, opts) {
  const url = new URL('https://www.ebi.ac.uk/europepmc/webservices/rest/search');
  // FIRST_PDATE alone also returns estimated first-of-month print dates.
  const range = `[${since} TO ${until}]`;
  url.search = new URLSearchParams({ query: `ISSN:${ISSN} AND E_PDATE:${range} AND FIRST_PDATE:${range}`,
    format: 'json', resultType: 'lite', pageSize: String(PAGE_SIZE) });
  const feedUrl = url.href;
  const entries = new Map();
  const cursors = new Set();
  let total, offset = 0, cursor = '*';
  do {
    if (!cursor || cursors.has(cursor)) throw new Error('Invalid Europe PMC pagination cursor');
    cursors.add(cursor);
    url.searchParams.set('cursorMark', cursor);
    const response = await readPage(url, opts);
    const records = response.resultList?.result;
    if (total !== undefined && response.hitCount !== total) throw new Error('Europe PMC journal result set changed');
    total = response.hitCount;
    checkPage(records, total, offset);
    for (const record of records) {
      const day = record.firstPublicationDate;
      if (!record.journalIssn?.split(';').some(value => value.trim() === ISSN) || !validDay(day) || day < since || day > until) {
        throw new Error('Invalid Europe PMC journal or first publication date');
      }
      const item = article(record.doi, record.title, day, { feedUrl, first_publication_date: day });
      entries.set(item.guid, item);
    }
    offset += records.length;
    cursor = response.nextCursorMark;
  } while (offset < total);
  if (!entries.size) throw new Error('Europe PMC returned no recent electronic journal articles');
  return { entries: [...entries.values()], counts: { registry_records: offset } };
}

module.exports = { publicationWindow, fetchCrossrefJournal, fetchEuropePmcJournal };
