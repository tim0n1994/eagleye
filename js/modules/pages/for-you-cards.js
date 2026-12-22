import { escapeAttr, escapeHtml } from '../utils.js';
import { getLanguage, t } from '../i18n.js';
import { signalLabel, xt } from '../i18n/reader-extra.js';
import { getItemDisplayTitle, pickZh } from './shared.js';

const text = (zh, en) => getLanguage() === 'zh' ? zh : en;
const lanes = () => ({
  core: text('核心兴趣', 'Core interests'), signal: text('高价值信号', 'Strong signals'),
  adjacent: text('关联方向', 'Related ideas'), explore: text('探索', 'Explore'),
});
const label = f => f.kind === 'type' ? signalLabel(f.value) : pickZh(f.name, f.name_zh) || f.value;
const title = it => getItemDisplayTitle(it).slice(0, 150);
const source = it => pickZh(it.source_label, it.source_label_zh) || it.source_slug || '';

function why(item) {
  const f = item.reason;
  if (item.related_event && item.is_new) return text('你读过或用过的事件有新报道', 'New coverage of a story you engaged with');
  if (f?.reason === 'search') return text('标题匹配你多次搜索的关键词', 'Matches terms you searched for repeatedly');
  if (f?.reason === 'follow') return text('你关注了', 'You follow ') + label(f);
  if (item.lane === 'signal') {
    if (item.source_count > 1) return text('多个来源报道了同一事件', 'Covered by several sources');
    if (item.signal_hint === 'velocity') return text('提及相关实体的报道近期增加', 'Coverage of a related entity has risen');
    if (item.signal_hint === 'action') return text('可操作性评分较高，适合跟进', 'High actionability score suggests a useful next step');
    return text('在本期内容中阅读优先级较高', 'High reading priority for this window');
  }
  if (item.lane === 'explore') return text('拓宽近期阅读范围', 'Outside your strongest interests');
  if (!f) return '';
  const matches = {
    draft: text('与你的创作素材相关', 'Related to your draft sources'),
    saved: text('与你的收藏相关', 'Related to your saves'),
    research: text('延续你深入研究的方向', 'Related to your research'),
    note: text('与你批注过的内容相关', 'Related to your notes'),
    read: text('与你最近打开的内容相关', 'Related to recent reading'),
  };
  return [matches[f.reason], label(f)].filter(Boolean).join(' · ');
}

function nextStep(it) {
  if (it.signal_type === 'contradiction') return text('可能存在分歧，核对原文的假设和证据。', 'Check the original assumptions and evidence for a possible conflict.');
  if (it.source_count > 1) return text('对照各来源的原始出处，检查是否为转述。', 'Compare original sources and check for repeated reporting.');
  if (['new_paper', 'benchmark_claim', 'model_release'].includes(it.signal_type)) {
    return text('查看评测条件、对照组和适用范围。', 'Review evaluation conditions, baselines and limitations.');
  }
  if (it.signal_type === 'new_repo') return text('检查项目许可和最近维护记录。', 'Check the licence and recent maintenance.');
  if (it.lane === 'explore') return text('值得继续追踪时，可关注下方主题。', 'Follow a topic below to keep tracking it.');
  return text('打开原文核实关键事实，再决定是否用作创作素材。', 'Verify the key claims before using this in a draft.');
}

function research(it) {
  const summary = pickZh(it.short_summary, it.short_summary_zh);
  const points = pickZh(it.key_points, it.key_points_zh) || [];
  const impact = pickZh(it.why_it_matters, it.why_it_matters_zh);
  const related = it.evidence || [];
  return `<div class="fy-research" hidden>
    ${summary ? `<p>${escapeHtml(summary)}</p>` : ''}
    ${points.length ? `<ul>${points.map(p => `<li>${escapeHtml(p)}</li>`).join('')}</ul>` : ''}
    ${impact ? `<p><strong>${text('可能影响', 'Why it matters')}</strong> ${escapeHtml(impact)}</p>` : ''}
    ${related.length ? `<h5>${text('同一事件的其他报道', 'Related coverage')}</h5><ul>${related.map(e =>
      `<li>${escapeHtml(source(e))} · <a href="${escapeAttr(e.canonical_url)}" target="_blank" rel="noopener noreferrer" data-seen-id="${escapeAttr(e.id)}">${escapeHtml(title(e))}</a></li>`
    ).join('')}</ul>` : ''}
    <p><strong>${text('下一步', 'Next step')}</strong> ${nextStep(it)}</p>
    <div class="fy-actions">${(it.follows || []).map((f, i) =>
      `<button type="button" data-fy-action="follow" data-follow-index="${i}"></button>`).join('')}</div>
  </div>`;
}

