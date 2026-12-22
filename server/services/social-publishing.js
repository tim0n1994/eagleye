const { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const { getDB } = require('../db/connection');
const { isPublishingPreview } = require('../config');
const platform = require('./social-publishing-platforms');
const buffer = require('./social-publishing-buffer');
const bilibili = require('./social-publishing-bilibili');
const { loadSnapshot, forPlatform } = require('./social-publishing-content');

const { fail } = platform;
const PLATFORMS = new Set(['wechat', 'x', 'xiaohongshu', 'linkedin', 'bilibili']);
const BUFFER_ACCOUNTS = "platform IN ('x','linkedin') AND external_id LIKE 'buffer:%'";
const updatingCredentials = new Map();
const activeDeliveries = new Set();
const IMAGE_LIFETIME = 7 * 24 * 60 * 60 * 1000;
const BUFFER_ASSET_PATH = '/api/publishing/social/buffer/image';
const WECHAT_BINDING_CONFIGURATION_CODES = new Set([40001, 40002, 40013, 40125, 40164, 41002, 41004, 42001, 48001, 50001]);
let worker;

const now = () => new Date().toISOString();
const after = ms => new Date(Date.now() + ms).toISOString();
const digest = value => createHash('sha256').update(value).digest('hex');

function db() {
  const connection = getDB();
  if (!connection) throw fail(503, '发布记录暂不可用。');
  return connection;
}

function key() {
  const value = process.env.EAGLEYE_PUBLISHING_CREDENTIAL_KEY?.trim() || '';
  const decoded = Buffer.from(value, 'base64');
  if (decoded.length !== 32 || decoded.toString('base64') !== value) throw fail(503, '管理员需先配置发布凭据加密密钥。');
  return decoded;
}

function seal(value, owner, id) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(Buffer.from(owner + ':' + id));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

function unseal(value, owner, id) {
  const buffer = Buffer.from(value, 'base64');
  const secret = key();
  try {
    const decipher = createDecipheriv('aes-256-gcm', secret, buffer.subarray(0, 12));
    decipher.setAAD(Buffer.from(owner + ':' + id));
    decipher.setAuthTag(buffer.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(buffer.subarray(28)), decipher.final()]));
  } catch {
    throw fail(409, '无法读取此账号的授权，请重新绑定。');
  }
}

function publicOrigin() {
  try {
    const origin = new URL(process.env.EAGLEYE_PUBLISHING_PUBLIC_URL || '');
    if ((origin.protocol !== 'https:' && !(origin.protocol === 'http:' && origin.hostname === 'localhost'))
        || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) return '';
    return origin;
  } catch { return null; }
}

function callbackUrl(provider = 'x') {
  const origin = publicOrigin();
  if (!origin || (provider !== 'x' && origin.protocol !== 'https:')) return '';
  return new URL('/api/publishing/social/' + provider + '/return', origin).href;
}

function field(value, max, name, required = true) {
  const text = typeof value === 'string' ? value.trim() : '';
  if ((!text && required) || text.length > max) throw fail(400, '请检查' + name + '。');
  return text;
}

function accountFor(owner, id) {
  return db().prepare('SELECT * FROM publishing_accounts WHERE user_id = ? AND id = ?').get(owner, id);
}

function saveAccount(owner, kind, external, label, credentials) {
  const existing = db().prepare('SELECT id FROM publishing_accounts WHERE user_id = ? AND platform = ? AND external_id = ?')
    .get(owner, kind, external);
  const id = existing?.id || randomUUID();
  const sealed = credentials ? seal(credentials, owner, id) : '';
  db().prepare(`INSERT INTO publishing_accounts (id,user_id,platform,external_id,label,credentials,updated_at)
    VALUES (?,?,?,?,?,?,?) ON CONFLICT(user_id,platform,external_id) DO UPDATE SET
    credentials=excluded.credentials, label=excluded.label, connected=1, updated_at=excluded.updated_at`)
    .run(id, owner, kind, external, label, sealed, now());
}

function beginAuthorization(owner, provider, authorization, payload) {
  const hashed = digest(authorization.state);
  const sealed = seal({ ...payload, provider, verifier: authorization.verifier }, owner, hashed);
  db().prepare('DELETE FROM publishing_oauth_states WHERE user_id = ? OR expires_at < ?').run(owner, Date.now());
  db().prepare('INSERT INTO publishing_oauth_states VALUES (?,?,?,?)').run(hashed, owner, sealed, Date.now() + 10 * 60 * 1000);
  return { authorization_url: authorization.url };
}

