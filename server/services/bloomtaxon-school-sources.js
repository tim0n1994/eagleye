// First-party school notices. Some school indexes display the date in separate spans.
module.exports = [
  {
    label: 'Beijing National Day School',
    url: 'https://www.bnds.cn/activity/notice/',
    focus: ['school'],
    links: 'li a[href*="/notice_"]',
    card: 'li', cardTitleSelector: 'h3', cardDateSelector: '.div_l',
    parseCardDate(text) {
      const match = text.match(/(\d{1,2})月\s*(\d{1,2})日\s*(20\d{2})年/);
      return match ? `${match[3]}-${match[1]}-${match[2]}` : '';
    },
    titleSelector: '.details_tit h3', articleDate: '.details_tit span', article: '.details_main',
  },
  {
    label: 'The High School Affiliated to Renmin University of China',
    url: 'https://www.rdfz.cn/xwzx/tzgg.htm',
    focus: ['school'],
    links: 'li a[href*="/info/"]:has(h3)',
    card: 'li', cardTitleSelector: 'h3', cardDateSelector: 'time',
    parseCardDate(text) {
      const match = text.trim().match(/^(\d{2})\s*\/\s*(\d{1,2})-(\d{1,2})$/);
      return match ? `20${match[1]}-${match[2]}-${match[3]}` : '';
    },
    titleSelector: '.dtl_tit h1', articleDate: '.dtl_tit .li', article: '.dtl_txt',
  },
  {
    label: 'Beijing University of Technology',
    url: 'https://www.bjut.edu.cn/tzgg.htm',
    focus: ['school'],
    links: 'li a.con[href*="info/"]',
    card: 'li', cardTitleSelector: 'h4.tit', cardDateSelector: '.date',
    titleSelector: 'h1.title', articleDate: '.info .p', article: '.ar_article',
  },
  {
    label: 'Faculty of Education, Beijing Normal University',
    url: 'https://fe.bnu.edu.cn/shfw/hzgj/index.htm',
    focus: ['school'],
    links: '.people_list a.people_list_a[href]',
    card: '.people_list', cardTitleSelector: '.people_list_a', cardDateSelector: '.mian_div_icon_p01',
    titleSelector: '.news02_title', articleDate: '.mian_div_icon_p08', article: '.news02_div',
  },
  {
    label: 'Graduate School of Education, Peking University',
    url: 'https://www.gse.pku.edu.cn/syxw/kyxx/index.htm',
    focus: ['school'],
    links: '.item-list li a[href]',
    card: 'li', cardDateSelector: '.s-dt',
    titleSelector: '.article .title', articleDate: '.introTit h2', article: '.article',
  },
];
