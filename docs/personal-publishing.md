# Eagleye 个人创作

这条流程把阅读时的选择和批注，接到公众号文章与小红书图文草稿。内容由本人选材、修改和确认；生成与导出都不会向公域账号发送内容。

## 使用入口

1. 在首页或顶栏打开「编辑模式」。信息卡片出现「选入本次稿件」「我的看法」和可选的原文摘录。
2. 留下自己的理解、兴趣或审美判断。批注自动保存；保存失败会显示错误和重试入口。批注和收藏彼此独立。
3. 勾选一条或多条卡片。可以跨页面、跨日期组合，每篇最多 20 条。底部工具栏显示已选数量。
4. 点击「组合成稿」，或进入导航中的「创作」（`/publishing`）。调整素材顺序、批注、摘录和整篇想说的话。
5. 点击「一键生成两份图文稿」。页面会显示写稿和配图进度，刷新后可从草稿列表继续查看。生成完成时，公众号文章已插入配图，小红书首图已带同一张插图，其他图卡可各自配图。
6. 在「配图」区生成新插图、挑选原文图片，或上传自己的图片。写稿失败可用保存的素材重试，配图失败可保留文字并单独重试配图。已有草稿也可以直接补图。每篇最多12张，每张上传文件不超过8 MB。
7. 修改公众号和小红书的文字。在公众号配图上直接换图，或修改图片位置和说明。小红书可逐张选图，选择完整显示或铺满图框。保存后预览。
8. 点「下载两平台图文包」同时取得公众号 HTML、Markdown、图片和小红书 PNG 图卡、配套文案。两个平台也可分别下载。图片保存在 Eagleye 中，导出不依赖外部图片链接。平台可能过滤粘贴图片，可从图文包上传图片；纯文字和富文本复制仍可使用。

选择会保存在当前账号的工作区，草稿保存生成时的素材与批注快照。之后修改卡片批注不会悄悄改变以前的草稿。

卡片批注会自动保存；成稿和写作偏好需要点击保存，生成与导出前也会保存相应内容。尚未提交的成稿修改会在同一浏览器标签页内暂存，切换站内页面后仍可返回继续编辑；刷新或关闭标签页前应先保存。

一条素材也可以生成短篇。小红书图卡按信息量生成1至6张，每张标题最多40字、正文最多200字，可以添加、移除和上移。图卡内容太多或空行太多时，会提示缩短或拆分，而不裁掉正文。

## 本人的风格

创作页可编辑写作偏好和本人的文字样本。可以从少量真实批注开始，不需要先准备大量文章。

「我的写作偏好」里的「行文风格」可切换到「葬AI · 锐评观察」。选定后保存偏好，或直接生成新稿。该风格把一个反常细节发展成有证据的判断，仍以你的批注和明确偏好为准。已经保存的草稿可以继续编辑。[样本分析与组件取舍](personal-publishing-styles.md)

只有主动将成稿收录为风格样本，才会把它加入后续写作参考。未确认的 AI 初稿不会自动成为本人的文风。

来源内容、批注和样本有不同用途：来源支撑事实，批注提供本人的判断，样本提供表达节奏。样本中的经历不得搬进新文章。缺少正文的条目会提示证据不足，不能写成亲测、已验证或确定的因果结论。

## 组件与运行

- 写作规则：仓库内固定快照的 `op7418/Humanizer-zh`，以及 `shir-danishyar/humanize` 的文风校准方法。许可与来源在 `vendor/publishing/`，各文件的上游 Git blob SHA 记录在 `manifest.json`。
- 文案模型：默认沿用 Eagleye 的 LLM provider/pool。可用 `EAGLEYE_PUBLISHING_TEXT_MODEL` 为创作指定现有网关的文本模型，沿用 `LLM_*` / `OPENAI_*` 的基址与密钥。
- 公众号排版：`markdown-it`、`sanitize-html`、`juice`。
- 图片处理：`sharp` 识别、旋转、缩放并重新编码上传和导入图片；`cheerio` 从所选原文提取候选图片；`ipaddr.js` 用于公网地址校验。原文不能公开读取或没有图片时显示说明，可以改用上传或生成。
- AI 插图：复用现有网关的 OpenAI 兼容 Images API。设置 `EAGLEYE_PUBLISHING_IMAGE_MODEL` 为网关实际支持的图像模型；基址和密钥默认沿用 `LLM_*` / `OPENAI_*`，也可通过 `EAGLEYE_PUBLISHING_IMAGE_BASE_URL`、`EAGLEYE_PUBLISHING_IMAGE_API_KEY` 单独配置。凭据只保留在服务端，未配置时上传与原文图片仍可用。
- 小红书图卡：`@resvg/resvg-js` 将图片和文字共同排版生成 PNG，`jszip` 打包。AI 插图有明确标识，原文图片保留来源，配图不作为事实证据。
- 中文字体与主题细节见 [组件说明](personal-publishing-components.md)。

