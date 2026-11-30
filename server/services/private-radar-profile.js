const fs = require('node:fs');

const LANES = new Set(['pilot', 'funding', 'competitor', 'partner', 'research']);
const PRIORITIES = new Set(['act', 'watch', 'benchmark']);
const FRESHNESS = new Set(['standing', 'past_example']);

function publicUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash) {
    throw new Error('Invalid private radar source');
  }
  return url.href;
}

function list(value, max) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) throw new Error('Invalid private radar profile list');
  return value;
}

function text(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error('Invalid private radar profile text');
  return value.trim();
}

function loadProfile(env = process.env) {
  const file = env.EAGLEYE_PRIVATE_RADAR_PROFILE_FILE;
  if (!file) return null;
  if (fs.statSync(file).size > 65_536) throw new Error('Private radar profile exceeds size limit');
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  const label = text(value.label, 80);
  const mandate = text(value.mandate, 4000);
  const plan = list(value.plan, 5).map(task => {
    if (!LANES.has(task.lane)) throw new Error('Invalid research lane');
    return { lane:task.lane, query:text(task.query,130), reason:text(task.reason,220) };
  });
  if (!plan.length || new Set(plan.map(task=>task.lane)).size!==plan.length) throw new Error('Invalid research agenda');
  const sources = list(value.sources, 14).map(source => {
    if (!LANES.has(source.lane)) throw new Error('Invalid source lane');
    return { url:publicUrl(source.url), label:text(source.label,100), lane:source.lane,
      path:source.path === undefined ? '/' : text(source.path,180),
      content:source.content === undefined ? 'main, article' : text(source.content,170),
      region:source.region === 'local' ? 'local' : 'other', id:'configured' };
  });
  const directories = list(value.directories, 6).map(directory => {
    if (!LANES.has(directory.lane)) throw new Error('Invalid directory lane');
    return { url:publicUrl(directory.url), lane:directory.lane };
  });
  const decisions = list(value.decisions, 14).map(rule => {
    if (!LANES.has(rule.lane) || !PRIORITIES.has(rule.priority) || !FRESHNESS.has(rule.freshness)) {
      throw new Error('Invalid source decision');
    }
    const anchors = list(rule.anchors, 3).map(anchor => text(anchor,180));
    if (!anchors.length) throw new Error('Missing source evidence');
    return { url:publicUrl(rule.url), anchors, lane:rule.lane, priority:rule.priority, freshness:rule.freshness,
      title:text(rule.title,150), facts:text(rule.facts,510), impact:text(rule.impact,560),
      next:text(rule.next,280), gap:text(rule.gap,280), followup:rule.followup === undefined ? '' : text(rule.followup,130) };
  });
  return { label, mandate, plan, sources, directories, decisions, watchSources:list(value.watchSources,18),
    localHosts:new Set(sources.filter(source=>source.region==='local').map(source=>new URL(source.url).hostname)),
    privateTerms:[label,...list(value.privateTerms,12).map(term=>text(term,100))].map(term=>term.normalize('NFKC').toLowerCase()),
    allowInstitutionalDiscovery:value.allowInstitutionalDiscovery === true };
}

module.exports = { loadProfile };
