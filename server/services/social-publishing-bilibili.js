const { createHash, createHmac, randomBytes, randomUUID } = require('node:crypto');
const { fail } = require('./social-publishing-platforms');

const OAUTH = 'https://api.bilibili.com/x/account-oauth2/v1/';
const API = 'https://member.bilibili.com/arcopen/fn/';

function app() {
  const clientId = process.env.EAGLEYE_PUBLISHING_BILIBILI_CLIENT_ID?.trim();
  const secret = process.env.EAGLEYE_PUBLISHING_BILIBILI_APP_SECRET?.trim();
  return clientId && secret ? { clientId, secret } : null;
}

function config() {
  const client = app();
  if (!client) throw fail(503, '管理员需要配置有专栏投稿权限的 B 站开放平台应用。');
  return client;
}

function authorization(clientId, callback) {
  const state = randomBytes(32).toString('base64url');
  const params = new URLSearchParams({ client_id: clientId, gourl: callback, state });
  return { state, url: 'https://account.bilibili.com/pc/account-pc/auth/oauth?' + params };
}

async function request(url, options, mutation = false) {
  let response;
  let data;
  try {
    response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(30000) });
    data = await response.json();
  } catch {
    throw fail(502, 'B 站接口连接超时或返回了无效响应。', { ambiguous: mutation });
  }
  if (!response.ok) {
    throw fail(502, `B 站接口返回 HTTP ${response.status}。`, { ambiguous: mutation && (response.status >= 500 || response.status === 408) });
  }
  if (!data || !Number.isSafeInteger(data.code)) throw fail(502, 'B 站未返回可确认的结果。', { ambiguous: mutation });
  if (data.code !== 0) {
    throw fail(422, `B 站拒绝请求（${data.code}）。请检查应用权限、UP 主授权或稿件要求。`,
      { ambiguous: mutation && data.code < 0 });
  }
  return data.data;
}

async function tokens(grant, value) {
  const { clientId, secret } = config();
  const refresh = grant === 'refresh_token';
  const url = new URL(refresh ? 'refresh_token' : 'token', OAUTH);
  url.search = new URLSearchParams({ client_id: clientId, client_secret: secret, grant_type: grant,
    [refresh ? 'refresh_token' : 'code']: value });
  const data = await request(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  const expires = Number(data?.expires_in) * 1000;
  if (typeof data?.access_token !== 'string' || typeof data.refresh_token !== 'string' || !(expires > Date.now())) {
    throw fail(422, 'B 站未返回有效的用户授权，请重新连接。');
  }
  if ((!refresh || Array.isArray(data.scopes)) &&
      (!data.scopes?.includes('ATC_BASE') || !data.scopes?.includes('USER_INFO'))) {
    throw fail(422, 'B 站授权需要开通用户公开资料与专栏稿件管理权限。');
  }
  return { accessToken: data.access_token, refreshToken: data.refresh_token, expires };
}

function openRequest(token, endpoint, body, mutation = false) {
  const { clientId, secret } = config();
  const headers = {
    'x-bili-accesskeyid': clientId,
    // The article multipart endpoints' documented examples sign an empty string for file bodies and article forms.
    'x-bili-content-md5': createHash('md5').update('').digest('hex'),
    'x-bili-signature-method': 'HMAC-SHA256',
    'x-bili-signature-nonce': randomUUID(),
    'x-bili-signature-version': '2.0',
    'x-bili-timestamp': String(Math.floor(Date.now() / 1000)),
  };
  const canonical = Object.keys(headers).sort().map(key => key + ':' + headers[key]).join('\n');
  const Authorization = createHmac('sha256', secret).update(canonical).digest('hex');
  return request(API + endpoint, { method: body ? 'POST' : 'GET', body, headers: { ...headers, Authorization, 'access-token': token } }, mutation);
}

async function profile(token) {
  const [identity, taxonomy] = await Promise.all([
    openRequest(token, 'user/account/info'),
    openRequest(token, 'article/categories'),
  ]);
  const id = identity?.openid || identity?.open_id;
  if (typeof id !== 'string' || !/^[\w-]{1,160}$/.test(id)) throw fail(502, 'B 站未返回可识别的授权账号。');
  const categories = (Array.isArray(taxonomy) ? taxonomy : []).flatMap(group => {
    return (Array.isArray(group.children) ? group.children : []).filter(item => Number.isSafeInteger(item.id) && item.id > 0 && typeof item.name === 'string')
      .map(item => ({ id: item.id, label: [group.name, item.name].filter(Boolean).join(' · ').slice(0, 100) }));
  });
  if (!categories.length) throw fail(422, 'B 站未返回可用的专栏分类，请检查应用的专栏权限。');
  return { id, label: String(identity.name || 'B 站专栏').slice(0, 80), categories };
}

async function upload(token, image) {
  const form = new FormData();
  form.append('file', new Blob([Buffer.from(image.data, 'base64')], { type: image.mime }), 'cover.jpg');
  const data = await openRequest(token, 'article/upload/image', form);
  const value = data?.url || data?.image_url || data?.img_url;
  try {
    const url = new URL(value, 'https://member.bilibili.com');
    if (/\.(hdslb|biliimg)\.com$/.test(url.hostname) && !url.username && !url.password && !url.port && ['https:', 'http:'].includes(url.protocol)) {
      url.protocol = 'https:';
      return url.href;
    }
  } catch { /* Upload response did not contain a CDN URL. */ }
  throw fail(502, 'B 站未返回可用的配图链接。');
}

async function send(token, content, receipt, checkpoint) {
  if (receipt.bilibiliId) return 'review';
  if (content.image && !receipt.bilibiliImage) {
    receipt.bilibiliImage = await upload(token, content.image);
    checkpoint();
  }
  const image = receipt.bilibiliImage;
  const html = image ? '<figure class="img-box" contenteditable="false"><img src="' + image.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
    + '"><figcaption class="caption" contenteditable=""></figcaption></figure>' + content.html : content.html;
  const form = new FormData();
  for (const [key, value] of Object.entries({ title: content.title, category: content.category, template_id: image ? 4 : 5,
    summary: content.summary, content: html, ...(image ? { image_urls: image } : {}) })) form.append(key, String(value));
  const result = await openRequest(token, 'article/add', form, true);
  const id = typeof result?.id === 'string' || Number.isSafeInteger(result?.id) ? String(result.id) : '';
  if (!/^\d{1,24}$/.test(id)) throw fail(502, 'B 站未返回专栏稿件编号，请在后台核对投稿结果。', { ambiguous: true });
  receipt.bilibiliId = id;
  checkpoint();
  return 'review';
}

module.exports = { app, authorization, tokens, profile, send };
