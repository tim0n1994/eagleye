import { appearanceModule, DEFAULT_CONFIG, resolveStyle, STYLE_IDS } from './appearance-catalog.js';

let published = {revision: -1, config: DEFAULT_CONFIG};
let lastCheck = 0;
let previewFrame;

export function acceptAppearance(data) {
  if (!Number.isSafeInteger(data?.revision) || data.revision < published.revision ||
      data.config?.version !== 1 || !STYLE_IDS.includes(data.config.site)) return;
  published = data;
  lastCheck = Date.now();
  applyRouteAppearance(location.pathname);
}

async function refresh() {
  lastCheck = Date.now();
  try {
    const response = await fetch('/api/appearance', {cache: 'no-store'});
    if (response.ok) acceptAppearance(await response.json());
  } catch {
    // Keep the server-rendered style if the connection drops mid-session.
  }
}

export function applyRouteAppearance(path) {
  const root = document.documentElement;
  const id = appearanceModule(path);
  const preview = previewFrame?.dataset.appearancePreview;
  const style = STYLE_IDS.includes(preview) ? preview : resolveStyle(published.config, id);
  if (root.dataset.designStyle !== style || root.dataset.designModule !== id) {
    root.dataset.designModule = id;
    root.dataset.designStyle = style;
    root.classList.remove('reading-down');
    document.dispatchEvent(new CustomEvent('eagleye:appearance', {detail: {id, style}}));
  }
  if (!previewFrame && Date.now() - lastCheck > 60000) void refresh();
}

export function initAppearance() {
  // Only a same-origin frame inside an admin's open comparison dialog has
  // a private style. No query string, cookie or browser preference is used.
  const frame = window.frameElement;
  if (frame?.matches('dialog[open] iframe[data-appearance-preview]') &&
      window.parent.__currentUser?.()?.role === 'admin') {
    previewFrame = frame;
    document.body.inert = true;
    window.addEventListener('eagleye:preview', () => applyRouteAppearance(location.pathname));
    window.addEventListener('keydown', event => {
      if (event.key === 'Escape') frame.closest('dialog')?.close();
    });
  }
  const seed = document.getElementById('siteAppearance');
  if (seed) acceptAppearance(JSON.parse(seed.textContent));
  if (published.revision < 0) applyRouteAppearance(location.pathname);
  // No polling. Tabs revisit the shared configuration on return, without
  // replacing any open editor or the admin's unpublished form.
  if (!previewFrame) {
    window.addEventListener('pageshow', event => { if (event.persisted) void refresh(); });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) void refresh();
    });
  }
  const root = document.documentElement;
  const header = document.querySelector('.header');
  let previous = window.scrollY;
  window.addEventListener('scroll', () => {
    if (root.dataset.designStyle !== 'focus') return;
    const y = window.scrollY;
    if (Math.abs(y - previous) < 8 && y > 0) return;
    root.classList.toggle('reading-down', y > 160 && y > previous &&
      !header?.classList.contains('nav-open') && !header?.contains(document.activeElement));
    previous = y;
  }, {passive: true});
  header?.addEventListener('focusin', () => root.classList.remove('reading-down'));
  return Boolean(previewFrame);
}
