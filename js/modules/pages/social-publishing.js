import { escapeAttr as a, escapeHtml as h } from '../utils.js';
import { publishingRequest } from '../publishing-editor.js';

const names = { wechat: '微信公众号', x: 'X', xiaohongshu: '小红书' };
const states = {
  queued: '待提交', sending: '平台处理中', submitted: '微信公众号已受理', published: '已发布', draft: '已存公众号草稿',
  failed: '提交失败', rejected: '平台处理未通过', uncertain: '待核对平台结果', handoff: '待在小红书发布',
  cancelled: '已取消', withdraw_queued: '待撤回', withdrawn: '已撤回',
};
const creator = 'https://creator.xiaohongshu.com/publish/publish?source=official';
const bufferSettings = 'https://publish.buffer.com/settings/api';

function platformName(row) {
  return row.provider === 'buffer' ? 'X · Buffer' : names[row.platform];
}

function input(name, title, { type = 'text', value = '', max = 256, required = false } = {}) {
  return `<label class="pub-field"><span>${h(title)}</span><input type="${a(type)}" name="${a(name)}"
    maxlength="${max}" value="${a(value)}" ${required ? 'required' : ''} autocomplete="off"></label>`;
}

function action(label, id, type) {
  return `<button type="button" data-delivery="${a(id)}" data-operation="${a(type)}">${h(label)}</button>`;
}

function external(url, label) {
  if (typeof url !== 'string' || !url.startsWith('https://')) return '';
  return `<a href="${a(url)}" target="_blank" rel="noopener noreferrer">${h(label)}</a>`;
}

function clip(text, max) {
  return Array.from(String(text || '')).slice(0, max).join('');
}

