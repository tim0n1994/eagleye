function el(tag, text, parent) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (parent) parent.append(node);
  return node;
}

function renderTracking(pane) {
  const panel = el('section', '', pane);
  panel.className = 'bloom-tracking';
  panel.hidden = true;
  el('h2', '主动追踪', panel);
  const form = el('form', '', panel);
  const input = (label, name, max, required) => {
    const wrapper = el('label', label, form);
    const field = el('input', '', wrapper);
    Object.assign(field, { name, maxLength: max, required });
    return field;
  };
  const topic = input('追踪主题', 'topic', 180, true);
  topic.placeholder = '例如，北京中小学 AI 科研试点';
  const scope = input('关注条件（可选）', 'scope', 320, false);
  scope.placeholder = '例如，10–14 岁可参加，优先查看准入条件';
  const options = el('div', '', form);
  options.className = 'bloom-track-options';
  const select = (label, choices) => {
    const wrapper = el('label', label, options);
    const field = el('select', '', wrapper);
    for (const [value, text] of choices) el('option', text, field).value = value;
    return field;
  };
  const focus = select('方向', [['beijing', '北京动态'], ['funding', '资助'], ['pilot', '学校与场馆试点'],
    ['research', '研究课题'], ['competitor', '直接竞品']]);
  const cadence = select('频率', [[6, '每 6 小时'], [3, '每 3 小时'], [24, '每天']]);
  const duration = select('追踪期限', [[14, '14 天'], [7, '7 天'], [30, '30 天']]);
  const add = el('button', '开始追踪', form);
  const feedback = el('p', '', panel);
  feedback.setAttribute('role', 'status');
  const status = el('div', '', panel);
  let snapshot;
  let controller;

  async function request(method, body, signal) {
    const response = await fetch('/api/bloomtaxon/topics', { method, credentials: 'same-origin', cache: 'no-store', signal,
      ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    if (response.status === 429) throw new Error('追踪主题已达上限，请等现有追踪结束。');
    if (!response.ok) throw new Error('暂时无法处理追踪请求，请重试。');
    return response.json();
  }

  async function refresh() {
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    try {
      const data = await request('GET', null, AbortSignal.any([signal, AbortSignal.timeout(10000)]));
      if (!panel.isConnected || signal.aborted) return;
      panel.hidden = data.mode === 'off';
      const next = JSON.stringify(data);
      if (panel.hidden || next === snapshot) return;
      snapshot = next;
      status.replaceChildren();
      if (data.mode === 'shadow') el('p', '影子运行中。下方核验结果与正式 Feed 分开。', status);
      const time = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hour12: false });
      for (const item of data.topics) {
        const row = el('div', '', status);
        row.className = 'bloom-topic';
        el('strong', item.topic, row);
        if (item.scope) el('p', item.scope, row);
        const last = item.last_result;
        const ended = item.ends_at <= Date.now();
        const state = ended ? '已到期' : item.paused ? '已暂停' : item.running ? '正在核验' : !last ? '等待首轮' :
          last.state === 'unavailable' ? '来源暂不可用' : last.model_unavailable ? '部分核验待模型重试' :
            last.state === 'partial' ? '部分来源暂不可用' :
            last.new_findings ? '本轮核实 ' + last.new_findings + ' 条' : '本轮无新增已核实线索';
        el('p', state + (!ended && !item.paused && !item.running ? ' · 下次 ' + time.format(item.due_at) : ''), row);
        if (last?.coverage?.length) {
          el('p', last.coverage.map(entry => entry.source + ' · ' + (entry.state === 'checked' ? '已检查' : '未连通')).join(' / '), row);
        }
        if (!ended) {
          const button = el('button', item.paused ? '继续' : '暂停', row);
          button.onclick = async () => {
            button.disabled = true;
            try {
              await request('PATCH', { id: item.id, paused: !item.paused }, AbortSignal.timeout(10000));
              await refresh();
            } catch (error) {
              feedback.textContent = error.message;
              button.disabled = false;
            }
          };
        }
      }
      for (const finding of data.findings) {
        const card = el('article', '', status);
        el('h3', finding.title, card);
        el('p', finding.facts, card);
        el('p', 'Why it matters. ' + finding.impact, card);
        el('p', 'Next step. ' + finding.next, card);
        const evidence = el('details', '', card);
        el('summary', '原文证据', evidence);
        for (const claim of finding.claims) {
          el('blockquote', claim.quote, evidence);
        }
        for (const source of finding.sources) {
          const link = el('a', source.label, card);
          link.href = source.url;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
        }
      }
      for (const edition of data.editions.filter(item => item.has_pdf)) {
        const details = el('details', '', status);
        details.className = 'bloom-pdf-preview';
        el('summary', edition.day + ' · 预览影子晨报', details);
        const url = '/api/bloomtaxon/shadow-pdf?' + new URLSearchParams({ day: edition.day });
        el('a', '下载 PDF', details).href = url + '&download=1';
        details.addEventListener('toggle', () => {
          if (!details.open || details.querySelector('iframe')) return;
          const frame = el('iframe', '', details);
          frame.title = edition.day + ' BloomTaxon Morning Brief';
          frame.src = url;
        });
      }
    } catch {
      // Preserve the current panel during transient refresh failures.
    }
  }

  form.onsubmit = async event => {
    event.preventDefault();
    add.disabled = true;
    feedback.textContent = '';
    try {
      await request('POST', { topic: topic.value.trim(), scope: scope.value.trim(), focus: focus.value,
        hours: Number(cadence.value), days: Number(duration.value) }, AbortSignal.timeout(10000));
      form.reset();
      feedback.textContent = '已保存，后台开始搜索。';
      await refresh();
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      add.disabled = false;
    }
  };
  refresh();
  return refresh;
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
  const refreshTracking = renderTracking(pane);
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
  const tick = () => {
    if (document.hidden || !pane.isConnected) return;
    show(currentKind, true);
    refreshTracking();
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
