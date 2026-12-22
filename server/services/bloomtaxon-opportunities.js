const { dayFrom } = require('./bloomtaxon-research-sources');

const KINDS = {
  registration: '企业登记与注册',
  venue: '落地与场地支持',
  school_policy: '校中校与联合培养政策',
  school_call: '校方对外招募',
};
const PROMPT = [
  'For policy or school focus write title, facts, impact and next in Chinese. Return opportunity as registration, venue, school_policy or school_call.',
  'Track company opening, incorporation, filing, annual reporting and capital deadlines, project settlement, incubator admission, space or rent support, and Beijing school-within-a-school and joint programs.',
  'Include standing policies even without a new change. Skip unrelated industry calls, results, reports of completed partnerships, closed calls and expired rules.',
  'A school_call requires an explicit invitation to external operators, institutions or course providers. Quote the invitation as status and the eligible party as eligibility. Student enrollment, staffing and facilities procurement do not qualify.',
  'A school_policy requires a documented joint education mechanism or rule. Never present a mechanism or a past example as an open call.',
  'Quote the applicant, support, registration or venue conditions and the application channel in claims when available. State what remains unknown.',
  'Use a separate deadline claim for each mandatory submission. Quote what must be submitted. Copy the closing date verbatim with year and time if stated. Exclude publication, meeting, event and start dates. Omit if absent.',
].join(' ');

function deadlineDay(value) {
  // Preserve the precise wording, including time and relative or rolling deadlines.
  // Only schedule against an unambiguous year, month and day.
  const text = value?.replace(/\s+/g, '');
  const full = text?.match(/20\d{2}[-/.年]\d{1,2}[-/.月]\d{1,2}/g);
  if (!full?.length) return null;
  const last = full.at(-1);
  const rest = text.slice(text.lastIndexOf(last) + last.length);
  if (/(?:至|到|[-—~])\s*\d{1,2}月/.test(rest)) return null;
  return dayFrom(last);
}

// A dated invitation on a verified school index can stand on the school's own words.
// Require both an external education provider and a concrete submission instruction.
function schoolInvitation(doc) {
  if (!/研学|校中校|课程|联合办学|联合培养|科创/.test(doc.title)
    || !/比选|招标|招募|遴选|征集/.test(doc.title) || /结果|中标|取消|终止|废标|延期|更正/.test(doc.title)) return null;
  const sentences = doc.body.split(/[。；]/).map(text => text.trim()).filter(text => text.length >= 8 && text.length <= 450);
  const invitation = sentences.find(text => /(?:向社会|对外|公开).{0,12}(?:招标|招募|遴选|征集|比选)/.test(text));
  const party = sentences.find(text => /(?:诚邀|邀请|欢迎|面向|委托).{0,40}(?:教育机构|培训机构|课程服务商|研学机构|教育企业)/.test(text));
  if (!invitation || !party) return null;
  const deadlines = sentences.flatMap(quote => {
    const value = quote.match(/20\d\d年\d{1,2}月\d{1,2}日(?:上午|下午|中午|晚上|晚间)?(?:\d{1,2}(?::\d\d|时(?:\d+分)?))?(?=之?前)/)?.[0];
    return value && /报送|送达|提交|递交|发到|发送|上传|填报/.test(quote) ? [{ field:'deadline', source:0, quote, value }] : [];
  });
  if (!deadlines.length) return null;
  return { decision:'update', opportunity:'school_call', subject:doc.title, title:doc.title,
    facts:invitation + '。' + (party === invitation ? '' : party + '。'),
    impact:'校方已公开征集外部教育服务方。参与资格和履约要求需逐项核对。',
    next:'先核对校方原文与附件，确认资质、交付范围和分阶段提交要求。',
    claims:[{ field:'status', source:0, quote:invitation, value:invitation.slice(0,160) },
      { field:'eligibility', source:0, quote:party, value:party.slice(0,160) }, ...deadlines.slice(0,4)] };
}

function deadlineInfo({ value, quote }) {
  const day = deadlineDay(value);
  const match = value.match(/(上午|下午|中午|晚上|晚间)?\s*(\d{1,2})(?::|时)(\d{2})?/);
  let until = null;
  if (day && match) {
    let hour = Number(match[2]);
    if (/下午|中午|晚上|晚间/.test(match[1]) && hour < 12) hour += 12;
    if (hour < 24 && Number(match[3] || 0) < 60) {
      until = Date.parse(day + 'T' + String(hour).padStart(2,'0') + ':' + (match[3] || '00') + ':00+08:00');
    }
  }
  const instruction = quote.slice(quote.indexOf(value) + value.length);
  const display = /^之?前(?:将|提交|报送|递交|上传|填报)/.test(instruction) ? value + instruction : value + ' · ' + quote;
  return { value, day, until, display };
}