async function connect(owner, body) {
  if (body.platform === 'wechat') {
    key();
    const appId = field(body.app_id, 64, '公众号 AppID');
    const appSecret = field(body.app_secret, 256, '公众号 AppSecret');
    const label = field(body.label, 80, '公众号名称', false) || '公众号 ' + appId.slice(-4);
    const credentials = await checkedWechat({ appId, appSecret });
    saveAccount(owner, 'wechat', appId, label, credentials);
    return {};
  }
  if (body.platform === 'xiaohongshu') {
    const label = field(body.label, 80, '小红书账号名称');
    saveAccount(owner, 'xiaohongshu', label, label, null);
    return {};
  }
  if (body.platform === 'buffer-key') {
    key();
    if (!callbackUrl('buffer')) throw fail(503, '管理员需先配置 Eagleye 的 HTTPS 发布网址。');
    const accessToken = field(body.api_key, 512, 'Buffer Personal Access Key');
    await bindBuffer(owner, { accessToken, personal: true });
    return {};
  }
  if (['buffer', 'bilibili'].includes(body.platform)) {
    const provider = body.platform === 'buffer' ? buffer : bilibili;
    const app = provider.app();
    const callback = callbackUrl(body.platform);
    if (!app || !callback) throw fail(503, '管理员需先配置该渠道的开放平台应用及 HTTPS 回调。');
    const returnPage = new URL(body.from_arxiv === true ? '/publishing/arxiv' : '/publishing', callback);
    if (returnPage.pathname.endsWith('/arxiv') && typeof body.return_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.return_date)) {
      returnPage.searchParams.set('date', body.return_date);
    } else if (returnPage.pathname === '/publishing' && typeof body.return_draft === 'string' && /^[a-f0-9-]{36}$/.test(body.return_draft)) {
      returnPage.searchParams.set('draft', body.return_draft);
    }
    const returnPath = returnPage.pathname + returnPage.search;
    return beginAuthorization(owner, body.platform, provider.authorization(app.clientId, callback), { callback, returnPath });
  }
  if (body.platform === 'x') throw fail(422, '请通过 Buffer 免费版连接 X。');
  throw fail(400, '请选择发布平台。');
}

function finishAuthorization(owner, provider, query) {
  const hashed = digest(field(query.state, 128, '授权会话'));
  const row = db().prepare('DELETE FROM publishing_oauth_states WHERE user_id = ? AND state_hash = ? AND expires_at > ? RETURNING payload')
    .get(owner, hashed, Date.now());
  if (!row) throw fail(400, '授权会话不匹配或已过期，请重新发起连接。');
  const payload = unseal(row.payload, owner, hashed);
  if ((payload.provider || 'x') !== provider) throw fail(400, '授权平台与会话不匹配，请重新连接。');
  return { ...payload, code: field(query.code, 4096, '授权码') };
}

async function completeX(owner, query) {
  const { verifier, callback, clientId, clientSecret, code } = finishAuthorization(owner, 'x', query);
  const credentials = await platform.xToken({ clientId, clientSecret }, {
    grant_type: 'authorization_code', code, redirect_uri: callback, code_verifier: verifier,
  });
  const identity = await platform.xIdentity(credentials.accessToken);
  saveAccount(owner, 'x', identity.id, '@' + identity.username, credentials);
}

async function completeBuffer(owner, query) {
  const { verifier, callback, code, returnPath } = finishAuthorization(owner, 'buffer', query);
  const credentials = await buffer.tokens({ grant_type: 'authorization_code', code, redirect_uri: callback, code_verifier: verifier });
  await bindBuffer(owner, credentials);
  return returnPath;
}

async function completeBilibili(owner, query) {
  const { code, returnPath } = finishAuthorization(owner, 'bilibili', query);
  const credentials = await bilibili.tokens('authorization_code', code);
  const { id, label, categories } = await bilibili.profile(credentials.accessToken);
  saveAccount(owner, 'bilibili', id, label, { ...credentials, categories });
  return returnPath;
}

function bufferGrant(owner) {
  return db().prepare('SELECT credentials FROM publishing_buffer_grants WHERE user_id=?').get(owner);
}

