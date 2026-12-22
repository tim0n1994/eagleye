// @vitest-environment node
/* global describe, it, expect, beforeEach, afterEach */

/**
 * 以北京时间 2026-10-20 01:00 为基准，区分原文发布时间与本轮请求日期。
 * 通用新闻时间窗为过去 36 小时至未来 1 小时，SEC 至少回看 7 天。
 * RSS 保留发布方返回的完整订阅，Startup Archive 另标记为创始人档案。
 * 无论采用哪种策略，digest_date 都取请求日期。
 *
 * 本文件只测 fetch()（纯抓取+过滤），不触碰 saveItems / 真实网络 / 真实库。
 */

process.env.TZ = 'Asia/Shanghai';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Database = require('better-sqlite3');
const { vi } = globalThis; // globals: true（vitest 4 的 CJS 测试不可 require('vitest')）
const utils = require('../utils');
const dateContract = require('../date-contract');

const { normalizeDigestDate } = dateContract;

const HOUR = 3600e3;
// now = 2026-10-20 01:00 CST = 2026-10-19 17:00 UTC（每日 01:00 调度时刻）
const NOW = Date.UTC(2026, 9, 19, 17, 0, 0);
const DIGEST = '20261020';          // fetchSource 传入 connector 的压缩 digest 日期（本地日历今天）
const DIGEST_CANONICAL = '2026-10-20';

const T_IN = NOW - 7 * HOUR;   // 2026-10-19T10:00:00Z  窗内；UTC 日期 2026-10-19 ≠ digest 日期（边界样例①）
const T_OLD = NOW - 40 * HOUR; // 2026-10-18T01:00:00Z  窗外（边界样例②）
const T_FUT = NOW + 7 * HOUR;  // 2026-10-20T00:00:00Z  未来（边界样例③）；UTC 日期恰 == digest 日期

const rssDate = (t) => new Date(t).toUTCString();
const isoDate = (t) => new Date(t).toISOString();

