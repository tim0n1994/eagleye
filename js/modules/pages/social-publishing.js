import { escapeAttr as a, escapeHtml as h } from '../utils.js';
import { publishingRequest } from '../publishing-editor.js';

const names = { wechat: '微信公众号', x: 'X', xiaohongshu: '小红书', linkedin: 'LinkedIn', bilibili: 'B 站专栏' };
const states = {
  queued: '待提交', sending: '平台处理中', submitted: '微信公众号已受理', published: '已发布', draft: '已存公众号草稿',
  failed: '提交失败', rejected: '平台处理未通过', uncertain: '待核对平台结果', handoff: '待在小红书发布',
  cancelled: '已取消', withdraw_queued: '待撤回', withdrawn: '已撤回',
  review: '已提交 B 站审核',
};
const creator = 'https://creator.xiaohongshu.com/publish/publish?source=official';
const bufferSettings = 'https://publish.buffer.com/settings/api';
const bufferChannels = 'https://publish.buffer.com/settings/channels';
const wechatConsole = 'https://mp.weixin.qq.com/';
const bilibiliConsole = 'https://member.bilibili.com/platform/upload-manager/article';
const browserPlatforms = ['x', 'linkedin', 'xiaohongshu', 'wechat'];

function browserExtension(action, draft, timeout) {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    function finish(result) {
      window.removeEventListener('message', receive);
      clearTimeout(timer);
      if (result?.error) reject(new Error(result.error));
      else resolve(result);
    }
    function receive(event) {
      if (event.source !== window || event.origin !== location.origin || event.data?.channel !== 'eagleye:browser-publishing:reply' ||
          event.data.id !== id) return;
      finish(event.data.result);
    }
    const timer = setTimeout(() => finish({ error: action === 'ping'
      ? '请先安装 Eagleye 浏览器填稿扩展。安装后刷新本页，再点一次。'
      : '请查看刚打开的平台标签页。若需要登录，登录后返回 Eagleye 重试。' }), timeout);
    window.addEventListener('message', receive);
    window.postMessage({ channel: 'eagleye:browser-publishing:request', id, action, draft }, location.origin);
  });
}