function remaining(deadlines, today, now) {
  return deadlines.filter(item => item.until ? item.until > now : !item.day || item.day >= today)
    .sort((a, b) => (a.day || '9999').localeCompare(b.day || '9999') || (a.until || Infinity) - (b.until || Infinity));
}

function opportunityFor(assessment, kind, focus, today, recent, now) {
  if (focus === 'school' ? !['school_policy', 'school_call'].includes(kind) : !['registration', 'venue'].includes(kind)) return null;
  const claim = field => assessment.claims.find(item => item.field === field);
  const proof = assessment.claims.map(item => item.quote).join(' ');
  const evidence = assessment.subject + ' ' + proof;
  if (kind === 'registration' && !/登记|注册|设立|开办|年报|年度报告|营业执照|出资期限/.test(evidence)) return null;
  if (kind === 'venue' && !/场地|办公|用房|房租|租金|租赁|工位|孵化|入驻|空间|落地|场所/.test(evidence)) return null;
  if (kind === 'school_policy' && !/校中校|合作办学|联合办学|共建|协同育人|联合培养|贯通培养|联合学校|大中衔接|校企合作/.test(evidence)) return null;
  if (kind === 'school_call') {
    if (!/课程|教学|教育|科创|研学|办学|培养|校中校|育人|实践基地/.test(evidence)
      || !/招募|征集|邀请|遴选|招标|比选|申报|报名|招选|招引/.test(claim('status')?.quote || '')
      || !/机构|企业|公司|单位|合作方|合作伙伴|承办方|运营方|服务商|供应商|社会组织|法人|旅行社|教育团队/.test(claim('eligibility')?.quote || '')) return null;
  }
  const closing = assessment.claims.filter(item => item.field === 'deadline');
  if (closing.some(item => !/截至|截止|结束|期限|报送|提交|申请|申报|报名|之前|日前|前将|不晚于|最迟|受理|至/.test(item.quote))) return null;
  const deadlines = remaining(closing.map(deadlineInfo), today, now);
  if (closing.length && !deadlines.length) return null;
  const deadline = deadlines[0]?.value || null;
  const deadline_date = deadlines[0]?.day || null;
  if (!recent && !deadline_date && (kind === 'school_call' || closing.length)
    && !/常年|长期有效|持续招募|滚动受理|每年|每月|自.{1,25}之日起/.test(proof)) return null;
  return { opportunity: kind, deadline, deadline_date, deadlines, eligibility: claim('eligibility')?.value || null,
    access: claim('access')?.value || null, support: claim('venue')?.value || claim('funding')?.value || null };
}

function details(item) {
  if (!KINDS[item.opportunity]) return [];
  const dates = item.deadlines?.length ? item.deadlines.map(entry => entry.display) : [item.deadline || '未核实到明确期限'];
  return [KINDS[item.opportunity], ...dates.map(text => '截止时间　' + text),
    item.eligibility && '适用对象　' + item.eligibility, item.support && '支持内容　' + item.support,
    item.access && '办理入口　' + item.access].filter(Boolean);
}

function activeOpportunities(db, today, mode, through = Date.now()) {
  const rows = db.prepare("SELECT record, subject_key FROM bloomtaxon_research_events WHERE mode=? "
    + "AND found_at<=? AND json_extract(record,'$.opportunity') IS NOT NULL ORDER BY found_at DESC LIMIT 120").all(mode, through);
  return currentOpportunities(rows.map(row => ({ subject_key:row.subject_key, item:JSON.parse(row.record) })), today, through);
}

function currentOpportunities(rows, today, through) {
  const seen = new Set();
  return rows.flatMap(({ item, subject_key }) => {
    if (seen.has(subject_key)) return [];
    seen.add(subject_key);
    if (item.deadlines?.length) {
      item.deadlines = remaining(item.deadlines, today, through);
      if (!item.deadlines.length) return [];
      item.deadline = item.deadlines[0].value;
      item.deadline_date = item.deadlines[0].day;
    }
    if (item.deadline_date ? item.deadline_date < today :
      Date.parse(today) - Date.parse(item.first_found) > (item.opportunity === 'school_call' ? 7 : 90) * 86400000) return [];
    return [item];
  }).sort((a, b) => (a.deadline_date || '9999').localeCompare(b.deadline_date || '9999')).slice(0, 12);
}

module.exports = { KINDS, PROMPT, schoolInvitation, opportunityFor, details, activeOpportunities, currentOpportunities };