export function feedCard(it, index) {
  const age = (Date.now() - Date.parse(it.published_at)) / 3600000;
  const fresh = !Number.isFinite(age) ? text('时间未知', 'Date unknown') : age < 24 ? xt('reader.today') : age < 72 ? xt('reader.days_1_3') : xt('reader.days_3_plus');
  const line = pickZh(it.one_liner, it.one_liner_zh);
  const reason = why(it);
  const category = lanes()[it.lane];
  const id = escapeAttr(it.id);
  for (const f of it.follows || []) f.label = label(f).slice(0, 160);
  return `<article class="fy-card${it.seen ? ' fy-card-seen' : ''}" id="fy-entry-${index}" data-editor-item-id="${id}" tabindex="-1">
    <div class="fy-card-head">
      ${category ? `<span class="fy-rel">${category}</span>` : ''}
      ${it.is_new ? `<span class="fy-new">${text('新增', 'New')}</span>` : ''}
      ${it.signal_type ? `<span class="fy-type">${escapeHtml(signalLabel(it.signal_type))}</span>` : ''}
      ${it.seen ? `<span class="fy-seen-tag">${t('foryou.seen')}</span>` : ''}
      <span class="fy-fresh">${fresh}</span>
    </div>
    <h4 class="fy-title"><a href="${escapeAttr(it.canonical_url || '#')}" target="_blank" rel="noopener noreferrer" data-seen-id="${id}">${escapeHtml(title(it))}</a></h4>
    ${line && line !== title(it) ? `<p class="fy-line">${escapeHtml(line)}</p>` : ''}
    <div class="fy-meta"><span>${escapeHtml(source(it))}</span>
      ${it.source_count > 1 ? `<span>${it.source_count} ${text('个来源', 'sources')}</span>` : ''}
      ${Number.isFinite(it.alpha_score) ? `<span>α ${it.alpha_score.toFixed(2)}</span>` : ''}
    </div>
    ${reason ? `<p class="fy-why">${escapeHtml(reason)}</p>` : ''}
    <div class="fy-actions">
      <button type="button" data-fy-action="research"></button>
      <button type="button" data-fy-action="save"></button>
      <button type="button" data-fy-action="create"></button>
      <button type="button" data-fy-action="dismiss"></button>
    </div>
    <span class="fy-status" role="status"></span>
    ${research(it)}
  </article>`;
}

export function changes(data) {
  const { items, last_visit: lastVisit } = data;
  const pool = lastVisit ? items.filter(r => r.is_new) : items;
  const recent = lastVisit && new Date(lastVisit).toLocaleString(getLanguage() === 'zh' ? 'zh-CN' : 'en', {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
  const heading = lastVisit ? text(`自 ${recent} 以来，本页新增 ${pool.length} 条`, `${pool.length} new on this page since ${recent}`)
    : text('本期值得先看', 'Start here');
  const selected = new Set();
  const rows = [];
  function pick(caption, test) {
    const item = pool.find(i => !selected.has(i) && test(i));
    if (!item) return;
    selected.add(item);
    rows.push(`<button type="button" data-fy-jump="${items.indexOf(item)}"><span>${caption}</span><b>${escapeHtml(title(item))}</b></button>`);
  }
  pick(text('关注进展', 'Updates'), i => i.related_event || i.lane === 'core');
  pick(text('待核实', 'Check claims'), i => i.signal_type === 'contradiction');
  pick(text('多方报道', 'Coverage'), i => i.source_count > 1);
  pick(text('探索方向', 'Explore'), i => i.lane === 'explore' || i.lane === 'adjacent');
  if (!rows.length) pick(text('优先阅读', 'Top pick'), () => true);
  return `<section class="fy-brief"><h3>${escapeHtml(heading)}</h3>${rows.join('')}</section>`;
}

export function outcomes(metrics) {
  if (!metrics) return '';
  const m = metrics.per10;
  const rate = metrics.exposures ? text(
    `每 10 条进入视口的推荐中，打开 ${m.opens} 条，收藏 ${m.saves} 条，研究 ${m.research} 条，加入创作 ${m.creates} 条。`,
    `Per 10 viewed items, ${m.opens} opened, ${m.saves} saved, ${m.research} researched and ${m.creates} added to a draft.`)
    : text('有浏览记录后显示每 10 条推荐带来的互动。', 'Interaction rates appear after you view some articles.');
  const seconds = metrics.median_seconds;
  return `<div class="fy-outcomes"><h3>${text('近 30 天的推荐效果', 'Last 30 days')}</h3><p>${rate}</p>
    <p>${text(`探索中有互动的内容 ${metrics.discoveries} 条`, `${metrics.discoveries} discoveries with interaction`)}
    ${!Number.isFinite(seconds) ? '' : text(` · 首次互动耗时中位数 ${seconds} 秒`, ` · Median time to first action ${seconds}s`)}</p>
    <p class="subtle">${text(`按最近 ${metrics.exposures} 条不同内容统计，最多 600 条。各项可重叠。探索互动和耗时只统计展示后 30 分钟内的操作。`,
    `Based on ${metrics.exposures} distinct articles, up to 600. Actions can overlap. Discovery and timing use actions within 30 minutes of viewing.`)}</p></div>`;
}
