import { getLanguage } from '../i18n.js';
import { router } from '../router.js';
import { markItemSeen } from './shared.js';

const words = (zh, en) => getLanguage() === 'zh' ? zh : en;
const feedback = body => post('/api/for-you/feedback', body, true);

async function post(url, body, keepalive = false) {
  const response = await fetch(url, {
    method: 'POST', keepalive,
    ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  const data = await response.json();
  if (!response.ok || data.error) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

export function bindForYou(root, items) {
  feedback({ action: 'visit' }).catch(() => {});
  const byId = new Map(items.map(item => [String(item.id), item]));
  const cards = new Map();
  const pending = new Set();
  const impressions = new Map();
  const researched = new Set();
  const opened = new Map();
  let timer;
  let active = true;
  let creating = false;

  function status(card, message) {
    const field = card?.querySelector('.fy-status');
    if (active && field) field.textContent = message;
  }

  function flushImpressions() {
    clearTimeout(timer);
    timer = undefined;
    const ids = [...pending];
    pending.clear();
    for (let start = 0; start < ids.length; start += 60) {
      const batch = ids.slice(start, start + 60);
      const exploreIds = batch.filter(id => byId.get(id)?.lane === 'explore');
      const request = feedback({ action: 'impression', ids: batch, exploreIds });
      for (const id of batch) impressions.set(id, request);
      request.catch(error => {
        for (const id of batch) {
          impressions.delete(id);
          status(cards.get(id), error.message);
        }
      });
    }
  }

  function notice(id) {
    if (impressions.has(id)) return;
    pending.add(id);
    if (timer === undefined) timer = setTimeout(flushImpressions, 120);
  }

  async function report(id, action) {
    notice(id);
    flushImpressions();
    // Record the action even if the exposure request failed.
    await impressions.get(id)?.catch(() => {});
    await feedback({ action, id });
  }

  const observer = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
    if (!active) return;
    for (const entry of entries) {
      if (entry.isIntersecting && entry.intersectionRatio > 0) {
        notice(entry.target.dataset.editorItemId);
        observer.unobserve(entry.target);
      }
    }
  }, { threshold: [0, 0.01] }) : null;

  function followFor(button, item) {
    const index = button.dataset.followIndex;
    return /^\d+$/.test(index || '') ? item.follows?.[Number(index)] : null;
  }

  function label(button, item, card) {
    const action = button.dataset.fyAction;
    if (action === 'save') {
      button.textContent = item.saved ? words('已收藏', 'Saved') : words('收藏', 'Save');
      button.setAttribute('aria-pressed', String(Boolean(item.saved)));
    } else if (action === 'follow') {
      const f = followFor(button, item);
      button.disabled = !f || Boolean(f.following);
      if (f) button.textContent = (f.following ? words('已关注', 'Following') : words('关注', 'Follow')) + ' ' + (f.label || f.value);
    } else if (action === 'research') {
      const panel = card.querySelector('.fy-research');
      const expanded = Boolean(panel && !panel.hidden);
      button.setAttribute('aria-expanded', String(expanded));
      button.textContent = expanded ? words('收起研究', 'Close research') : words('深入研究', 'Research');
    } else if (action === 'create') button.textContent = words('用于创作', 'Use in draft');
    else if (action === 'dismiss' || action === 'undo') {
      button.textContent = action === 'dismiss' ? words('减少此类推荐', 'Show less like this') : words('撤销', 'Undo');
    }
  }

  for (const card of root.querySelectorAll('article.fy-card[data-editor-item-id]')) {
    const id = card.dataset.editorItemId;
    const item = byId.get(id);
    if (!item) continue;
    cards.set(id, card);
    for (const btn of card.querySelectorAll('[data-fy-action]')) label(btn, item, card);
    observer?.observe(card);
  }

  async function handle(event) {
    const button = event.target.closest?.('[data-fy-action],a[data-seen-id]');
    const card = button?.closest('article.fy-card[data-editor-item-id]');
    if (!card || !root.contains(card)) return;
    const id = card.dataset.editorItemId;
    const item = byId.get(id);
    if (!item) return;
    const link = button.matches('a[data-seen-id]');
    if (event.type === 'auxclick' && (!link || event.button !== 1)) return;
    event.stopPropagation();
    if (!link) event.preventDefault();
    if (button.disabled) return;
    status(card, '');
    notice(id);
    try {
      if (link) {
        if (Date.now() - (opened.get(id) || 0) < 800) return;
        opened.set(id, Date.now());
        markItemSeen(button.dataset.seenId);
        await report(id, 'open');
        return;
      }
      button.disabled = true;
      const action = button.dataset.fyAction;
      if (action === 'save') {
        const result = await post('/api/items/' + encodeURIComponent(id) + '/save');
        item.saved = result.saved;
        if (item.saved) await report(id, 'save');
      } else if (action === 'follow') {
        const f = followFor(button, item);
        if (!f || f.following) return;
        await post('/api/watchlist', { kind: f.kind, value: f.value, label: f.label, add: true });
        for (const [otherId, otherCard] of cards) {
          const other = byId.get(otherId);
          for (const btn of otherCard.querySelectorAll('[data-fy-action="follow"]')) {
            const match = followFor(btn, other);
            if (match?.kind === f.kind && match.value === f.value) {
              match.following = true;
              label(btn, other, otherCard);
            }
          }
        }
      } else if (action === 'research') {
        const panel = card.querySelector('.fy-research');
        if (!panel) return;
        panel.hidden = !panel.hidden;
        if (!panel.hidden && !researched.has(id)) {
          await report(id, 'research');
          researched.add(id);
        }
      } else if (action === 'dismiss' || action === 'undo') {
        await report(id, action);
        const dismissed = action === 'dismiss';
        if (dismissed) status(card, words('已隐藏，将减少类似推荐。', 'Hidden. You’ll see fewer similar items.'));
        card.classList.toggle('fy-dismissed', dismissed);
        button.dataset.fyAction = dismissed ? 'undo' : 'dismiss';
      } else if (action === 'create' && !creating) {
        creating = true;
        try {
          const { publishing } = await import('../publishing-editor.js');
          await publishing.ready();
          const selected = publishing.state.workspace.selected_ids;
          if (!selected.includes(id)) {
            await publishing.setSelection([...selected, id]);
            report(id, 'create').catch(() => {});
          } else {
            // Retry a previous optimistic selection if its persistence failed.
            await publishing.retry();
          }
          if (active) router.navigate('/publishing');
        } finally { creating = false; }
      }
    } catch (error) {
      status(card, error.message || words('操作失败，请重试。', 'Action failed. Please try again.'));
    } finally {
      if (!link) {
        button.disabled = false;
        label(button, item, card);
      }
    }
  }

  root.addEventListener('click', handle);
  root.addEventListener('auxclick', handle);
  window.addEventListener('pagehide', flushImpressions);
  return () => {
    active = false;
    observer?.disconnect();
    root.removeEventListener('click', handle);
    root.removeEventListener('auxclick', handle);
    window.removeEventListener('pagehide', flushImpressions);
    flushImpressions();
  };
}
