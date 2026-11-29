const { createHash, randomBytes } = require('node:crypto');
const { isIP } = require('node:net');

const X_API = 'https://api.x.com';
const WECHAT_API = 'https://api.weixin.qq.com';
const X_SCOPES = ['tweet.read', 'tweet.write', 'users.read', 'media.write', 'offline.access'];
const WECHAT_PERMISSION_ERRORS = new Set([48001, 50001]);

function wechatPermissionDenied(error) {
  return WECHAT_PERMISSION_ERRORS.has(error?.platformCode);
}

function wechatErrorReason(code, message) {
  if (code === 40164) {
    const ip = /\binvalid ip\s+([\da-f:.]+)/i.exec(String(message || ''))?.[1];
    return ip && isIP(ip) ? `请将微信识别到的 Eagleye 出口 IP ${ip} 加入公众号的 IP 白名单，再验证。`
      : '请将 Eagleye 服务端出口 IP 加入公众号的 IP 白名单，再验证。';
  }
  if (WECHAT_PERMISSION_ERRORS.has(code)) return '请在公众号后台检查对应接口权限。';
  if ([40001, 40002, 40013, 40125, 41002, 41004, 42001].includes(code)) return '请确认 AppID 和 AppSecret 来自同一个公众号，并检查密钥是否已重置。';
  if ([45009, 45011].includes(code)) return '公众号接口额度已达到上限。';
  return '';
}

function fail(statusCode, message, extra) {
  return Object.assign(new Error(message), { statusCode, ...extra });
}

function json(body) {
  return { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

async function request(url, options = {}, { mutation = false, wechat = false } = {}) {
  let response, data;
  try {
    response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(25000) });
  } catch (error) {
    const transportCode = error?.cause?.code || error?.name;
    throw fail(502, wechat ? 'Eagleye 暂时无法连接微信公众平台，请稍后再试。' : '平台连接失败或超时。', {
      ambiguous: mutation,
      ...(wechat && typeof transportCode === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(transportCode) ? { transportCode } : {}),
    });
  }
  try { data = await response.json(); } catch { data = null; }
  if (!response.ok) {
    const status = response.status;
    const reason = status === 401 || status === 403 ? '检查账号授权和接口权限。'
      : status === 402 ? '检查开发者应用可用额度。' : status === 429 ? '平台已限流，请稍后再试。' : '';
    throw fail(502, `平台接口返回 HTTP ${status}。${reason}`, { ambiguous: mutation && (status >= 500 || status === 408), platformStatus: status });
  }
  if (!data || typeof data !== 'object') throw fail(502, '平台响应无法识别。', { ambiguous: mutation });
  if (wechat && data.errcode && Number(data.errcode) !== 0) {
    const code = Number(data.errcode);
    const reason = wechatErrorReason(code, data.errmsg);
    throw fail(502, `微信接口返回 ${Number.isSafeInteger(code) ? code : '错误'}。${reason}`,
      { ambiguous: mutation && code === -1, platformCode: code });
  }
  return data;
}

function newXAuthorization(clientId, callback) {
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(48).toString('base64url');
  const params = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: callback, scope: X_SCOPES.join(' '), state,
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  });
  return { url: 'https://x.com/i/oauth2/authorize?' + params, state, verifier };
}

async function xToken(credentials, params) {
  const body = new URLSearchParams(params);
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (credentials.clientSecret) {
    headers.Authorization = 'Basic ' + Buffer.from(credentials.clientId + ':' + credentials.clientSecret).toString('base64');
  } else {
    body.set('client_id', credentials.clientId);
  }
  const data = await request(X_API + '/2/oauth2/token', { method: 'POST', headers, body });
  if (typeof data.access_token !== 'string' || typeof data.refresh_token !== 'string' || !(Number(data.expires_in) > 0)) {
    throw fail(502, 'X 未返回可续期的用户授权，请重新授权。');
  }
  const scopes = typeof data.scope === 'string' ? new Set(data.scope.split(/\s+/)) : null;
  if (scopes && X_SCOPES.some(scope => !scopes.has(scope))) throw fail(422, 'X 授权缺少发布、媒体或离线访问权限。');
  return { ...credentials, accessToken: data.access_token, refreshToken: data.refresh_token, expires: Date.now() + Number(data.expires_in) * 1000 };
}

function xRequest(token, pathname, method = 'GET', body) {
  const payload = body === undefined ? {} : json(body);
  return request(X_API + pathname, {
    ...payload, method, headers: { ...payload.headers, Authorization: 'Bearer ' + token },
  }, { mutation: method !== 'GET' && pathname.startsWith('/2/tweets') });
}

function xIdentity(token) {
  return xRequest(token, '/2/users/me').then(result => {
    if (!/^\d+$/.test(result.data?.id || '') || !/^[a-z0-9_]{1,15}$/i.test(result.data?.username || '')) {
      throw fail(502, '无法核对 X 账号身份。');
    }
    return result.data;
  });
}

async function wechatToken(credentials) {
  const result = await request(WECHAT_API + '/cgi-bin/stable_token', {
    method: 'POST', ...json({ grant_type: 'client_credential', appid: credentials.appId, secret: credentials.appSecret, force_refresh: false }),
  }, { wechat: true });
  if (typeof result.access_token !== 'string' || !(Number(result.expires_in) > 0)) throw fail(502, '微信公众号未返回访问凭据。');
  return { ...credentials, accessToken: result.access_token, expires: Date.now() + Number(result.expires_in) * 1000 };
}

