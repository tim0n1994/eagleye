// A project can be a partner, a pilot or a funding lead as well as a comparator.
// Classify the offering's market, never the language of the article or the analyst's advice.
const LABELS = { competitor: '境内竞品', learning: '境外可学习产品' };
const DOMESTIC = /中国境内|中国内地|中国大陆|中国赛区|国内|北京|上海|天津|重庆|广州|深圳|苏州|杭州|成都|南京|海口|武汉|长沙|西安|香港|澳门|台湾|海淀|中关村|北大附中|人大附中|燎野|编程猫|海航信奥社|少年造物者联盟|\b(?:China|Beijing|Shanghai|Guangzhou|Shenzhen|Hong Kong|VIPCODE|Codemao)\b/i;
const ABROAD = /境外|海外|美国|英国|澳大利亚|澳洲|加拿大|新加坡|日本|韩国|印度|德国|法国|土耳其|巴西|乌克兰|越南|西班牙|约旦|曼谷|纽约|伦敦|加州|硅谷|\b(?:USA|UK|United States|United Kingdom|Canada|Australia|Singapore|Japan|CodeAI|Code\.org)\b/i;

function sourceMarket(host) {
  if (/(?:^|\.)(?:cn|hk|mo|tw|liaoyehack\.top|vipcode\.com|shijihaihang\.com|chinathinksbig\.com|hkpc\.org|hkstp\.org)$/.test(host)) return 'china';
  if (/(?:^|\.)(?:edu|gov|us|uk|eu|au|ca|sg|jp|kr|tr|ua|br|fr|de|jo|es|in|code\.org|k12-ai-infrastructure\.org|societyforscience\.org|edai\.fun|redwoodacademy\.ai|ailearning\.global|hundred\.org|marbellaai\.com|khanacademy\.org|raspberrypi\.org|teensinai\.com|dayofai\.org|overdeck\.org|tumo\.org|students-in-ai-build-challenge\.devpost\.com)$/.test(host)) return 'international';
  return null;
}

function marketFor({ title, facts, body, sources = [] }) {
  const explicit = sources[0]?.market;
  if (['china', 'international', 'mixed'].includes(explicit)) return explicit;
  // Ignore a Beijing time conversion, comparisons and the recommendations for our own pilot.
  const change = (facts || body || '').split(/影响[｜:：]|建议[｜:：]|WHY IT MATTERS/)[0].slice(0, 220);
  for (const text of [title, change]) {
    const detail = String(text || '').replace(/北京时间|北京时区|Beijing time|(?:中国大陆|中国内地|国内|北京)(?:学生|团队)?(?:能否|是否|可否)|海外华裔/gi, '');
    const china = DOMESTIC.test(detail);
    const abroad = ABROAD.test(detail) || /\bUS\b/.test(detail);
    if (china && abroad) return 'mixed';
    if (china || abroad) return china ? 'china' : 'international';
  }
  const markets = new Set(sources.map(source => sourceMarket(new URL(source.url).hostname)).filter(Boolean));
  return markets.size > 1 ? 'mixed' : [...markets][0] || null;
}

function classify(item) {
  const market = marketFor(item);
  const policy = item.opportunity || ['policy','school'].includes(item.lane);
  const role = policy ? null : market === 'china' ? 'competitor' : market === 'international' ? 'learning' : null;
  const comparison = ['competitor', 'learning'].includes(item.lane || item.focus);
  const result = { ...item, market, role };
  if (comparison) {
    result.lane = role || 'unconfirmed';
    if (item.focus) result.focus = result.lane;
  }
  if (role === 'learning' && item.priority) result.priority = 'benchmark';
  // Old and externally supplied editorial labels can disagree with the underlying evidence.
  // Keep the stored original, quotes and links intact.
  if (role !== 'competitor' && !policy) {
    for (const field of ['title', 'body', 'facts', 'impact', 'next', 'gap']) {
      if (!item[field]) continue;
      result[field] = item[field]
        .replace(/不是([^。！？\n]{0,15})竞品/g, '不构成$1的竞争关系')
        .replace(/(?:直接|同龄|同城|海外|境外|国际)?竞品|竞争对手/g, role ? '可学习产品' : '对照项目')
        .replace(/\b(?:direct |distribution )?competitors?\b/gi, role ? 'learning reference' : 'comparable program');
    }
  }
  return result;
}

module.exports = { classify, LABELS };