function updateBufferChannels(connection, owner, channels) {
  const sending = connection.prepare(`SELECT 1 FROM publishing_deliveries d JOIN publishing_accounts a ON a.id=d.account_id
    WHERE d.user_id=? AND a.platform IN ('x','linkedin') AND a.external_id LIKE 'buffer:%' AND d.status='sending' LIMIT 1`).get(owner);
  if (sending) throw fail(409, 'Buffer 正在提交稿件，请等结果返回后再同步频道。');
  connection.prepare(`UPDATE publishing_accounts SET connected=0,updated_at=? WHERE user_id=? AND ${BUFFER_ACCOUNTS} AND connected=1`)
    .run(now(), owner);
  for (const channel of channels) {
    const label = channel.organization ? channel.label + ' · ' + channel.organization : channel.label;
    saveAccount(owner, channel.platform, channel.id, label, null);
  }
}

async function bindBuffer(owner, credentials) {
  const channels = await buffer.eligibleChannels(credentials.accessToken);
  const connection = db();
  connection.transaction(() => {
    updateBufferChannels(connection, owner, channels);
    connection.prepare(`INSERT INTO publishing_buffer_grants (user_id,credentials) VALUES (?,?)
      ON CONFLICT(user_id) DO UPDATE SET credentials=excluded.credentials`).run(owner, seal(credentials, owner, 'buffer'));
  })();
}

async function syncBuffer(owner) {
  const token = await bufferAccess(owner);
  const expected = bufferGrant(owner)?.credentials;
  if (!expected || unseal(expected, owner, 'buffer').accessToken !== token) throw fail(409, 'Buffer 授权已变更，请重新同步。');
  const channels = await buffer.eligibleChannels(token);
  const connection = db();
  connection.transaction(() => {
    if (bufferGrant(owner)?.credentials !== expected) throw fail(409, 'Buffer 授权已变更，请重新同步。');
    updateBufferChannels(connection, owner, channels);
  })();
}

function forgetBuffer(owner) {
  const connection = db();
  connection.transaction(() => {
    if (connection.prepare(`SELECT 1 FROM publishing_accounts WHERE user_id=? AND ${BUFFER_ACCOUNTS} AND connected=1`).get(owner)) {
      throw fail(409, '请先断开已连接的 Buffer 频道。');
    }
    connection.prepare('DELETE FROM publishing_buffer_grants WHERE user_id=?').run(owner);
  })();
}

async function checkedWechat(input) {
  try {
    const credentials = await platform.wechatToken(input);
    return { ...credentials, capabilities: await platform.wechatCapabilities(credentials.accessToken) };
  } catch (error) {
    if (error.statusCode !== 502) throw error;
    const { platformCode, platformStatus, transportCode } = error;
    console.warn('[Publishing] WeChat credential check failed', { platformCode, platformStatus, transportCode });
    // Keep upstream business errors in the JSON response through the public proxy.
    const status = WECHAT_BINDING_CONFIGURATION_CODES.has(platformCode) ? 422 : 424;
    throw fail(status, error.message, { platformCode, platformStatus });
  }
}

async function checkWechat(owner, id) {
  const account = accountFor(owner, id);
  if (account?.platform !== 'wechat' || !account.connected) throw fail(404, '请先连接这个公众号。');
  const previous = unseal(account.credentials, owner, id);
  const next = await checkedWechat({ appId: previous.appId, appSecret: previous.appSecret });
  const result = db().prepare('UPDATE publishing_accounts SET credentials=?,updated_at=? WHERE user_id=? AND id=? AND connected=1 AND credentials=?')
    .run(seal(next, owner, id), now(), owner, id, account.credentials);
  if (!result.changes) throw fail(409, '公众号连接已变更，请刷新后再验证。');
}

function publicDelivery(row) {
  const { id, account_id, platform: kind, status, title, error, run_at, created_at, updated_at, account_label } = row;
  return { id, account_id, platform: kind, provider: row.provider, status, title, error, run_at, created_at, updated_at, account_label, receipt: JSON.parse(row.receipt) };
}

