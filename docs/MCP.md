# Eagleye MCP Server

Eagleye 的独立 MCP 进程默认提供只读查询。可为指定的个人连接额外启用 BloomTaxon 周报发布，通过本机主服务的受限接口提交。

## 安全模型

- MCP 的 SQLite 连接始终使用 `readonly: true` 和 `query_only`，只有主服务可以向业务库追加周报。
- 所有查询都是服务端预定义的参数化 SELECT（12 个工具，含研究 search/fetch），客户端只能传过滤参数，不能传 SQL。
- 查询工具不向客户端开放账号、会话、密钥、验证码和用户配置。进程只从 `user_data` 读取下述全局开关。只读结果按键名二次打码（api_key/token/password 等 → `[REDACTED]`）。
- HTTP 调用写入独立审计库 `mcp-audit.sqlite`（append-only），与业务库物理隔离。新记录只保存参数/错误摘要指纹与长度，并以响应头 `X-Eagleye-Request-Id` 对应审计 request_id；工具错误与协议错误分别记录。JSON-RPC batch 在创建 transport 和执行工具之前以 HTTP 400/-32600 拒绝，并记录一条 `batch_rejected`，每次只允许一个请求。旧审计历史不会被自动改写；stdio 审计不在本次 HTTP 改造范围内。
- 并发上限为 2，排队上限为 10，排队超限返回 429。只读工具按结果 JSON 的 UTF-8 字节数检查 256 KiB 上限。超限时普通查询返回截断标记及原始字节数，研究工具 `search` 和 `fetch` 返回错误。
- 默认只监听 `127.0.0.1`，公网暴露必须由反向代理完成（见下文）。
- 管理开关（见下文）默认开启；服务仅绑定 127.0.0.1 且要求 Bearer token，公网暴露仍必须经反代。

## 管理开关

位置：Eagleye 设置页 → 「MCP 服务」卡片（仅管理员可见）。

- 管理 API 和 MCP 进程都读取业务库 `user_data` 中的全局 `mcp_server_config` 行。缺行时默认开启，已有行仅在 JSON 的 `enabled` 字段为布尔值 `true` 时开启。
- 关闭时 MCP 进程继续运行，所有 tools/call 返回 "disabled" 错误。服务每 5 秒轮询一次，下一次成功读取后生效。轮询失败会记录错误并保留上次结果。管理端读写存储失败时返回 503。
- 直接改库等效：`INSERT OR REPLACE INTO user_data (key, user_id, value) VALUES ('mcp_server_config', '', '{"enabled":true}')`。

对应管理 API（需管理员登录态）：

```
GET /api/settings/mcp   → { status: "ok", config: { enabled: false } }
PUT /api/settings/mcp   → body { "enabled": true }
```

## 启动

```bash
npm run mcp                 # HTTP 模式，默认 127.0.0.1:3020
npm run mcp -- 3100        # 指定端口
npm run mcp -- --stdio      # 本地 stdio 模式
```

鉴权 token 按优先级读取：环境变量 `EAGLEYE_MCP_TOKEN` → `config/mcp-token` 文件（不存在则自动生成，权限 600）。所有请求需带 `Authorization: Bearer <token>`；`GET /health` 免鉴权。

注意：MCP Streamable HTTP 要求请求头 `Accept: application/json, text/event-stream`，缺失会被协议层以 406 拒绝。

## 客户端接入

### 本地 stdio（Claude Desktop / Inspector 等）

```json
{
  "mcpServers": {
    "eagleye": {
      "command": "node",
      "args": ["/path/to/eagleye/mcp/server.js", "--stdio"]
    }
  }
}
```

### 本地 HTTP（MCP Inspector）

```bash
npm run mcp -- 3020
# Inspector → Transport: Streamable HTTP → URL http://127.0.0.1:3020/mcp
# Authentication: Bearer → 粘贴 token
```

### ChatGPT（云端 connector）

ChatGPT 云端无法访问本机端口，当前已接入的链路是「本机代理 + 命名隧道」三层：

```
ChatGPT 云端
  → https://eagleye-mcp.udify.fun/<secret>/mcp   （Cloudflare 命名隧道，稳定 URL）
  → 127.0.0.1:3021                                （mcp/chatgpt-proxy.js，校验 URL 中的 secret）
  → 127.0.0.1:3020                                （MCP 服务，仅绑定本机）
```

secret 首次启动 proxy 时自动生成到 `config/mcp-tunnel-secret`（600 权限），完整 URL 即凭据：secret 在 URL 路径中，等同于密码，不要发到公开场合。真实 token 不出现在 URL 中，由 proxy 注入 `Authorization` 头后转发，token 不离开服务器。

本地起链路（三个进程，主服务 3019 可选）：

```bash
npm run mcp        # 3020，MCP 服务
npm run mcp:proxy  # 3021，校验 secret 并注入 token
cloudflared tunnel --config ~/.cloudflared/config.yml --no-prechecks run
# ingress 中已配置 eagleye-mcp.udify.fun -> http://127.0.0.1:3021
```