安装使用仓库原有 Node.js 要求（Node 22.21+ 或 24.5+）和 `npm ci`。服务启动时会应用新增数据库迁移。启动命令仍为 `node server.js <port>`；数据库路径沿用 `EAGLEYE_DB_PATH`。

开发分支不能直接对正在运行的生产数据库启动第二个完整服务：Eagleye 启动会恢复任务并启用原有后台服务。运行与部署沿用 [ThinkPad 操作说明](../deploy/thinkpad/README.md)，检查后台任务结束后再切换正式服务。生产入口为站内「创作」（`/publishing`）。

## 独立体验入口

个人验收使用 `EAGLEYE_PUBLISHING_PREVIEW=1`，并将 `EAGLEYE_DB_PATH` 指向通过仓库在线备份工具取得的真实数据副本。必须先准备好副本，不能指向生产数据库。用不同端口启动，复用原有模型配置所需的环境变量，不复制支付或邮件凭据。

体验模式保留账号登录、阅读、选材、批注、成稿及导出；关闭启动时的采集、任务恢复、调度和支付回调队列处理。除阅读标记、收藏和个人创作外，其余写接口不开放。页面会显示体验版标识，登录使用独立 Cookie，避免与同一主机的正式站点互相覆盖。

体验版沿用快照时的账号与素材。批注、选择和草稿持久保存在体验数据库，后续重启仍会保留；正式站点的新素材不会自动同步进来。体验结束后的草稿迁移应单独处理，不能用体验数据库覆盖生产数据库。

体验服务使用独立的 systemd 用户单元和端口，实际地址由私有部署配置提供。数据与仅本机可读的运行配置放在代码仓库外。查看状态或停止体验时只操作该独立单元。

## 输出边界

公众号输出为可编辑文章、内联样式 HTML 和 Markdown。小红书输出为文案和 PNG 图卡 ZIP。外部账号授权、平台草稿箱上传与直接发布不属于此轮接口；可以用平台后台完成发布。

真实素材的观点、文风和版式由使用者验收。语法、依赖加载和基础接口检查不代表内容已通过验收。

交付检查限于变更文件的语法与静态检查、依赖加载、字体可用性、服务启动和必要功能连通。体验入口使用真实数据副本，由本人选择素材并验收生成、复制和图卡版式效果；不以模拟内容代替验收。正式部署按已授权的上线流程，在备份完成且采集任务空闲后应用新增迁移。

## 生产交接记录

2026-11-17（UTC），功能提交 `58a83ab` 合并到 `main` 并部署为独立的生产发布目录。已应用迁移 `058_publishing.sql` 和 `059_publishing_images.sql`，保留原有生产数据，并将体验版的个人创作批注、草稿、图片和工作区迁入对应账号。正式站 `/publishing` 已成为编辑入口；独立体验服务已停止，体验数据库保留。

基础检查确认生产页面、配图读取、带图公众号 HTML 和小红书 PNG 包可用。文风、选图与版式仍由本人验收。回滚所需的上一发布目录、上线前数据库备份与部署记录保存在主机私有运维目录，不进入仓库。

## 自助绑定与发布

「个人创作」「每日 arXiv 精选」与「发布与账号」向已验证邮箱的 Eagleye 用户开放。稿件、连接凭据和发布回执按用户隔离。

