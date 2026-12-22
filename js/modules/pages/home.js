/**
 * Eagleye — home page module
 *
 * The front page: hero digest, source-grouped feed and progressive loading.
 * Split out of pages.js; render functions are unchanged.
 */

import { $, escapeAttr, escapeHtml, localDateStr, normalizeDateStr } from '../utils.js';
import { getLanguage, t, getLocale, formatDate, formatNumber } from '../i18n.js';
import { router } from '../router.js';
import { attachNewsReader, renderReaderTools } from './home-appearance.js';
import { publishingHomeToolbar } from '../publishing-editor.js';
import { API_BASE, fetchJSON, getItemDisplayTitle, orderedSourceEntries, pickZh, renderItemMiniCard, showError, showLoader , setSourcesCache } from './shared.js';


// ─── Home / News ─────────────────────────────────────────

export async function renderHome(params) {
  const container = $('#pageContent');
  showLoader(container);

try {
      const queryDate = params?.date || new URLSearchParams(window.location.search).get('date');
      const [srcData, sysData] = await Promise.all([
        fetchJSON(`${API_BASE}/sources`),
        fetchJSON(`${API_BASE}/system/home`).catch(() => null),
      ]);
      const serverDate = sysData?.stats?.server_date || localDateStr();
      const today = queryDate || serverDate;
      const isToday = normalizeDateStr(today) === normalizeDateStr(serverDate);

      // Fetch sources to get full list (14 sources)
     const allSources = srcData.sources || [];
     setSourcesCache(allSources);

     const fetchNews = (date, limit, offset = 0) => fetchJSON(`${API_BASE}/items?${new URLSearchParams({
       date, limit, offset, sort: 'source-balanced',
     })}`);
     let data = await fetchNews(today, 60);

     // If no items for today, try getting most recent date with data
     let displayDate = today;
     let dateIsToday = isToday;
     if ((data.items || []).length === 0 && !queryDate) {
       const latestDate = sysData?.stats?.latest_digest_date;
       if (/^(\d{8}|\d{4}-\d{2}-\d{2})$/.test(latestDate || '') && normalizeDateStr(latestDate) !== normalizeDateStr(today)) {
         data = await fetchNews(latestDate, 60);
         displayDate = latestDate;
         dateIsToday = false;
       }
     }
     const zh = getLanguage() === 'zh';
     let sourceTotals = data.source_totals;
     const sourceCount = (slug, loaded) => {
       const total = sourceTotals && slug ? sourceTotals[slug] ?? 0 : null;
       if (total === 0) return zh ? '该日暂无条目' : 'No items for this date';
       const count = total === null ? formatNumber(loaded) : `${formatNumber(loaded)} / ${formatNumber(total)}`;
       return zh ? `已加载 ${count}` : `${count} loaded`;
     };
     let loadedCount = (data.items || []).length;
     const dailyTotal = Number.isFinite(data.total) ? data.total : null;
     const loadedLabel = () => t('home.loaded_count', { loaded: formatNumber(loadedCount), total: dailyTotal === null ? t('common.unknown') : formatNumber(dailyTotal) });
     const freshnessNotice = !loadedCount
       ? (!sysData ? (zh ? '该日无条目；最新数据状态未知（状态接口不可用）。' : 'No items for this date; latest data status unknown (status unavailable).')
         : sysData.stats?.has_items === false ? (zh ? '暂无存储数据。' : 'No stored data.')
         : (zh ? '该日无条目。' : 'No items for this date.'))
       : !dateIsToday ? (zh ? `历史数据 / ${displayDate}。这些条目不是今日信号。` : `Archive / ${displayDate}. These are historical items.`)
         : !sysData ? (zh ? '最新数据状态未知（状态接口不可用）。' : 'Latest data status unknown (status unavailable).') : '';

     // Build by_source map from items (items come with source_label)
     const bySourceMap = {};
     for (const item of data.items || []) {
       const src = item.source_label || 'Other';
       if (!bySourceMap[src]) bySourceMap[src] = [];
       bySourceMap[src].push(item);
     }

     // Build label-to-slug map including _zh variants so anchor nav and section headers
     // can show the localized name regardless of which language the user picks.
     const labelToObj = {};
     for (const s of allSources) {
       labelToObj[s.label] = s;
       if (s.label_zh) labelToObj[s.label_zh] = s;
     }

     // Ensure all sources appear, even empty today
     for (const src of allSources) {
       const label = src.label;
       if (!(label in bySourceMap)) {
         bySourceMap[label] = [];
       }
     }

      const sourceEntries = orderedSourceEntries(bySourceMap, allSources);
      const readerItems = [];
      const renderNewsCard = item => renderItemMiniCard(item, {newsIndex: readerItems.push(item) - 1});
      const html = `
       <section class="page-section news-page">
         <div class="issue-header">
          <div class="issue-meta">
            <span class="issue-number">${t('home.issue', { date: displayDate })}</span>
            <span class="issue-date">${formatDate(normalizeDateStr(displayDate), { year: 'numeric', month: 'long', day: 'numeric' })}${dateIsToday ? ` (${t('home.today')})` : ''}</span>
          </div>
          <div class="issue-nav">
            <button class="nav-btn" onclick="window.__changeDate(-1)">${t('home.prev')}</button>
            <button class="nav-btn" onclick="window.__changeDate(1)">${t('home.next')}</button>
          </div>
        </div>

         ${freshnessNotice ? `<p class="empty-state" role="status" id="homeFreshnessNotice">${escapeHtml(freshnessNotice)}</p>` : ''}
         <div class="hero-banner">
           <div class="hero-content">
             <h2 class="hero-title">${t('home.title')}</h2>
             <p class="hero-subtitle">${t('home.subtitle', { n: allSources.length })}</p>
             <div class="hero-stats" id="heroStats">
               <span class="hero-stat">${t('home.sources_count', { n: formatNumber(Object.keys(bySourceMap).length) })}</span>
               <span class="hero-stat" id="homeLoadedCount">${loadedLabel()}</span>
               <span class="hero-stat">${(() => {
                 // Estimate total reading time: sum all item summaries' word counts.
                 let totalWords = 0;
                 for (const items of Object.values(bySourceMap)) {
                   for (const item of items) {
                     const text = (pickZh(item.ai_summary?.short_summary, item.ai_summary?.short_summary_zh) || item.original_summary || item.title || '').toString();
                     totalWords += text.length / 3;
                   }
                 }
                 const mins = Math.round(totalWords / 200);
                 return mins > 60 ? Math.round(mins / 60) + 'h' : mins + 'm';
               })()} ${getLanguage() === 'zh' ? '首批阅读估计' : 'initial sample read'}</span>
               <span class="hero-stat" id="heroStatExtra"></span>
             </div>
           </div>
         </div>

        ${publishingHomeToolbar()}
        <div id="homeDigest" class="home-digest-loading"><span class="spinner"></span> ${t('home.loading_digest')}</div>

        <div class="search-wrap search-wrap-full">
          <input type="text" class="search-input-hero" id="heroSearchInput" aria-label="${escapeAttr(t('common.search_ph'))}" placeholder="${escapeAttr(t('common.search_ph'))}" autocomplete="off">
        </div>

         <div class="news-workspace">
           ${renderReaderTools(zh, sourceEntries, labelToObj)}
         <div class="section-anchor-nav" id="sectionNav">
           ${sourceEntries.map(([src, _items, sourceObjFromOrder]) => {
             const sourceObj = sourceObjFromOrder || labelToObj[src];
             const slug = sourceObj ? sourceObj.slug : '';
             const displayName = sourceObj ? pickZh(sourceObj.label, sourceObj.label_zh) : src;
             return `<a href="/sources/${escapeAttr(slug)}" class="anchor-link">${escapeHtml(displayName)}</a>`;
           }).join('')}
         </div>

         <div class="items-by-source">
           ${sourceEntries.map(([source, items, sourceObjFromOrder]) => {
             const sourceObj = sourceObjFromOrder || labelToObj[source];
             const displayName = sourceObj ? pickZh(sourceObj.label, sourceObj.label_zh) : source;
             return `
             <section id="section-${escapeAttr(source)}" data-source-slug="${escapeAttr(sourceObj?.slug || '')}" class="source-section">
               <div class="source-section-header">
                 <h3 class="source-section-title">${sourceObj?.slug ? `<a href="/sources/${escapeAttr(sourceObj.slug)}">${escapeHtml(displayName)}</a>` : escapeHtml(displayName)}</h3>
                 <span class="source-section-count">${sourceCount(sourceObj?.slug, items.length)}</span>
               </div>
               <div class="feed-list">
                 ${items.map(renderNewsCard).join('')}
               </div>
             </section>
           `;}).join('')}
         </div>

         </div>

        <details style="margin-top:24px;border-top:1px solid var(--rule);padding-top:16px">
          <summary style="cursor:pointer;font-size:11px;color:var(--fg-mute)">${getLanguage() === 'zh' ? '文本视图（可复制）' : 'Text view (copyable)'}</summary>
          <div id="textDigestView" style="margin-top:12px;font-family:var(--font-mono);font-size:12px;line-height:1.8;color:var(--fg-dim);white-space:pre-wrap">${(() => {
            // Build a plain-text digest of all items grouped by source (§7.2 SSR text view).
            let txt = `${getLanguage() === 'zh' ? ' Eagleye 每日信息流' : ' Eagleye Daily Feed'} — ${displayDate}\n${'='.repeat(60)}\n\n`;
            for (const [src, srcItems] of sourceEntries) {
              const sourceObj = labelToObj[src];
              const displayName = sourceObj ? pickZh(sourceObj.label, sourceObj.label_zh) : src;
              txt += `\n## ${displayName} (${srcItems.length})\n\n`;
              for (const item of srcItems.slice(0, 30)) {
                const title = getItemDisplayTitle(item);
                txt += `  • ${title}\n    ${item.canonical_url || ''}\n`;
              }
            }
            return escapeHtml(txt);
          })()}</div>
        </details>

        <div class="metrics-block" style="margin-top:24px">
          <h3 class="metrics-block-title">${getLanguage() === 'zh' ? '近 7 天活动' : 'Last 7 Days Activity'}</h3>
          <div id="insightStrip" style="display:flex;gap:8px;overflow-x:auto;padding:4px 0">
            <span class="subtle">${t('common.loading')}</span>
          </div>
        </div>
      </section>
    `;

    container.innerHTML = html;
    const reader = attachNewsReader(container, readerItems, zh);
    router.onCleanup(reader.dispose);

    // Async: fetch last 7 days activity strip.
    fetchJSON(`${API_BASE}/digest/coverage`).then(covData => {
      const strip = document.getElementById('insightStrip');
      if (!strip) return;
      const coverage = covData.coverage || {};
      const days = [];
      for (let i = 6; i >= 0; i--) {
        const d = new Date();
        d.setDate(d.getDate() - i);
        const ds = localDateStr(d);
        days.push({ date: ds, count: coverage[normalizeDateStr(ds)] || 0, label: d.toLocaleDateString(getLocale(), { weekday: 'short', month: 'short', day: 'numeric' }) });
      }
      const maxC = Math.max(1, ...days.map(d => d.count));
      strip.innerHTML = days.map(d => {
        const h = Math.max(4, (d.count / maxC) * 40);
        const opacity = d.count > 0 ? 0.4 + 0.6 * (d.count / maxC) : 0.1;
        return `<a href="/digest/${d.date}" style="display:flex;flex-direction:column;align-items:center;gap:4px;min-width:60px;text-decoration:none">` +
          `<div style="width:40px;height:${h}px;background:var(--accent);opacity:${opacity};border-radius:3px" title="${t('home.items_count', { n: formatNumber(d.count) })}"></div>` +
          `<span style="font-size:9px;color:var(--fg-mute);font-family:var(--font-mono)">${d.label}</span>` +
          `<span style="font-size:10px;color:${d.count > 0 ? 'var(--accent)' : 'var(--fg-mute)'};font-weight:600">${d.count}</span>` +
          `</a>`;
      }).join('');
    }).catch(() => { const s = document.getElementById('insightStrip'); if (s) s.style.display = 'none'; });

    // Async: fetch system stats for the hero badge (entities, total items).
    Promise.resolve(sysData).then(sysData => {
      const el = document.getElementById('heroStatExtra');
      if (!el || !sysData?.stats) return;
      const s = sysData.stats;
      el.textContent = t('home.entities_scored', { entities: formatNumber(s.entities || 0), scored: formatNumber(s.scored || 0) });
    }).catch(() => { const el = document.getElementById('heroStatExtra'); if (el) el.style.display = 'none'; });

    // Show the latest published briefing on the live feed. A date chosen
    // explicitly always opens the exact archive day.
    const digestQuery = new URLSearchParams({ date: displayDate });
    if (!queryDate) digestQuery.set('latest', '1');
    fetchJSON(`/api/digest?${digestQuery}`).then(digestData => {
      const digest = digestData.digest;
      const el = document.getElementById('homeDigest');
      if (!el) return;
      if (!digest || !digest.headline) { el.style.display = 'none'; return; }
      const parseList = (field) => {
        try { const arr = typeof field === 'string' ? JSON.parse(field) : field; return Array.isArray(arr) ? arr : []; } catch { return []; }
      };
      const topSignals = parseList(digest.top_signals);
      const signals = topSignals.slice(0, 5).map(s =>
        `<li class="digest-signal"><span class="digest-signal-title">${escapeHtml(s.title || '')}</span>${s.reason ? `<span class="digest-signal-reason">${escapeHtml(s.reason)}</span>` : ''}</li>`
      ).join('');
      el.className = 'home-digest';
      el.innerHTML =
        `<div class="digest-head"><h3>${t('home.ai_digest')}</h3><span class="digest-date">${escapeHtml(digest.digest_date || displayDate)}</span></div>` +
        `<p class="content-language-note">${t('content.original')}</p>` +
        `<h4 class="digest-headline">${escapeHtml(digest.headline)}</h4>` +
        (digest.executive_summary ? `<p class="digest-summary">${escapeHtml(digest.executive_summary)}</p>` : '') +
        (signals ? `<ul class="digest-signals">${signals}</ul>` : '') +
        `<a href="/digest/${escapeAttr(digest.digest_date || displayDate)}" class="digest-link">${t('home.full_digest')}</a>`;
    }).catch(() => { const el = document.getElementById('homeDigest'); if (el) el.style.display = 'none'; });

    // Wire search input on homepage
    const heroSearchInput = /** @type {HTMLInputElement | null} */ (document.getElementById('heroSearchInput'));
    if (heroSearchInput) {
      heroSearchInput.addEventListener('input', () => {
        const q = heroSearchInput.value.trim().toLowerCase();
        const cards = container.querySelectorAll('.info-card, .mini-card');
        cards.forEach(card => {
          const title = card.querySelector('.card-title, .mini-title')?.textContent?.toLowerCase() || '';
          const summary = card.querySelector('.card-summary, .mini-oneliner')?.textContent?.toLowerCase() || '';
          const src = card.querySelector('.card-source, .mini-source')?.textContent?.toLowerCase() || '';
          const oneLiner = card.querySelector('.card-one-liner')?.textContent?.toLowerCase() || '';
          const visible = !q || title.includes(q) || summary.includes(q) || src.includes(q) || oneLiner.includes(q);
          card.hidden = !visible;
          // Highlight matching text
          const titleEl = card.querySelector('.card-title a, .mini-title a') || card.querySelector('.card-title, .mini-title');
          if (visible && q && titleEl) {
            if (titleEl.dataset.original === undefined) titleEl.dataset.original = titleEl.innerHTML;
            const originalHtml = titleEl.dataset.original;
            const r = new RegExp(`(${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi');
            titleEl.innerHTML = originalHtml.replace(r, '<mark style="background:var(--accent); color:var(--color-accent-ink); padding:0 2px;">$1</mark>');
          } else if (titleEl && titleEl.dataset.original !== undefined) {
            titleEl.innerHTML = titleEl.dataset.original;
          }
        });
        // Update visible counts for source sections
        container.querySelectorAll('.source-section').forEach(section => {
          const cards = section.querySelectorAll('.info-card, .mini-card');
          const visible = Array.from(cards).filter(c => !c.hidden).length;
          const countEl = section.querySelector('.source-section-count');
          if (countEl) {
            countEl.textContent = q
              ? t('home.items_count', { n: formatNumber(visible) })
              : sourceCount(section.dataset.sourceSlug, cards.length);
          }
        });
        reader.refresh();
      }, { passive: true });
    }

    /** @type {any} */ (window).__changeDate = (delta) => {
      // Parse current date from URL or use today
      const queryDate = new URLSearchParams(window.location.search).get('date')
        || params?.date
        || displayDate;
      const d = new Date(normalizeDateStr(queryDate));
      d.setDate(d.getDate() + delta);
      const newDate = localDateStr(d);
      if ((/** @type {any} */ (window)).__router) {
        (/** @type {any} */ (window)).__router.navigate(`/news/${newDate}`);
      }
    };

    // Progressive loading: append more items as user scrolls
    const feedContainer = container.querySelector('.items-by-source');
    if (feedContainer && loadedCount && (dailyTotal === null || loadedCount < dailyTotal)) {
      const sentinel = document.createElement('div');
      sentinel.className = 'load-sentinel';
      // Filtering may keep the sentinel in view indefinitely, without a new
      // intersection event. Keep a manual way to reach the next batch.
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'action-btn';
      more.textContent = zh ? '加载更多条目' : 'Load more items';
      sentinel.append(more);
      feedContainer.appendChild(sentinel);
      let active = true;
      const loadMore = async () => {
        if (more.disabled || !active) return;
        more.disabled = true;
        try {
          const next = await fetchNews(displayDate, 40, loadedCount);
          if (!active) return;
          sourceTotals = next.source_totals ?? sourceTotals;
          for (const item of next.items || []) {
            const src = item.source_label || 'Other';
            let section = feedContainer.querySelector(`#section-${CSS.escape(src)}`);
            if (!section) {
              const wrapper = document.createElement('section');
              wrapper.id = `section-${src}`;
              wrapper.className = 'source-section';
              wrapper.dataset.sourceSlug = item.source_slug || '';
              wrapper.innerHTML = `<div class="source-section-header"><h3 class="source-section-title">${escapeHtml(src)}</h3><span class="source-section-count"></span></div><div class="feed-list"></div>`;
              feedContainer.insertBefore(wrapper, sentinel);
              reader.addSource(src);
              section = wrapper;
            }
            const list = section.querySelector('.feed-list');
            if (list) list.insertAdjacentHTML('beforeend', renderNewsCard(item));
          }
          loadedCount += (next.items || []).length;
          if (heroSearchInput) heroSearchInput.dispatchEvent(new Event('input'));
          else reader.refresh();
          const count = document.getElementById('homeLoadedCount');
          if (count) count.textContent = loadedLabel();
          if (!(next.items || []).length || (dailyTotal !== null && loadedCount >= dailyTotal) || (next.items || []).length < 40) {
            active = false;
            observer.disconnect();
            sentinel.remove();
          }
        } catch {
          active = false;
          observer.disconnect();
          sentinel.textContent = zh ? '后续条目加载失败，请刷新重试。' : 'More items could not be loaded. Refresh to retry.';
        } finally { more.disabled = false; }
      };
      more.addEventListener('click', loadMore);
      const observer = new IntersectionObserver(([entry]) => {
        if (entry.isIntersecting) void loadMore();
      }, { rootMargin: '400px' });
      observer.observe(sentinel);
      router.onCleanup(() => { active = false; observer.disconnect(); });
    }
  } catch (err) {
    showError(container, err.message);
  }
}
