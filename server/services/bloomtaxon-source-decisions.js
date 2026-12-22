const RULES = [
  {
    host:'kfqgw.beijing.gov.cn',
    path:'/202610/t20261020_4911454.html',
    proof:[/北京经开区2026年中小企业空间载体支持.{0,18}申报启动,申报时间截至10月30日/,
      /支持对象为在亦庄新城[^。]+/, /对综合得分[^。]+给予租金补贴支持/],
    title:'亦庄中小企业空间载体支持 · 2026 年第二批已截止',
    lane:'policy', priority:'watch', freshness:'past_example',
    facts:'本批房租补贴申报已于 10 月 30 日截止。申请方需在亦庄新城规定范围内经营，符合行业和创新条件，并通过评分与排名筛选。',
    impact:'选址前应先核实经营地址、行业归类和科技创新资格。预算中应单列未获补贴时的租金成本。',
    next:'跟踪经开区下一批空间载体支持公告，核对可补贴的租赁期间、申报主体和材料要求。',
    gap:'下一批申报时间和本项目资格尚未确认。',
  },
  {
    host:'jw.beijing.gov.cn',
    path:'/202503/t20250307_4028227.html',
    proof:/面向中小学生开放人工智能实验室[^。]{0,150}/,
    title:'Use an existing research venue to test the first Beijing cohort',
    lane:'pilot', priority:'act', freshness:'standing',
    facts:'The Beijing education commission encourages universities, research institutes and other institutions to open AI practice spaces to school students.',
    impact:'A school or venue partner can supply both the cohort and a real research setting. That tests the teaching model before BloomTaxon incurs the cost of running a standalone venue.',
    next:'Shortlist a school sponsor and a venue that can provide a real dataset, an adult mentor and two sessions a week apart. Test whether students can explain a choice and repeat the skill independently.',
    gap:'The policy creates a route to investigate. Access for an independent English-medium cohort and the sponsor requirements still need confirmation.',
    followup:'北京 中小学 人工智能 校外实践基地 准入',
  },
  {
    host:'kw.beijing.gov.cn',
    path:'/202611/t20261111_4941596.html',
    proof:/北京市关心下一代工作委员会、北京市科学技术协会联合主办[^。]{0,160}/,
    title:'The Beijing Science Center network is a partner map worth pursuing',
    lane:'partner', priority:'act', freshness:'past_example',
    facts:'A Beijing youth AI practice activity named Beijing Science Center, the Beijing Youth Science and Technology Center and a youth science foundation among its implementing organizations.',
    impact:'The organizers already connect schools, informal science venues and funding. BloomTaxon could bring a specific experiment and an assessment method to that network, with less friction than proposing a generic partnership.',
    next:'Identify which organizer recruited schools and which supplied the research setting. Draft a small pilot proposal with those roles, one authentic question and a student transfer check.',
    gap:'The source records a past activity. It establishes the organizations’ roles in that activity, while future participation and access conditions remain open.',
    followup:'北京科学中心 青少年 人工智能 实践 学校 合作',
  },
  {
    host:'www.societyforscience.org',
    path:'/stem-outreach-programs/stem-research-grants/',
    proof:/Teachers working with students in grades [^.!?]{0,90}US and US territories are eligible[^.!?]{0,120}/i,
    title:'Borrow the research grant mechanism and prioritize locally eligible funders',
    lane:'funding', priority:'benchmark', freshness:'standing',
    facts:'Society for Science lists eligibility for teachers working with school students in the United States and its territories.',
    impact:'This is a benchmark for supporting teachers to run hands-on research. BloomTaxon’s first funding search should favor schemes that name a China-based school, venue or research body as an eligible applicant.',
    next:'Prepare a portable bill of materials and mentor hours for one student investigation. Use it to ask Beijing partners which local funds can cover the same cost categories.',
    gap:'The eligibility language addresses the program applicants. It leaves international collaboration outside the grant application unresolved.',
    followup:'Beijing youth science education foundation school collaboration grants',
  },
  {
    host:'code.org',
    path:'/en-US/global/partners',
    proof:[/Our global partners are essential to this mission, driving local impact, building teacher capacity[^.]{0,100}/i,
      /Free, high-quality curriculum for K.{0,3}12 students[^.]{0,100}/i],
    title:'Learn from CodeAI’s teacher training and local partner network',
    lane:'learning', priority:'benchmark', freshness:'standing',
    facts:'CodeAI offers free curriculum and uses global partnerships to build local reach and teacher capacity.',
    impact:'Local partners can help teachers put shared curriculum into practice. BloomTaxon could adapt this model by pairing a reusable research activity with a mentor in a Beijing school.',
    next:'Identify which teacher resources can be reused locally and what training a school partner would need for the first cohort.',
    gap:'The public partnership page establishes the distribution model. Adoption and willingness to pay in Beijing still need direct evidence.',
    followup:'middle school AI curriculum partners free program distribution',
  },
];

function sourceDecisions(documents, day) {
  return RULES.flatMap(({host,path,proof,...card})=>{
    const primary=documents.find(doc=>{
      const url=new URL(doc.url);
      return url.hostname===host && url.pathname.endsWith(path);
    });
    const quotes=[proof].flat().map(pattern=>primary?.body.match(pattern)?.[0]);
    if (quotes.some(quote=>!quote)) return [];
    const source={url:primary.url,label:primary.label};
    return [{...card,method:'source_rule',first_found:day,official_date:primary.published,
      sources:[source],evidence:quotes.map(quote=>({...source,quote,published:primary.published}))}];
  });
}

module.exports = { sourceDecisions };
