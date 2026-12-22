import { getLanguage } from '../i18n.js';
import { escapeAttr, escapeHtml } from '../utils.js';
import { STYLES, MODULES, DEFAULT_CONFIG, resolveStyle } from '../appearance-catalog.js';
import { acceptAppearance } from '../appearance.js';
import { openAppearancePreview } from './appearance-preview.js';

const words = (zh, en) => getLanguage() === 'zh' ? zh : en;
const label = entry => escapeHtml(words(entry.zh, entry.en));
const entries = Object.entries;
const styles = entries(STYLES);
const modules = entries(MODULES);

function thumbnail(id) {
  return `<span class="appearance-thumb thumb-${id}" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i></span>`;
}

function styleCard([id, style]) {
  return `<div class="appearance-card"><label>
    <input type="radio" name="appearance-site" value="${id}">
    ${thumbnail(id)}
    <strong>${label(style)} <small data-total="${id}"></small></strong>
    <span class="appearance-description">${escapeHtml(words(style.descriptionZh, style.descriptionEn))}</span>
    </label><a href="${escapeAttr(style.url)}" target="_blank" rel="noopener noreferrer" aria-label="Peekdesign · ${escapeAttr(style.source)}">${escapeHtml(style.source)} ↗</a></div>`;
}

function moduleRow([key, mod]) {
  const follow = words('跟随全站', 'Follow site default');
  return `<label class="appearance-row"><span title="${escapeAttr(words(mod.task, mod.taskEn))}"><b>${label(mod)}</b><small data-effective="${key}"></small></span>
    <select class="form-input" data-module="${key}" aria-label="${label(mod)}"><option value="">${follow}</option>
      ${mod.allow.map(id => `<option value="${id}">${label(STYLES[id])}</option>`).join('')}
    </select></label>`;
}

