const { getProvider, extractJSON } = require('./llm-provider');
const { STYLES, MODULES } = require('../../js/modules/appearance-catalog.js');

let pending;

async function generateRecommendation() {
  const provider = getProvider('general');
  if (!provider) throw new Error('No appearance recommendation provider');

  const styles = Object.entries(STYLES).map(([id, { zh, en, descriptionZh, descriptionEn, source, url }]) =>
    ({ id, zh, en, descriptionZh, descriptionEn, source, url }));
  const modules = Object.entries(MODULES).map(([id, { zh, en, task, allow }]) => ({ id, zh, en, task, allow }));
  const prompt = [
    '为 Eagleye 配置界面风格。该产品以可核查的证据为核心，帮助研究者从多源采集、筛选、研判到创作。',
    '根据给出的 Peekdesign 风格及每个模块的核心任务，权衡浏览密度、追溯出处、阅读和编辑，选择最合适的全站默认值及每个模块的风格。',
    '仅输出 JSON 对象 {"site":"风格ID","modules":{"模块ID":"风格ID"}}。请逐个填写所有模块，取值必须属于该模块的 allow。',
    JSON.stringify({ styles, modules }),
  ].join('\n');
  const response = await provider.call(prompt, { task: 'general', json: true, temperature: 0.2, maxTokens: 1800, timeoutMs: 45000 });
  const result = extractJSON(response);
  const chosen = result?.modules;
  if (typeof result?.site !== 'string' || !Object.hasOwn(STYLES, result.site) ||
      !chosen || typeof chosen !== 'object' || Array.isArray(chosen) || Object.keys(chosen).length !== modules.length) {
    throw new Error('Invalid appearance recommendation');
  }
  const overrides = {};
  for (const {id, allow} of modules) {
    if (!Object.hasOwn(chosen, id) || !allow.includes(chosen[id])) throw new Error('Invalid module recommendation');
    if (chosen[id] !== result.site) overrides[id] = chosen[id];
  }
  return {version: 1, site: result.site, overrides};
}

function recommendAppearance() {
  // Every administrator requests the same catalog and brief, so share an in-flight call.
  pending ??= generateRecommendation().finally(() => { pending = undefined; });
  return pending;
}

module.exports = { recommendAppearance };
