/**
 * Eagleye — Personal publishing routes.
 *
 * The /api gate authenticates; every persisted read/write is scoped by
 * req.user.id. All handlers are explicit async because server.js awaits only
 * AsyncFunction handlers.
 */

const { sendJSON, sendError } = require('./_shared');
const { isPublishingPreview } = require('../config');
const publishing = require('../services/publishing');
const publishingMedia = require('../services/publishing-media');
const { listStyles } = require('../services/publishing-styles');
const { randomBytes } = require('node:crypto');

function methodNotAllowed(res, allowed) {
  res.setHeader('Allow', allowed.join(', '));
  sendError(res, 405, 'Method not allowed');
}

function httpError(status, message) {
  return Object.assign(new Error(message), { statusCode: status });
}

async function readJSON(req, maxLen, maxBytes) {
  try {
    // Decode after joining chunks so Chinese characters split across network
    // frames are not replaced with U+FFFD in a saved personal note.
    const chunks = [];
    let bytes = 0;
    const byteLimit = Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : maxLen * 4;
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > byteLimit) throw new Error('请求体超过大小限制。');
      chunks.push(buffer);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (text.length > maxLen) throw new Error('请求体超过长度限制。');
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      throw new Error('请求数据不是有效的 JSON。');
    }
  } catch (error) {
    throw Object.assign(new Error(error && error.message ? error.message : 'Invalid JSON body'), { statusCode: 400 });
  }
}

function route(methods, handler) {
  return async function routeHandler(req, res, parsed, params) {
    res.setHeader('Cache-Control', 'no-store, private');
    if (!req.user?.id) return sendError(res, 401, 'Authentication required');
    if (!methods.includes(req.method)) return methodNotAllowed(res, methods);
    try {
      return await handler(req, res, parsed, params);
    } catch (error) {
      const status = Number.isInteger(error && error.statusCode) ? error.statusCode : 500;
      const message = status === 500 ? 'Publishing request failed' : ((error && error.message) || 'Publishing request failed');
      if (status === 500) console.error('Publishing request failed:', error);
      return sendError(res, status, message);
    }
  };
}

function queryIds(parsed) {
  const raw = String((parsed && parsed.query && parsed.query.ids) || '').trim();
  if (!raw) return [];
  return raw.split(',').map(id => id.trim()).filter(Boolean);
}

function imageGenerationHelper() {
  return require('../services/publishing-image-generation');
}

