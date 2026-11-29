/* global chrome */
const eagleye = 'https://eagleye.udify.fun';
const destinations = {
  x: 'https://x.com/compose/post',
  linkedin: 'https://www.linkedin.com/feed/',
  xiaohongshu: 'https://creator.xiaohongshu.com/publish/publish?source=official',
  wechat: 'https://mp.weixin.qq.com/',
};
const active = new Set();
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function validDraft(draft) {
  if (!draft || !Object.hasOwn(destinations, draft.platform) || !Array.isArray(draft.images) ||
      draft.images.length < 1 || draft.images.length > 16) return false;
  if (draft.images.some(image => !image || !/^[\w.-]{1,80}$/.test(image.name) ||
      !['image/png','image/jpeg','image/webp'].includes(image.mime) || typeof image.data !== 'string')) return false;
  if (draft.images.reduce((size, image) => size + image.data.length, 0) > 24 * 1024 * 1024) return false;
  if (['x', 'linkedin'].includes(draft.platform)) {
    return Array.isArray(draft.posts) && draft.posts.length > 0 && draft.posts.length <= 16 &&
      draft.posts.every(text => typeof text === 'string' && text.length > 0 && text.length <= 7000);
  }
  return typeof draft.title === 'string' && draft.title.length > 0 && draft.title.length <= 300 &&
    (draft.platform === 'wechat' ? typeof draft.html === 'string' && draft.html.length <= 500000 :
      typeof draft.text === 'string' && draft.text.length <= 10000);
}

function wechatEditor(tab) {
  try {
    const url = new URL(tab.url || tab.pendingUrl);
    return url.origin === new URL(destinations.wechat).origin &&
      (url.pathname.startsWith('/cgi-bin/appmsg') || url.pathname.startsWith('/cgi-bin/operate_appmsg')) &&
      /(?:^|[?&])(?:action=edit|t=media\/appmsg_edit|appmsgid=0)(?:&|$)/.test(decodeURIComponent(url.search));
  } catch { return false; }
}

async function loaded(tabId, origin) {
  for (let attempt = 0; attempt < 42; attempt++) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === 'complete' && tab.url) {
      if (new URL(tab.url).origin !== origin) throw new Error('请在平台标签页完成登录后，返回 Eagleye 重试。');
      return;
    }
    await wait(350);
  }
  throw new Error('发布页还在加载。页面打开后，可返回 Eagleye 重试。');
}

async function editor(tabId, tabOrigin, message) {
  await loaded(tabId, tabOrigin);
  await chrome.scripting.executeScript({ target: { tabId }, files: ['editors.js'] });
  return chrome.tabs.sendMessage(tabId, message, { frameId: 0 });
}

async function openWechat() {
  const existing = await chrome.tabs.query({ url: 'https://mp.weixin.qq.com/*' });
  const tab = existing.find(item => item.active && wechatEditor(item)) || existing.find(wechatEditor);
  if (tab) return chrome.tabs.update(tab.id, { active: true });
  const dashboard = await chrome.tabs.create({ url: destinations.wechat });
  const origin = new URL(destinations.wechat).origin;
  if ((await editor(dashboard.id, origin, { action: 'open-wechat' }))?.opening) {
    for (let attempt = 0; attempt < 36; attempt++) {
      const candidates = await chrome.tabs.query({ windowId: dashboard.windowId, url: 'https://mp.weixin.qq.com/*' });
      const article = candidates.find(item => (item.id === dashboard.id || item.openerTabId === dashboard.id ||
        !existing.some(before => before.id === item.id)) && wechatEditor(item));
      if (article) return chrome.tabs.update(article.id, { active: true });
      await wait(350);
    }
  }
  throw new Error('请在公众号后台登录并打开「新建图文」的空白编辑器，再返回 Eagleye 点一次填稿。');
}

async function fill(draft) {
  const platform = draft.platform;
  if (active.has(platform)) throw new Error('该渠道正在填稿，请先查看刚打开的平台标签页。');
  active.add(platform);
  try {
    const tab = platform === 'wechat' ? await openWechat() : await chrome.tabs.create({ url: destinations[platform] });
    const result = await editor(tab.id, new URL(destinations[platform]).origin, { action: 'fill', draft });
    if (!result || typeof result !== 'object') throw new Error('浏览器没有返回填稿结果，请打开平台标签页核对。');
    return result;
  } finally {
    active.delete(platform);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || sender.frameId !== 0 ||
      !sender.url?.startsWith(eagleye + '/')) return false;
  if (message?.action === 'ping') {
    sendResponse({ version: chrome.runtime.getManifest().version });
    return false;
  }
  if (message?.action !== 'fill') return false;
  if (!validDraft(message.draft)) {
    sendResponse({ error: '稿件格式不完整或图文包过大，请保存后重新打开。' });
    return false;
  }
  fill(message.draft).then(sendResponse, error => sendResponse({ error: error.message }));
  return true;
});
