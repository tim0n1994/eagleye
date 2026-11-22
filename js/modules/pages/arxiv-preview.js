import { escapeHtml as h, escapeAttr as a } from '../utils.js';

const platforms = { red: '小红书', x: 'X', wechat: '公众号' };
const author = '论文笔记';

function readingHeader(label, type) {
  return `<div class="arv-reading-header"><strong>${label}</strong><span>${type}</span></div>`;
}

function byline(date) {
  return `<div class="arv-reading-byline">
    <span class="arv-reading-avatar" aria-hidden="true">E</span>
    <strong>${author}</strong><time datetime="${a(date)}">${h(date)}</time>
  </div>`;
}

function xThread({ date, draft, xCover, paperUrl }) {
  const linked = new Set();
  return readingHeader('X', draft.x.length + ' 条串帖') + draft.x.map((post, i) => {
    const paper = linked.has(post.link_id) ? null : draft.papers.find(item => item.id === post.link_id);
    if (paper) linked.add(paper.id);
    const url = paper ? paperUrl(paper.version || paper.id) : '';
    return `<article class="arv-thread-post">
      ${byline(date)}
      <div class="arv-thread-body">
        <p>${i + 1}/${draft.x.length} ${h(post.text.trim())}</p>
        ${url ? `<a href="${a(url)}" target="_blank" rel="noopener noreferrer">${h(url.replace(/^https:\/\//, ''))}</a>` : ''}
        ${i === 0 && xCover ? `<img src="${a(xCover)}" alt="首帖配图" data-preview-image>` : ''}
      </div>
    </article>`;
  }).join('');
}

function redNote({ date, draft, cardUrl }) {
  const note = draft.xiaohongshu;
  return `${readingHeader('小红书', '图文笔记')}${byline(date)}
    <div class="arv-reading-gallery" aria-label="小红书图卡">
      <div class="arv-reading-track" data-preview-track>
        ${note.cards.map((card, i) => `<figure class="arv-reading-slide">
          <img src="${a(cardUrl(i))}" alt="图卡 ${i + 1} · ${a(card.title || '未命名')}" ${i ? 'loading="lazy"' : ''} draggable="false" data-preview-image>
        </figure>`).join('')}
      </div>
      <output class="arv-reading-position" aria-live="polite">1 / ${note.cards.length}</output>
      <button type="button" class="arv-reading-previous" aria-label="上一张">‹</button>
      <button type="button" class="arv-reading-next" aria-label="下一张">›</button>
    </div>
    <nav class="arv-reading-dots" aria-label="选择图卡">
      ${note.cards.map((card, i) => `<button type="button" aria-label="第 ${i + 1} 张 · ${a(card.title || '未命名')}" aria-current="${i === 0}"></button>`).join('')}
    </nav>
    <article class="arv-reading-note">
      <h3>${h(note.title)}</h3><p>${h(note.caption)}</p>
      ${note.tags.length ? `<p class="arv-reading-tags">${h(note.tags.map(tag => '#' + tag.replace(/^#+/, '')).join('  '))}</p>` : ''}
    </article>`;
}

function bindCarousel(panel, signal) {
  const track = panel.querySelector('[data-preview-track]');
  const dots = panel.querySelector('.arv-reading-dots');
  const previous = panel.querySelector('.arv-reading-previous');
  const next = panel.querySelector('.arv-reading-next');
  const position = panel.querySelector('.arv-reading-position');
  const last = dots.children.length - 1;
  let index = 0;
  let startX;

  function sync() {
    position.textContent = (index + 1) + ' / ' + (last + 1);
    previous.disabled = index === 0;
    next.disabled = index === last;
    for (const [i, dot] of [...dots.children].entries()) dot.setAttribute('aria-current', String(i === index));
  }

  function go(value) {
    const target = Math.max(0, Math.min(last, value));
    track.scrollTo({
      left: target * track.clientWidth,
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
    });
    return target;
  }

  sync();
  previous.addEventListener('click', () => go(index - 1), { signal });
  next.addEventListener('click', () => go(index + 1), { signal });
  for (const [i, dot] of [...dots.children].entries()) dot.addEventListener('click', () => go(i), { signal });
  dots.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    const target = go(index + (event.key === 'ArrowRight' ? 1 : -1));
    dots.children[target].focus();
  }, { signal });
  track.addEventListener('scroll', () => {
    if (!track.clientWidth) return;
    const visible = Math.max(0, Math.min(last, Math.round(track.scrollLeft / track.clientWidth)));
    if (visible !== index) {
      index = visible;
      sync();
    }
  }, { signal, passive: true });
  track.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'mouse' || event.button !== 0) return;
    startX = event.clientX;
    track.setPointerCapture(event.pointerId);
  }, { signal });
  track.addEventListener('pointerup', event => {
    if (startX === undefined) return;
    const shift = event.clientX - startX;
    startX = undefined;
    if (Math.abs(shift) >= 28) go(index + (shift < 0 ? 1 : -1));
  }, { signal });
  track.addEventListener('pointercancel', () => { startX = undefined; }, { signal });
  const resize = new ResizeObserver(() => {
    if (track.clientWidth) track.scrollLeft = index * track.clientWidth;
  });
  resize.observe(track);
  signal.addEventListener('abort', () => resize.disconnect(), { once: true });
}

async function wechatArticle(panel, { date, wechatUrl }, signal) {
  panel.innerHTML = readingHeader('公众号', '文章阅读') + '<p class="arv-reading-message" role="status">正在排版…</p>';
  const message = panel.querySelector('[role="status"]');
  try {
    const response = await fetch(wechatUrl, { signal, credentials: 'same-origin' });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || '暂时无法读取公众号排版。');
    const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
    if (signal.aborted) return;
    const policy = doc.createElement('meta');
    policy.httpEquiv = 'Content-Security-Policy';
    policy.content = "default-src 'none'; img-src data:; style-src 'unsafe-inline'";
    doc.head.prepend(policy);
    const info = doc.createElement('p');
    info.textContent = author + '　' + date;
    info.style.cssText = 'margin:-11px 0 19px;color:#386c55;font-size:12px';
    doc.querySelector('h1')?.after(info);
    const frame = document.createElement('iframe');
    frame.title = '公众号文章阅读预览';
    frame.setAttribute('sandbox', '');
    frame.srcdoc = '<!doctype html>' + doc.documentElement.outerHTML;
    message.replaceWith(frame);
  } catch (error) {
    if (!signal.aborted) message.textContent = error.message;
  }
}

export function createArxivPreview(dialog, routeSignal) {
  let session;
  const end = () => { session?.abort(); session = undefined; };
  // A queued close event from the previous opening can arrive after reopening.
  dialog.addEventListener('close', () => { if (!dialog.open) end(); }, { signal: routeSignal });
  routeSignal.addEventListener('abort', end, { once: true });

  return async function open(initialTab, prepare) {
    end();
    session = new AbortController();
    const { signal } = session;
    const content = dialog.querySelector('[data-preview-content]');
    content.innerHTML = '<p class="arv-reading-message" role="status">正在读取当前稿件…</p>';
    if (!dialog.open) dialog.showModal();
    let model;
    try {
      model = await prepare();
    } catch (error) {
      if (!signal.aborted) content.querySelector('[role="status"]').textContent = error.message;
      return;
    }
    if (signal.aborted || !dialog.open) return;
    content.innerHTML = `<nav class="arv-platforms arv-preview-tabs" aria-label="预览平台">
      ${Object.entries(platforms).map(([name, label]) =>
        `<button type="button" data-preview-tab="${name}" aria-pressed="false" aria-controls="arv-preview-${name}">${label}</button>`).join('')}
      </nav><div class="arv-reading-stage">
      ${Object.entries(platforms).map(([name, label]) =>
        `<section class="arv-reading-panel arv-reading-${name}" id="arv-preview-${name}" aria-label="${label}预览" hidden></section>`).join('')}
      </div>`;
    const tabs = [...content.querySelectorAll('[data-preview-tab]')];
    const panels = [...content.querySelectorAll('.arv-reading-panel')];
    const initialized = new Set();

    function show(index) {
      for (const [i, tab] of tabs.entries()) tab.setAttribute('aria-pressed', String(i === index));
      for (const [i, panel] of panels.entries()) panel.hidden = i !== index;
      const name = tabs[index].dataset.previewTab;
      if (!initialized.has(name)) {
        initialized.add(name);
        const panel = panels[index];
        if (name === 'wechat') {
          void wechatArticle(panel, model, signal);
        } else {
          panel.innerHTML = name === 'red' ? redNote(model) : xThread(model);
          if (name === 'red') bindCarousel(panel, signal);
        }
      }
      dialog.scrollTop = 0;
    }

    content.addEventListener('error', event => {
      if (!event.target.matches('[data-preview-image]')) return;
      const message = document.createElement('p');
      message.className = 'arv-reading-message';
      message.textContent = '配图加载失败，请关闭后重新预览。';
      event.target.replaceWith(message);
    }, { signal, capture: true });
    for (const [index, tab] of tabs.entries()) {
      tab.addEventListener('click', () => show(index), { signal });
      tab.addEventListener('keydown', event => {
        if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
        event.preventDefault();
        const next = (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
        show(next);
        tabs[next].focus();
      }, { signal });
    }
    show(Math.max(0, tabs.findIndex(tab => tab.dataset.previewTab === initialTab)));
  };
}