export function createSocialPublishing(root, signal) {
  const dialog = document.createElement('dialog');
  dialog.className = 'arv-dialog pub-social-dialog';
  dialog.setAttribute('aria-labelledby', 'pub-social-title');
  dialog.innerHTML = `<header class="pub-section-title"><h3 id="pub-social-title">发布与账号</h3>
    <form method="dialog"><button autofocus>关闭</button></form></header>
    <p class="pub-notice" data-social-status role="status"></p>
    <div data-social-body></div>`;
  root.append(dialog);
  const message = dialog.querySelector('[data-social-status]');
  const body = dialog.querySelector('[data-social-body]');
  const request = (path = '', options = {}) => publishingRequest('/social' + path, { signal, ...options });
  let overview;
  let current;
  let busy = false;

  function notify(text, error = false) {
    message.textContent = text;
    message.classList.toggle('pub-error', error);
  }

  function renderAccounts() {
    const bound = overview.accounts.map(account => `<li class="pub-social-row"><span>${h(platformName(account))} · ${h(account.label)}
      <small>${account.connected ? account.platform === 'xiaohongshu' ? '图文交接' : '已连接' : '已断开'}</small></span>
      ${account.connected ? `<button type="button" data-disconnect="${a(account.id)}" data-provider="${a(account.provider)}">断开</button>` : ''}</li>`).join('');
    return `<section><h4>发布账号</h4>
      <ul class="pub-social-list">${bound || '<li>还没有绑定发布账号。</li>'}</ul>
      ${overview.can_connect ? `<details data-social-account><summary>连接微信公众号</summary>
        <form data-connect="wechat">
          ${input('label', '公众号名称', { required: true, max: 80 })}
          ${input('app_id', 'AppID', { required: true, max: 64 })}
          ${input('app_secret', 'AppSecret', { type: 'password', required: true })}
          <p class="pub-muted">先在公众号后台配置服务器 IP 白名单。连接后可先试存草稿。</p>
          <button>验证并保存</button>
        </form></details>` : '<p class="pub-muted">请管理员先配置凭据加密密钥，以启用公众号和 X 连接。</p>'}
      ${overview.buffer_personal_available ? `<details data-social-account ${bound ? '' : 'open'}><summary>连接 X · Buffer 免费版</summary>
        <p class="pub-muted">先在自己的 Buffer 账号连接 X 频道。</p>
        ${overview.buffer_ready ? '<form data-connect="buffer"><button>通过 Buffer 授权</button></form>' : ''}
        <form data-connect="buffer-key">
          <p class="pub-muted">可以在 ${external(bufferSettings, 'Buffer → Settings → API → Personal Access')} 创建个人 Key，授予读取账号、读取帖子和发布帖子的权限。</p>
          ${input('api_key', '你的 Buffer Personal Access Key', { type: 'password', required: true, max: 512 })}
          <button>验证并连接 X 频道</button>
        </form>
      </details>` : ''}
      <details data-social-account><summary>添加小红书账号记录</summary><form data-connect="xiaohongshu">
        ${input('label', '小红书账号名称', { required: true, max: 80 })}
        <p class="pub-muted">在小红书确认发布，发完可在 Eagleye 记录笔记链接。</p>
        <button>添加账号</button>
      </form></details>
    </section>`;
  }

  function renderDraft() {
    if (!current) return '';
    const accounts = overview.accounts.filter(row => row.connected && (row.platform !== 'x' || row.provider === 'buffer'));
    if (!accounts.length) return '<p class="pub-muted">请先连接要发布到的账号。</p>';
    const wx = accounts.some(account => account.platform === 'wechat');
    const x = accounts.some(account => account.platform === 'x');
    const { draft, source, generate } = current;
    return `<section><h4>${generate ? '生成并发布' : '发布当前稿件'}</h4>${draft ? `<p>${h(draft.wechat.title)}</p>` : ''}
      <form data-publish>
        <fieldset class="pub-social-targets"><legend>选择发布账号</legend>
          ${accounts.map(row => `<label><input type="checkbox" name="account" value="${a(row.id)}"> ${h(platformName(row))} · ${h(row.label)}</label>`).join('')}
        </fieldset>
        ${wx ? `<details ${generate || Array.from(draft.wechat.title).length > 32 ? 'open' : ''}><summary>微信公众号设置</summary>
          ${draft ? input('title', '公众号标题（最多 32 字）', { value: clip(draft.wechat.title, 32), max: 32 }) : ''}
          ${draft ? input('summary', '摘要（最多 120 字）', { value: clip(draft.wechat.summary, 120), max: 120 }) : ''}
          ${input('author', '署名（可选）', { max: 16 })}
          <label class="pub-field"><span>公众号操作</span><select name="mode"><option value="draft">仅存公众号草稿箱</option><option value="publish" ${generate ? 'selected' : ''}>提交图文发布</option></select></label>
          <p class="pub-muted">自动发布需要公众号开通发布接口权限。</p>
        </details>` : ''}
        ${x && source?.kind === 'personal' ? `<details open><summary>X 单帖</summary>
          <label class="pub-field"><span>确认发到 X 的文字</span><textarea name="text" rows="4" maxlength="600">${h(clip(draft.wechat.summary || draft.wechat.title, 125))}</textarea></label>
        </details>` : ''}
        <label class="pub-field"><span>公众号和 X 的发布时间（当地时间，留空为立即）</span><input type="datetime-local" name="run_at"></label>
        <p class="pub-muted">${generate ? '确认后会根据本次选材和批注生成图文，并在稿件和配图完成后按你选的时间提交。留空则生成后提交。'
          : '提交后使用这次保存的文案与配图。'}小红书图文包在「发布记录」下载，由你在小红书确认发布。</p>
        <button class="pub-primary">${generate ? '确认生成并提交' : '确认并加入发布记录'}</button>
      </form></section>`;
  }

  function renderDeliveries() {
    const rows = overview.deliveries.map(row => {
      const id = row.id;
      const receipt = row.receipt || {};
      const isRed = row.platform === 'xiaohongshu';
      const viaBuffer = row.provider === 'buffer';
      const handoff = isRed && ['handoff', 'published'].includes(row.status);
      const label = viaBuffer && row.status === 'submitted' ? 'Buffer 已受理，等待 X 发布'
        : row.status === 'failed' && receipt.posts?.length ? '已发布部分串帖' : states[row.status] || row.status;
      return `<li class="pub-social-job">
        <strong>${h(row.title)}</strong><p class="pub-muted">${h(platformName(row))} · ${h(row.account_label)} · ${h(label)}${receipt.confirmedByUser ? '（本人回填）' : ''}</p>
        ${row.status === 'queued' ? `<small>提交时间 ${h(new Date(row.run_at).toLocaleString())}</small>` : ''}
        ${row.error ? `<p class="pub-error">${h(row.error)}</p>` : ''}
        <div class="pub-actions">
          ${external(receipt.url, '查看已发内容')}
          ${handoff ? `<a href="/api/publishing/social/handoff?id=${encodeURIComponent(id)}">下载图文包</a>
            ${external(creator, '去小红书发布')} ${action('回填链接', id, 'record')}` : ''}
          ${['queued', 'handoff'].includes(row.status) ? action('取消', id, 'cancel') : ''}
          ${(viaBuffer || row.platform === 'wechat') && ['failed','cancelled'].includes(row.status) && !receipt.bufferId ? action('重试', id, 'retry') : ''}
          ${['submitted','uncertain'].includes(row.status) && (receipt.publishId || receipt.bufferId) ? action('查询平台状态', id, 'refresh') : ''}
          ${row.status === 'draft' ? action('发布这份草稿', id, 'publish-draft') : ''}
          ${!isRed && !viaBuffer && (['published','draft'].includes(row.status) || (row.status === 'failed' && receipt.posts?.length)) ? action('撤回', id, 'withdraw') : ''}
        </div>
        <form hidden data-record="${a(id)}">${input('url', '小红书笔记链接', { type: 'url', max: 2048, required: true })}<button>保存链接</button></form>
      </li>`;
    }).join('');
    return `<section><div class="pub-section-title"><h4>发布记录</h4><button type="button" data-social-refresh>刷新</button></div>
      <ul class="pub-social-list">${rows || '<li>还没有发布记录。</li>'}</ul></section>`;
  }

  function render() {
    body.innerHTML = renderAccounts() + renderDraft() + renderDeliveries();
  }

  async function run(operation) {
    if (busy) return;
    busy = true;
    body.setAttribute('aria-busy', 'true');
    body.inert = true;
    notify('正在处理…');
    try { await operation(); }
    catch (error) { if (!signal.aborted) notify(error.message, true); }
    finally {
      body.inert = false;
      body.removeAttribute('aria-busy');
      busy = false;
    }
  }

  dialog.addEventListener('submit', event => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || form.method === 'dialog') return;
    event.preventDefault();
    const fields = new FormData(form);
    void run(async () => {
      if (form.dataset.connect) {
        const fromArxiv = location.pathname === '/publishing/arxiv';
        overview = await request('/accounts', { method: 'POST', body: { ...Object.fromEntries(fields), platform: form.dataset.connect, from_arxiv: fromArxiv } });
        if (overview.authorization_url) { location.assign(overview.authorization_url); return; }
        render();
        notify('账号已保存。');
      } else if (form.dataset.record) {
        overview = await request('/action', { method: 'POST', body: { id: form.dataset.record, action: 'record', url: fields.get('url') } });
        render();
        notify('笔记链接已记录。');
      } else if (form.hasAttribute('data-publish')) {
        const accounts = fields.getAll('account');
        if (!accounts.length) throw new Error('请勾选发布账号。');
        const options = Object.fromEntries(['title', 'summary', 'author', 'mode', 'text'].filter(name => fields.has(name))
          .map(name => [name, fields.get(name)]));
        const targets = accounts.map(account_id => ({ ...options, account_id }));
        const time = fields.get('run_at');
        const release = { targets, ...(time ? { run_at: new Date(time).toISOString() } : {}) };
        if (current.generate) {
          await current.generate(release);
          dialog.close();
          return;
        }
        overview = await request('/deliveries', { method: 'POST', body: {
          source: current.source, ...release,
        } });
        render();
        notify(overview.reused ? `已更新发布记录，${overview.reused} 项已有相同版本。` : '已加入发布记录。');
      }
    });
  }, { signal });

  dialog.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.dataset.operation === 'record') {
      const form = button.closest('li').querySelector('[data-record]');
      form.hidden = false;
      form.elements.url.focus();
      return;
    }
    if (!button.dataset.disconnect && !button.dataset.operation && !button.hasAttribute('data-social-refresh')) return;
    if (button.dataset.operation === 'withdraw' && !window.confirm('撤回会删除平台上的对应内容。确认继续？')) return;
    if (button.dataset.operation === 'publish-draft' && !window.confirm('确认提交已保存在公众号草稿箱中的这一版？')) return;
    if (button.dataset.disconnect) {
      const warning = button.dataset.provider === 'buffer' ? '断开后会取消该账号尚未提交给 Buffer 的排程。确认继续？'
        : '断开后，使用该账号排队的稿件需要重新连接才能发布。确认继续？';
      if (!window.confirm(warning)) return;
    }
    void run(async () => {
      if (button.dataset.disconnect) overview = await request('/accounts', { method: 'POST', body: { disconnect_id: button.dataset.disconnect } });
      else if (button.dataset.operation) overview = await request('/action', { method: 'POST', body: { id: button.dataset.delivery, action: button.dataset.operation } });
      else overview = await request();
      const checking = button.dataset.operation === 'refresh';
      render();
      notify(checking ? '已请求查询。平台返回后，刷新可查看新状态。' : '记录已更新。');
    });
  }, { signal });

  async function open(savedDraft) {
    if (!dialog.open) dialog.showModal();
    current = savedDraft;
    await run(async () => { overview = await request(); render(); notify(''); });
  }
  if (new URLSearchParams(location.search).get('social') === 'buffer-connected') {
    const clean = new URL(location.href);
    clean.searchParams.delete('social');
    history.replaceState(history.state, '', clean);
    void open();
  }
  return open;
}