function registerSocialRoutes(routes) {
  const social = require('../services/social-publishing');
  const socialRoute = (methods, handler) => route(methods, async (req, res, parsed) => {
    if (isPublishingPreview()) return sendError(res, 409, '请在正式站点连接发布账号。');
    if (req.method === 'POST' && req.authViaApiKey) return sendError(res, 403, '请登录 Eagleye 网页后管理发布账号或提交稿件。');
    if (req.method === 'POST' && !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
      return sendError(res, 415, '请求须使用 JSON。');
    }
    return handler(req, res, parsed);
  });
  const payload = async (req, limit) => {
    const data = await readJSON(req, limit);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw httpError(400, '请求必须是一个 JSON 对象。');
    return data;
  };
  routes['/api/publishing/social'] = socialRoute(['GET'], async (req, res) => sendJSON(res, 200, social.overview(req.user.id)));
  routes['/api/publishing/browser-draft'] = socialRoute(['POST'], async (req, res) => {
    const result = await require('../services/browser-publishing').materials(req.user.id, await payload(req, 7000));
    const json = JSON.stringify(result);
    if (Buffer.byteLength(json) > 24 * 1024 * 1024) throw httpError(413, '配图包超过 24 MB，可换小图后重试。');
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
    res.end(json);
  });
  routes['/api/publishing/social/accounts'] = socialRoute(['POST'], async (req, res) => {
    const body = await payload(req, 5000);
    if (body.disconnect_buffer === true) {
      social.forgetBuffer(req.user.id);
      return sendJSON(res, 200, social.overview(req.user.id));
    }
    if (body.disconnect_id) {
      social.disconnect(req.user.id, body.disconnect_id);
      return sendJSON(res, 200, social.overview(req.user.id));
    }
    return sendJSON(res, 200, { ...await social.connect(req.user.id, body), ...social.overview(req.user.id) });
  });
  routes['/api/publishing/social/accounts/check'] = socialRoute(['POST'], async (req, res) => {
    const body = await payload(req, 5000);
    if (body.platform === 'buffer') await social.syncBuffer(req.user.id);
    else if (body.platform === 'wechat' && typeof body.account_id === 'string') await social.checkWechat(req.user.id, body.account_id);
    else return sendError(res, 400, '请选择要验证的发布账号。');
    return sendJSON(res, 200, social.overview(req.user.id));
  });
  // A top-level OAuth return has no SameSite=Strict session cookie. The
  // same-origin POST below carries that cookie and checks the original owner.
  const authorizationReturn = (provider, label) => async (req, res) => {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
    const nonce = randomBytes(18).toString('base64');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'` });
    res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>连接 ${label} · Eagleye</title>
      <p id="status" role="status">正在保存 ${label} 授权…</p><a href="${provider === 'buffer' ? '/publishing/arxiv' : '/publishing'}">返回创作工作台</a>
      <script nonce="${nonce}">(async () => {
        const params = new URLSearchParams(location.search);
        history.replaceState(null, '', location.pathname);
        if (params.has('error')) throw new Error('授权未完成，请返回后重新连接。');
        const response = await fetch('/api/publishing/social/${provider}/callback', { method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ state: params.get('state'), code: params.get('code') }) });
        const result = await response.json();
        if (response.ok) {
          const destination = new URL(result.return_path || '/publishing', location.origin);
          const page = destination.origin === location.origin && ['/publishing', '/publishing/arxiv'].includes(destination.pathname)
            ? destination : new URL('/publishing', location.origin);
          page.searchParams.set('social', '${provider === 'x' ? 'connected' : provider + '-connected'}');
          return location.replace(page.pathname + page.search);
        }
        throw new Error(response.status === 401 ? '请登录原来的 Eagleye 账号，再发起授权。' : result.error || '${label} 授权失败。');
      })().catch(error => { document.getElementById('status').textContent = error.message; });</script></html>`);
  };
  routes['/api/publishing/social/x/return'] = authorizationReturn('x', 'X');
  routes['/api/publishing/social/buffer/return'] = authorizationReturn('buffer', 'Buffer');
  routes['/api/publishing/social/bilibili/return'] = authorizationReturn('bilibili', 'B 站');
  routes['/api/publishing/social/x/callback'] = socialRoute(['POST'], async (req, res) => {
    await social.completeX(req.user.id, await payload(req, 5000));
    sendJSON(res, 200, { connected: true });
  });
  routes['/api/publishing/social/buffer/callback'] = socialRoute(['POST'], async (req, res) => {
    const returnPath = await social.completeBuffer(req.user.id, await payload(req, 8000));
    sendJSON(res, 200, { connected: true, return_path: returnPath });
  });
  routes['/api/publishing/social/bilibili/callback'] = socialRoute(['POST'], async (req, res) => {
    const returnPath = await social.completeBilibili(req.user.id, await payload(req, 8000));
    sendJSON(res, 200, { connected: true, return_path: returnPath });
  });
  routes['/api/publishing/social/buffer/image'] = async (req, res, { query }) => {
    if (!['GET', 'HEAD'].includes(req.method)) return methodNotAllowed(res, ['GET', 'HEAD']);
    res.setHeader('Cache-Control', 'no-store, private');
    let asset;
    if (!isPublishingPreview()) {
      try { asset = social.bufferImage(query); }
      catch { return sendError(res, 503, '图片暂不可用。'); }
    }
    if (!asset) return sendError(res, 404, '图片不可用。');
    res.writeHead(200, {
      'Content-Type': asset.mime, 'Content-Length': asset.data.length, 'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; sandbox",
    });
    res.end(req.method === 'HEAD' ? undefined : asset.data);
  };
  routes['/api/publishing/social/deliveries'] = socialRoute(['POST'], async (req, res) =>
    sendJSON(res, 202, await social.enqueue(req.user.id, await payload(req, 24000))));
  routes['/api/publishing/social/action'] = socialRoute(['POST'], async (req, res) => {
    const body = await payload(req, 5000);
    return sendJSON(res, 200, social.action(req.user.id, body.id, body));
  });
  routes['/api/publishing/social/handoff'] = socialRoute(['GET'], async (req, res, { query }) => {
    const file = await social.handoff(req.user.id, query.id, query.format);
    if (['text', 'share'].includes(query.format)) return sendJSON(res, 200, file);
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="Eagleye-Xiaohongshu.zip"', 'X-Content-Type-Options': 'nosniff' });
    res.end(file);
  });
}

function startIllustratedDraft(req, res, draft, release) {
  // Completion and recoverable errors are recorded on the draft for polling.
  const owner = req.user.id;
  publishing.generateDraft(owner, draft.id, { illustrated: true }).then(async ready => {
    if (!release || ready.status !== 'ready' || ready.generation_stage === 'image_failed') return;
    const source = { kind: 'personal', id: ready.id, revision: ready.updated_at };
    const message = await require('../services/social-publishing').releaseGenerated(owner, source, release);
    publishing.recordReleaseMessage(owner, ready.id, message);
  }).catch(() => {});
  return sendJSON(res, 202, { draft });
}

function requestedRelease(req, input) {
  if (input === undefined) return null;
  if (req.authViaApiKey || isPublishingPreview()) {
    throw httpError(403, '请登录正式站点，选择要发布的账号。');
  }
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
    throw httpError(415, '请求须使用 JSON。');
  }
  return require('../services/social-publishing').releasePlan(req.user.id, input);
}

function registerArxivEditorialRoutes(routes) {
  const editorial = require('../services/arxiv-editorial-workspace');
  const arxivRoute = (methods, handler) => route(methods, async (req, res, parsed) => {
    const { date, draft, slot, mode, format, index, revision } = parsed.query;
    return handler(req, res, { date, draft, slot, mode, format, index, revision });
  });
  routes['/api/publishing/arxiv'] = arxivRoute(['GET'], async (req, res, { date }) =>
    sendJSON(res, 200, await editorial.readEdition(req.user.id, date)));
  routes['/api/publishing/arxiv/workspace'] = arxivRoute(['PUT'], async (req, res, { date }) =>
    sendJSON(res, 200, await editorial.saveWorkspace(req.user.id, editorial.dateValue(date), await readJSON(req, 50000))));
  routes['/api/publishing/arxiv/draft'] = arxivRoute(['PUT'], async (req, res, { date, draft }) =>
    sendJSON(res, 200, await editorial.saveDraft(req.user.id, editorial.dateValue(date), draft, await readJSON(req, 40000))));
  routes['/api/publishing/arxiv/generate'] = arxivRoute(['POST'], async (req, res, { date }) => {
    const body = await readJSON(req, 24000);
    const release = requestedRelease(req, body?.release);
    const editionDate = editorial.dateValue(date);
    const finish = release ? id => require('../services/social-publishing')
      .releaseGenerated(req.user.id, { kind: 'arxiv', id, date: editionDate, revision: '0' }, release) : null;
    return sendJSON(res, 202, await editorial.generate(req.user.id, editionDate, finish, body?.style_preset));
  });
  routes['/api/publishing/arxiv/image'] = arxivRoute(['GET', 'POST'], async (req, res, { date, draft, slot, mode, revision }) => {
    const editionDate = editorial.dateValue(date);
    if (req.method === 'POST') {
      const data = await readJSON(req, 12 * 1024 * 1024, 12 * 1024 * 1024);
      return sendJSON(res, 200, await editorial.upload(req.user.id, editionDate, draft, slot, data));
    }
    const asset = await editorial.image(req.user.id, editionDate, draft, slot, mode, revision);
    res.writeHead(200, { 'Content-Type': asset.ext === 'png' ? 'image/png' : 'image/jpeg', 'X-Content-Type-Options': 'nosniff' });
    res.end(asset.body);
  });
  routes['/api/publishing/arxiv/render'] = arxivRoute(['GET'], async (req, res, { date, draft, format, index, revision }) => {
    if (!['zip', 'wechat', 'card'].includes(format)) return sendError(res, 400, '导出格式无效。');
    const result = await editorial.render(req.user.id, editorial.dateValue(date), draft, format, index, revision);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'");
    if (result.filename) res.setHeader('Content-Disposition', 'attachment; filename="' + result.filename + '"');
    res.writeHead(200, { 'Content-Type': result.type });
    res.end(result.body);
  });
}

function registerPublishingRoutes(routes) {
  registerArxivEditorialRoutes(routes);
  registerSocialRoutes(routes);
  routes['/api/publishing/workspace'] = route(['GET', 'PUT'], async (req, res) => {
    if (req.method === 'GET') return sendJSON(res, 200, publishing.workspaceResponse(req.user.id));
    const body = await readJSON(req, 65536);
    const workspace = publishing.saveWorkspace(req.user.id, body);
    const response = publishing.workspaceResponse(req.user.id);
    return sendJSON(res, 200, Object.assign({ status: 'ok', workspace }, response, { workspace }));
  });

  routes['/api/publishing/notes'] = route(['GET'], async (req, res, parsed) => {
    return sendJSON(res, 200, { notes: publishing.listNotes(req.user.id, queryIds(parsed)) });
  });

  routes['/api/publishing/notes/:id'] = route(['PUT'], async (req, res, _parsed, params) => {
    const body = await readJSON(req, 20000);
    return sendJSON(res, 200, { note: publishing.saveNote(req.user.id, params.id, body) });
  });

  routes['/api/publishing/voice'] = route(['GET', 'PUT'], async (req, res) => {
    if (req.method === 'GET') return sendJSON(res, 200, { voice: publishing.getVoiceState(req.user.id), style_presets: listStyles(req.user.id) });
    const body = await readJSON(req, 40000);
    return sendJSON(res, 200, { voice: publishing.saveVoice(req.user.id, body) });
  });

  routes['/api/publishing/drafts'] = route(['GET', 'POST'], async (req, res) => {
    if (req.method === 'GET') return sendJSON(res, 200, { drafts: publishing.listDrafts(req.user.id) });
    const body = await readJSON(req, 65536);
    const release = requestedRelease(req, body?.release);
    const created = publishing.createDraft(req.user.id, body);
    if (body.illustrated === true || release) return startIllustratedDraft(req, res, created, release);
    // Old clients still wait for a single HTTP response.
    const draft = await publishing.generateDraft(req.user.id, created.id, { timeoutMs: 88000 });
    return sendJSON(res, 201, { draft });
  });

  routes['/api/publishing/drafts/rewrite-angle'] = route(['POST'], async (req, res) => {
    const body = await readJSON(req, 1024);
    return startIllustratedDraft(req, res, publishing.createAngleRewrite(req.user.id, body));
  });

  routes['/api/publishing/drafts/:id/retry'] = route(['POST'], async (req, res, _parsed, params) => {
    return startIllustratedDraft(req, res, publishing.retryDraft(req.user.id, params.id));
  });

  routes['/api/publishing/drafts/:id'] = route(['GET', 'PUT'], async (req, res, _parsed, params) => {
    if (req.method === 'GET') return sendJSON(res, 200, { draft: publishing.getDraft(req.user.id, params.id, { recover: true }) });
    const body = await readJSON(req, 131072);
    return sendJSON(res, 200, { draft: publishing.updateDraft(req.user.id, params.id, body) });
  });

  routes['/api/publishing/drafts/:id/export'] = route(['GET'], async (req, res, parsed, params) => {
    const format = String(parsed.query?.format || '');
    const result = await publishing.exportDraft(req.user.id, params.id, format, parsed.query?.revision);
    res.writeHead(200, {
      'Content-Type': result.contentType || 'application/octet-stream',
      'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(result.filename || 'draft').replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase()),
      'Cache-Control': 'no-store, private',
      'Pragma': 'no-cache',
    });
    return res.end(result.body);
  });

  routes['/api/publishing/drafts/:id/cards/:index.png'] = route(['GET'], async (req, res, parsed, params) => {
    const parsedIndex = Number(params.index);
    const index = Number.isSafeInteger(parsedIndex) ? parsedIndex : -1;
    const png = await publishing.renderCard(req.user.id, params.id, index, parsed.query?.revision);
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Content-Length': png.length,
      'Cache-Control': 'no-store, private',
      'Pragma': 'no-cache',
    });
    return res.end(png);
  });
  routes['/api/publishing/image-config'] = route(['GET'], async (_req, res) => {
    return sendJSON(res, 200, imageGenerationHelper().configuration());
  });

  routes['/api/publishing/drafts/:id/images'] = route(['POST'], async (req, res, _parsed, params) => {
    const body = await readJSON(req, 12 * 1024 * 1024, 12 * 1024 * 1024);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, '图片请求格式无效。');
    const hasData = Object.hasOwn(body, 'data_base64');
    const hasUrl = Object.hasOwn(body, 'url');
    if (hasData === hasUrl) throw httpError(400, '请提供图片数据或来源图片地址。');
    const image = hasData
      ? await publishingMedia.addImageFromBase64(req.user.id, params.id, body)
      : await publishingMedia.importSourceImage(req.user.id, params.id, body);
    return sendJSON(res, 201, { image });
  });

  routes['/api/publishing/drafts/:id/images/:imageId'] = route(['GET'], async (req, res, _parsed, params) => {
    const image = publishingMedia.getImage(req.user.id, params.id, params.imageId);
    const body = Buffer.from(image.data || '');
    res.writeHead(200, {
      'Content-Type': image.mime_type || 'image/jpeg',
      'Content-Length': body.length,
      'Cache-Control': 'no-store, private',
      'X-Content-Type-Options': 'nosniff',
      'Pragma': 'no-cache',
    });
    return res.end(body);
  });

  routes['/api/publishing/drafts/:id/generate-image'] = route(['POST'], async (req, res, _parsed, params) => {
    const body = await readJSON(req, 20000);
    if (!body || typeof body.prompt !== 'string') throw httpError(400, '请提供配图想法。');
    const image = await imageGenerationHelper().generateImage(req.user.id, params.id, body.prompt);
    return sendJSON(res, 201, { image });
  });

  routes['/api/publishing/drafts/:id/image-candidates'] = route(['POST'], async (req, res, _parsed, params) => {
    return sendJSON(res, 200, await publishingMedia.listImageCandidates(req.user.id, params.id));
  });
}

module.exports = registerPublishingRoutes;