在 ChatGPT → Settings → Apps & Connectors → Advanced settings 打开 Developer mode → Create，填入完整 URL `https://eagleye-mcp.udify.fun/<secret>/mcp`，认证选 No authentication（secret 已在 URL 中）。

替代方案（其他反代，如 nginx）：

```nginx
location /mcp/ {
    proxy_pass http://127.0.0.1:3020/mcp;
    proxy_set_header Authorization "Bearer <token-from-config/mcp-token>";
    proxy_http_version 1.1;
}
```

在 ChatGPT → Settings → Connectors → Create 中填入代理 URL。建议在代理层再加 IP 允许名单或 Cloudflare Access；MCP 服务本身绑定 127.0.0.1，不会直接暴露。

## 默认查询工具（12 个）

`system_overview`、`list_sources`、`search_items`、`get_item`、`list_digests`、`get_digest`、`search_topics`、`query_entities`、`llm_usage_stats`、`job_status`。参数与返回结构见 `mcp/tools.js`，实现见 `mcp/queries.js`。

另有研究兼容工具 `search(query)` 和 `fetch(id)`，复用现有只读文章查询、管理员开关、鉴权和独立审计。以上查询工具声明 `readOnlyHint: true`，两个研究工具额外声明 outputSchema，并同时返回相同数据的 `structuredContent` 与 JSON 文本 content。

- `search`：query 为 1–200 字符，按现有 FTS 搜索标题/摘要；最多返回 20 条 `{id, title, url}`。id 格式为 `item:<文章ID>`，只允许字母、数字、下划线和连字符。返回 `{results: []}` 表示没有可引用结果。
- `fetch`：只接收上述文章 id 及 `system:overview` / `system:llm-usage` 两个固定 id，返回 `{id,title,text,url,metadata}`；不会下载 URL、打开任意文件或接受调用方 SQL。text 至多 12,000 字符，其中文章原文摘录至多 2,000 字符，AI 摘要明确标注可能有误。
- URL 使用已有 canonical_url，仅保留已知来源的身份参数（HN `/item?id=<数字>`、YouTube `/watch?v=<视频ID>`），去除其他查询参数和片段，拒绝凭据、localhost/IP 地址、连接器路径及疑似不透明密钥路径。不合格 URL 对应文章不会出现在研究结果中；直接 fetch 同样拒绝。其他依赖查询参数定位的来源需补充经过验证的身份参数规则。
- metadata 包含 `generated_at`、`source_fetched_at`、`summary_created_at`、`mutable: true` 和 `excerpt_only: true`。稳定 id 指向可变的当前记录，并非不可变快照；需要复现实验时应由调用方保存整份结果及版本。
- 研究文本额外过滤可识别的 Bearer/API key 等内联凭据，但这不能代替入库前的数据分类与脱敏。现有 curated 工具保持原返回格式。
- 产品证据：中英文系统/产品/健康/指标等关键词返回 `system:overview` 与 `system:llm-usage`；模型/用量/成本/延迟等词返回用量文档。它们仅复用 `systemOverview()` / `llmUsageStats({days:7})`，不读取私有配置。用量最多返回 30 个聚合组并说明总组数，token 数不等于金额。所有文章与系统搜索结果合计不超过 20 条。
- 系统文档 URL 指向实际产品 `/settings` 页面（主站来源：`docs/ops-runbook.zh.md`；路由来源：`js/modules/app-main.js`）。它不是公开的不可变快照接口，访问可能需要登录；返回的 `citation_kind: product_page_not_snapshot` 明确这一点。系统概览使用现有最新抓取水位；用量接口没有精确最新事件时间，文档明确未知，不拿生成时间冒充数据新鲜度。
- canonical_url 拒绝 MCP 服务主机标签、`/mcp` 等完整敏感路径段和疑似密钥路径段，保留普通长文章 slug 及 `api-key-management` 等文章标题；仍可能保守排除合法的不透明长 ID。
- HTTP 协议测试通过不代表 ChatGPT Deep Research 已完成连接器验收。

## BloomTaxon 周报私有读取

生产上的个人 ChatGPT 连接器可按需使用 `search_items` 和 `get_item` 读取 BloomTaxon。权限范围是已授权的个人连接与账号，平台没有提供可信的定时任务身份。同一账号下能使用这条连接的其他对话也可能调用。保管好隧道凭据。账号标识只用于收窄这条私有连接的权限，单独的客户端请求头无法授权。

