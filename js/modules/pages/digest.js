/**
 * Eagleye — digest page module
 *
 * Daily digest index and a single day's full AI briefing.
 * Split out of pages.js; render functions are unchanged.
 */

import { $, escapeAttr, escapeHtml, localDateStr, normalizeDateStr, safeHttpUrl } from '../utils.js';
import { formatNumber, getLanguage, t } from '../i18n.js';
import { API_BASE, fetchJSON, getItemDisplayTitle, getSourcesCached, localizedDate, orderedSourceEntries, pickZh, renderItemMiniCard, setSourcesCache, showError, showLoader } from './shared.js';
import { isStaleSource } from './sources.js';
import { readerError, xt } from '../i18n/reader-extra.js';

// D4: title attribute shared by the stale-source markers below.
const staleTitle = () => (getLanguage() === 'zh' ? '启用中但超过 48 小时无成功抓取' : 'Enabled but no successful fetch in over 48h');


// Only attach citations that resolve to an original supplied with this day's response.
function indexDigestOriginals(groups) {
  const originals = new Map();
  for (const [source, items] of Object.entries(groups || {})) {
    for (const item of items) {
      const id = item.id ?? item.item_id;
      const url = safeHttpUrl(item.canonical_url);
      if (id === undefined || id === null || !url) continue;
      originals.set(String(id), {
        url: url.href,
        source: pickZh(item.source_label, item.source_label_zh) || source,
        title: getItemDisplayTitle(item) || url.hostname,
      });
    }
  }
  return originals;
}

function digestReferences(entry, originals, zh) {
  const refs = Array.isArray(entry.item_ids) ? entry.item_ids : [entry.item_ids];
  const ids = new Set([...refs, entry.item_id].filter(id => id !== null && id !== undefined).map(String));
  const links = [];
  for (const id of ids) {
    const item = originals.get(id);
    if (!item) continue;
    links.push(`<a href="${escapeAttr(item.url)}" target="_blank" rel="noopener noreferrer">
      <span class="digest-reference-source">${escapeHtml(item.source)}</span>
      <span>${escapeHtml(item.title)}</span><span aria-hidden="true">↗</span>
    </a>`);
  }
  return links.length ? `<aside class="digest-references" aria-label="${zh ? '引用原文' : 'Cited originals'}">${links.join('')}</aside>` : '';
}

// ─── Daily Digest ────────────────────────────────────────

export async function renderDigest(_params) {
  const container = $('#pageContent');
  showLoader(container, xt('reader.loading_digest'));

  try {
    // Fetch daily coverage data
    let dateCoverage = {};
    try {
      const coverageData = await fetchJSON(`${API_BASE}/digest/coverage`);
      if (coverageData.coverage) {
        dateCoverage = coverageData.coverage;
      }
    } catch { /* ignore coverage fetch errors */ }

    const dates = [];
    for (let i = 0; i < 30; i++) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const dateStr = localDateStr(d);
      dates.push({
        dateStr,
        label: i === 0 ? t('digest.today') : i === 1 ? t('digest.yesterday') : t('digest.days_ago', { n: i }),
        display: localizedDate(d, { month: 'short', day: 'numeric' }),
        count: dateCoverage[normalizeDateStr(dateStr)] || 0,
      });
    }

    const html = `
      <section class="page-section digest-calendar">
        <div class="page-header">
          <h2 class="page-title">${t('digest.title')}</h2>
          <p class="page-description">${t('digest.subtitle')}</p>
        </div>
        <div class="digest-tabs">
          <a href="/digest" class="digest-tab active">${t('digest.title')}</a>
          <a href="/topics" class="digest-tab">${t('nav.topics')}</a>
          <a href="/sources" class="digest-tab">${t('nav.sources')}</a>
        </div>
        ${(() => {
          // Calendar-style heatmap: 30-day grid with color intensity by item count.
          const maxCount = Math.max(1, ...dates.map(d => d.count));
          return `<div class="digest-heatmap" style="display:flex;flex-wrap:wrap;gap:3px;margin-bottom:20px;padding:12px;background:var(--bg-card);border:1px solid var(--rule);border-radius:var(--radius)">` +
            dates.slice().reverse().map(d => {
              const intensity = d.count / maxCount;
              const opacity = d.count > 0 ? (0.2 + 0.8 * intensity) : 0.05;
              return `<a href="/digest/${d.dateStr}" title="${escapeAttr(`${d.dateStr}: ${xt('reader.items', { count: d.count })}`)}" style="width:20px;height:20px;background:var(--accent);opacity:${opacity};border-radius:2px;display:inline-block;text-decoration:none"></a>`;
            }).join('') +
            `</div>` +
            `<div style="display:flex;align-items:center;gap:6px;margin-bottom:16px;font-size:10px;color:var(--fg-mute)">` +
            `<span>${xt('reader.less')}</span>` +
            `<span style="width:12px;height:12px;background:var(--accent);opacity:0.2;border-radius:2px;display:inline-block"></span>` +
            `<span style="width:12px;height:12px;background:var(--accent);opacity:0.5;border-radius:2px;display:inline-block"></span>` +
            `<span style="width:12px;height:12px;background:var(--accent);opacity:0.8;border-radius:2px;display:inline-block"></span>` +
            `<span style="width:12px;height:12px;background:var(--accent);opacity:1;border-radius:2px;display:inline-block"></span>` +
            `<span>${xt('reader.more')}</span></div>`;
        })()}
        <div class="digest-list">
          ${dates.map(d => `
            <a href="/digest/${d.dateStr}" class="digest-item">
              <span class="digest-date">${d.dateStr}</span>
              <span class="digest-label">${d.label}</span>
              <span class="digest-display">${d.display}</span>
              <span class="digest-count">${d.count > 0 ? formatNumber(d.count) : '—'}</span>
              <span class="digest-arrow">→</span>
            </a>
          `).join('')}
        </div>
      </section>
    `;

    container.innerHTML = html;
  } catch (err) {
    showError(container, readerError(err.message));
  }
}

