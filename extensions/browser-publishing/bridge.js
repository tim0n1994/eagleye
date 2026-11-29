/* global chrome */
const requestChannel = 'eagleye:browser-publishing:request';
const replyChannel = 'eagleye:browser-publishing:reply';

window.addEventListener('message', event => {
  const message = event.data;
  if (event.source !== window || event.origin !== location.origin || message?.channel !== requestChannel ||
      typeof message.id !== 'string' || !['ping','fill'].includes(message.action)) return;
  const reply = result => window.postMessage({ channel: replyChannel, id: message.id, result }, location.origin);
  chrome.runtime.sendMessage({ action: message.action, draft: message.draft }).then(reply, () => {
    reply({ error: '扩展暂不可用，请重新加载扩展并刷新 Eagleye。' });
  });
});
