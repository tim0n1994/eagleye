function el(tag, text, parent) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (parent) parent.append(node);
  return node;
}

const LANES = {
  pilot: '北京试点', funding: '资金与资助', competitor: '境内竞品', partner: '合作伙伴', research: '真实研究',
  learning: '境外可学习产品', policy: '注册与场地支持', school: '校中校与对外招募', unconfirmed: '项目地区待核实',
};
const OPPORTUNITIES = {
  registration: '企业登记与注册', venue: '落地与场地支持', school_policy: '校中校与联合培养政策', school_call: '校方对外招募',
};
const PRIORITY = { act: '优先推进', watch: '继续核查', benchmark: '值得对照' };
const FRESHNESS = { standing: '现有机会或机制', development: '近期变化', past_example: '已有案例' };
const DIRECTORY = { 'aise-home': 'AISE 首页', 'aise-news': 'AISE 新闻', 'imast-home': '内蒙古科协首页',
  'csia-notices': '中国软件行业协会公告', 'pku-education': '北大教育学院', 'rdfz-notices': '人大附中公告',
  'bjsc-news': '北京科学中心', 'bj-procurement': '北京市采购公告', 'bj-awards': '北京市成交公告' };
const ZERO_REASON = { unchanged: '未发现变化', duplicate: '已有记录', out_of_scope: '不在跟踪范围内',
  insufficient_evidence: '证据不足', digest_only: '仅收录于晨报', unavailable: '来源不可用', mixed: '多种原因' };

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
  const labels = [OPPORTUNITIES[item.opportunity] || LANES[item.lane], !item.opportunity && item.role !== item.lane && LANES[item.role],
    PRIORITY[item.priority], FRESHNESS[item.freshness],
    item.method === 'source_rule' ? '按公开规则研判' : '',
    item.origin === 'source_review' ? '原文补录' : item.origin === 'digest_review' ? '晨报补录' : ''].filter(Boolean);
  if (labels.length) el('p', labels.join(' · '), card).className = 'bloom-eyebrow';
  el('h3', item.title, card);
  const dates = item.deadlines?.length ? item.deadlines.map(entry => entry.display)
    : [item.deadline || (item.opportunity ? '未核实到明确期限' : null)];
  const claims = item.opportunity
    ? [['公告日期', item.official_date], ['适用对象', item.eligibility],
      ['支持内容', item.support], ['办理入口', item.access], ['公告要点', item.facts], ['影响', item.impact], ['下一步', item.next]]
    : [['Facts', item.facts], ['BloomTaxon’s angle', item.impact], ['Next step', item.next], ['What is uncertain', item.gap]];
  for (const [name, value] of [...dates.map(date => ['截止时间', date]), ...claims]) {
    if (!value) continue;
    const text = el('p', '', card);
    el('strong', name + (item.opportunity || name === '截止时间' ? '　' : '. '), text);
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
  const dateTime = new Intl.DateTimeFormat('zh-CN', { timeZone:'Asia/Shanghai', year:'numeric', month:'2-digit', day:'2-digit',
    hour:'2-digit', minute:'2-digit', hour12:false });
  let snapshot;
  let controller;

  async function refresh() {
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    try {
      const response = await fetch('/api/bloomtaxon/topics', {
        credentials:'same-origin', cache:'no-store', signal:AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      });
      if (!response.ok) throw new Error('Radar unavailable');
      const data = await response.json();
      if (!panel.isConnected || signal.aborted) return;
      panel.hidden = data.mode === 'off';
      if (panel.hidden) return;
      const { current, report, supported } = data.ecosystem || {};
      const external = data.mode === 'external';
      const watches = external ? [] : (data.topics || []).filter(item => ['bloomtaxon-auto-policy','bloomtaxon-auto-school'].includes(item.id));
      const latest = JSON.stringify([data.mode, data.cloud, current, report, supported, data.findings, data.editions, data.opportunities, watches, data.opportunity_alerts]);
      if (latest === snapshot) return;
      snapshot = latest;
      result.replaceChildren();
      if (external) {
        const cloud = data.cloud || {};
        const received = time => Number.isFinite(time) ? dateTime.format(time) : '暂无记录';
        const run = cloud.run;
        state.textContent = 'Sage 云端研究 · ' + (cloud.last_success_at
          ? '最近巡查 ' + received(cloud.last_success_at) + '（北京时间）' : '等待首次巡查回执');
        el('p', '最近快讯 ' + received(cloud.last_alert_at) + ' · 最近正式晨报 ' + received(cloud.last_digest_at), result);
        if (run) {
          const status = {ok:'已完成', partial:'部分完成', failed:'失败'}[run.status];
          el('p', '云端巡查 ' + received(run.finished_at) + ' · ' + status
            + ' · 核查 ' + run.sources_checked + ' 个来源 · 发现 ' + run.new_events + ' 条新事件'
            + (run.new_events === 0 ? ' · ' + (ZERO_REASON[run.zero_reason] || '未回报原因') : ''), result);
          if (run.failed_sources?.length) el('p', '暂不可用的来源 · ' + run.failed_sources.join('、'), result);
        }
        if (cloud.local_directories?.length) {
          const details = el('details', '', result);
          const pending = new Set(cloud.pending_rechecks || []);
          el('summary', '官方目录核对 · ' + cloud.local_directories.length + ' 个来源'
            + (pending.size ? ' · ' + pending.size + ' 个待 Sage 复查' : ''), details);
          for (const page of cloud.local_directories) {
            const check = cloud.receipts?.source_checks?.find(row => row.id === page.id);
            const sage = pending.has(page.id) || page.review_since ? '待 Sage 复查'
              : check?.status === 'ok' && check.listed > 0 ? 'Sage 已核查 ' + received(check.finished_at) : '暂无近期云端明细';
            const local = page.failures ? '本地读取失败' : '本地读取 ' + page.scanned + ' 条 · ' + received(page.success_at);
            el('p', (DIRECTORY[page.id] || page.id) + ' · ' + local + ' · ' + sage, details);
          }
        }
        if (cloud.stale) el('p', '云端交付延迟，请查看最近交付时间。', result);
        if (cloud.digest_due) el('p', '本期正式晨报待送达。', result);
        if (!cloud.acknowledged) el('p', '等待 Sage 确认云端任务已接入。', result);
        else if (report?.origin !== 'external') el('p', '等待 Sage 投递首份结构化生态研究。', result);
      } else {
        const activity = current?.state === 'running' ? '正在检索和核验' : current?.state === 'unavailable'
          ? '本轮来源暂不可用' : current?.state === 'partial' ? '本轮已完成部分核验'
            : current?.state === 'ready' ? '本轮已完成' : '等待后台启动首轮研究';
        state.textContent = activity + (current?.finished_at ? ' · ' + dateTime.format(current.finished_at) + ' 北京时间' : '')
          + (data.mode === 'shadow' ? ' · 生态研究预览' : '');
      }
      const seen = new Set();
      const freshCard = item => {
        if (!external) return true;
        const key = JSON.stringify([item.title, item.official_date, item.sources?.[0]?.url || item.evidence?.[0]?.url]);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      };
      if (external || watches.length || data.opportunities?.length) {
        el('h3', '政策与校方合作机会', result);
        for (const item of (data.opportunities || []).filter(freshCard)) renderInsight(result, item);
        if (!data.opportunities?.length) el('p', '暂无通过核验的政策或招募信息。', result);
      }
      if (watches.length) {
        const coverage = el('details', '', result);
        el('summary', data.opportunity_alerts ? '查看巡查记录 · 核实后推送至正式快讯' : '查看巡查记录', coverage);
        for (const watch of watches) {
          const last = watch.last_run_at ? dateTime.format(watch.last_run_at) + ' 北京时间' : '等待首次巡查';
          el('p', LANES[watch.focus] + ' · 每 ' + watch.cadence / 3600000 + ' 小时 · ' + last, coverage);
          for (const source of watch.last_result?.coverage || []) {
            el('p', (source.state === 'checked' ? '已读取 · ' : '暂不可用 · ') + source.source, coverage);
          }
        }
      }
      const readable = external && report?.origin === 'external' ? report : supported || report;
      const cards = (readable?.findings || []).filter(freshCard);
      if (external && readable) {
        el('p', (readable.origin === 'external' ? '云端研究' : '历史本地研究') + ' · ' + readable.day, result);
      }
      if (cards.length) {
        if (!external && readable.day !== current?.day) el('p', '最近一次有证据的判断 · ' + readable.day, result);
        const priority = ['act', 'watch', 'benchmark'];
        cards.sort((a,b) => priority.indexOf(a.priority) - priority.indexOf(b.priority))
          .forEach(item => renderInsight(result, item));
      } else if (!readable?.findings?.length && (external ? readable?.origin === 'external' : current?.state !== 'running')) {
        el('p', '本轮暂未形成通过原文核验的判断。', result);
      }
      const findings = (data.findings || []).filter(freshCard);
      if (findings.length) {
        el('h3', '核实后的近期变化', result);
        for (const item of findings) renderInsight(result, item);
      }
      for (const edition of (data.editions || []).filter(item => item.has_pdf)) {
        const preview = el('details', '', result);
        preview.className = 'bloom-pdf-preview';
        el('summary', edition.day + (external ? ' · 查看历史影子晨报' : ' · 预览影子晨报'), preview);
        const url = '/api/bloomtaxon/shadow-pdf?' + new URLSearchParams({ day:edition.day });
        el('a', '下载 PDF', preview).href = url + '&download=1';
        preview.addEventListener('toggle', () => {
          if (!preview.open || preview.querySelector('iframe')) return;
          const frame = el('iframe', '', preview);
          frame.title = edition.day + ' BloomTaxon Morning Brief';
          frame.src = url;
        });
      }
      if (!external && report) {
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

export function renderBloomTaxon() {
  const root = document.getElementById('pageContent');
  if (!root) return;
  const pane = el('section');
  pane.className = 'bloom-radar';
  root.replaceChildren(pane);
  el('p', '私有工作区 · 北京时间', pane).className = 'bloom-eyebrow';
  el('h1', 'BloomTaxon 生态雷达', pane);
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
        const label = e.kind === 'digest' ? '晨报' : '快讯';
        const category = Object.values(OPPORTUNITIES).find(name => e.body.startsWith(name + '\n'));
        el('p', [label, category || LANES[e.role], e.day].filter(Boolean).join(' · '), card).className = 'bloom-eyebrow';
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