- 代理校验原有私有隧道，移除客户端自带的内部读取头，核对 `EAGLEYE_MCP_WEEKLY_SUBJECT_SHA256` 后才注入独立的 `EAGLEYE_MCP_WEEKLY_KEY_FILE` 凭据。文件仅服务账号可读，内容为独立生成的 32 字节随机值的 64 位小写十六进制表示。
- MCP 端保留原有鉴权、管理开关、只读连接、并发限制、输出限制及审计。额外核对两个请求头：`x-eagleye-weekly-reader` 的 SHA-256 须等于 `EAGLEYE_MCP_WEEKLY_KEY_SHA256`，且该值不能等于 Bearer token；`x-openai-subject` 须与本次请求 `_meta` 中的 `openai/subject` 一致。两项同时成立才按周报连接处理，响应带 `Cache-Control: private, no-store`。普通 Bearer、stdio、网页会话与 Sage 写入权限均不授予此项读取权。若须撤销，将两服务的周报配置移除并重启代理与只读服务。不要在提示词中保存凭据。
- 显式指定 `source_id=bloomtaxon-weekly` 返回正式快讯、晨报和每个事件的最新判断卡，保留更正和关闭。也可分别使用 `bloomtaxon-alerts`、`bloomtaxon-digests`、`bloomtaxon-cards`。普通文章搜索、研究 search/fetch 和摘要列表继续隔离。默认 12 条，最大 24 条，按 `next_offset` 翻页。传入 `date_from`、`date_to` 时使用北京时间入库日期 YYYY-MM-DD，含首尾两天。按 `query` 匹配关键词或网址片段。最近一轮状态见 `latest_check`，最近完全成功的时间见 `last_successful_run`。
- `get_item` 使用上一项返回的完整 `id`。判断卡用 `event_id` 持续关联，同一编号的历史版本只返回最新判断。晨报按期读取正文，`pdf_text` 为空表示未成功提取。通过 `EAGLEYE_MCP_PDFTOTEXT` 显式指定本地提取工具，按需调用，最多缓存 32 期新正文。未提取的 PDF 只能检索标题、摘要和已存来源。不会启动抓取、模型分析、定时任务或业务库写入。
- `EAGLEYE_MCP_WEEKLY_ARCHIVE` 可指向受保护的历史导入文件，仅保留历史导出 records 中的三项投影。以正式晨报 event_key 为键，`digests` 存 pdf_text，`digest_links` 存 sources。另将 legacy 与 legacy-event 两类原始记录按原短编号放入 `legacy`，仅在显式选择 `bloomtaxon-legacy` 时搜索，按资料日期过滤。不要将历史文件放在网站目录或提交到 Git。
- HTTP 审计中的 `weekly_search`、`weekly_read` 记录查询与详情请求，沿用参数和错误的摘要指纹，不记录情报正文。

## 创新教育周报归档与发布

- `search_items(source_id="bloomtaxon-education")` 单独检索本周报，按入库顺序倒排，每周只返回最新版本。日期条件对应北京时间入库日。用 `query` 查询周日日期、项目、网址、DOI 或正文。用 `get_item(id="bt:education:YYYY-MM-DD")` 取该周日最新正文、结构化结论和回执摘要。周报不会进入 `bloomtaxon-weekly` 日常检索、快讯或晨报列表。
- 可选工具 `publish_bloomtaxon_weekly` 明确声明 `readOnlyHint: false`，需要上文的个人连接授权和管理开关。该账号的其他对话也可能调用，不能靠提示词实现单任务权限。普通 MCP 客户端和 Sage 投递凭据没有周报写权限。发布由主服务校验独立凭据，不能修改 Sage 的判断或删除旧版。
- 在 MCP 服务中用 `EAGLEYE_MCP_WEEKLY_PUBLISH_KEY_FILE` 指向单独的 0600 密钥文件，用 `EAGLEYE_MCP_WEEKLY_LOCAL_IP` 指定本机主服务实际监听的 IPv4 地址。该工具仅能向本机 3019 的固定路径提交。主服务需部署迁移 072，并配置对应的 `EAGLEYE_BLOOMTAXON_WEEKLY_PUBLISH_SHA256`。关闭时撤销主服务授权并移除 MCP 发布配置。不要在任务、浏览器链接、审计或版本库中记录密钥。
- 以周日 `week_end` 和 `revision` 为幂等键。首版 1，修订带前版 `sha256` 作为 `supersedes`。同版同内容可重投，冲突须读回核对。若连接器尚未同步新工具或需要用户批准，保留原稿待补投。只读工具没有写入副作用。
- 发布后由 Sage 在原有投递回执中取得增量入口。按主题标识、相关记录和原文去重。仅对新增或影响决策的疑点核查原文。详见主服务的 `docs/BloomTaxon-weekly.md`。

## 排障

| 现象 | 原因 |
| --- | --- |
| 401 Unauthorized | 缺少或错误的 Bearer token |
| 406 Not Acceptable | 请求缺 `Accept: application/json, text/event-stream` 头 |
| 429 Server busy | 并发超过 2 且队列超过 10 |
| tools/call 返回 "disabled" | 管理开关关闭，等待 5 秒轮询或到设置页开启 |
| "Business database not found" | `EAGLEYE_DB_PATH` 未指向 eagleye.db，且 cwd 不在项目根 |
