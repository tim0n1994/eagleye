/**
 * Shared by the browser, HTML renderer and admin API. Keep this data module
 * free of DOM or server imports. See docs/appearance.md for selection notes.
 */
export const STYLES = {
  editorial: {
    zh: '报刊', en: 'Editorial', source: 'Marker', url: 'https://peekdesign.space/websites/marker-scroll',
    descriptionZh: '突出头条与重点句，分栏阅读每日简报。', descriptionEn: 'Lead stories, marked passages and a column for highlights.',
  },
  desk: {
    zh: '工作台', en: 'Desk', source: 'Peek Index', url: 'https://peekdesign.space/websites/peek-index',
    descriptionZh: '按来源筛选，在列表旁查看选中条目的详情。', descriptionEn: 'Filter by source and inspect a story alongside the queue.',
  },
  research: {
    zh: '研究', en: 'Research', source: 'Source cards', url: 'https://peekdesign.space/components/source-cards',
    descriptionZh: '将结论和原文并列，便于核对引用和摘录。', descriptionEn: 'Compare findings with citations, papers and source notes.',
  },
  index: {
    zh: '索引', en: 'Index', source: 'Orchard', url: 'https://peekdesign.space/websites/orchard',
    descriptionZh: '细线网格、紧凑行距，快速比较来源与指标。', descriptionEn: 'Ruled grids and aligned numbers for scanning and comparison.',
  },
  focus: {
    zh: '专注', en: 'Focus', source: 'Tuck Bar', url: 'https://peekdesign.space/websites/tuck-bar',
    descriptionZh: '阅读与写作时收起导航，给正文更多空间。', descriptionEn: 'A quiet reading measure with a header that tucks away on scroll.',
  },
};
export const STYLE_IDS = Object.keys(STYLES);

function feature(zh, en, task, taskEn, recommended) {
  return {zh, en, task, taskEn, recommended, allow: STYLE_IDS};
}

// The module ID normally matches the first path segment. A detail page
// inherits its parent, unless it has a separate workflow (e.g. arXiv).
export const MODULES = {
  news: feature('新闻', 'News', '筛选信息源，逐条核对摘要和原文', 'Triage news by source and verify summaries', 'desk'),
  'for-you': feature('为你', 'For you', '按时间和兴趣浏览未读队列', 'Review unread items by interest and time', 'desk'),
  digest: feature('每日简报', 'Daily digest', '回顾当日重点与风险，按日期追溯来源', 'Read the daily highlights, risks and references', 'editorial'),
  papers: feature('论文', 'Papers', '查找作者、对照摘要并导出引用', 'Explore abstracts, authors and citations', 'research'),
  signals: feature('信号', 'Signals', '按评分筛选，查看信号证据', 'Rank signals and inspect supporting evidence', 'desk'),
  'physical-ai': feature('具身 AI', 'Physical AI', '比较机器人项目和进展', 'Compare robotics projects and progress', 'research'),
  'ai-education': feature('AI 教育', 'AI education', '阅读教育案例和专题', 'Read studies and teaching resources', 'editorial'),
  neuroscience: feature('脑科学', 'Neuroscience', '跟进文献和研究结论', 'Follow studies and their findings', 'research'),
  sources: feature('信息源', 'Sources', '查看来源、覆盖和更新情况', 'Monitor source coverage and freshness', 'index'),
  discover: feature('发现', 'Discover', '浏览新的主题与内容', 'Explore emerging stories', 'editorial'),
  topics: feature('专题与图谱', 'Topics and graph', '了解专题脉络和实体关联', 'Trace topic and entity relationships', 'research'),
  tags: feature('标签', 'Tags', '按标签检索相关条目', 'Find items by tag', 'index'),
  trends: feature('趋势', 'Trends', '对照趋势、指标和变化', 'Compare movements and indicators', 'index'),
  trajectory: feature('实体轨迹', 'Entity timeline', '按时间追踪实体相关证据', 'Review evidence through time', 'research'),
  compare: feature('对比', 'Compare', '并列比较产品和指标', 'Compare products and metrics', 'index'),
  'compare-entities': feature('实体对比', 'Compare entities', '对照多个实体的趋势与数据', 'Compare entity trends and data', 'index'),
  watchlist: feature('关注', 'Watchlist', '跟进关注对象的最新动态', 'Monitor updates to tracked entities', 'desk'),
  stories: feature('故事线', 'Stories', '合并多个信源回溯同一事件', 'Read across coverage of one event', 'research'),
  search: feature('搜索', 'Search', '快速检索并定位结果', 'Scan and refine matches', 'index'),
  saved: feature('收藏', 'Saved', '回到已保存的阅读材料', 'Revisit saved reading', 'focus'),
  lens: feature('镜头', 'Lens', '调整信号的权重偏好', 'Adjust ranking preferences', 'desk'),
  year: feature('年度归档', 'Year archive', '回顾年度大事和主题', 'Read the year in review', 'editorial'),
  publishing: feature('创作', 'Publishing', '整理摘录、批注与正文，预览稿件', 'Compose and preview drafts from annotated sources', 'focus'),
  'publishing-arxiv': feature('每日 arXiv 精选', 'arXiv editorial', '从论文证据编辑每日选题', 'Edit the daily paper selection', 'research'),
  'system-status': feature('系统状态', 'System status', '查看运行指标和任务状态', 'Monitor jobs and health indicators', 'index'),
  settings: feature('设置', 'Settings', '配置站点、管理账号与任务', 'Manage site settings, accounts and jobs', 'desk'),
  help: feature('帮助', 'Help', '阅读使用说明', 'Read product guidance', 'focus'),
  account: feature('登录与注册', 'Account access', '登录、注册和恢复密码', 'Sign in, sign up and recover access', 'focus'),
  pricing: feature('方案与定价', 'Pricing', '比较方案权益', 'Compare plans', 'index'),
  billing: feature('账户与订阅', 'Billing', '管理订阅与支付', 'Manage subscriptions and billing', 'desk'),
  privacy: feature('隐私政策', 'Privacy', '阅读隐私条款', 'Read the privacy policy', 'focus'),
  'browser-publishing': feature('浏览器填稿', 'Browser publishing', '查看扩展安装与使用说明', 'Read extension setup instructions', 'focus'),
};

const defaultSite = 'desk';
export const DEFAULT_CONFIG = {
  version: 1,
  site: defaultSite,
  overrides: Object.fromEntries(Object.entries(MODULES)
    .filter(([, mod]) => mod.recommended !== defaultSite)
    .map(([id, mod]) => [id, mod.recommended])),
};

const aliases = {
  '': 'news', 'index.html': 'news', kg3d: 'topics', intelligence: 'trends', 'industry-metrics': 'system-status',
  login: 'account', register: 'account', 'forgot-password': 'account', 'reset-password': 'account',
  'privacy-policy': 'privacy', 'privacy.html': 'privacy', 'browser-publishing.html': 'browser-publishing',
};
export function appearanceModule(path) {
  const [, root = '', child] = path.split('/');
  if (root === 'publishing' && child === 'arxiv') return 'publishing-arxiv';
  if (Object.hasOwn(aliases, root)) return aliases[root];
  return Object.hasOwn(MODULES, root) ? root : '';
}

export function resolveStyle(config, id) {
  const site = STYLE_IDS.includes(config?.site) ? config.site : DEFAULT_CONFIG.site;
  if (!Object.hasOwn(MODULES, id)) return site;
  const {allow, recommended} = MODULES[id];
  const override = config?.overrides?.[id];
  return allow.includes(override) ? override : allow.includes(site) ? site : recommended;
}