export async function renderAppearanceSettings(root) {
  if (!root || window.__currentUser?.()?.role !== 'admin') return;
  root.innerHTML = `<details class="appearance-settings" open><summary>${words('外观设置','Appearance')}</summary>
    <div class="appearance-body"></div></details>`;
  const content = root.querySelector('.appearance-body');
  let snapshot, draft, saving = false, conflict = false;

  async function load() {
    content.textContent = words('正在读取外观设置…','Loading appearance…');
    try {
      const response = await fetch('/api/appearance', {cache:'no-store'});
      if (!response.ok) throw new Error();
      snapshot = await response.json();
      if (!Object.hasOwn(STYLES, snapshot.config?.site) || !Number.isInteger(snapshot.revision)) throw new Error();
      if (!root.isConnected) return;
      draft = structuredClone(snapshot.config);
      conflict = false;
      build();
    } catch {
      content.textContent = words('读取外观设置失败。','Could not load appearance. ');
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'action-btn';
      retry.textContent = words('重试','Retry');
      retry.onclick = load;
      content.append(retry);
    }
  }

  function build() {
    content.innerHTML = `<div class="appearance-preview-launch">
      <button type="button" class="action-btn primary" data-action="preview">${words('预览对比','Compare styles')}</button>
      <span>${words('在同一页面切换五种风格，仅你可见。','Preview five styles privately on the same page.')}</span>
      </div><fieldset><legend>${words('全站默认风格','Site default')}</legend>
      <div class="appearance-grid">${styles.map(styleCard).join('')}</div></fieldset>
      <p class="appearance-help" id="appearanceAiHelp">${words('全站默认只影响跟随全站的模块。AI 可按模块任务重新分配这五种风格，仅向已配置的模型发送产品、任务和风格说明。保存后对所有人生效。','Only modules that follow the site default will change with it. AI sends product, task and style descriptions to the configured model. Saving publishes the selection for everyone.')}</p>
      <div class="appearance-module-actions"><button type="button" class="action-btn" aria-describedby="appearanceAiHelp" data-action="ai">${words('让 AI 分配风格','Suggest with AI')}</button>
      <button type="button" class="action-btn" data-action="recommend">${words('应用内置推荐','Use built-in recommendations')}</button>
      <button type="button" class="action-btn" data-action="inherit">${words('全部跟随全站','Use site default for all')}</button></div>
      <details class="appearance-modules"><summary>${words('按功能模块设置','Module styles')} <small></small></summary>
      <div class="appearance-rows">${modules.map(moduleRow).join('')}</div></details>
      <div class="appearance-footer"><span role="status" aria-live="polite"></span>
      <button type="button" class="action-btn" data-action="reload" hidden>${words('载入最新设置','Load latest settings')}</button>
      <button type="button" class="action-btn" data-action="undo">${words('取消修改','Discard changes')}</button>
      <button type="button" class="action-btn primary" data-action="save">${words('保存外观','Save appearance')}</button></div>`;
    update();
  }

  function update(message) {
    const changed = draft.site !== snapshot.config.site || modules.some(([key]) =>
      draft.overrides[key] !== snapshot.config.overrides[key]);
    for (const input of content.querySelectorAll('[name=appearance-site]')) {
      input.checked = input.value === draft.site;
    }
    const totals = new Map(styles.map(([id]) => [id, 0]));
    for (const select of content.querySelectorAll('[data-module]')) {
      const key = select.dataset.module;
      select.value = draft.overrides[key] || '';
      const id = resolveStyle(draft, key);
      totals.set(id, totals.get(id) + 1);
      const style = STYLES[id];
      content.querySelector(`[data-effective="${key}"]`).textContent = words('当前选择 · ', 'Selected · ') + words(style.zh,style.en);
    }
    for (const [id, n] of totals) {
      content.querySelector(`[data-total="${id}"]`).textContent = words(`${n} 个模块`, `${n} module${n === 1 ? '' : 's'}`);
    }
    const count = Object.keys(draft.overrides).length;
    const inherited = modules.length - count;
    content.querySelector('.appearance-modules summary small').textContent = words(`${inherited} 项跟随全站 · ${count} 项独立设置`, `${inherited} inherited · ${count} overrides`);
    for (const el of content.querySelectorAll('select,input,button')) el.disabled = saving;
    content.querySelector('[data-action=save]').disabled = saving || conflict || !changed;
    content.querySelector('[data-action=undo]').disabled = saving || !changed;
    content.querySelector('[data-action=reload]').hidden = !conflict;
    if (conflict) content.querySelector('[data-action=ai]').disabled = true;
    const status = content.querySelector('[role=status]');
    status.textContent = message || (conflict
      ? words('设置已更新，请载入最新设置后重选。','Settings changed elsewhere. Load the latest and reselect.')
      : changed ? words('有待保存的修改','Unsaved changes') : '');
  }

  content.onchange = event => {
    const el = event.target;
    if (saving || !draft) return;
    if (el.name === 'appearance-site') draft.site = el.value;
    else if (el.dataset.module) {
      if (el.value) draft.overrides[el.dataset.module] = el.value;
      else delete draft.overrides[el.dataset.module];
    } else return;
    update();
  };
  content.onclick = async event => {
    const action = event.target.closest('[data-action]')?.dataset.action;
    if (!action || saving) return;
    if (action === 'reload') return load();
    if (action === 'preview') {
      openAppearancePreview(root, snapshot.config, draft, (key, style, scope) => {
        if (scope === 'module') draft.overrides[key] = style;
        else {
          draft.site = style;
          if (scope === 'all') draft.overrides = {};
        }
        const target = scope === 'module' ? words(MODULES[key].zh, MODULES[key].en)
          : scope === 'all' ? words('所有模块','All modules') : words('全站默认','Site default');
        const choice = words(STYLES[style].zh, STYLES[style].en);
        update(words(`草稿 · ${target}已选「${choice}」，尚未发布`, `Draft · ${target} set to ${choice}. Not published.`));
      });
      return;
    }
    if (action === 'ai') {
      saving = true;
      update(words('AI 正在按模块选择风格…','AI is selecting styles for each module…'));
      let notice;
      try {
        const response = await fetch('/api/admin/appearance/recommend', {
          method:'POST', headers:{'Content-Type':'application/json'}, body:'{}',
        });
        if (!response.ok) throw new Error();
        const {config} = await response.json();
        if (config?.version !== 1 || !Object.hasOwn(STYLES, config.site) ||
          !config.overrides || Array.isArray(config.overrides) || typeof config.overrides !== 'object' ||
          !entries(config.overrides).every(([key, id]) => Object.hasOwn(MODULES, key) && MODULES[key].allow.includes(id))) throw new Error();
        draft = structuredClone(config);
        notice = words('AI 组合已载入草稿，可调整后保存。','AI suggestions are ready. Review them before saving.');
      } catch {
        notice = words('AI 推荐失败，已保留草稿。可重试或应用内置推荐。','AI suggestions are unavailable. Your draft is preserved. Retry or use built-in recommendations.');
      } finally {
        saving = false;
        if (root.isConnected) update(notice);
      }
      return;
    }
    if (action === 'inherit') draft.overrides = {};
    if (action === 'recommend') draft = structuredClone(DEFAULT_CONFIG);
    if (action === 'undo') draft = structuredClone(snapshot.config);
    if (action !== 'save') return update();
    if (conflict) return update();
    const site = words(STYLES[draft.site].zh, STYLES[draft.site].en);
    const count = Object.keys(draft.overrides).length;
    const changed = modules.filter(([id]) => resolveStyle(snapshot.config,id) !== resolveStyle(draft,id)).length;
    if (!window.confirm(words(
      `确认保存并向所有用户发布外观？\n全站默认「${site}」，${count} 个模块单独设置。\n本次将改变 ${changed} 个模块的显示效果。`,
      `Save and publish this appearance for everyone?\nDefault: ${site}. Module overrides: ${count}.\nModules changing appearance: ${changed}.`
    ))) return;
    saving = true;
    update(words('正在保存…','Saving…'));
    let message;
    try {
      const response = await fetch('/api/admin/appearance', {method:'PUT',
        headers:{'Content-Type':'application/json'}, body:JSON.stringify({config:draft,revision:snapshot.revision})});
      conflict = response.status === 409;
      if (!response.ok) throw new Error();
      snapshot = await response.json();
      draft = structuredClone(snapshot.config);
      acceptAppearance(snapshot);
      message = words('外观已保存','Appearance saved');
    } catch {
      if (!conflict) message = words('保存失败，修改已保留，可重试。','Could not save. Your changes are available to retry.');
    } finally {
      saving = false;
      if (root.isConnected) update(message);
    }
  };
  await load();
  if (root.isConnected && location.hash === '#appearanceSettings') {
    root.scrollIntoView({block: 'start'});
  }
}
