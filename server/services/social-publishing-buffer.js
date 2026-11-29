const { createHash, randomBytes } = require('node:crypto');
const { fail } = require('./social-publishing-platforms');

const SCOPES = ['account:read', 'posts:read', 'posts:write', 'offline_access'];
const ACCOUNT_PREFIX = 'buffer:';
const POST_FIELDS = 'id status externalLink';
const SERVICES = { twitter: 'x', linkedin: 'linkedin' };
const isBuffer = account => ['x', 'linkedin'].includes(account?.platform) && account.external_id.startsWith(ACCOUNT_PREFIX);

function app() {
  const clientId = process.env.EAGLEYE_PUBLISHING_BUFFER_CLIENT_ID?.trim();
  const clientSecret = process.env.EAGLEYE_PUBLISHING_BUFFER_CLIENT_SECRET?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

function authorization(clientId, callback) {
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(48).toString('base64url');
  const params = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: callback, scope: SCOPES.join(' '), state,
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  });
  return { url: 'https://auth.buffer.com/auth?' + params, state, verifier };
}

async function request(url, options, mutation = false) {
  let response, data;
  try {
    response = await fetch(url, { ...options, method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000) });
    data = await response.json();
  } catch {
    throw fail(502, 'Buffer 连接超时或响应无法识别。', { ambiguous: mutation });
  }
  if (!response.ok) {
    const status = response.status;
    const message = status === 401 ? 'Buffer 授权失效，请重新连接。'
      : status === 429 ? 'Buffer 暂时限流，请稍后重试。' : `Buffer 返回 HTTP ${status}。`;
    throw fail(502, message, { ambiguous: mutation && (status >= 500 || status === 408) });
  }
  return data;
}

async function tokens(params) {
  const credentials = app();
  if (!credentials) throw fail(503, '管理员需先配置 Eagleye 的 Buffer 应用。');
  const data = await request('https://auth.buffer.com/token', {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: credentials.clientId, client_secret: credentials.clientSecret, ...params }),
  });
  if (!data?.access_token || !data.refresh_token || !(Number(data.expires_in) > 0)) {
    throw fail(422, 'Buffer 未返回可续期的用户授权，请重新授权。');
  }
  return { accessToken: data.access_token, refreshToken: data.refresh_token, expires: Date.now() + Number(data.expires_in) * 1000 };
}

async function graphql(token, query, variables, mutation = false) {
  const data = await request('https://api.buffer.com', {
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  }, mutation);
  if (!data?.data || data.errors?.length) {
    throw fail(502, 'Buffer 未返回可确认的操作结果，请检查授权和发布记录。', { ambiguous: mutation });
  }
  return data.data;
}

async function eligibleChannels(token) {
  const { account } = await graphql(token, 'query { account { organizations { id name } } }');
  if (!Array.isArray(account?.organizations)) throw fail(502, '无法读取 Buffer 组织。');
  const groups = await Promise.all(account.organizations.map(async organization => {
    const { channels } = await graphql(token, `query Channels($id: OrganizationId!) {
      channels(input: { organizationId: $id }) { id service name isDisconnected isLocked }
    }`, { id: organization.id });
    if (!Array.isArray(channels)) throw fail(502, '无法读取 Buffer 频道。');
    return channels
      .filter(channel => Object.hasOwn(SERVICES, channel.service) && !channel.isDisconnected && !channel.isLocked && /^[\w-]{1,128}$/.test(channel.id || ''))
      .map(channel => ({ id: ACCOUNT_PREFIX + channel.id, platform: SERVICES[channel.service],
        label: String(channel.name || (channel.service === 'linkedin' ? 'LinkedIn' : 'X')).slice(0, 80),
        organization: String(organization.name || '').slice(0, 80) }));
  }));
  return [...new Map(groups.flat().map(channel => [channel.id, channel])).values()];
}

function status(post, kind, receipt) {
  if (post?.status === 'sent') {
    try {
      const url = new URL(post.externalLink);
      const hosts = kind === 'linkedin' ? ['linkedin.com', 'www.linkedin.com', 'lnkd.in'] : ['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com'];
      if (url.protocol === 'https:' && hosts.includes(url.host)
          && !url.username && !url.password) receipt.url = url.href;
    } catch { /* Buffer may confirm delivery before exposing the external link. */ }
    return { state: 'published' };
  }
  if (post?.status === 'error' || post?.status === 'needs_approval' || post?.status === 'draft') {
    return { state: 'rejected', error: 'Buffer 未确认稿件已发。请到 Buffer 核对发布记录。' };
  }
  if (['scheduled', 'sending'].includes(post?.status)) return { state: 'submitted' };
  throw fail(502, 'Buffer 返回了无法识别的发布状态。', { ambiguous: true });
}

async function postStatus(token, kind, receipt) {
  const { post } = await graphql(token, `query Post($id: PostId!) { post(input: { id: $id }) { ${POST_FIELDS} } }`, { id: receipt.bufferId });
  return status(post, kind, receipt);
}

async function send(token, account, content, receipt, imageUrl, checkpoint) {
  if (receipt.bufferId) return postStatus(token, account.platform, receipt);
  const assets = imageUrl ? [{ image: { url: imageUrl } }] : [];
  const twitter = {};
  if (account.platform === 'x') {
    if (content.aiImage) twitter.isAiGenerated = true;
    if (content.posts.length > 1) {
      twitter.thread = content.posts.map((text, index) => ({ text, assets: index === 0 ? assets : [] }));
    }
  }
  const input = {
    channelId: account.external_id.slice(ACCOUNT_PREFIX.length), text: content.posts[0],
    schedulingType: 'automatic', mode: 'shareNow', ...(assets.length ? { assets } : {}),
    ...(Object.keys(twitter).length ? { metadata: { twitter } } : {}),
  };
  const { createPost: result } = await graphql(token, `mutation Publish($input: CreatePostInput!) {
    createPost(input: $input) { __typename ... on PostActionSuccess { post { ${POST_FIELDS} } } ... on MutationError { message } }
  }`, { input }, true);
  if (!result?.post) {
    if (result?.__typename !== 'RestProxyError' && typeof result?.message === 'string') {
      throw fail(422, 'Buffer 拒绝提交。请检查频道连接、稿件长度、配图和队列额度。');
    }
    throw fail(502, 'Buffer 未返回发布记录编号。', { ambiguous: true });
  }
  if (!/^[\w-]{1,128}$/.test(result.post.id || '')) throw fail(502, 'Buffer 未返回有效的发布记录编号。', { ambiguous: true });
  receipt.bufferId = result.post.id;
  receipt.bufferSubmittedAt = Date.now();
  checkpoint();
  return status(result.post, account.platform, receipt);
}

module.exports = { ACCOUNT_PREFIX, app, authorization, tokens, isBuffer, eligibleChannels, postStatus, send };