function wechatRequest(token, pathname, body, mutation = false) {
  const url = new URL(WECHAT_API + pathname);
  url.searchParams.set('access_token', token);
  if (body === undefined) return request(url, { method: 'GET' }, { wechat: true });
  return request(url, { method: 'POST', ...(body instanceof FormData ? { body } : json(body)) }, { wechat: true, mutation });
}

async function wechatCapabilities(token) {
  const [draft, publication] = await Promise.allSettled([
    wechatRequest(token, '/cgi-bin/draft/count'),
    wechatRequest(token, '/cgi-bin/freepublish/batchget', { offset: 0, count: 1, no_content: 1 }),
  ]);
  const result = probe => probe.status === 'fulfilled' && Number.isSafeInteger(probe.value.total_count) ? 'available'
    : probe.status === 'rejected' && wechatPermissionDenied(probe.reason) ? 'restricted' : 'unknown';
  return { draft: result(draft), publication: result(publication), checked_at: new Date().toISOString() };
}

function expectId(value) {
  if (typeof value !== 'string' || !/^[\w-]{1,256}$/.test(value)) throw fail(502, '平台未返回可核对的发布编号。', { ambiguous: true });
  return value;
}

async function sendX(token, content, receipt, checkpoint) {
  const posts = receipt.posts || (receipt.posts = []);
  let media;
  if (content.image && posts.length === 0) {
    const result = await xRequest(token, '/2/media/upload', 'POST', {
      media: content.image.data, media_type: content.image.mime, media_category: 'tweet_image',
    });
    if (typeof result.data?.id !== 'string' || !/^\d+$/.test(result.data.id)) throw fail(502, 'X 未接受配图。');
    media = { media_ids: [result.data.id] };
  }
  for (let index = posts.length; index < content.posts.length; index++) {
    const result = await xRequest(token, '/2/tweets', 'POST', {
      text: content.posts[index],
      ...(index && posts[index - 1] ? { reply: { in_reply_to_tweet_id: posts[index - 1] } } : {}),
      ...(index === 0 && media ? { media, ...(content.aiImage ? { made_with_ai: true } : {}) } : {}),
    });
    posts.push(expectId(result.data?.id));
    receipt.url = 'https://x.com/i/web/status/' + posts[0];
    checkpoint();
  }
  return 'published';
}

function mediaForm(image) {
  const form = new FormData();
  form.append('media', new Blob([Buffer.from(image.data, 'base64')], { type: image.mime }), 'image.' + (image.mime === 'image/png' ? 'png' : 'jpg'));
  return form;
}

function publicArticleUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'mp.weixin.qq.com' && !url.username && !url.password ? url.href : '';
  } catch { return ''; }
}

async function sendWechat(token, content, receipt, checkpoint) {
  if (!receipt.draftId) {
    let html = content.html;
    for (const image of content.images) {
      const result = await wechatRequest(token, '/cgi-bin/media/uploadimg', mediaForm(image));
      let imageUrl;
      try { imageUrl = new URL(result.url); } catch { throw fail(502, '微信未返回正文图片链接。'); }
      if (!['https:', 'http:'].includes(imageUrl.protocol) || !/(^|\.)qpic\.cn$/.test(imageUrl.hostname) || imageUrl.username || imageUrl.password) {
        throw fail(502, '微信正文图片链接无效。');
      }
      html = html.replaceAll(`src="${image.path}"`, `src="${imageUrl.href.replace(/&/g, '&amp;').replace(/"/g, '%22')}"`);
    }
    const thumbnail = await wechatRequest(token, '/cgi-bin/material/add_material?type=image', mediaForm(content.images[0]));
    if (typeof thumbnail.media_id !== 'string' || !thumbnail.media_id) throw fail(502, '微信未接受封面素材。');
    const result = await wechatRequest(token, '/cgi-bin/draft/add', {
      articles: [{ article_type: 'news', title: content.title, author: content.author, digest: content.summary, content: html,
        thumb_media_id: thumbnail.media_id, need_open_comment: 0, only_fans_can_comment: 0 }],
    }, true);
    receipt.draftId = expectId(result.media_id);
    checkpoint();
  }
  if (content.draftOnly) return 'draft';
  if (!receipt.publishId) {
    const result = await wechatRequest(token, '/cgi-bin/freepublish/submit', { media_id: receipt.draftId }, true);
    receipt.publishId = expectId(typeof result.publish_id === 'number' && Number.isSafeInteger(result.publish_id) ? String(result.publish_id) : result.publish_id);
    checkpoint();
  }
  return 'submitted';
}

async function wechatStatus(token, receipt) {
  const data = await wechatRequest(token, '/cgi-bin/freepublish/get', { publish_id: receipt.publishId });
  if (data.publish_status === 1) return 'submitted';
  if (data.publish_status === 0) {
    receipt.articleId = expectId(data.article_id);
    receipt.url = publicArticleUrl(data.article_detail?.item?.[0]?.article_url);
    return 'published';
  }
  if ([5, 6].includes(data.publish_status)) return 'withdrawn';
  if ([2, 3, 4].includes(data.publish_status)) return 'rejected';
  throw fail(502, '公众号未返回可识别的发布状态。');
}

module.exports = { fail, newXAuthorization, xToken, xIdentity, wechatToken, wechatCapabilities, wechatPermissionDenied,
  sendX, sendWechat, wechatStatus, xRequest, wechatRequest };