const rssXml = (items) => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>mock feed</title><link>https://mock.local/</link><description>mock</description>
${items.map(([title, url, t]) => `  <item><title>${title}</title><link>${url}</link><pubDate>${rssDate(t)}</pubDate><description>mock description</description></item>`).join('\n')}
</channel></rss>`;

const atomXml = (entries) => `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"><title>Product Hunt</title>
${entries.map(([title, url, t]) => `  <entry><title>${title}</title><link rel="alternate" type="text/html" href="${url}"/><published>${isoDate(t)}</published><updated>${isoDate(t)}</updated><content type="html">mock content</content></entry>`).join('\n')}
</feed>`;

/**
 * 与 sync-source.test.js 同款 vm harness：把 connector 源码加载进受控上下文，
 * 注入内存库 getDB 与 mock fetchURL；Date 注入测试进程的（假）Date，
 * 使 vi 假时钟对 vm 内的 new Date() 生效。
 */
function buildHarness(db, respond, environment = {}) {
  const calls = [];
  const fetchURL = async (url) => {
    calls.push(String(url));
    const hit = respond(String(url));
    if (hit instanceof Error) throw hit;
    if (typeof hit !== 'string') throw new Error(`no mock response for ${url}`);
    return hit;
  };
  const serverRoot = path.resolve(__dirname, '../..');
  const cache = new Map();
  function load(relativePath) {
    const filename = path.join(serverRoot, relativePath);
    if (cache.has(filename)) return cache.get(filename);
    const module = { exports: {} };
    const context = {
      module,
      console: { log() {}, warn() {}, error() {} },
      URL,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      AbortController: globalThis.AbortController,
      Date: globalThis.Date, // 假时钟（vi.useFakeTimers 后 globalThis.Date 即假实现）
      process: { env: { SEC_USER_AGENT: 'Eagleye Test test@example.invalid', ...environment } },  // 无 PRODUCT_HUNT_API_KEY → feed 路径；无 SOLIDOT fallback
          require(name) {
            if (name === 'https' || name === 'http' || name === 'crypto' || name === 'child_process') return require(name);
            if (name === '../db/connection') return { getDB: () => db };
            if (name === '../services/utils' || name === './utils') return { ...utils, fetchURL };
            if (name === '../services/date-contract' || name === './date-contract') return dateContract;
        if (name === "../services/secret-redaction") return require("../secret-redaction"); // 案2 redaction lane: rss writeCondState 写库前脱敏（真实模块，纯叶子）
            if (name === '../db/user-data') return { getValue: () => ({}), setValue: () => {} }; // humanoid endpoint backoff: hermetic stub, never the real user_data DB
            if (name === '../services/x-following-config') return { readBlocklist: () => new Set(), isBlocked: () => false };
            if (name === '../services/outbox') return { registerEvent() {} };
            if (name === 'fast-xml-parser') return require(name);
            if (name === '../services/html') return require('../html');
            if (name === './base') return load('connectors/base.js');
            if (name === './hn') return load('connectors/hn.js');
            if (name === './lobsters') return load('connectors/lobsters.js');
            if (name === './v2ex') return load('connectors/v2ex.js');
            if (name === './rss') return load('connectors/rss.js');
            if (name === './humanoid') return load('connectors/humanoid.js');
            if (name === './producthunt') return load('connectors/producthunt.js');
            if (name === './cn-photonics') return load('connectors/cn-photonics.js');
            if (name === './appstore') return load('connectors/appstore.js');
            if (name === './sec-8k') return load('connectors/sec-8k.js');
            if (name === './startup-archive') return load('connectors/startup-archive.js');
            throw new Error(`Unexpected require ${name} from ${relativePath}`);
          },
    };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
    cache.set(filename, module.exports);
    return module.exports;
  }
  return { load, calls };
}

/** 统一断言：三时间戳夹具下，只有窗内跨 UTC 日条目存活且 digest_date 取传入日期。 */
function expectWindowContract(items, urls) {
  const got = items.map((i) => i.canonical_url);
  expect(got, `01:00 CST 运行时窗内跨 UTC 日条目必须保留（got: ${JSON.stringify(got)}）`).toContain(urls.in);
  expect(got, '40h 前的窗外条目必须剔除').not.toContain(urls.old);
  expect(got, 'now+1h 之后的未来条目必须剔除（即便 UTC 日期恰为 digest 日期）').not.toContain(urls.fut);
  const kept = items.find((i) => i.canonical_url === urls.in);
  expect(normalizeDigestDate(kept.digest_date), 'digest_date 必须取本轮传入的 digest 日期').toBe(DIGEST_CANONICAL);
}

describe('D2 connector date-window filtering (01:00 CST schedule)', () => {
  let db;
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    db = new Database(':memory:');
    db.exec(fs.readFileSync(path.resolve(__dirname, '../../migrations/001_initial_schema.sql'), 'utf8'));
  });
  afterEach(() => {
    db.close();
    vi.useRealTimers();
  });

  it('hacker-news keeps the in-window cross-UTC-day story, drops stale and future stories', async () => {
    const stories = {
      1: { id: 1, title: 'In-window story', url: 'https://example.com/hn-in', by: 'a', score: 10, descendants: 1, time: Math.floor(T_IN / 1000) },
      2: { id: 2, title: 'Stale story', url: 'https://example.com/hn-old', by: 'a', score: 9, descendants: 1, time: Math.floor(T_OLD / 1000) },
      3: { id: 3, title: 'Future story', url: 'https://example.com/hn-fut', by: 'a', score: 8, descendants: 1, time: Math.floor(T_FUT / 1000) },
    };
    const h = buildHarness(db, (url) => {
      if (url.endsWith('topstories.json')) return JSON.stringify([1, 2, 3]);
      const m = url.match(/item\/(\d+)\.json/);
      if (m) return JSON.stringify(stories[m[1]]);
      return new Error(`unexpected url ${url}`);
    });
    const { HNConnector } = h.load('connectors/hn.js');
    const stats = { requested: 0, failed: 0, skipped: 0 };
    const items = await new HNConnector().fetch(DIGEST, { limit: 10, stats });
    expectWindowContract(items, { in: 'https://example.com/hn-in', old: 'https://example.com/hn-old', fut: 'https://example.com/hn-fut' });
  });

  it('lobsters keeps the in-window cross-UTC-day story, drops stale and future stories', async () => {
    const h = buildHarness(db, (url) => {
      if (url === 'https://lobste.rs/hottest.json') {
        return JSON.stringify([
          { short_id: 'in1', short_id_url: 'https://lobste.rs/s/in1', title: 'In-window lob', created_at: isoDate(T_IN), score: 5, comment_count: 1, submitter_user: { username: 'u' }, tags: ['ai'], description: '' },
          { short_id: 'old1', short_id_url: 'https://lobste.rs/s/old1', title: 'Stale lob', created_at: isoDate(T_OLD), score: 4, comment_count: 1, submitter_user: { username: 'u' }, tags: ['ai'], description: '' },
          { short_id: 'fut1', short_id_url: 'https://lobste.rs/s/fut1', title: 'Future lob', created_at: isoDate(T_FUT), score: 3, comment_count: 1, submitter_user: { username: 'u' }, tags: ['ai'], description: '' },
        ]);
      }
      return new Error(`unexpected url ${url}`);
    });
    const { LobstersConnector } = h.load('connectors/lobsters.js');
    const items = await new LobstersConnector().fetch(DIGEST);
    expectWindowContract(items, { in: 'https://lobste.rs/s/in1', old: 'https://lobste.rs/s/old1', fut: 'https://lobste.rs/s/fut1' });
  });

  it('v2ex keeps the in-window cross-UTC-day topic, drops stale and future topics', async () => {
    const topic = (id, title, t) => ({
      id, title, url: `https://www.v2ex.com/t/${id}`, content: 'c',
      created: Math.floor(t / 1000), replies: 3,
      member: { username: 'u' }, node: { name: 'python', title: 'Python' },
    });
    const h = buildHarness(db, (url) => {
      if (url === 'https://www.v2ex.com/api/topics/hot.json') {
        return JSON.stringify([topic(1, 'In-window topic', T_IN), topic(2, 'Stale topic', T_OLD), topic(3, 'Future topic', T_FUT)]);
      }
      return new Error(`unexpected url ${url}`);
    });
    const { V2EXConnector } = h.load('connectors/v2ex.js');
    const items = await new V2EXConnector().fetch(DIGEST);
    expectWindowContract(items, { in: 'https://www.v2ex.com/t/1', old: 'https://www.v2ex.com/t/2', fut: 'https://www.v2ex.com/t/3' });
  });

  it('RSS preserves the complete feed and original timestamps for the requested digest', async () => {
    // 001 迁移已种子 techmeme（s005），这里只把 feed_url 指到 mock（无种子行时插入）
    db.prepare(`
      INSERT INTO sources (id, slug, label, feed_url) VALUES ('src-tm', 'techmeme', 'Techmeme', 'https://mock.local/techmeme.xml')
      ON CONFLICT(slug) DO UPDATE SET feed_url = excluded.feed_url
    `).run();
    const h = buildHarness(db, (url) => {
      if (url === 'https://mock.local/techmeme.xml') {
        return rssXml([
          ['Techmeme in-window', 'https://example.com/tm-in', T_IN],
          ['Techmeme stale', 'https://example.com/tm-old', T_OLD],
          ['Techmeme future', 'https://example.com/tm-fut', T_FUT],
        ]);
      }
      return new Error(`unexpected url ${url}`);
    });
    const { RSSConnector } = h.load('connectors/rss.js');
    const connector = new RSSConnector('techmeme');
    const requested = '20261019'; // 不同于假时钟的本地今天，防止悄悄改用 todayDigestDate()
    const items = await connector.fetch(requested);
    expect(items.map(i => [i.canonical_url, i.published_at, normalizeDigestDate(i.digest_date)])).toEqual([
      ['https://example.com/tm-in', isoDate(T_IN), '2026-10-19'],
      ['https://example.com/tm-old', isoDate(T_OLD), '2026-10-19'],
      ['https://example.com/tm-fut', isoDate(T_FUT), '2026-10-19'],
    ]);
  });

  it('physical-ai-humanoid RSS keeps the in-window cross-UTC-day item, drops stale and future items', async () => {
    const h = buildHarness(db, (url) => {
      if (url === 'https://spectrum.ieee.org/feeds/topic/robotics.rss') {
        return rssXml([
          ['Humanoid in-window', 'https://example.com/hum-in', T_IN],
          ['Humanoid stale', 'https://example.com/hum-old', T_OLD],
          ['Humanoid future', 'https://example.com/hum-fut', T_FUT],
        ]);
      }
      // 其余 RSS feed 与公司页一律失败（连接器会静默跳过）
      return new Error(`boom ${url}`);
    });
    const { HumanoidConnector } = h.load('connectors/humanoid.js');
    const items = await new HumanoidConnector().fetch(DIGEST);
    expectWindowContract(items, { in: 'https://example.com/hum-in', old: 'https://example.com/hum-old', fut: 'https://example.com/hum-fut' });
  });


  it('reads Tesla blog JSON, filters unrelated and old posts, and rejects broken listings', () => {
    const h = buildHarness(db, () => '');
    const { HumanoidConnector } = h.load('connectors/humanoid.js');
    const connector = new HumanoidConnector();
    const parse = (items, extra = '') => connector._scrapePage(
      '<script type="application/json" data-info="react-data-list_view_42">' +
      JSON.stringify({ data: { engine: 'blog_posts', items } }) + '</script>' + extra,
      DIGEST, 'Tesla Optimus', 'https://www.tesla.cn/blog');
    const post = { url: '/blog/new', heading: '工厂更新', summary: '<p>Optimus 进展</p>', published_date: '2026 年 10 月 19 日' };
    const news = parse([post, { ...post, url: '/blog/old', heading: 'Optimus 旧闻', published_date: 'October 7, 2024' },
      { ...post, url: '/blog/car', heading: '汽车', summary: '' }]);
    expect(news.map(item => item.canonical_url)).toEqual(['https://www.tesla.cn/blog/new']);
    expect(news[0].original_summary).toBe('Optimus 进展');
    expect(parse([{ ...post, published_date: 'October 7, 2024' }])).toEqual([]);
    const anchor = '<a href="https://www.tesla.cn/blog/new">Optimus other long title</a>';
    const old = { ...post, published_date: 'October 7, 2024' };
    expect(parse([old], anchor)).toEqual([]);
    expect(parse([post], anchor)).toHaveLength(1);
    expect(parse([post, { ...post, url: 'https://www.tesla.cn/blog/new/?ref=foo', heading: 'Optimus 同文' }])).toHaveLength(1);
    const broken = '<script type="application/json" data-info="react-data-list_view_1">{</script>';
    expect(parse([post], broken)).toHaveLength(1);
    expect(() => parse(null, broken)).toThrow(/No recognizable/);
    expect(() => parse([])).toThrow(/No recognizable/);
    expect(() => parse([{ ...post, url: 'https://other.test/blog/foreign' }])).toThrow(/No recognizable/);
  });

  it('physical-ai-humanoid scrapes company pages when the requested digest date is local today (01:00 CST run)', async () => {
    // 请求日期 20261020 == 假时钟下的本地今天（2026-10-20 01:00 CST）。
    // 现状 _scrapePage 用 UTC 今天（20261019）比较，附加门在 01:00 CST 永远关闭。
    const h = buildHarness(db, (url) => {
      if (url === 'https://www.tesla.cn/blog') {
        return `<html><body><main><a href="https://www.tesla.cn/blog/optimus-v3-line">Tesla shows Optimus v3 walking the production line</a></main></body></html>`;
      }
      return new Error(`boom ${url}`);
    });
    const { HumanoidConnector } = h.load('connectors/humanoid.js');
    const items = await new HumanoidConnector().fetch(DIGEST);
    const scrape = items.filter((i) => JSON.parse(i.source_payload).feed_type === 'scrape');
    expect(scrape.length, '请求本地今天的 digest 时公司页附加门必须打开（01:00 CST 边界）').toBeGreaterThan(0);
    expect(
      scrape.every((i) => normalizeDigestDate(i.digest_date) === DIGEST_CANONICAL),
      'scrape 条目 digest_date 也必须取本轮传入的 digest 日期'
    ).toBe(true);
  });

  it('product-hunt (Atom feed path) keeps the in-window cross-UTC-day launch, drops stale and future launches', async () => {
    const h = buildHarness(db, (url) => {
      if (url === 'https://www.producthunt.com/feed') {
        return atomXml([
          ['InWindow App: ship it', 'https://www.producthunt.com/posts/in-window', T_IN],
          ['Stale App: old news', 'https://www.producthunt.com/posts/stale', T_OLD],
          ['Future App: tomorrow', 'https://www.producthunt.com/posts/future', T_FUT],
        ]);
      }
      return new Error(`unexpected url ${url}`);
    });
    const { ProductHuntConnector } = h.load('connectors/producthunt.js');
    const items = await new ProductHuntConnector().fetch(DIGEST);
    expectWindowContract(items, { in: 'https://www.producthunt.com/posts/in-window', old: 'https://www.producthunt.com/posts/stale', fut: 'https://www.producthunt.com/posts/future' });
  });

  it('physical-ai-cn-photonics keeps the in-window cross-UTC-day item, drops stale and future items', async () => {
    const h = buildHarness(db, (url) => {
      if (url === 'https://laser.ofweek.com/rss.xml') {
        return rssXml([
          ['光子学窗内条目', 'https://example.com/cn-in', T_IN],
          ['光子学过期条目', 'https://example.com/cn-old', T_OLD],
          ['光子学未来条目', 'https://example.com/cn-fut', T_FUT],
        ]);
      }
      return new Error(`boom ${url}`);
    });
    const { CNPhotonicsConnector } = h.load('connectors/cn-photonics.js');
    // P0 热修 B②（2026-10-23）：生产 CN_FEEDS 已清空（8 feed 双路由探活全死，
    // cn-photonics.js:19-31），本用例只钉 _parseRSS 的窗口契约，feed 改经
    // opts.feeds 注入（与 rss.js fetch(date,opts) 同族 seam）。
    const items = await new CNPhotonicsConnector().fetch(DIGEST, {
      feeds: [{ name: 'OFweek Laser', url: 'https://laser.ofweek.com/rss.xml', lang: 'zh' }],
    });
    expectWindowContract(items, { in: 'https://example.com/cn-in', old: 'https://example.com/cn-old', fut: 'https://example.com/cn-fut' });
  });

  it('physical-ai-cn-photonics distinguishes an empty feed from unavailable feeds without fake news', async () => {
    const h = buildHarness(db, () => '');
    const { CNPhotonicsConnector } = h.load('connectors/cn-photonics.js');
    const connector = new CNPhotonicsConnector();
    await expect(connector.fetch(DIGEST)).rejects.toThrow('No active Chinese photonics feeds configured');
    const items = await connector.fetch(DIGEST, { feeds: [{ name: 'Empty feed', url: 'https://example.com/feed', lang: 'zh' }] });
    expect(items).toHaveLength(0);
  });

  it('Startup Archive reads the configured RSS and keeps each historical article, date and archive tag', async () => {
    for (const migration of ['002_i18n_translations.sql', '054_restore_startup_archive.sql']) {
      db.exec(fs.readFileSync(path.resolve(__dirname, '../../migrations', migration), 'utf8'));
    }
    const { feed_url: feed } = db.prepare("SELECT feed_url FROM sources WHERE slug = 'startup-archive'").get();
    expect(new URL(feed).hostname).toBe('rss.beehiiv.com');
    const entries = Array.from({ length: 21 }, (_, i) => [
      'Founder story ' + i, 'https://www.startuparchive.org/p/story-' + i, Date.UTC(2026, 2, 31 - i),
    ]);
    const h = buildHarness(db, url => url === feed ? rssXml(entries) : new Error('unexpected URL'));
    const { StartupArchiveConnector } = h.load('connectors/startup-archive.js');
    const items = await new StartupArchiveConnector().fetch('20261019');
    expect(h.calls).toEqual([feed]);
    expect(items.map(i => [
      i.title, i.canonical_url, i.published_at, normalizeDigestDate(i.digest_date),
      JSON.parse(i.source_payload).content_kind,
    ])).toEqual(entries.map(([title, url, time]) => [title, url, isoDate(time), '2026-10-19', 'founder_archive']));
  });

  it('SEC keeps seven days of current reports including weekends, rejects future and invalid filings', async () => {
    const recent = {
      form: ['8-K', '8-K', '6-K/A', '8-K', '8-K', '10-K', '8-K'],
      filingDate: ['2026-10-19', '2026-10-16', '2026-10-13', '2026-10-12', '2026-10-21', '2026-10-19', '2026-09-31'],
    };
    recent.accessionNumber = recent.form.map((_, i) => '0001045810-26-00000' + (i + 1));
    recent.primaryDocument = recent.form.map((_, i) => 'filing' + (i + 1) + '.htm');
    const h = buildHarness(db, url => url === 'https://data.sec.gov/submissions/CIK0001045810.json'
      ? JSON.stringify({ filings: { recent } }) : new Error('offline'));
    const { SEC8KConnector } = h.load('connectors/sec-8k.js');
    const connector = new SEC8KConnector();
    const items = await connector.fetch(DIGEST);
    const base = 'https://www.sec.gov/Archives/edgar/data/1045810/';
    expect(items.map(i => [i.canonical_url, i.published_at, normalizeDigestDate(i.digest_date)])).toEqual([
      [base + '000104581026000001/filing1.htm', '2026-10-19T00:00:00.000Z', DIGEST_CANONICAL],
      [base + '000104581026000002/filing2.htm', '2026-10-16T00:00:00.000Z', DIGEST_CANONICAL],
      [base + '000104581026000003/filing3.htm', '2026-10-13T00:00:00.000Z', DIGEST_CANONICAL],
    ]);
    // filingDate 精度为日。10 月 12 日零时到 19 日零时恰好 168 小时。
    const boundary = Date.UTC(2026, 9, 19);
    const oldest = base + '000104581026000004/filing4.htm';
    vi.setSystemTime(boundary);
    expect((await connector.fetch(DIGEST)).map(i => i.canonical_url)).toContain(oldest);
    vi.setSystemTime(boundary + 1);
    const afterBoundary = await connector.fetch(DIGEST);
    expect(afterBoundary.map(i => i.canonical_url)).toEqual(items.map(i => i.canonical_url));

    // JS 会把不存在的 9 月 31 日自动改为 10 月 1 日；同一天的真实申报必须保留。
    vi.setSystemTime(Date.UTC(2026, 9, 2));
    recent.filingDate[0] = '2026-10-01';
    const october = await connector.fetch('20261002');
    expect(october.map(i => i.canonical_url)).toEqual([base + '000104581026000001/filing1.htm']);
  });

  it('sec-8k stops immediately when SEC blocks the host', async () => {
    const blocked = new Error('Upstream 403');
    blocked.upstreamStatus = 403;
    const h = buildHarness(db, () => blocked);
    const { SEC8KConnector } = h.load('connectors/sec-8k.js');
    await expect(new SEC8KConnector().fetch(DIGEST)).rejects.toThrow('403');
    expect(h.calls).toHaveLength(1);
  });

  it('sec-8k requires an operator-supplied identity before making requests', async () => {
    const h = buildHarness(db, () => '', { SEC_USER_AGENT: '' });
    const { SEC8KConnector } = h.load('connectors/sec-8k.js');
    await expect(new SEC8KConnector().fetch(DIGEST)).rejects.toThrow('SEC_USER_AGENT');
    expect(h.calls).toHaveLength(0);
  });

  it('app-store takes digest_date from the requested digest date instead of UTC today', async () => {
    const h = buildHarness(db, (url) => {
      if (url === 'https://rss.marketingtools.apple.com/api/v2/us/apps/top-free/25/apps.json') {
        return JSON.stringify({
          feed: { results: [{ id: '1', name: 'MockApp', artistName: 'MockCorp', url: 'https://apps.apple.com/us/app/id1', genres: [{ name: 'Tools' }] }] },
        });
      }
      return new Error(`unexpected url ${url}`);
    });
    const { AppStoreRankConnector } = h.load('connectors/appstore.js');
    const items = await new AppStoreRankConnector().fetch(DIGEST);
    expect(items, '榜单数据是“当前”数据，D2 后仍应返回条目').toHaveLength(1);
    expect(
      normalizeDigestDate(items[0].digest_date),
      'digest_date 必须取本轮传入的 digest 日期（现状恒为 UTC 今天）'
    ).toBe(DIGEST_CANONICAL);
  });
});