export async function renderDigestDate(params) {
  const container = $('#pageContent');
  const date = params?.slug || params?.date || window.location.pathname.replace('/digest/', '').split('?')[0];
  showLoader(container, xt('reader.loading_date', { date }));

  try {
    // D4: the sources list (SELECT s.* carries last_fetched_at) drives source
    // ordering and the stale-source badges below. getSourcesCached() caches
    // an empty list for the whole SPA session after one transient
    // /api/sources failure — re-fetch once in that case instead of rendering
    // the day view without health data.
    let sources = await getSourcesCached();
    if (!Array.isArray(sources) || sources.length === 0) {
      try {
        sources = (await fetchJSON(`${API_BASE}/sources`)).sources || [];
        setSourcesCache(sources);
      } catch { /* keep [] and render without health data */ }
    }
    const data = await fetchJSON(`${API_BASE}/digest?date=${date}`);

    const originals = indexDigestOriginals(data.by_source);

    // Build prev/next dates
    const d = new Date(normalizeDateStr(date));
    const prevDate = localDateStr(new Date(d.getTime() - 86400000));
    const nextDate = localDateStr(new Date(d.getTime() + 86400000));
    const displayDate = localizedDate(d, { year: 'numeric', month: 'long', day: 'numeric' });

    const html = `
      <section class="page-section digest-edition">
        <div class="page-header">
          <div class="digest-nav">
            <button class="nav-btn" onclick="window.location.href='/digest/${prevDate}'">← ${xt('reader.prev')}</button>
            <a href="/digest" class="nav-link">← ${t('digest.title')}</a>
            <h2 class="page-title">${t('digest.title')} / ${date}</h2>
            <span class="digest-date-label">${displayDate}</span>
            ${data.digest ? `<button class="nav-btn" onclick='window.__exportDigest(${JSON.stringify(JSON.stringify(data.digest)).replace(/'/g,"&#39;")}, "${escapeAttr(date)}")'>${xt('reader.markdown')}</button>` : ''}
            <button class="nav-btn" onclick="window.location.href='/digest/${nextDate}'">${xt('reader.next')} →</button>
          </div>
        </div>
        ${data.digest ? `
          <div class="digest-summary">
            <p class="content-language-note">${t('content.original')}</p>
            <h3>${escapeHtml(data.digest.headline || '')}</h3>
            <p>${escapeHtml(data.digest.executive_summary || '')}</p>
          </div>
          ${(() => {
            // Render the full 8-section AI digest (§8.2).
            const parseList = (field) => {
              try { const arr = typeof field === 'string' ? JSON.parse(field) : field; return Array.isArray(arr) ? arr : []; } catch { return []; }
            };
            // Content quality score from the digest.
            const zh = getLanguage() === 'zh';
            const qualityScore = Math.min(100, Math.round(((data.digest.item_count || 0) / 500) * 100));
            const qualityLabel = qualityScore >= 80 ? (zh ? '丰富' : 'Rich') : qualityScore >= 40 ? (zh ? '适中' : 'Moderate') : (zh ? '稀少' : 'Sparse');
            const qualityColor = qualityScore >= 80 ? 'var(--color-success)' : qualityScore >= 40 ? 'var(--color-warning)' : 'var(--color-error)';
            const qualityHtml = '<div style="display:flex;align-items:center;gap:8px;margin:8px 0">' +
              '<div style="width:60px;height:6px;background:var(--bg-side);border-radius:3px;overflow:hidden"><div style="height:100%;width:' + qualityScore + '%;background:' + qualityColor + ';border-radius:3px"></div></div>' +
              '<span style="font-size:11px;color:' + qualityColor + ';font-weight:600">' + qualityLabel + ' (' + xt('reader.items', { count: data.digest.item_count || 0 }) + ')</span></div>';
            const groups = [
              ['top_signals', zh ? '主要信号' : 'Top Signals'],
              ['emerging_topics', zh ? '新兴主题' : 'Emerging Topics'],
              ['repo_watch', zh ? '仓库关注' : 'Repo Watch'],
              ['paper_watch', zh ? '论文关注' : 'Paper Watch'],
              ['product_watch', zh ? '产品关注' : 'Product Watch'],
              ['risk_watch', zh ? '风险关注' : 'Risk Watch'],
            ];
            let sections = qualityHtml;
            for (const [key, heading] of groups) {
              const entries = parseList(data.digest[key]).filter(entry => entry && typeof entry === 'object');
              if (!entries.length) continue;
              const rows = entries.map(entry => {
                const name = entry.repo || entry.paper || entry.product || entry.risk || entry.title || entry.topic || '';
                const reason = entry.why_now || entry.why || entry.reason || entry.evidence || '';
                return `<div class="digest-watch-item"><div class="digest-watch-copy">
                  <span class="digest-watch-name">${escapeHtml(name)}</span>
                  ${reason ? `<span class="digest-watch-why">${escapeHtml(reason)}</span>` : ''}
                </div>${digestReferences(entry, originals, zh)}</div>`;
              }).join('');
              sections += `<div class="digest-section${key === 'risk_watch' ? ' digest-risk' : ''}"><h4>${heading}</h4>${rows}</div>`;
            }
            return sections ? `<div class="digest-sections">${sections}</div>` : '';
          })()}
        ` : ''}
        ${(() => {
          // Source distribution mini-chart: bars showing items per source.
          const entries = orderedSourceEntries(data.by_source || {}, sources);
          if (entries.length === 0) return '';
          const maxItems = Math.max(1, ...entries.map(([, items]) => items.length));
          // Stacked source contribution bar: a single horizontal bar showing proportions.
          const totalItems = entries.reduce((s, [, items]) => s + items.length, 0);
          const stackColors = ['var(--accent)', 'var(--sea)', 'var(--color-success)', 'var(--chart-violet)', 'var(--color-warning)', 'var(--color-error)', 'var(--chart-teal)', 'var(--fg-mute)', 'var(--color-error)', 'var(--color-success)', 'var(--chart-violet)', 'var(--sea)'];
          const stackBar = entries.slice(0, 8).map(([source, items], i) => {
            const w = totalItems > 0 ? Math.round((items.length / totalItems) * 100) : 0;
            return `<div style="width:${w}%;background:${stackColors[i % stackColors.length]};opacity:0.8" title="${escapeAttr(`${source}: ${xt('reader.items', { count: items.length })}`)}"></div>`;
          }).join('');
          return '<div class="metrics-block" style="margin-bottom:16px">' +
            '<h3 class="metrics-block-title">' + (getLanguage() === 'zh' ? '来源分布' : 'Source Distribution') + '</h3>' +
            // Stacked proportion bar
            '<div style="display:flex;height:16px;border-radius:3px;overflow:hidden;margin-bottom:8px">' + stackBar + '</div>' +
            '<ul class="metrics-bars">' +
            entries.slice(0, 12).map(([source, items]) => {
              const pct = Math.round((items.length / maxItems) * 100);
              const firstItem = items[0] || {};
              const cached = sources.find(s => s.slug === firstItem.source_slug);
              const displayName = cached ? pickZh(cached.label, cached.label_zh) : (firstItem.source_label || source);
              // D4: flag sources whose last successful fetch is >48h old.
              const rowStale = cached ? isStaleSource(cached) : false;
              return '<div class="metrics-bar-row"><span class="metrics-bar-label">' + escapeHtml(displayName) +
                (rowStale ? `<span class="stale-badge" title="${staleTitle()}">${xt('reader.stale')}</span>` : '') + '</span>' +
                '<div class="metrics-bar"><div class="metrics-bar-fill" style="width:' + pct + '%"></div></div>' +
                '<span class="metrics-bar-pct">' + formatNumber(items.length) + '</span></div>';
            }).join('') +
            '</ul></div>';
        })()}
        <div class="items-by-source">
          ${orderedSourceEntries(data.by_source || {}, sources).map(([source, items, sourceObjFromOrder]) => {
            // Find a representative item's source_label to map to label_zh via sources cache
            const firstItem = items[0] || {};
            const slug = firstItem.source_slug;
            const cached = sourceObjFromOrder || (slug ? sources.find(s => s.slug === slug) : null);
            const displayName = cached ? pickZh(cached.label, cached.label_zh) : (firstItem.source_label || source);
            // D4: flag sources whose last successful fetch is >48h old.
            const stale = cached ? isStaleSource(cached) : false;
            return `
            <section class="source-section">
              <div class="source-section-header">
                <h3 class="source-section-title${stale ? ' source-stale' : ''}">${escapeHtml(displayName)}${stale ? ` <span class="stale-badge" title="${staleTitle()}">${xt('reader.stale')}</span>` : ''}</h3>
                <span class="source-section-count">${xt('reader.items', { count: items.length })}</span>
              </div>
              <div class="feed-list">
                ${items.map(item => renderItemMiniCard(item)).join('')}
              </div>
            </section>
          `;}).join('')}
        </div>
      </section>
    `;

    container.innerHTML = html;
  } catch (err) {
    showError(container, readerError(err.message));
  }
}