function overview(owner) {
  const provider = `CASE WHEN ${BUFFER_ACCOUNTS} THEN 'buffer' ELSE platform END`;
  const accounts = db().prepare(`SELECT id,platform,label,connected,updated_at,${provider} provider,
    CASE WHEN platform IN ('wechat','bilibili') AND connected=1 THEN credentials END credentials
    FROM publishing_accounts WHERE user_id=? ORDER BY platform,label`).all(owner).map(({ credentials, ...account }) => {
    if (!credentials) return account;
    try {
      const info = unseal(credentials, owner, account.id);
      return account.platform === 'wechat' ? { ...account, wechat_capabilities: info.capabilities || null }
        : { ...account, bilibili_categories: info.categories || [] };
    } catch { return account; }
  });
  const rows = db().prepare(`SELECT d.id,d.account_id,d.platform,d.status,d.title,d.receipt,d.error,d.run_at,d.created_at,d.updated_at,a.label account_label,
    CASE WHEN a.platform IN ('x','linkedin') AND a.external_id LIKE 'buffer:%' THEN 'buffer' ELSE a.platform END provider FROM publishing_deliveries d
    JOIN publishing_accounts a ON a.id=d.account_id WHERE d.user_id=? ORDER BY d.created_at DESC LIMIT 80`).all(owner);
  let canConnect = false;
  try { key(); canConnect = true; } catch { /* exports and handoff remain usable */ }
  return { accounts, deliveries: rows.map(publicDelivery), can_connect: canConnect,
    buffer_ready: Boolean(canConnect && buffer.app() && callbackUrl('buffer')),
    bilibili_ready: Boolean(canConnect && bilibili.app() && callbackUrl('bilibili')),
    buffer_authorized: Boolean(canConnect && bufferGrant(owner)),
    buffer_personal_available: Boolean(canConnect && callbackUrl('buffer')) };
}

function disconnect(owner, id) {
  const account = accountFor(owner, id);
  if (!account) throw fail(404, '账号不存在。');
  const current = db().prepare('SELECT 1 FROM publishing_deliveries WHERE account_id=? AND status=? LIMIT 1').get(id, 'sending');
  if (current) throw fail(409, '该账号正在提交稿件，请等结果返回后再断开。');
  const connection = db();
  connection.transaction(() => {
    connection.prepare("UPDATE publishing_accounts SET connected=0,credentials='',updated_at=? WHERE user_id=? AND id=?").run(now(), owner, id);
    if (!buffer.isBuffer(account)) return;
    connection.prepare("UPDATE publishing_deliveries SET status='cancelled',updated_at=? WHERE account_id=? AND status='queued'").run(now(), id);
    const remaining = connection.prepare(`SELECT 1 FROM publishing_accounts WHERE user_id=? AND ${BUFFER_ACCOUNTS} AND connected=1`).get(owner);
    if (!remaining) connection.prepare('DELETE FROM publishing_buffer_grants WHERE user_id=?').run(owner);
  })();
}

function publishAt(value) {
  if (!value) return now();
  if (typeof value !== 'string' || !/T.*Z$/.test(value)) throw fail(400, '请选择有效的未来发布时间。');
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || parsed < Date.now() - 60000) {
    throw fail(400, '请选择有效的未来发布时间。');
  }
  return new Date(parsed).toISOString();
}

function releasePlan(owner, input) {
  if (!Array.isArray(input?.targets) || !input.targets.length || input.targets.length > 9) throw fail(400, '请选择一至九个发布账号。');
  const selected = new Set();
  for (const target of input.targets) {
    if (!target || typeof target.account_id !== 'string' || selected.has(target.account_id)) throw fail(400, '发布账号无效或重复。');
    const account = accountFor(owner, target.account_id);
    if (!account?.connected || !PLATFORMS.has(account.platform)) throw fail(422, '请先绑定可用的发布账号。');
    if (['x', 'linkedin'].includes(account.platform) && !buffer.isBuffer(account)) throw fail(422, '请选择已连接的 Buffer 频道。');
    if (buffer.isBuffer(account) && !callbackUrl('buffer')) throw fail(503, 'Buffer 发布暂未配置。');
    if (account.platform !== 'xiaohongshu') key();
    if (account.platform === 'bilibili') {
      if (!bilibili.app()) throw fail(503, 'B 站开放平台应用暂未配置。');
      const selection = Number(target.bilibili_category);
      if (!unseal(account.credentials, owner, account.id).categories?.some(category => category.id === selection)) {
        throw fail(422, '请选择当前 B 站账号可用的专栏分类。');
      }
    }
    selected.add(account.id);
  }
  return { targets: input.targets, run_at: publishAt(input.run_at) };
}

