function el(tag, text, parent) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (parent) parent.append(node);
  return node;
}

export function renderBloomTaxon() {
  const root = document.getElementById('pageContent');
  if (!root) return;
  const pane = el('section');
  pane.className = 'bloom-radar';
  root.replaceChildren(pane);
  el('p', '私有工作区 · 北京时间', pane).className = 'bloom-eyebrow';
  el('h1', 'BloomTaxon 生态雷达', pane);
  el('p', '核实后的生态快讯与每日晨报。', pane);
  const controls = el('div', '', pane);
  controls.className = 'bloom-controls';
  const feed = el('div', '', pane);
  feed.setAttribute('aria-live', 'polite');
  let revision = 0;
  let currentKind = '';
  let busy = false;
  let snapshot;
  let previewDay;
  const kinds = [['', '全部'], ['alert', '快讯'], ['digest', '晨报']];
  const buttons = kinds.map(([kind, label]) => {
    const button = el('button', label, controls);
    button.type = 'button';
    button.onclick = () => show(kind);
    return button;
  });

  async function show(kind, quiet = false) {
    if (quiet && busy) return;
    currentKind = kind;
    busy = true;
    const serial = ++revision;
    buttons.forEach((button, i) => button.setAttribute('aria-pressed', String(kinds[i][0] === kind)));
    if (!quiet) feed.replaceChildren(el('p', '正在加载…'));
    try {
      const query = kind ? '?' + new URLSearchParams({ kind }) : '';
      const result = await fetch('/api/bloomtaxon' + query, { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(12000) });
      if (!pane.isConnected || serial !== revision) return;
      if (result.status === 401) {
        feed.replaceChildren(el('p', '请重新登录后查看。'));
        return;
      }
      if (result.status === 404) {
        feed.replaceChildren(el('p', '此栏目未向当前账号开放。'));
        return;
      }
      if (!result.ok) throw new Error('Radar unavailable');
      const { entries } = await result.json();
      if (!pane.isConnected || serial !== revision) return;
      const incoming = JSON.stringify(entries);
      if (quiet && incoming === snapshot) return;
      snapshot = incoming;
      feed.replaceChildren();
      if (!entries.length) return void el('p', '这个栏目还没有收到内容。', feed);
      for (const e of entries) {
        const card = el('article', '', feed);
        el('p', (e.kind === 'digest' ? '晨报' : '快讯') + ' · ' + e.day, card).className = 'bloom-eyebrow';
        el('h2', e.title, card);
        if (e.body) el('p', e.body, card).className = 'bloom-body';
        if (e.has_pdf) {
          const pdfUrl = '/api/bloomtaxon/digest-pdf?' + new URLSearchParams({ day: e.day });
          const download = el('a', '下载 PDF', card);
          download.href = pdfUrl + '&download=1';
          const preview = el('details', '', card);
          preview.className = 'bloom-pdf-preview';
          el('summary', '预览 PDF', preview);
          const open = () => {
            if (!preview.querySelector('iframe')) {
              const frame = el('iframe', '', preview);
              frame.title = e.title + ' · PDF';
              frame.src = pdfUrl;
            }
          };
          if (previewDay === e.day) {
            preview.open = true;
            open();
          }
          preview.addEventListener('toggle', () => {
            if (preview.open) {
              previewDay = e.day;
              open();
            } else if (previewDay === e.day) {
              previewDay = undefined;
            }
          });
        }
        for (const source of e.sources) {
          let url;
          try { url = new URL(source.url); } catch { continue; }
          if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) continue;
          const link = el('a', source.label, card);
          link.href = url.href;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
        }
      }
    } catch {
      if (!quiet && pane.isConnected && serial === revision) feed.replaceChildren(el('p', '暂时无法读取，刷新重试。'));
    } finally {
      if (serial === revision) busy = false;
    }
  }
  const tick = () => { if (!document.hidden && pane.isConnected) show(currentKind, true); };
  const timer = window.setInterval(tick, 30_000);
  document.addEventListener('visibilitychange', tick);
  window.__router?.onCleanup(() => {
    window.clearInterval(timer);
    document.removeEventListener('visibilitychange', tick);
    revision++;
  });
  show('');
}