function platformName(row) {
  return row.provider === 'buffer' ? names[row.platform] + ' · Buffer' : names[row.platform];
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

function wechatStatus(account) {
  const context = account.wechat_capabilities;
  if (!context) return '开发凭据已保存 · 接口权限待验证';
  const draft = { available: '草稿箱查询通过', restricted: '草稿箱权限受限', unknown: '草稿箱权限待确认' }[context.draft];
  const publication = { available: '发布查询通过', restricted: '发布权限受限', unknown: '发布权限待确认' }[context.publication];
  return [draft, publication].filter(Boolean).join(' · ');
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
  let voiceConfig;
  let busy = false;
  let preparedShare;
  const canShareFiles = typeof navigator.share === 'function' && typeof navigator.canShare === 'function';

  function notify(text, error = false) {
    message.textContent = text;
    message.classList.toggle('pub-error', error);
  }

  function renderAccounts() {
    const linked = overview.accounts.filter(account => account.provider === 'buffer' && account.connected).length;
    const bound = overview.accounts.map(account => `<li class="pub-social-row"><span>${h(platformName(account))} · ${h(account.label)}
      <small>${!account.connected ? '已断开' : account.platform === 'xiaohongshu' ? '图文交接 · 本人确认发布'
        : account.platform === 'wechat' ? h(wechatStatus(account)) : account.platform === 'bilibili' ? '已授权专栏投稿'
          : account.provider === 'buffer' ? '已连接，可发布' : '请通过 Buffer 连接'}</small></span>
      ${account.connected ? `<div class="pub-actions">${account.platform === 'wechat' ? `<button type="button" data-check-wechat="${a(account.id)}">验证权限</button>` : ''}
        <button type="button" data-disconnect="${a(account.id)}" data-provider="${a(account.provider)}">断开</button></div>` : ''}</li>`).join('');
    return `<section><h4>发布账号</h4>
      <ul class="pub-social-list">${bound || '<li>还没有绑定发布账号。</li>'}</ul>
      ${overview.buffer_personal_available ? `<details data-social-account ${!linked ? 'open' : ''}><summary>连接 X 或 LinkedIn · Buffer 免费版</summary>
        <p class="pub-muted">${linked ? `已同步 ${linked} 个频道。新增或修复频道后可再次同步。`
          : '使用自己的 Buffer 账号授权。在 Buffer 连接 X 或 LinkedIn，再返回同步。'}</p>
        <div class="pub-actions">
          ${overview.buffer_ready ? `<form data-connect="buffer"><button>${overview.buffer_authorized ? '重新授权 Buffer' : '通过 Buffer 授权'}</button></form>` : ''}
          ${external(bufferChannels, '在 Buffer 连接频道')}
          ${overview.buffer_authorized ? '<button type="button" data-sync-buffer>同步 X / LinkedIn 频道</button>' : ''}
          ${overview.buffer_authorized && !linked ? '<button type="button" data-forget-buffer>断开 Buffer 授权</button>' : ''}
        </div>
        ${!overview.buffer_ready ? `<form data-connect="buffer-key">
          <p class="pub-muted">本站共用 OAuth 暂未配置。可用你自己的 ${external(bufferSettings, 'Buffer Personal Access Key')}，授予读取账号、读取帖子及发布帖子权限。</p>
          ${input('api_key', 'Buffer Personal Access Key', { type: 'password', required: true, max: 512 })}
          <button>验证并保存</button>
        </form>` : ''}
      </details>` : ''}
      <details data-social-account><summary>连接 B 站专栏</summary>
        ${overview.bilibili_ready ? '<form data-connect="bilibili"><button>授权自己的 B 站账号</button></form>'
          : '<p class="pub-muted">等待 Eagleye 配置已获专栏管理权限的 B 站开放平台应用。</p>'}
      </details>
      ${overview.can_connect ? `<details data-social-account><summary>连接微信公众号</summary>
        <form data-connect="wechat">
          <p class="pub-muted">登录 ${external(wechatConsole, '微信公众平台')}，到「设置与开发」中的开发配置，找到公众号的 AppID、AppSecret 和 IP 白名单。</p>
          ${input('label', '公众号备注名（可选）', { max: 80 })}
          ${input('app_id', 'AppID', { required: true, max: 64 })}
          ${input('app_secret', 'AppSecret', { type: 'password', required: true })}
          <p class="pub-muted">如果微信拦截白名单请求，验证结果会提示需要添加的出口 IP。通过后可先存一篇草稿，能否直接发表以该账号的发布权限为准。</p>
          <button>验证并保存</button>
        </form></details>` : '<p class="pub-muted">请管理员先配置凭据加密密钥，以启用公众号和 X 连接。</p>'}
      <details data-social-account><summary>添加小红书发布目标</summary><form data-connect="xiaohongshu">
        ${input('label', '小红书昵称或账号备注', { required: true, max: 80 })}
        <p class="pub-muted">普通账号只需填备注。Eagleye 准备文案和图卡，支持系统分享的手机可直接交给小红书 App，发布后回填笔记链接。电脑端可下载图文包。</p>
        <button>添加发布目标</button>
      </form></details>
    </section>`;
  }

  function renderDraft() {
    if (!current) return '';
    const accounts = overview.accounts.filter(row => row.connected && (!['x','linkedin'].includes(row.platform) || row.provider === 'buffer')
      && (row.platform !== 'bilibili' || overview.bilibili_ready));
    const wx = accounts.some(account => account.platform === 'wechat');
    const x = accounts.some(account => account.platform === 'x');
    const li = accounts.some(account => account.platform === 'linkedin');
    const bili = accounts.filter(account => account.platform === 'bilibili');
    const categories = [...new Map(bili.flatMap(account => account.bilibili_categories || []).map(category => [category.id, category])).values()];
    const { draft, source, generate } = current;
    const styles = voiceConfig?.style_presets || [];
    const presets = styles.map(item => `<option value="${a(item.id)}" ${item.id === current.stylePreset ? 'selected' : ''}>${h(item.label.zh)}</option>`).join('');
    return `<section><h4>${generate ? '生成并发布' : '发布当前稿件'}</h4>${draft ? `<p>${h(draft.wechat.title)}</p>` : ''}
      ${source ? `<div class="pub-browser-fill">
        <h5>用浏览器填稿</h5>
        <p class="pub-muted">用当前浏览器登录的平台账号填入文字和配图，随后在平台编辑器核对并确认发布。</p>
        <div class="pub-actions">${browserPlatforms.map(platform => `<button type="button" data-browser-platform="${platform}">${names[platform]}</button>`).join('')}</div>
        <p><a href="/browser-publishing.html" target="_blank" rel="noopener">安装扩展与使用说明</a></p>
      </div><h5>已连接渠道 · 立即或定时提交</h5>` : ''}
      <form data-publish>
        ${generate ? `<p>1. 素材 · 已选 ${Number(current.sourceCount) || 0} 条，关闭可回去调整</p>
          <label class="pub-field"><span>2. 写作风格</span><select name="style_preset">
            ${current.paperStyle ? '<option value="">沿用我的偏好或论文默认风格</option>' : ''}${presets}
          </select></label>` : ''}
        <fieldset class="pub-social-targets"><legend>${generate ? '3. ' : ''}发布渠道</legend>
          ${accounts.map(row => `<label><input type="checkbox" name="account" data-platform="${a(row.platform)}" value="${a(row.id)}"> ${h(platformName(row))} · ${h(row.label)}${row.platform === 'xiaohongshu' ? '（交给 App 确认）' : ''}</label>`).join('')
            || '<p>请在下方先连接发布账号。</p>'}
        </fieldset>
        ${wx ? `<details data-channel-options="wechat" hidden open><summary>微信公众号设置</summary>
          ${draft ? input('title', '公众号标题（最多 32 字）', { value: clip(draft.wechat.title, 32), max: 32 }) : ''}
          ${draft ? input('summary', '摘要（最多 120 字）', { value: clip(draft.wechat.summary, 120), max: 120 }) : ''}
          ${input('author', '署名（可选）', { max: 16 })}
          <label class="pub-field"><span>公众号操作</span><select name="mode"><option value="draft">存入公众号草稿箱</option><option value="publish">提交图文发布</option></select></label>
          <p class="pub-muted">首次建议存入草稿箱核对排版。提交图文发布需要公众号开通发布接口。</p>
        </details>` : ''}
        ${x && source?.kind === 'personal' ? `<details data-channel-options="x" hidden open><summary>X 单帖</summary>
          <label class="pub-field"><span>确认发到 X 的文字</span><textarea name="text" rows="4" maxlength="600">${h(clip(draft.wechat.summary || draft.wechat.title, 125))}</textarea></label>
        </details>` : ''}
        ${li && draft ? `<label class="pub-field" data-channel-options="linkedin" hidden><span>LinkedIn 正文</span><textarea name="linkedin_text" rows="5" maxlength="3000">${h([draft.wechat.title,draft.wechat.summary,draft.sources?.[0]?.url || draft.papers?.[0]?.url].filter(Boolean).join('\n\n'))}</textarea></label>` : ''}
        ${bili.length ? `<fieldset data-channel-options="bilibili" hidden><legend>B 站专栏</legend>
          ${draft ? input('bilibili_title', '专栏标题', { value: clip(draft.wechat.title, 40), max: 40 }) : ''}
          <label class="pub-field"><span>专栏分类</span><select name="bilibili_category" required><option value="">请选择</option>
            ${categories.map(category => `<option value="${a(category.id)}">${h(category.label)}</option>`).join('')}
          </select></label></fieldset>` : ''}
        <fieldset data-publish-timing disabled><legend>${generate ? '4. ' : ''}发布时间</legend>
          <label class="pub-field"><span>提交方式</span><select name="timing"><option value="now">${generate ? '生成完成后提交' : '立即提交'}</option><option value="later">定时提交</option></select></label>
          <label class="pub-field" data-scheduled-date hidden><span>发布时间（设备当地时间）</span><input type="datetime-local" name="run_at"></label>
        </fieldset>
        <p class="pub-muted" data-handoff-note hidden>小红书图文准备好后，可以在「发布记录」分享给 App，由你确认发布。</p>
        <p class="pub-muted">${generate ? '确认后按你选的风格生成图文。若生成超过定时时间，图文就绪后再提交。' : '提交时会保留这版文案和配图。'}</p>
        <button class="pub-primary" disabled>${generate ? '确认生成与发布' : '确认并加入发布记录'}</button>
      </form></section>`;
  }

  function renderDeliveries() {
    const rows = overview.deliveries.map(row => {
      const id = row.id;
      const receipt = row.receipt || {};
      const isRed = row.platform === 'xiaohongshu';
      const viaBuffer = row.provider === 'buffer';
      const handoff = isRed && ['handoff', 'published'].includes(row.status);
      const label = viaBuffer && row.status === 'submitted' ? 'Buffer 已受理，等待平台发布'
        : row.status === 'failed' && receipt.posts?.length ? '已发布部分串帖' : states[row.status] || row.status;
      return `<li class="pub-social-job">
        <strong>${h(row.title)}</strong><p class="pub-muted">${h(platformName(row))} · ${h(row.account_label)} · ${h(label)}${receipt.confirmedByUser ? '（本人回填）' : ''}</p>
        ${row.status === 'queued' ? `<small>提交时间 ${h(new Date(row.run_at).toLocaleString())}</small>` : ''}
        ${row.error ? `<p class="pub-error">${h(row.error)}</p>` : ''}
        <div class="pub-actions">
          ${external(receipt.url, '查看已发内容')}
          ${handoff ? `${canShareFiles ? action('分享图卡到小红书 App', id, 'share-note') : ''}
            ${action('复制标题', id, 'copy-title')} ${action('复制正文与话题', id, 'copy-caption')}
            <a href="/api/publishing/social/handoff?id=${encodeURIComponent(id)}">下载图卡与文案</a>
            ${external(creator, '打开网页版投稿')} ${action('回填链接', id, 'record')}` : ''}
          ${['queued', 'handoff'].includes(row.status) ? action('取消', id, 'cancel') : ''}
          ${(viaBuffer || ['wechat','bilibili'].includes(row.platform)) && ['failed','cancelled'].includes(row.status) && !receipt.bufferId && !receipt.bilibiliId ? action('重试', id, 'retry') : ''}
          ${['submitted','uncertain'].includes(row.status) && (receipt.publishId || receipt.bufferId) ? action('查询平台状态', id, 'refresh') : ''}
          ${row.status === 'draft' ? `${external(wechatConsole, '打开公众号草稿箱')} ${action('提交发表', id, 'publish-draft')}` : ''}
          ${row.status === 'review' && row.platform === 'bilibili' ? `${external(bilibiliConsole, '到 B 站查看审核')} ${action('确认已公开', id, 'confirm-bilibili')}` : ''}
          ${['wechat','x'].includes(row.platform) && !viaBuffer && (['published','draft'].includes(row.status) || (row.status === 'failed' && receipt.posts?.length)) ? action('撤回', id, 'withdraw') : ''}
        </div>
        <form hidden data-record="${a(id)}"><label class="pub-field"><span>粘贴小红书笔记链接或分享文字</span>
          <textarea name="url" rows="2" maxlength="2048" required></textarea></label><button>保存链接</button></form>
      </li>`;
    }).join('');
    return `<section><div class="pub-section-title"><h4>发布记录</h4><button type="button" data-social-refresh>刷新</button></div>
      <ul class="pub-social-list">${rows || '<li>还没有发布记录。</li>'}</ul></section>`;
  }

  function render() {
    body.innerHTML = current ? renderDraft() + renderAccounts() + renderDeliveries() : renderAccounts() + renderDeliveries();
    const form = body.querySelector('[data-publish]');
    if (form) updatePublishOptions(form);
    if (canShareFiles) {
      const newest = overview.deliveries.find(row => row.status === 'handoff' && row.platform === 'xiaohongshu');
      if (newest && newest.id !== preparedShare?.id) prepareShare(newest.id);
    }
  }

  function updatePublishOptions(form) {
    const platforms = new Set(Array.from(form.querySelectorAll('input[name="account"]:checked'), input => input.dataset.platform));
    for (const section of form.querySelectorAll('[data-channel-options]')) {
      section.hidden = !platforms.has(section.dataset.channelOptions);
      for (const input of section.querySelectorAll('input, select, textarea')) input.disabled = section.hidden;
    }
    const timed = [...platforms].some(platform => platform !== 'xiaohongshu');
    form.querySelector('[data-publish-timing]').disabled = !timed;
    const scheduled = timed && form.elements.timing.value === 'later';
    form.querySelector('[data-scheduled-date]').hidden = !scheduled;
    form.elements.run_at.required = scheduled;
    form.elements.run_at.disabled = !scheduled;
    form.querySelector('[data-handoff-note]').hidden = !platforms.has('xiaohongshu');
    form.querySelector('button').disabled = !platforms.size;
  }

  function prepareShare(id) {
    const item = { id };
    const query = new URLSearchParams({ id, format: 'share' });
    item.pending = request('/handoff?' + query).then(note => {
      const files = note.cards.map(card => new File([Uint8Array.from(atob(card.data), char => char.charCodeAt(0))], card.name, { type: 'image/png' }));
      const media = { files };
      if (!files.length || !navigator.canShare(media)) throw new Error('当前浏览器无法分享这些图卡，可以下载后在小红书 App 选择图片。');
      const full = { ...media, title: note.title, text: note.caption };
      item.payload = navigator.canShare(full) ? full : media;
    }).catch(error => { item.error = error; });
    preparedShare = item;
    return item;
  }

  async function shareNote(id) {
    const item = preparedShare?.id === id ? preparedShare : prepareShare(id);
    if (!item.payload) {
      await item.pending;
      if (item.error) {
        if (preparedShare === item) preparedShare = undefined;
        throw item.error;
      }
      notify('图卡已就绪。再点分享，在系统菜单里选择小红书。');
      return;
    }
    try {
      await navigator.share(item.payload);
      notify('图卡已交给系统分享。请在小红书 App 核对文案并点发布，发完可回填链接。');
    } catch (error) {
      if (error.name !== 'AbortError') throw new Error('系统分享暂不可用，可以下载图卡后在小红书 App 发布。', { cause: error });
      notify('已取消系统分享。');
    }
  }

  function connectionNotice(platform) {
    if (platform === 'buffer' || platform === 'buffer-key') {
      return overview.accounts.some(account => account.connected && account.provider === 'buffer')
        ? 'Buffer 频道已同步，可以选稿发布。'
        : 'Buffer 授权已保存。请在 Buffer 连接 X 或 LinkedIn，再返回同步。';
    }
    if (platform === 'wechat') return '公众号资料已保存。请查看其接口权限，然后试存草稿。';
    if (platform === 'bilibili') return 'B 站专栏账号已连接，可以选择分类并提交稿件。';
    return '小红书发布目标已保存。';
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
        const here = new URLSearchParams(location.search);
        overview = await request('/accounts', { method: 'POST', body: { ...Object.fromEntries(fields), platform: form.dataset.connect,
          from_arxiv: fromArxiv, return_date: here.get('date'), return_draft: here.get('draft') } });
        if (overview.authorization_url) { location.assign(overview.authorization_url); return; }
        render();
        notify(connectionNotice(form.dataset.connect));
      } else if (form.dataset.record) {
        overview = await request('/action', { method: 'POST', body: { id: form.dataset.record, action: 'record', url: fields.get('url') } });
        render();
        notify('笔记链接已记录。');
      } else if (form.hasAttribute('data-publish')) {
        const accounts = fields.getAll('account');
        if (!accounts.length) throw new Error('请勾选发布账号。');
        const options = Object.fromEntries(['title', 'summary', 'author', 'mode', 'text', 'linkedin_text', 'bilibili_title', 'bilibili_category'].filter(name => fields.has(name))
          .map(name => [name, fields.get(name)]));
        const targets = accounts.map(account_id => ({ ...options, account_id }));
        const time = fields.get('run_at');
        if (time && !(Date.parse(time) > Date.now())) throw new Error('请选择未来的发布时间。');
        const release = { targets, ...(time ? { run_at: new Date(time).toISOString() } : {}) };
        if (current.generate) {
          await current.generate(release, fields.get('style_preset') || undefined);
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

  dialog.addEventListener('change', event => {
    if (!['account', 'timing'].includes(event.target.name)) return;
    const form = event.target.closest('[data-publish]');
    if (form) updatePublishOptions(form);
  }, { signal });

  dialog.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.dataset.browserPlatform && current?.source) {
      const { source } = current;
      const platform = button.dataset.browserPlatform;
      void run(async () => {
        const status = await browserExtension('ping', undefined, 1800);
        if (!status?.version) throw new Error('请更新 Eagleye 浏览器填稿扩展后重试。');
        notify('正在准备当前版图文。平台编辑器打开后，可在该标签页查看。');
        const draft = await publishingRequest('/browser-draft', { method: 'POST', signal, body: { source, platform } });
        const result = await browserExtension('fill', draft, 210000);
        if (!result?.filled) throw new Error('请到刚打开的编辑器核对稿件。');
        notify('图文已填入' + names[platform] + '。请在平台核对预览和发布选项，再由你确认发布。');
      });
      return;
    }
    if (button.dataset.operation === 'share-note') {
      void run(() => shareNote(button.dataset.delivery));
      return;
    }
    if (button.dataset.operation === 'record') {
      const form = button.closest('li').querySelector('[data-record]');
      form.hidden = false;
      form.elements.url.focus();
      return;
    }
    if (['copy-title', 'copy-caption'].includes(button.dataset.operation)) {
      void run(async () => {
        const query = new URLSearchParams({ id: button.dataset.delivery, format: 'text' });
        const note = await request('/handoff?' + query);
        const title = button.dataset.operation === 'copy-title';
        try { await navigator.clipboard.writeText(title ? note.title : note.caption); }
        catch { throw new Error('浏览器暂时无法复制，请下载图文包后打开 caption.txt。'); }
        notify(title ? '已复制标题。' : '已复制正文和话题。');
      });
      return;
    }
    if (button.hasAttribute('data-sync-buffer') || button.dataset.checkWechat || button.hasAttribute('data-forget-buffer')) {
      void run(async () => {
        if (button.hasAttribute('data-forget-buffer')) {
          overview = await request('/accounts', { method: 'POST', body: { disconnect_buffer: true } });
          render();
          notify('已断开 Buffer 授权。');
          return;
        }
        const platform = button.dataset.checkWechat ? 'wechat' : 'buffer';
        overview = await request('/accounts/check', { method: 'POST', body: { platform, account_id: button.dataset.checkWechat } });
        render();
        notify(platform === 'wechat' ? '接口查询结果已更新。' : connectionNotice(platform));
      });
      return;
    }
    if (!button.dataset.disconnect && !button.dataset.operation && !button.hasAttribute('data-social-refresh')) return;
    if (button.dataset.operation === 'withdraw' && !window.confirm('撤回会删除平台上的对应内容。确认继续？')) return;
    if (button.dataset.operation === 'publish-draft' && !window.confirm('确认提交已保存在公众号草稿箱中的这一版？')) return;
    if (button.dataset.operation === 'confirm-bilibili' && !window.confirm('请确认已在 B 站看到这篇专栏公开。')) return;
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

  async function open(savedDraft, authorized) {
    if (!dialog.open) dialog.showModal();
    current = savedDraft;
    await run(async () => {
      [overview, voiceConfig] = await Promise.all([request(), current?.generate ? publishingRequest('/voice', { signal }) : null]);
      render();
      notify(authorized ? connectionNotice(authorized) : '');
    });
  }
  const authorized = { 'buffer-connected': 'buffer', 'bilibili-connected': 'bilibili' }[new URLSearchParams(location.search).get('social')];
  if (authorized) {
    const clean = new URL(location.href);
    clean.searchParams.delete('social');
    history.replaceState(history.state, '', clean);
    void open(undefined, authorized);
  }
  return open;
}
