import { MODULES, STYLES, resolveStyle } from '../appearance-catalog.js';
import { getLanguage } from '../i18n.js';
import { escapeHtml } from '../utils.js';

const pages = ['news', 'digest', 'papers', 'sources', 'publishing'];

// This dialog owns a single read-only page. Changing style never navigates
// the frame or sends configuration to the server.
export function openAppearancePreview(root, published, draft, stage) {
  if (window.__currentUser?.()?.role !== 'admin') return;
  const words = (zh, en) => getLanguage() === 'zh' ? zh : en;
  const name = entry => words(entry.zh, entry.en);
  const dialog = document.createElement('dialog');
  dialog.className = 'appearance-preview';
  dialog.setAttribute('aria-labelledby', 'previewTitle');
  dialog.innerHTML = `
    <div class="preview-toolbar">
      <div class="preview-heading"><strong id="previewTitle">${words('外观预览','Appearance preview')}</strong>
        <span>${words('仅你可见 · 只读','Private · Read only')}</span></div>
      <select class="form-input" aria-label="${words('预览页面','Preview page')}" data-preview-page>
        ${pages.map(id => `<option value="${id}">${escapeHtml(name(MODULES[id]))}</option>`).join('')}
      </select>
      <div class="preview-styles" role="group" aria-label="${words('对比风格','Compare styles')}">
        ${Object.entries(STYLES).map(([id, style]) => `<button type="button" data-style="${id}" aria-pressed="false">${escapeHtml(name(style))}</button>`).join('')}
      </div>
      <button type="button" class="action-btn preview-close">${words('关闭','Close')}</button>
    </div>
    <div class="preview-stage"></div>
    <div class="preview-footer">
      <div class="preview-info"><span aria-live="polite"></span>
        <button type="button" data-current>${words('查看线上风格','View published style')}</button>
      </div>
      <select class="form-input" data-scope aria-label="${words('应用范围','Apply to')}">
        <option value="module">${words('仅当前模块','This module only')}</option>
        <option value="site">${words('全站默认，保留模块设置','Site default, keep overrides')}</option>
        <option value="all">${words('统一所有模块','All modules, clear overrides')}</option>
      </select>
      <button type="button" class="action-btn primary" data-stage>${words('应用到草稿','Apply to draft')}</button>
      <small>${words('返回设置后，确认保存才会发布。','Confirm and save in settings to publish.')}</small>
    </div>`;
  const page = dialog.querySelector('[data-preview-page]');
  const stageArea = dialog.querySelector('.preview-stage');
  const apply = dialog.querySelector('[data-stage]');
  const current = dialog.querySelector('[data-current]');
  const info = dialog.querySelector('[aria-live]');
  const choices = dialog.querySelectorAll('[data-style]');
  let style;
  let frame;
  let timer;

  function select(id) {
    style = id;
    const live = resolveStyle(published, page.value);
    for (const button of choices) button.setAttribute('aria-pressed', String(button.dataset.style === style));
    const liveName = name(STYLES[live]);
    const styleName = name(STYLES[style]);
    info.textContent = words(`线上「${liveName}」 / 预览「${styleName}」`, `Published ${liveName} / Preview ${styleName}`);
    current.disabled = style === live;
    frame.dataset.appearancePreview = style;
    frame.title = words(`${name(MODULES[page.value])} · ${styleName}预览`, `${name(MODULES[page.value])} · ${styleName} preview`);
    frame.contentWindow?.dispatchEvent(new Event('eagleye:preview'));
  }

  function showPage() {
    clearTimeout(timer);
    apply.disabled = true;
    dialog.querySelector('[data-scope]').value = 'module';
    const status = document.createElement('div');
    status.className = 'preview-status';
    status.setAttribute('role', 'status');
    status.textContent = words('正在加载真实页面…','Loading the live page…');
    const next = document.createElement('iframe');
    frame = next;
    select(resolveStyle(draft, page.value));
    function failed() {
      if (frame !== next || !dialog.open) return;
      clearTimeout(timer);
      apply.disabled = true;
      status.textContent = words('无法载入预览，请检查登录状态。','Preview unavailable. Check that you are signed in.');
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'action-btn';
      retry.textContent = words('重试','Retry');
      retry.onclick = showPage;
      status.append(retry);
      stageArea.replaceChildren(status);
    }
    next.addEventListener('eagleye:preview-denied', failed);
    next.onload = () => {
      if (frame !== next || !dialog.open || !next.isConnected) return;
      const doc = next.contentDocument;
      if (!doc?.body?.inert || doc.documentElement.dataset.designModule !== page.value) return failed();
      clearTimeout(timer);
      status.remove();
      apply.disabled = false;
    };
    next.onerror = failed;
    timer = setTimeout(failed, 30000);
    next.src = '/' + page.value;
    stageArea.replaceChildren(next, status);
  }

  page.onchange = showPage;
  for (const button of choices) button.onclick = () => select(button.dataset.style);
  current.onclick = () => select(resolveStyle(published, page.value));
  dialog.querySelector('.preview-close').onclick = () => dialog.close();
  apply.onclick = () => {
    stage(page.value, style, dialog.querySelector('[data-scope]').value);
    dialog.close();
  };
  dialog.addEventListener('close', () => {
    clearTimeout(timer);
    dialog.remove();
  }, {once: true});
  root.append(dialog);
  dialog.showModal();
  showPage();
}