async function releaseGenerated(owner, source, plan) {
  let queued = 0;
  const errors = [];
  for (const target of plan.targets) {
    try {
      await enqueue(owner, { source, run_at: plan.run_at > now() ? plan.run_at : undefined, targets: [{ ...target, require_image: true }] });
      queued++;
    } catch (error) {
      const account = accountFor(owner, target.account_id);
      errors.push((account?.label || '发布账号') + ' · ' + (error.statusCode ? error.message : '提交没有完成。'));
    }
  }
  const status = queued ? `已生成并处理 ${queued} 个发布目标，可到「发布与账号」查看。` : '图文稿已保存，可以在编辑后重新提交。';
  return [status, ...errors].join(' ');
}

async function enqueue(owner, body) {
  const { targets, run_at: scheduled } = releasePlan(owner, body);
  const source = body.source;
  const draft = await loadSnapshot(owner, source);
  const prepared = [];
  for (const target of targets) {
    const account = accountFor(owner, target.account_id);
    const content = await forPlatform(draft, account.platform, target);
    const payload = JSON.stringify(content);
    const uniqueContent = account.platform === 'wechat' ? { ...content, draftOnly: undefined } : content.hash || payload;
    const fingerprint = digest(JSON.stringify([source.kind, source.date || '', source.id, uniqueContent]));
    prepared.push({ account, content, payload, fingerprint });
  }
  const connection = db();
  let reused = 0;
  connection.transaction(() => {
    for (const { account, content, payload, fingerprint } of prepared) {
      if (!accountFor(owner, account.id)?.connected) throw fail(409, '一个发布账号已经断开，请重新选择。');
      const inserted = connection.prepare(`INSERT INTO publishing_deliveries
        (id,user_id,account_id,platform,status,title,source,fingerprint,content,run_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id,account_id,fingerprint) DO NOTHING`)
        .run(randomUUID(), owner, account.id, account.platform, account.platform === 'xiaohongshu' ? 'handoff' : 'queued',
          content.title, JSON.stringify({ kind: source.kind, id: source.id, date: source.date }), fingerprint, payload, scheduled, now(), now());
      if (!inserted.changes) reused++;
    }
  })();
  return { ...overview(owner), reused };
}

function delivery(owner, id) {
  const row = db().prepare('SELECT * FROM publishing_deliveries WHERE user_id=? AND id=?').get(owner, id);
  if (!row) throw fail(404, '发布记录不存在。');
  return row;
}

function setStatus(row, status, receipt, error = '', runAt = row.run_at, expected = 'sending') {
  const changed = db().prepare('UPDATE publishing_deliveries SET status=?,receipt=?,error=?,run_at=?,updated_at=? WHERE id=? AND user_id=? AND status=?')
    .run(status, JSON.stringify(receipt), error, runAt, now(), row.id, row.user_id, expected);
  if (!changed.changes) throw fail(409, '发布状态已经变化，请刷新记录。');
}

