import { escapeAttr, escapeHtml, safeHttpUrl } from '../utils.js';
import { getItemDisplayTitle, pickZh } from './shared.js';

function sourceButton(source, label) {
  return `<button type="button" data-news-source="${escapeAttr(source)}" aria-pressed="false">${escapeHtml(label)}</button>`;
}

export function renderReaderTools(zh, entries, labels) {
  const buttons = entries.map(([source, , orderedSource]) => {
    const obj = orderedSource || labels[source];
    const label = obj ? pickZh(obj.label, obj.label_zh) : source;
    return sourceButton(source, label);
  }).join('');
  return `<nav class="news-source-picker" aria-label="${zh ? '按来源筛选' : 'Filter by source'}">
    <h3>${zh ? '筛选已加载条目' : 'Filter loaded items'}</h3>
    <button type="button" data-news-source="" aria-pressed="true">${zh ? '全部信息源' : 'All sources'}</button>${buttons}
  </nav><aside id="news-detail" class="news-detail" tabindex="-1" aria-live="polite"></aside>`;
}

export function attachNewsReader(container, items, zh) {
  const picker = container.querySelector('.news-source-picker');
  const panel = container.querySelector('#news-detail');
  const feed = container.querySelector('.items-by-source');
  let selected = null;
  let activeSource = '';
  let lastStyle;
  const style = () => document.documentElement.dataset.designStyle;
  const reading = () => ['desk', 'research'].includes(style());

  function select(card) {
    const item = items[Number(card?.dataset.newsIndex)];
    if (selected === card && panel.hasChildNodes()) return;
    selected?.classList.remove('news-selected');
    selected?.querySelector('.news-preview')?.removeAttribute('aria-current');
    selected = card;
    card?.classList.add('news-selected');
    card?.querySelector('.news-preview')?.setAttribute('aria-current', 'true');
    const research = style() === 'research';
    const heading = research ? (zh ? '来源与摘要' : 'Source notes') : (zh ? '条目详情' : 'Item details');
    let detail = `<h3>${heading}</h3>`;
    if (item) {
      const source = pickZh(item.source_label, item.source_label_zh) || '';
      const ai = item.ai_summary || {};
      const summary = pickZh(ai.short_summary, ai.short_summary_zh) || pickZh(ai.one_liner, ai.one_liner_zh) || item.original_summary;
      const original = safeHttpUrl(item.canonical_url);
      const published = card.querySelector('.mini-time')?.textContent;
      detail += `<p class="news-detail-meta">${escapeHtml([source, published].filter(Boolean).join(' · '))}</p>
        <h4>${escapeHtml(getItemDisplayTitle(item))}</h4>
        <p class="news-detail-text">${escapeHtml(summary || (zh ? '该条目暂无摘要。' : 'No summary available.'))}</p>`;
      if (research && original) {
        detail += `<p class="news-detail-meta">${escapeHtml(original.hostname)}</p>`;
      }
      if (original) detail += `<a href="${escapeAttr(original.href)}" target="_blank" rel="noopener">${zh ? '阅读原文' : 'Read original'} ↗</a>`;
      if (item.source_slug) detail += `<a href="/sources/${encodeURIComponent(item.source_slug)}">${zh ? '查看信息源' : 'View source'}</a>`;
      detail += `<button type="button" class="news-detail-return">${zh ? '返回条目' : 'Back to item'}</button>`;
    } else {
      detail += `<p>${zh ? '当前列表中没有可预览的条目。' : 'No items to preview in this list.'}</p>`;
    }
    panel.innerHTML = detail;
  }

  function refresh() {
    const current = style();
    if (lastStyle !== current) panel.replaceChildren();
    lastStyle = current;
    for (const section of feed.querySelectorAll('.source-section')) {
      section.hidden = current === 'desk' && Boolean(activeSource) && section.id !== 'section-' + activeSource;
    }
    if (!reading()) return;
    if (selected && !selected.closest('[hidden]')) select(selected);
    else {
      const first = feed.querySelector('.source-section:not([hidden]) .mini-card:not([hidden])');
      select(first);
    }
  }

  function onClick(event) {
    const button = event.target.closest('button');
    if (button?.matches('[data-news-source]')) {
      activeSource = button.dataset.newsSource;
      picker.querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false');
      button.setAttribute('aria-pressed', 'true');
      refresh();
      if (feed.getBoundingClientRect().top < 0) feed.scrollIntoView({block: 'start'});
    } else if (button?.matches('.news-preview')) {
      select(button.closest('.mini-card'));
      if (window.matchMedia('(max-width: 900px)').matches) {
        panel.scrollIntoView({ block: 'center' });
        panel.focus({ preventScroll: true });
      }
    } else if (button?.matches('.news-detail-return')) {
      selected?.querySelector('.news-preview')?.focus();
    } else if (reading() && !event.target.closest('a,button,input,label,select,textarea') && !window.getSelection()?.toString()) {
      const card = event.target.closest('.mini-card');
      if (card) select(card);
    }
  }
  container.addEventListener('click', onClick);
  document.addEventListener('eagleye:appearance', refresh);
  refresh();
  return {
    refresh,
    addSource(source) { picker.insertAdjacentHTML('beforeend', sourceButton(source, source)); },
    dispose() {
      container.removeEventListener('click', onClick);
      document.removeEventListener('eagleye:appearance', refresh);
    },
  };
}
