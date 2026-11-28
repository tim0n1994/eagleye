import { getLanguage } from '../i18n.js';

export function publishingTabs(arxiv = false) {
  const admin = window.__currentUser?.()?.role === 'admin';
  const zh = getLanguage() === 'zh';
  return `<nav class="pub-workbench-tabs" aria-label="${zh ? '创作工作台' : 'Publishing workspace'}">
    <a href="/publishing" ${arxiv ? '' : 'aria-current="page"'}>${zh ? '个人创作' : 'Personal publishing'}</a>
    ${admin ? `<a href="/publishing/arxiv" ${arxiv ? 'aria-current="page"' : ''}>${zh ? '每日 arXiv 精选' : 'Daily arXiv'}</a>` : ''}
    <button type="button" data-social-manage>${zh ? '发布与账号' : 'Publishing accounts'}</button>
  </nav>`;
}
