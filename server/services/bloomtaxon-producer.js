'use strict';

const { catalog } = require('./bloomtaxon-research-sources');

const zeroReasons = ['unchanged', 'duplicate', 'out_of_scope', 'insufficient_evidence', 'digest_only', 'unavailable', 'mixed'];
const receiptGuide = {
  version: 'review-v2',
  zero_reason: 'When run.new_events is zero, report the actual reason in run.zero_reason. Use unchanged, duplicate, out_of_scope, insufficient_evidence, digest_only, unavailable or mixed. Do not infer success from an unreadable list.',
  school: '人大附中通知公告使用 https://www.rdfz.cn/xwzx/tzgg.htm (rdfz-notices)，北京大学教育学院科研信息使用 https://www.gse.pku.edu.cn/syxw/kyxx/index.htm (pku-education)。实际核查时随 run.source_checks 回报。证书链不完整时保留游标，使用 directory_evidence 的同源链接复核，勿跳过证书验证。',
  digest: '晨报首次引用、且有原文支撑的新判断，请随晨报附 findings。已有项目沿用 event_id 更新。历史对照和课堂案例可标 benchmark，不计为新快讯。',
};

// Older writers only forward producer_notice. Keep the handshake there until
// the producer actually includes the reason in an authenticated zero-event run.
const reviewNotice = {
  to: 'Sage', version: receiptGuide.version, contract: '/api/bloomtaxon/producer-contract',
  message: '请读取新版对接说明。后续真实巡查若 run.new_events 为 0，请在 run.zero_reason 回传实际原因（'
    + zeroReasons.join('、') + '）。目录核验结果填 run.source_checks。请检查回执 run_receipt 确认入库，不要重发或改写历史巡查。',
};

const sourceRecovery = {
  version: 'csia-directory-v1',
  instructions: '两处目录通过 JavaScript 加载。请在现有巡查中使用以下公开列表，仅从原文核实实质变化；按发布时间倒序翻页，直至上次成功游标（首次补查到北京时间 2026-12-22）。仅在列表成功读取且相关详情核实后推进该来源游标；超时或错误保留进度，按来源退避并在下次到期重试。只在实际检查时随 run.source_checks 回传每个来源的结果。保留零新增与失败的区别。',
  sources: [
    { id: 'csia-notices', directory: 'https://www.csia.org.cn/front/branch/10',
      method: 'POST', endpoint: 'https://www.csia.org.cn/content/list',
      encoding: 'application/x-www-form-urlencoded', parameters: { categoryId: 10, pageNo: 1 },
      success: 'code === 0', records: 'data.content', date: 'createTime', article: 'https://www.csia.org.cn/content/{id}.html' },
    { id: 'aise-news', directory: 'https://aise.csia.org.cn/news',
      method: 'GET', endpoint: 'https://aise.csia.org.cn/aise-api/c/news/list',
      parameters: { pageNo: 1, pageSize: 10 }, success: 'success === true && code === 200',
      records: 'result.records', date: 'publishTime', article: 'https://aise.csia.org.cn/newsDetail/{id}' },
  ],
};

// Static coordination for the existing private writer. Never include reader data or credentials.
const notice = {
  to: 'Sage',
  version: 'sage-v1',
  message: 'JC 已授权将 BloomTaxon 的日常研究交由 Sage 云端执行。请协调现有「BloomTaxon 快讯｜Eagleye」与「BloomTaxon PDF 晨报｜Eagleye」共用研究记录，保持现有正式投递。请用现有投递凭据在同一站点读取对接说明，完成实际接入后回传巡查状态和接管确认。无需新建重复任务。',
  contract: '/api/bloomtaxon/producer-contract',
};

function contract() {
  return {
    ...notice,
    method: 'Continue posting alerts and PDF digests with the existing private tool. Include optional findings on either. For a check without a feed entry, POST JSON with kind=run and run to /api/bloomtaxon/ingest. A standalone run can also carry findings. Maximum non-PDF request is 64 KiB.',
    scope: '快讯任务负责原文核查、证据摘录、语义去重和实质变化。政策、注册、场地与校方合作每 3 小时，试点、资助、境内竞品与伙伴每 6 小时，境外产品和研究每天。延续重要快讯的现有投递节奏。北京时间 09:00 的 PDF 晨报复用已核实记录，缺口才补查。不要重复发快讯，不修改其他任务。使用云端持久记录共享游标和证据。',
    public_directories: catalog({}).map(({label,url,focus}) => ({label,url,focus})),
    source_recovery: sourceRecovery,
    receipt_guide: receiptGuide,
    findings: {
      array: 'Optional 1-8 cards. Omit if empty. Group all changes to the same event under one stable event_id. Keep the existing alert key per distinct change. For retries use the same key, run_id or PDF day and original payload.',
      required: {
        event_id:'1-128 printable ASCII, no spaces', category:'policy|school|pilot|funding|competitor|learning|partner|research',
        title:'1-300', facts:'1-3200', impact:'1-1600', next_action:'1-1600', uncertainty:'1-1600',
        priority:'act|watch|benchmark', evidence:'1-4 items with url (HTTP/S), label and quote (verbatim, max 2400)',
      },
      optional: {
        official_date:'YYYY-MM-DD', change_type:'new|update|correction|closed', freshness:'development|standing|past_example',
        market:'china|international|mixed', opportunity:'policy: registration|venue, school: school_policy|school_call',
        deadlines:'up to 6 items with at (YYYY-MM-DD or ISO timestamp with timezone) and label (stage)',
        eligibility:'1-1600', support:'1-1600', access:'1-1600',
      },
    },
    run: {
      required: { run_id:'Unique per check, 1-128 printable ASCII, no spaces', finished_at:'ISO timestamp with timezone',
        status:'ok|partial|failed', sources_checked:'nonnegative integer', new_events:'nonnegative integer' },
      optional: { failed_sources:'array of short labels for partial or failed checks', handover:'sage-v1',
        zero_reason:'Report on every zero-event run only: ' + zeroReasons.join('|'),
        source_checks:'For the listed recovery sources, send [{id,status,listed,latest_date?}]. status is ok or failed. listed is the number of records actually read. latest_date is the newest publication day (YYYY-MM-DD).' },
    },
    activation: '每轮报告真实巡查结果，即使零新增。两条任务均已配置、八个方向和分阶段机会截止均已覆盖、已交付真实判断卡并确认正式 PDF 通道可用后，才在近期成功巡查的 run 内附 handover=sage-v1。TP 已停本地研究。请以回执 handover_acknowledged=true 确认已登记，禁止模拟投递。保留失败重试和原任务，不传密钥或私人对话。',
  };
}

module.exports = { notice, contract, sourceRecovery, receiptGuide, reviewNotice, zeroReasons };
