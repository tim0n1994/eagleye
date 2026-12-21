/**
 * Eagleye — personal page module
 *
 * Personal lens editor and the For-You feed.
 * Split out of pages.js; render functions are unchanged.
 */

import { $, escapeAttr, escapeHtml } from '../utils.js';
import { formatNumber, getLanguage, t } from '../i18n.js';
import { router } from '../router.js';
import { API_BASE, fetchJSON, getItemDisplayTitle, pickZh, showError, showLoader } from './shared.js';
import { bindForYou } from './for-you-actions.js';
import { feedCard, changes, outcomes } from './for-you-cards.js';
import { readerError, signalLabel, xt } from '../i18n/reader-extra.js';


// ─── Personal Alpha Lens (PRD-5: tune signal-type weights) ───

export async function renderLens(_params) {
  const container = $('#pageContent');
  showLoader(container, xt('reader.loading_lens'));

  try {
    const [typesData, lensData] = await Promise.all([
      fetchJSON(`${API_BASE}/signal-types`).catch(() => ({ types: [] })),
      fetchJSON(`${API_BASE}/lens`).catch(() => ({ lens: null })),
    ]);
    const types = typesData.types || [];
    const current = (lensData.lens || {}).types || {};

    container.innerHTML =
      `<section class="page-section">` +
      `<div class="page-header">` +
      `<h2 class="page-title">${t('lens.title')}</h2>` +
      `<p class="page-description">${t('lens.subtitle')}</p>` +
      `</div>` +
      `<div class="metrics-block">` +
      `<p class="subtle">${t('lens.hint')}</p>` +
      `<ul class="lens-list">` +
      types.map(ty => {
        const w = current[ty.slug] ?? 1.0;
        return (
          `<li class="lens-row">` +
          `<span class="lens-label">${escapeHtml(signalLabel(ty.slug))}</span>` +
          `<input type="range" min="0.5" max="1.5" step="0.1" value="${w}" class="lens-slider" data-slug="${escapeAttr(ty.slug)}"/>` +
          `<span class="lens-val" data-val-for="${escapeAttr(ty.slug)}">${w.toFixed(1)}×</span>` +
          `</li>`
        );
      }).join('') +
      `</ul>` +
      `<div class="lens-actions">` +
      `<button class="action-btn" id="lensSave">${t('lens.save')}</button>` +
      `<button class="action-btn" id="lensReset">${t('lens.reset')}</button>` +
      ` <a href="/signals?lens=mine" class="action-link">${t('lens.view_radar')} →</a>` +
      `</div>` +
      `</div>` +
      `</section>`;

    // Live-update the multiplier label as the slider moves.
    container.querySelectorAll('.lens-slider').forEach(sl => {
      sl.addEventListener('input', () => {
        const slug = sl.dataset.slug;
        const valEl = container.querySelector(`[data-val-for="${slug}"]`);
        if (valEl) valEl.textContent = Number(sl.value).toFixed(1) + '×';
      });
    });

    const collectLens = () => {
      const out = {};
      container.querySelectorAll('.lens-slider').forEach(sl => {
        const v = Number(sl.value);
        if (Math.abs(v - 1.0) > 0.001) out[sl.dataset.slug] = v; // only store non-neutral
      });
      return out;
    };

    const saveBtn = container.querySelector('#lensSave');
    if (saveBtn) {
      saveBtn.addEventListener('click', async () => {
        saveBtn.disabled = true;
        saveBtn.textContent = xt('reader.saving');
        try {
          await fetch(`${API_BASE}/lens`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ types: collectLens() }),
          });
          saveBtn.textContent = xt('reader.saved');
        } catch (err) {
          console.warn('Lens save failed:', err.message);
        } finally {
          saveBtn.disabled = false;
          saveBtn.textContent = t('lens.save');
        }
      });
    }

    const resetBtn = container.querySelector('#lensReset');
    if (resetBtn) {
      resetBtn.addEventListener('click', async () => {
        try {
          await fetch(`${API_BASE}/lens`, { method: 'DELETE' });
          renderLens(_params); // refresh to neutral
        } catch (err) {
          console.warn('Lens reset failed:', err.message);
        }
      });
    }
  } catch (err) {
    showError(container, readerError(err.message));
  }
}

