'use strict';

const { catalog } = require('./bloomtaxon-research-sources');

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
      optional: { failed_sources:'array of short labels for partial or failed checks', handover:'sage-v1' },
    },
    activation: '每轮报告真实巡查结果，即使零新增。两条任务均已配置、八个方向和分阶段机会截止均已覆盖、已交付真实判断卡并确认正式 PDF 通道可用后，才在近期成功巡查的 run 内附 handover=sage-v1。TP 已停本地研究。请以回执 handover_acknowledged=true 确认已登记，禁止模拟投递。保留失败重试和原任务，不传密钥或私人对话。',
  };
}

module.exports = { notice, contract };