function redUrl(value) {
  const shared = field(value, 2048, '小红书分享链接');
  for (const link of shared.match(/https?:\/\/[^\s<>"，。！？；、）】》]+/gi) || []) {
    try {
      const url = new URL(link.replace(/[),.!]+$/, ''));
      if (!url.username && !url.password && !url.port &&
          ((['www.xiaohongshu.com', 'xiaohongshu.com'].includes(url.hostname) && /^\/(explore|discovery\/item)\/[a-f0-9]{24}\/?$/i.test(url.pathname))
            || (url.hostname === 'xhslink.com' && /^\/(?:[ao]\/)?[a-z0-9]+\/?$/i.test(url.pathname)))) {
        url.protocol = 'https:';
        return url.href;
      }
    } catch { /* Try the next URL in the share text. */ }
  }
  throw fail(400, '请粘贴小红书笔记分享链接。');
}

function action(owner, id, body) {
  const row = delivery(owner, id);
  const viaBuffer = buffer.isBuffer(accountFor(owner, row.account_id));
  const receipt = JSON.parse(row.receipt);
  const update = (status, error, runAt) => setStatus(row, status, receipt, error, runAt, row.status);
  if (body.action === 'record' && row.platform === 'xiaohongshu' && ['handoff', 'published'].includes(row.status)) {
    receipt.url = redUrl(body.url);
    receipt.confirmedByUser = true;
    update('published');
  } else if (body.action === 'cancel' && ['queued', 'handoff'].includes(row.status)) {
    update('cancelled');
  } else if (body.action === 'retry' && ['failed', 'cancelled'].includes(row.status)
      && (['wechat','bilibili'].includes(row.platform) || viaBuffer) && !receipt.bufferId && !receipt.bilibiliId) {
    if (!accountFor(owner, row.account_id)?.connected) throw fail(422, '请先重新连接该发布账号。');
    update('queued', '', now());
  } else if (body.action === 'refresh' && ['submitted', 'uncertain'].includes(row.status) && (receipt.publishId || receipt.bufferId)) {
    update('submitted', row.error, now());
  } else if (body.action === 'publish-draft' && row.platform === 'wechat' && row.status === 'draft' && receipt.draftId) {
    if (!accountFor(owner, row.account_id)?.connected) throw fail(422, '请先重新连接该发布账号。');
    const content = JSON.stringify({ ...JSON.parse(row.content), draftOnly: false });
    const changed = db().prepare(`UPDATE publishing_deliveries SET status='queued',content=?,run_at=?,updated_at=?,error=''
      WHERE id=? AND user_id=? AND status='draft'`).run(content, now(), now(), row.id, owner);
    if (!changed.changes) throw fail(409, '发布状态已经变化，请刷新记录。');
  } else if (body.action === 'confirm-bilibili' && row.platform === 'bilibili' && row.status === 'review' && /^\d{1,24}$/.test(receipt.bilibiliId || '')) {
    receipt.url = 'https://www.bilibili.com/read/cv' + receipt.bilibiliId;
    receipt.confirmedByUser = true;
    update('published');
  } else if (body.action === 'withdraw' && ['wechat','x'].includes(row.platform) && !viaBuffer &&
     (row.status === 'published' || row.status === 'draft' || (row.status === 'failed' && receipt.posts?.length))) {
    if (!accountFor(owner, row.account_id)?.connected) throw fail(422, '请先重新连接该发布账号。');
    update('withdraw_queued', '', now());
  } else {
    throw fail(409, '该操作不适用于当前发布状态。');
  }
  return overview(owner);
}

async function handoff(owner, id, format = 'zip') {
  const row = delivery(owner, id);
  if (row.platform !== 'xiaohongshu' || !['handoff', 'published'].includes(row.status)) throw fail(409, '该图文包当前不可用。');
  const content = JSON.parse(row.content);
  if (format === 'zip') return Buffer.from(content.bundle, 'base64');
  if (!['text', 'share'].includes(format)) throw fail(400, '导出格式无效。');
  if (format === 'text' && typeof content.caption === 'string') return { title: row.title, caption: content.caption };
  const zip = await require('jszip').loadAsync(Buffer.from(content.bundle, 'base64'));
  let caption = content.caption;
  if (typeof caption !== 'string') {
    const exported = await zip.file('caption.txt')?.async('string');
    const start = exported?.indexOf('\n\n') ?? -1;
    if (start < 0) throw fail(409, '此图文包没有可复制的正文，请下载后查看。');
    caption = exported.slice(start + 2).split('\n\n来源与延伸阅读\n\n', 1)[0].trim();
  }
  if (format === 'text') return { title: row.title, caption };
  const filenames = Object.keys(zip.files).filter(name => /^0[1-6]\.png$/.test(name)).sort();
  if (!filenames.length) throw fail(409, '此发布记录没有可分享的图卡。');
  const cards = await Promise.all(filenames.map(async name => ({ name, data: await zip.file(name).async('base64') })));
  return { title: row.title, caption, cards };
}

function imageSignature(id, expires) {
  return createHmac('sha256', key()).update('buffer-image:' + id + ':' + expires).digest('hex');
}

function bufferImageUrl(row) {
  const url = new URL(BUFFER_ASSET_PATH, callbackUrl('buffer'));
  const expires = String(Date.now() + IMAGE_LIFETIME);
  url.search = new URLSearchParams({ id: row.id, expires, signature: imageSignature(row.id, expires) });
  return url.href;
}

function bufferImage({ id, expires, signature }) {
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id) || typeof expires !== 'string' || !/^\d{13}$/.test(expires)
      || Number(expires) <= Date.now() || typeof signature !== 'string' || !/^[0-9a-f]{64}$/.test(signature)
      || !timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(imageSignature(id, expires), 'hex'))) return null;
  const row = db().prepare(`SELECT d.content FROM publishing_deliveries d JOIN publishing_accounts a ON a.id=d.account_id
    WHERE d.id=? AND d.platform IN ('x','linkedin') AND a.external_id LIKE 'buffer:%'
    AND d.status IN ('sending','submitted','uncertain','published','rejected')`).get(id);
  const image = row && JSON.parse(row.content).image;
  if (!image || !['image/jpeg', 'image/png', 'image/webp'].includes(image.mime)) return null;
  return { data: Buffer.from(image.data, 'base64'), mime: image.mime };
}

