function el(tag, text, parent) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (parent) parent.append(node);
  return node;
}

const LANES = {
  pilot: '本地试点', funding: '资金与资助', competitor: '竞品与渠道', partner: '合作伙伴', research: '真实研究',
};
const PRIORITY = { act: '优先推进', watch: '继续核查', benchmark: '值得对照' };
const FRESHNESS = { standing: '现有机会或机制', development: '近期变化', past_example: '已有案例' };

function addLink(parent, label, href) {
  let url;
  try { url = new URL(href); } catch { return; }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return;
  const link = el('a', label, parent);
  link.href = url.href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
}

function renderInsight(parent, item) {
  const card = el('article', '', parent);
  card.className = 'bloom-insight';
  const labels = [LANES[item.lane], PRIORITY[item.priority], FRESHNESS[item.freshness],
    item.method === 'source_rule' ? '按公开规则研判' : ''].filter(Boolean);
  if (labels.length) el('p', labels.join(' · '), card).className = 'bloom-eyebrow';
  el('h3', item.title, card);
  const claims = [['Facts', item.facts], ['Why it matters', item.impact], ['Next step', item.next], ['What is uncertain', item.gap]];
  for (const [name, value] of claims) {
    if (!value) continue;
    const text = el('p', '', card);
    el('strong', name + '. ', text);
    text.append(value);
  }
  const detail = el('details', '', card);
  el('summary', '查看原文证据', detail);
  if (Array.isArray(item.evidence)) {
    for (const source of item.evidence) {
      const quote = el('blockquote', source.quote, detail);
      addLink(quote, source.label + (source.published ? ' · ' + source.published : ''), source.url);
    }
  } else {
    for (const claim of item.claims || []) el('blockquote', claim.quote, detail);
    for (const source of item.sources || []) addLink(detail, source.label, source.url);
  }
}

function renderResearch(pane) {
  const panel = el('section', '', pane);
  panel.className = 'bloom-research';
  el('h2', '今日生态判断', panel);
  const state = el('p', '正在读取研究进度…', panel);
  state.setAttribute('role', 'status');
  const result = el('div', '', panel);
  const dateTime = new Intl.DateTimeFormat('zh-CN', { timeZone:'Asia/Shanghai', month:'2-digit', day:'2-digit',
    hour:'2-digit', minute:'2-digit', hour12:false });
  let snapshot;
  let controller;

  async function refresh() {
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    try {
      const response = await fetch('/api/private-radar/topics', {
        credentials:'same-origin', cache:'no-store', signal:AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      });
      if (!response.ok) throw new Error('Radar unavailable');
      const data = await response.json();
      if (!panel.isConnected || signal.aborted) return;
      panel.hidden = data.mode === 'off';
      if (panel.hidden) return;
      const { current, report, supported } = data.ecosystem || {};
      const latest = JSON.stringify([data.mode, current, report, supported, data.findings, data.editions]);
      if (latest === snapshot) return;
      snapshot = latest;
      const activity = current?.state === 'running' ? '正在检索和核验' : current?.state === 'unavailable'
        ? '本轮来源暂不可用' : current?.state === 'partial' ? '本轮已完成部分核验'
          : current?.state === 'ready' ? '本轮已完成' : '等待后台启动首轮研究';
      state.textContent = activity + (current?.finished_at ? ' · ' + dateTime.format(current.finished_at) + ' UTC+08:00' : '')
        + (data.mode === 'shadow' ? ' · 影子运行' : '');
      result.replaceChildren();
      const readable = supported || report;
      if (readable?.findings?.length) {
        if (readable.day !== current?.day) el('p', '最近一次有证据的判断 · ' + readable.day, result);
        const priority = ['act', 'watch', 'benchmark'];
        [...readable.findings].sort((a,b) => priority.indexOf(a.priority) - priority.indexOf(b.priority))
          .forEach(item => renderInsight(result, item));
      } else if (current?.state !== 'running') {
        el('p', '本轮暂未形成通过原文核验的判断。', result);
      }
      if (data.findings?.length) {
        el('h3', '核实后的近期变化', result);
        for (const item of data.findings) renderInsight(result, item);
      }
      for (const edition of (data.editions || []).filter(item => item.has_pdf)) {
        const preview = el('details', '', result);
        preview.className = 'bloom-pdf-preview';
        el('summary', edition.day + ' · 预览影子晨报', preview);
        const url = '/api/private-radar/shadow-pdf?' + new URLSearchParams({ day:edition.day });
        el('a', '下载 PDF', preview).href = url + '&download=1';
        preview.addEventListener('toggle', () => {
          if (!preview.open || preview.querySelector('iframe')) return;
          const frame = el('iframe', '', preview);
          frame.title = edition.day + ' Private Radar Morning Brief';
          frame.src = url;
        });
      }
      if (report) {
        const coverage = el('details', '', result);
        el('summary', '本轮研究方向与来源覆盖', coverage);
        el('p', report.coverage.searches + ' 次公开检索成功 · 筛到 ' + (report.coverage.candidate_hits || 0)
          + ' 条候选 · 核对 ' + report.coverage.readable + ' 份原文', coverage);
        const agenda = el('ul', '', coverage);
        for (const item of report.plan) el('li', (LANES[item.lane] || '') + ' · ' + item.query, agenda);
        if (report.coverage.sources.length) el('p', report.coverage.sources.join(' / '), coverage);
        if (report.coverage.unavailable.length) el('p', '暂不可用 · ' + report.coverage.unavailable.join(' / '), coverage);
        if (report.leads.length) {
          el('h4', '待核实的外部线索', coverage);
          const list = el('ul', '', coverage);
          for (const lead of report.leads) addLink(el('li', '', list), lead.title, lead.url);
        }
      }
    } catch {
      if (!snapshot && !signal.aborted) state.textContent = '研究状态暂不可用。';
    }
  }
  refresh();
  return refresh;
}

export function renderPrivateRadar() {
  const root = document.getElementById('pageContent');
  if (!root) return;
  const pane = el('section');
  pane.className = 'bloom-radar';
  root.replaceChildren(pane);
  el('p', '私有工作区 · UTC+08:00', pane).className = 'bloom-eyebrow';
  el('h1', '私有研究雷达', pane);
  const refreshResearch = renderResearch(pane);
  el('h2', '正式快讯与晨报', pane);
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
      const result = await fetch('/api/private-radar' + query, { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(12000) });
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
          const pdfUrl = '/api/private-radar/digest-pdf?' + new URLSearchParams({ day: e.day });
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
  const tick = () => {
    if (document.hidden || !pane.isConnected) return;
    show(currentKind, true);
    refreshResearch();
  };
  const timer = window.setInterval(tick, 30_000);
  document.addEventListener('visibilitychange', tick);
  window.__router?.onCleanup(() => {
    window.clearInterval(timer);
    document.removeEventListener('visibilitychange', tick);
    revision++;
  });
  show('');
}