export async function renderForYou(_params) {
  const container = $('#pageContent');
  let active = true;
  router.onCleanup(() => { active = false; });
  showLoader(container, xt('reader.loading_for_you'));

  try {
    const urlDays = new URLSearchParams(window.location.search).get('days') || '3';
    const sinceDays = ['1', '3', '7', '14'].includes(urlDays) ? urlDays : '3';
    const data = await fetchJSON(`${API_BASE}/for-you?sinceDays=${sinceDays}&limit=60`);
    if (!active) return;
    if (!Array.isArray(data.items)) throw new Error('Invalid feed response');
    const items = data.items;
    const recentOnly = data.ranking_mode === 'recent';
    const profile = data.profile || {};
    const zh = getLanguage() === 'zh';
    const profileChip = recentOnly
      ? `<span class="fy-profile-off">${zh ? '评分暂不可用，按采集时间显示原文，未读优先。' : 'Showing recent articles while ranking is unavailable. Unread first.'}</span>`
      : profile.has_signal
      ? `<span class="fy-profile-on">${t('foryou.personalized')}</span>
        <span class="fy-profile-meta">${profile.topic_count || 0} ${zh ? '个主题' : 'topics'} · ${profile.entity_count || 0} ${t('foryou.entities')} · ${profile.type_count || 0} ${t('foryou.types')}</span>`
      : `<span class="fy-profile-off">${zh ? '先看近期信号。关注、收藏和阅读后，推荐会逐渐贴合你的兴趣。' : 'Follow, save or read articles to personalise your feed.'}</span>`;
    const top = (profile.top || []).map(f => f.kind === 'type' ? signalLabel(f.value) : pickZh(f.name, f.name_zh) || f.value);
    const profileViz = `<details class="fy-profile-details"><summary>${zh ? '推荐依据与兴趣管理' : 'How this feed works'}</summary>
      ${top.length ? `<p>${zh ? '近期兴趣' : 'Recent interests'} · ${escapeHtml(top.join(' · '))}</p>` : ''}
      <p>${zh ? '关注、收藏、批注、深入研究和创作素材影响最大。重复搜索和主动打开也会影响推荐，批量已读只调整阅读顺序。' :
        'Follows, saves, notes, research and draft sources carry the most weight. Repeated searches and opens also count. Marking all read only changes reading priority.'}</p>
      <p>${zh ? '核心兴趣、高价值信号、关联方向和探索的目标占比分别为 50%、25%、15% 和 10%。某类不足时会由其他内容补足。' :
        'The target mix is 50% core, 25% strong signals, 15% related ideas and 10% exploration. Other categories fill any gaps.'}</p>
      <a href="/watchlist" class="action-link">${zh ? '管理关注' : 'Manage subscriptions'} →</a></details>`;

    // Shared time-window tabs: kept visible in the empty state so the user
    // can switch windows and recover results without leaving the page.
    const rangeTabsHtml =
      `<nav class="range-tabs fy-toolbar" aria-label="${escapeAttr(getLanguage() === 'zh' ? '时间筛选' : 'Time filter')}">` +
      `<span class="subtle">${xt('reader.window')}:</span>` +
      [['1','reader.window_1d'],['3','reader.window_3d'],['7','reader.window_7d'],['14','reader.window_14d']].map(([val,label]) =>
        `<a href="/for-you?days=${val}" class="range-tab ${sinceDays === val ? 'active' : ''}" ${sinceDays === val ? 'aria-current="page"' : ''}>${xt(label)}</a>`
      ).join('') +
      `</nav>`;

    if (items.length === 0) {
      container.innerHTML =
        `<section class="page-section fy-shell">` +
        `<header class="page-header fy-header"><h2 class="page-title">${t('foryou.title')}</h2>` +
        `<p class="page-description">${t('foryou.subtitle')}</p></header>` +
        rangeTabsHtml +
        `<div class="empty-state fy-empty"><p>${data.filtered ? (zh ? '这个时间段内的内容都已隐藏。' : 'All items in this range are hidden.') : zh ? '所选时间范围内暂无条目。你可以扩大时间范围或同步信息源。' : 'No items in this time window. Widen the window or sync your sources.'}</p></div>` +
        `</section>`;
      return;
    }

    const unseen = items.filter(i => !i.seen).length;
    const srcCounts = {};
    for (const it of items) { if (it.source_slug) srcCounts[it.source_slug] = (srcCounts[it.source_slug] || 0) + 1; }
    const sources = Object.keys(srcCounts).length;
    const entropy = Object.values(srcCounts).reduce((h, count) => {
      const p = count / items.length;
      return h - p * Math.log2(p);
    }, 0);
    const entropyPct = sources > 1 ? Math.round(100 * entropy / Math.log2(sources)) : 0;
    const avgAlpha = items.length > 0 ? items.reduce((s, x) => s + (x.alpha_score || 0), 0) / items.length : 0;
    const highAlphaCount = items.filter(i => (i.alpha_score || 0) >= 0.7).length;
    const highAlphaPct = items.length > 0 ? Math.round((highAlphaCount / items.length) * 100) : 0;
    const typeCounts = {};
    for (const it of items) { if (it.signal_type) typeCounts[it.signal_type] = (typeCounts[it.signal_type] || 0) + 1; }
    const topType = Object.entries(typeCounts).sort((a, b) => b[1] - a[1])[0];
    // Signal freshness distribution: today / 1-3d / 3d+
    const freshToday = items.filter(i => { const h = i.published_at ? (Date.now() - new Date(i.published_at).getTime()) / 3600000 : 999; return h < 24; }).length;
    const freshWeek = items.filter(i => { const h = i.published_at ? (Date.now() - new Date(i.published_at).getTime()) / 3600000 : 999; return h >= 24 && h < 72; }).length;
    const freshOld = items.length - freshToday - freshWeek;
    const stat = (label, val) => `<div class="metric-stat"><div class="metric-stat-value">${val}</div><div class="metric-stat-label">${escapeHtml(label)}</div></div>`;
    const readPct = items.length > 0 ? Math.round((items.length - unseen) / items.length * 100) : 0;
    const readColor = readPct >= 75 ? 'var(--color-success)' : readPct >= 50 ? 'var(--color-warning)' : 'var(--accent)';
    const circumference = 2 * Math.PI * 28;
    const dashOffset = circumference * (1 - readPct / 100);
    const progressRing = `<svg viewBox="0 0 70 70" style="width:56px;height:56px">` +
      `<circle cx="35" cy="35" r="28" fill="none" stroke="var(--bg-side)" stroke-width="6"/>` +
      `<circle cx="35" cy="35" r="28" fill="none" stroke="${readColor}" stroke-width="6" ` +
      `stroke-dasharray="${circumference.toFixed(1)}" stroke-dashoffset="${dashOffset.toFixed(1)}" ` +
      `transform="rotate(-90 35 35)" style="transition:stroke-dashoffset 0.5s"/>` +
      `<text x="35" y="35" text-anchor="middle" dy="0.35em" style="font-size:13px;font-weight:700;fill:${readColor};font-family:var(--font-mono)">${formatNumber(readPct)}%</text>` +
      `</svg>`;

    const statsHtml =
      `<div style="display:flex;gap:16px;align-items:center;margin-bottom:16px">` +
      `<div style="display:flex;align-items:center;gap:8px">${progressRing}<div><div style="font-size:11px;color:var(--fg-mute)">${getLanguage() === 'zh' ? '已读' : 'Read'}</div><div style="font-size:13px;font-weight:600">${items.length - unseen}/${items.length}</div></div></div>` +
      `<div class="metrics-stat-grid" style="flex:1;margin-bottom:0">` +
      stat(t('foryou.unread'), formatNumber(unseen)) +
      stat(t('foryou.total'), formatNumber(items.length)) +
      stat(t('foryou.sources'), formatNumber(sources)) +
      stat(getLanguage() === 'zh' ? '多样熵' : 'Entropy', formatNumber(entropyPct) + '%') +
      (recentOnly ? '' :
        stat(getLanguage() === 'zh' ? '平均α' : 'Avg α', formatNumber(avgAlpha, { minimumFractionDigits: 2, maximumFractionDigits: 2 })) +
        stat(getLanguage() === 'zh' ? '高 Alpha 占比（≥ 0.70）' : 'High-Alpha share (≥ 0.70)', formatNumber(highAlphaPct) + '%')) +
      (topType ? stat(t('foryou.top_type'), signalLabel(topType[0])) : '') +
      `</div></div>`;

    // Signal type distribution mini-pie chart.
    const pieEntries = Object.entries(typeCounts).sort((a, b) => b[1] - a[1]).slice(0, 6);
    const typeTotal = pieEntries.reduce((s, [, c]) => s + c, 0);
    const pieColors = ['var(--accent)', 'var(--sea)', 'var(--color-success)', 'var(--chart-violet)', 'var(--color-warning)', 'var(--fg-mute)'];
    let pieHtml = '';
    if (pieEntries.length >= 2 && typeTotal > 0) {
      let angle = -90;
      const cx = 50, cy = 50, r = 35;
      let slices = '';
      let pieLegend = '';
      pieEntries.forEach(([type, count], i) => {
        const pct = count / typeTotal;
        const endAngle = angle + pct * 360;
        const x1 = cx + r * Math.cos(angle * Math.PI / 180);
        const y1 = cy + r * Math.sin(angle * Math.PI / 180);
        const x2 = cx + r * Math.cos(endAngle * Math.PI / 180);
        const y2 = cy + r * Math.sin(endAngle * Math.PI / 180);
        const large = pct > 0.5 ? 1 : 0;
        slices += `<path d="M ${cx} ${cy} L ${x1.toFixed(1)} ${y1.toFixed(1)} A ${r} ${r} 0 ${large} 1 ${x2.toFixed(1)} ${y2.toFixed(1)} Z" fill="${pieColors[i % pieColors.length]}" opacity="0.8"/>`;
        pieLegend += `<span style="display:inline-flex;align-items:center;gap:3px;margin-right:8px;font-size:10px;color:var(--fg-mute)"><span style="width:8px;height:8px;background:${pieColors[i % pieColors.length]};border-radius:1px;display:inline-block"></span>${escapeHtml(signalLabel(type))} (${formatNumber(count)})</span>`;
        angle = endAngle;
      });
      pieHtml = `<div style="display:flex;gap:12px;align-items:center;margin-bottom:16px">` +
        `<svg viewBox="0 0 100 100" style="width:80px;height:80px;flex-shrink:0">${slices}</svg>` +
        `<div style="flex:1">${pieLegend}</div></div>`;
    }
    // Freshness distribution bar.
    const freshBarHtml = freshToday + freshWeek + freshOld > 0
      ? (() => {
          const zh = getLanguage() === 'zh';
          const total = freshToday + freshWeek + freshOld;
          const tPct = Math.round((freshToday / total) * 100);
          const wPct = Math.round((freshWeek / total) * 100);
          const oPct = 100 - tPct - wPct;
          return '<div class="metrics-block" style="margin-bottom:16px"><h3 class="metrics-block-title">' + (zh ? '新鲜度分布' : 'Freshness Distribution') + '</h3>' +
            '<div style="display:flex;height:12px;border-radius:3px;overflow:hidden;margin-bottom:6px">' +
            '<div style="width:' + tPct + '%;background:var(--color-success);opacity:0.8" title="' + xt('reader.today') + ': ' + formatNumber(freshToday) + '"></div>' +
            '<div style="width:' + wPct + '%;background:var(--color-warning);opacity:0.8" title="' + xt('reader.days_1_3') + ': ' + formatNumber(freshWeek) + '"></div>' +
            '<div style="width:' + oPct + '%;background:var(--color-error);opacity:0.6" title="' + xt('reader.days_3_plus') + ': ' + formatNumber(freshOld) + '"></div>' +
            '</div><div style="display:flex;gap:12px;font-size:10px;font-family:var(--font-mono);color:var(--fg-mute)">' +
            '<span><span style="display:inline-block;width:8px;height:8px;background:var(--color-success);border-radius:1px"></span> ' + xt('reader.today') + ' (' + formatNumber(freshToday) + ')</span>' +
            '<span><span style="display:inline-block;width:8px;height:8px;background:var(--color-warning);border-radius:1px"></span> ' + xt('reader.days_1_3') + ' (' + formatNumber(freshWeek) + ')</span>' +
            '<span><span style="display:inline-block;width:8px;height:8px;background:var(--color-error);border-radius:1px"></span> ' + xt('reader.days_3_plus') + ' (' + formatNumber(freshOld) + ')</span>' +
            '</div></div>';
        })()
      : '';

    // Analytics group 1: reading stats, type-distribution chart and freshness chart.
    const statsDetails =
      `<details class="fy-analytics-group metrics-block" style="margin-bottom:16px">` +
      `<summary class="fy-analytics-summary">${getLanguage() === 'zh' ? '阅读统计' : 'Reading stats'}</summary>` +
      statsHtml +
      pieHtml +
      freshBarHtml +
      `</details>`;

    // Source mix: top 5 sources by item count, as horizontal bars.
    const srcEntries = Object.entries(srcCounts).sort((a, b) => b[1] - a[1]).slice(0, 5);
    const maxSrc = Math.max(1, ...srcEntries.map(([, c]) => c));
    const srcMixHtml = srcEntries.length > 0
      ? (() => {
          const zh = getLanguage() === 'zh';
          const stackColors = ['var(--accent)', 'var(--sea)', 'var(--color-success)', 'var(--chart-violet)', 'var(--color-warning)', 'var(--fg-mute)'];
          const totalSrc = srcEntries.reduce((s, [, c]) => s + c, 0);
          const stackBar = '<div style="display:flex;height:14px;border-radius:3px;overflow:hidden;margin-bottom:8px">' +
            srcEntries.map(([slug, count], i) => {
              const w = totalSrc > 0 ? Math.round((count / totalSrc) * 100) : 0;
              const label = pickZh(items.find(it => it.source_slug === slug)?.source_label, items.find(it => it.source_slug === slug)?.source_label_zh) || slug;
              return '<div style="width:' + w + '%;background:' + stackColors[i % stackColors.length] + ';opacity:0.8" title="' + escapeHtml(label) + ': ' + formatNumber(count) + '"></div>';
            }).join('') + '</div>';
          return '<details class="fy-analytics-group metrics-block" style="margin-bottom:16px">' +
            '<summary class="fy-analytics-summary">' + (zh ? '来源分布' : 'Source Mix') + '</summary>' +
            stackBar +
            '<ul class="metrics-bars">' +
            srcEntries.map(([slug, count]) => {
              const pct = Math.round((count / maxSrc) * 100);
              const label = pickZh(items.find(i => i.source_slug === slug)?.source_label, items.find(i => i.source_slug === slug)?.source_label_zh) || slug;
              return '<div class="metrics-bar-row"><span class="metrics-bar-label">' + escapeHtml(label) + '</span>' +
                '<div class="metrics-bar"><div class="metrics-bar-fill" style="width:' + pct + '%"></div></div>' +
                '<span class="metrics-bar-pct">' + formatNumber(count) + '</span></div>';
            }).join('') + '</ul></details>';
        })()
      : '';

    container.innerHTML =
      `<section class="page-section fy-shell">` +
      `<header class="page-header fy-header">` +
      `<h2 class="page-title">${t('foryou.title')}</h2>` +
      (recentOnly ? '' : `<p class="page-description">${t('foryou.subtitle')}</p>`) +
      rangeTabsHtml +
      `<div class="fy-profile">${profileChip}` +
      (unseen > 0 ? ` <button class="action-btn" id="fyMarkAllSeen" style="margin-left:12px">${getLanguage() === 'zh' ? '全部标记已读' : 'Mark all read'}</button>` : '') +
      ` <span id="readingTimer" style="font-size:11px;font-family:var(--font-mono);color:var(--fg-mute);margin-left:8px">0:00</span>` +
      `</div>` +
      (!recentOnly ? changes(data) : '') +
      `</header>` +
      `<details class="fy-analytics" id="fyAnalytics">` +
      `<summary>${getLanguage() === 'zh' ? '阅读分析' : 'Reading insights'}</summary>` +
      profileViz +
      outcomes(data.metrics) +
      statsDetails +
      srcMixHtml +
      `<details class="fy-analytics-group metrics-block" style="margin-bottom:16px">` +
      `<summary class="fy-analytics-summary">${getLanguage() === 'zh' ? '阅读活动' : 'Reading activity'}</summary>` +
      `${(() => {
        const top20 = items.slice(0, 20);
        if (recentOnly || top20.length < 3) return '';
        const zh = getLanguage() === 'zh';
        return '<div class="metrics-block" style="margin-bottom:16px">' +
          '<h3 class="metrics-block-title">' + (zh ? 'Alpha 优先级分布' : 'Alpha Priority Distribution') + '</h3>' +
          '<p class="subtle">' + (zh ? 'Alpha 用于排列阅读优先级；高 Alpha 占比表示当前列表中分数达到 0.70 的条目比例。' : 'Alpha ranks reading priority; the high-Alpha share is the proportion of items in this list scoring at least 0.70.') + '</p>' +
          '<div style="display:flex;gap:1px;height:24px;border-radius:3px;overflow:hidden">' +
          top20.map(it => {
            const a = it.alpha_score || 0;
            const color = a >= 0.85 ? 'var(--accent)' : a >= 0.7 ? 'var(--color-warning)' : a >= 0.5 ? 'var(--sea)' : 'var(--rule-light)';
            const opacity = 0.3 + 0.7 * Math.max(0, a);
            return '<div style="flex:1;background:' + color + ';opacity:' + opacity.toFixed(2) + '" title="α' + formatNumber(a, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ': ' + escapeHtml(getItemDisplayTitle(it).slice(0, 40)) + '"></div>';
          }).join('') +
          '</div><div style="display:flex;justify-content:space-between;margin-top:4px;font-size:9px;color:var(--fg-mute);font-family:var(--font-mono)"><span>' + xt('reader.low_alpha') + '</span><span>' + xt('reader.high_alpha') + '</span></div></div>';
      })()}` +
      `<div id="readingHeatmap" class="metrics-block">` +
      `<p class="subtle">${getLanguage() === 'zh' ? '按日阅读记录尚不可用。' : 'Daily reading history is not available yet.'}</p></div>` +
      `</details>` +
      `</details>` +
      `<div class="fy-queue"><div class="fy-grid">${items.map(feedCard).join('')}</div></div>` +
      `</section>`;

    const root = container.querySelector('.fy-shell');
    router.onCleanup(bindForYou(root, items));
    root.querySelectorAll('[data-fy-jump]').forEach(button => {
      button.addEventListener('click', () => {
        const card = root.querySelector('#fy-entry-' + button.dataset.fyJump);
        card?.focus({ preventScroll: true });
        card?.scrollIntoView({ block: 'center' });
      });
    });

    // Reading session timer: counts time spent on this page.
    const timerEl = container.querySelector('#readingTimer');
    if (timerEl) {
      const sessionStart = Date.now();
      const timer = setInterval(() => {
        const elapsed = Math.floor((Date.now() - sessionStart) / 1000);
        const m = Math.floor(elapsed / 60);
        const s = elapsed % 60;
        timerEl.textContent = m + ':' + String(s).padStart(2, '0');
      }, 1000);
      // Was a MutationObserver watching the whole body for the element to
      // disappear; the router now hands out teardown directly.
      router.onCleanup(() => clearInterval(timer));
    }

    // Wire mark-all-seen: batch POST all item IDs.
    const markAllBtn = container.querySelector('#fyMarkAllSeen');
    if (markAllBtn) {
      markAllBtn.addEventListener('click', async () => {
        markAllBtn.disabled = true;
        markAllBtn.textContent = xt('reader.marking_read');
        try {
          const response = await fetch(`${API_BASE}/seen/batch`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ item_ids: items.map(i => i.id) }),
          });
          if (!response.ok) throw new Error('Read status unavailable');
          if (active) await router.rerenderCurrentRoute();
        } catch (err) { markAllBtn.disabled = false; markAllBtn.textContent = readerError(err.message); }
      });
    }

  } catch (err) {
    if (active) showError(container, readerError(err.message));
  }
}