async function bufferAccess(owner) {
  const existing = updatingCredentials.get('buffer:' + owner);
  if (existing) return existing;
  const row = bufferGrant(owner);
  if (!row) throw fail(422, '请重新授权 Buffer。');
  const credentials = unseal(row.credentials, owner, 'buffer');
  if (credentials.personal || credentials.expires > Date.now() + 60000) return credentials.accessToken;
  const refresh = (async () => {
    const next = await buffer.tokens({ grant_type: 'refresh_token', refresh_token: credentials.refreshToken });
    const saved = db().prepare('UPDATE publishing_buffer_grants SET credentials=? WHERE user_id=? AND credentials=?')
      .run(seal(next, owner, 'buffer'), owner, row.credentials);
    if (!saved.changes) throw fail(409, 'Buffer 授权已变更，请刷新发布记录。');
    return next.accessToken;
  })();
  updatingCredentials.set('buffer:' + owner, refresh);
  try { return await refresh; } finally { updatingCredentials.delete('buffer:' + owner); }
}

async function accessToken(row) {
  if (db().prepare('SELECT status FROM users WHERE id=?').get(row.user_id)?.status !== 'active') {
    throw fail(403, 'Eagleye 账号当前不可用，未提交发布。');
  }
  const account = accountFor(row.user_id, row.account_id);
  if (!account?.connected) throw fail(422, '发布账号已断开，请重新连接后重试。');
  if (buffer.isBuffer(account)) return bufferAccess(row.user_id);
  const existing = updatingCredentials.get(account.id);
  if (existing) return existing;
  const credentials = unseal(account.credentials, account.user_id, account.id);
  if (credentials.expires > Date.now() + 60000) return credentials.accessToken;
  const update = (async () => {
    let next;
    if (account.platform === 'x') next = await platform.xToken(credentials, { grant_type: 'refresh_token', refresh_token: credentials.refreshToken });
    else if (account.platform === 'bilibili') next = { ...credentials, ...await bilibili.tokens('refresh_token', credentials.refreshToken) };
    else next = await platform.wechatToken(credentials);
    const saved = db().prepare('UPDATE publishing_accounts SET credentials=?,updated_at=? WHERE id=? AND connected=1 AND credentials=?')
      .run(seal(next, account.user_id, account.id), now(), account.id, account.credentials);
    if (!saved.changes) throw fail(409, '发布授权在操作期间发生变化，请重试。');
    return next.accessToken;
  })();
  updatingCredentials.set(account.id, update);
  try { return await update; } finally { updatingCredentials.delete(account.id); }
}

async function withdraw(row, token, receipt, checkpoint) {
  if (row.platform === 'x') {
    const withdrawn = receipt.withdrawnPosts || (receipt.withdrawnPosts = []);
    for (const id of [...receipt.posts].reverse()) {
      if (withdrawn.includes(id)) continue;
      try {
        const result = await platform.xRequest(token, '/2/tweets/' + encodeURIComponent(id), 'DELETE');
        if (!result.data?.deleted) throw fail(502, 'X 未返回撤回确认。', { ambiguous: true });
      } catch (error) { if (error.platformStatus !== 404) throw error; }
      withdrawn.push(id);
      checkpoint();
    }
  } else if (receipt.articleId) {
    await platform.wechatRequest(token, '/cgi-bin/freepublish/delete', { article_id: receipt.articleId, index: 1 }, true);
  } else {
    await platform.wechatRequest(token, '/cgi-bin/draft/delete', { media_id: receipt.draftId }, true);
  }
  return 'withdrawn';
}