1. **X 和 LinkedIn** 在「连接 X 或 LinkedIn · Buffer 免费版」点「通过 Buffer 授权」，使用本人的 Buffer 账号。在 Buffer 添加对应频道后，返回 Eagleye 点「同步 X / LinkedIn 频道」。LinkedIn 可发布单条图文，发布前可修改正文。已有频道会随授权一起同步。站点启用了共用 OAuth 时，日常用户可直接授权。未启用共用 OAuth 的部署可使用个人 Buffer API Key。
2. **微信公众号** 在微信公众平台的「设置与开发」找到公众号 AppID、AppSecret 和 IP 白名单。只需填写 AppID 和 AppSecret，备注名可选。如果收到 `40164`，把微信返回的 Eagleye 出口 IP 加入白名单后重新验证。连接后可以再次验证草稿箱查询和已发布列表查询。首次可存入草稿箱核对排版，之后具备发布接口权限的账号可以直接提交。若微信允许存草稿但拒绝发表，发布记录会保留草稿，并提供公众号后台入口。
3. **小红书** 填本人账号的昵称或备注，选择该发布目标生成图文。手机浏览器支持文件分享时，在「发布记录」点「分享图卡到小红书 App」，在系统菜单选择小红书并在 App 内确认。如果系统或 App 只接收图片，可复制标题、正文和话题。桌面用户可下载原有图文包。分享成功只表示素材已移交，发完可回填笔记链接。小红书开放平台的 `write_notes` 目前仍在规划，分享开放平台也暂停新接入。
4. **B 站专栏** 站点配置获批应用后，点「授权自己的 B 站账号」，提交时选择平台返回的子分类。支持图文专栏投稿。平台受理后会显示审核状态入口，作者可在 B 站看到稿件公开后回到 Eagleye 确认。

选材和批注后点「生成并发布」，依次选本次的写作风格、发布渠道和发布时间。每次选择的风格跟随这份稿件，写作偏好中的默认值仍供后续使用。也可以先生成，审稿后点「发布当前稿件」。自动渠道可立即或定时提交，时间按使用设备所在时区解释。小红书交接生成完即可操作。发布记录区分平台受理、正式发布、草稿箱与图文交接。遇到平台写入结果未知时，先在平台后台核对已有回执。

部署时应用发布数据库迁移至 `063_publishing_channels.sql`，在服务器的私有配置中设置 `EAGLEYE_PUBLISHING_CREDENTIAL_KEY`（首次用 `openssl rand -base64 32` 生成，备份并长期保留）与 `EAGLEYE_PUBLISHING_PUBLIC_URL`（网站 HTTPS origin）。用户凭据以所有者绑定的 AES-256-GCM 密文存储。

Buffer OAuth 可选配置为 `EAGLEYE_PUBLISHING_BUFFER_CLIENT_ID` 与 `EAGLEYE_PUBLISHING_BUFFER_CLIENT_SECRET`。在 Buffer「Settings → API → App Clients」创建 Private Client，勾选 `account:read`、`posts:read`、`posts:write`，授权时同时请求 `offline_access`。回调地址为网站 HTTPS origin 加 `/api/publishing/social/buffer/return`。直连 X 回调路径为 `/api/publishing/social/x/return`。Buffer 通过限时签名 URL 读取此次提交的配图，其他稿件和原始工作区接口需要登录。

B 站开放平台应用需要通过审核，开通 `USER_INFO`（用户公开资料）与 `ATC_BASE`（专栏稿件管理），在站点私有配置中填写 `EAGLEYE_PUBLISHING_BILIBILI_CLIENT_ID` 和 `EAGLEYE_PUBLISHING_BILIBILI_APP_SECRET`。登记回调 `/api/publishing/social/bilibili/return` 的完整 HTTPS 地址。

实现参考

- 社区的手机分享实践把图片文件交给系统菜单。Eagleye 先从当次图文包预取图卡，再在用户点击时调用 Web Share API，避免异步读文件消耗分享所需的手势。平台登录和最后确认由用户在 App 内完成。 [开源参考](https://github.com/tlk2367926823-ship-it/23) · [Web Share API](https://developer.mozilla.org/en-US/docs/Web/API/Navigator/share)
- 社区的小红书浏览器工具依赖已登录的创作者后台，适用于可控制浏览器的本地流程。独立的创作中台直接保管各用户的登录态会增加会话维护与账号隔离成本。 [xiaohongshu-mcp](https://github.com/xpzouying/xiaohongshu-mcp)
- B 站开放平台提供官方签名参考和专栏投稿接口。应用授权、审核回执与公开状态分别处理。 [签名参考](https://github.com/bilibili-openplatform/SignatureAlgorithm_DotnetDemo) · [专栏投稿](https://open.bilibili.com/doc/4/b14b77b6-8889-8c8b-2e83-17c5a4c550fb)

官方参考

- [微信草稿箱](https://developers.weixin.qq.com/doc/subscription/api/draftbox/draftmanage/api_draft_add.html) · [微信发布](https://developers.weixin.qq.com/doc/service/api/public/api_freepublish_submit.html)
- [Buffer 连接 X](https://support.buffer.com/en-us/articles/using-xtwitter-with-buffer-nA84XnWtuU)
- [小红书开放平台授权范围](https://openaccount.xiaohongshu.com/docs/scope) · [小红书分享开放平台](https://agora.xiaohongshu.com/)