async function processDelivery(row) {
  const receipt = JSON.parse(row.receipt);
  const checking = row.status === 'submitted';
  const withdrawing = row.status === 'withdraw_queued';
  const account = accountFor(row.user_id, row.account_id);
  const viaBuffer = buffer.isBuffer(account);
  const checkpoint = () => setStatus(row, 'sending', receipt);
  try {
    if (row.platform === 'x' && !viaBuffer && !withdrawing) throw fail(422, '请改用 Buffer 免费版发布 X。');
    const token = await accessToken(row);
    const content = JSON.parse(row.content);
    if (viaBuffer) {
      const { state, error } = checking ? await buffer.postStatus(token, row.platform, receipt)
        : await buffer.send(token, account, content, receipt, content.image && !receipt.bufferId ? bufferImageUrl(row) : '', checkpoint);
      const nextCheck = after(45000);
      if (state === 'submitted' && Date.now() - receipt.bufferSubmittedAt > 24 * 60 * 60 * 1000) {
        return setStatus(row, 'uncertain', receipt, 'Buffer 尚未返回发布结果，请在 Buffer 核对后刷新。');
      }
      return setStatus(row, state, receipt, error, state === 'submitted' ? nextCheck : row.run_at);
    }
    if (row.platform === 'bilibili') return setStatus(row, await bilibili.send(token, content, receipt, checkpoint), receipt);
    const status = withdrawing ? await withdraw(row, token, receipt, checkpoint)
      : checking ? await platform.wechatStatus(token, receipt)
        : await platform.sendWechat(token, content, receipt, checkpoint);
    setStatus(row, status, receipt, status === 'rejected' ? '微信未通过处理，请查看公众平台。' : '', status === 'submitted' ? after(45000) : row.run_at);
  } catch (error) {
    const message = error.statusCode ? error.message : '发布处理失败，请查看平台后台。';
    if (checking && viaBuffer && Date.now() - receipt.bufferSubmittedAt > 24 * 60 * 60 * 1000) setStatus(row, 'uncertain', receipt, message);
    else if (checking) setStatus(row, 'submitted', receipt, message, after(5 * 60000));
    else if (withdrawing && !error.ambiguous) setStatus(row, receipt.posts?.length || receipt.articleId ? 'published' : 'draft', receipt, message);
    else if (row.platform === 'wechat' && receipt.draftId && !receipt.publishId && platform.wechatPermissionDenied(error)) {
      setStatus(row, 'draft', receipt, '图文已存公众号草稿箱。当前账号的发布接口受限，可到公众号后台打开这篇草稿并发表。');
    }
    else setStatus(row, error.ambiguous ? 'uncertain' : 'failed', receipt, message);
    console.warn('[Social publishing]', row.id, row.platform, Number(error.statusCode) || 'internal', error.ambiguous ? 'uncertain' : 'failed');
  }
}

function tick() {
  try {
    const connection = db();
    const stale = connection.prepare("SELECT * FROM publishing_deliveries WHERE status='sending' AND updated_at < ? LIMIT 10").all(after(-20 * 60000));
    for (const row of stale) {
      if (!activeDeliveries.has(row.id)) setStatus(row, 'uncertain', JSON.parse(row.receipt), '中断前的发布结果待核对，请先查看平台后台。');
    }
    if (activeDeliveries.size) return;
    const row = connection.prepare(`SELECT * FROM publishing_deliveries d
      WHERE d.status IN ('queued','submitted','withdraw_queued') AND d.run_at <= ? AND NOT EXISTS
      (SELECT 1 FROM publishing_deliveries busy WHERE busy.account_id=d.account_id AND busy.status='sending')
      ORDER BY d.run_at LIMIT 1`).get(now());
    if (!row) return;
    const claimed = connection.prepare(`UPDATE publishing_deliveries SET status='sending',updated_at=? WHERE id=? AND status=? AND run_at=?
      AND NOT EXISTS (SELECT 1 FROM publishing_deliveries busy WHERE busy.account_id=publishing_deliveries.account_id AND busy.status='sending')`)
      .run(now(), row.id, row.status, row.run_at);
    if (!claimed.changes) return;
    activeDeliveries.add(row.id);
    processDelivery(row).catch(() => console.warn('[Social publishing] persisted job interrupted', row.id))
      .finally(() => activeDeliveries.delete(row.id));
  } catch (error) {
    console.warn('[Social publishing] queue unavailable', error.code || '');
  }
}

function start() {
  if (worker || isPublishingPreview()) return;
  worker = setInterval(tick, 5000);
  worker.unref();
}

function stop() {
  clearInterval(worker);
  worker = null;
}

module.exports = { overview, connect, completeX, completeBuffer, completeBilibili, syncBuffer, forgetBuffer, checkWechat, bufferImage,
  disconnect, enqueue, releasePlan, releaseGenerated, action, handoff, start, stop };
