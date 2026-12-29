# 文档索引

## 当前版本

| 文档 | 给谁看 | 内容 |
|---|---|---|
| [USER-GUIDE.md](USER-GUIDE.md) | 使用者 | 按键、设置页每一项、三种模式、左侧栏入口、常见问题 |
| [CONFIGURATION.md](CONFIGURATION.md) | 使用者 / 维护者 | 全部配置项的默认值与范围，三种模式的取值与切换规则 |
| [PRIVACY.md](PRIVACY.md) | 使用者 | 发送给模型的内容、本机文件、删除方法 |
| [ARCHITECTURE.md](ARCHITECTURE.md) | 维护者 | 两半结构、请求流程、协议、扩展点、落盘文件、构建方式 |
| [DEVELOPMENT.md](DEVELOPMENT.md) | 维护者 | 构建、测试、端到端验证、调试入口、排查 |
| [RELEASE.md](RELEASE.md) | 维护者 | 版本信息、发布文件、启用到日常 profile 的步骤与回退 |
| [COMPATIBILITY.md](COMPATIBILITY.md) | 使用者 / 维护者 | 安装版本范围、实测宿主、原生编辑器适配与历史契约矩阵 |
| [VALIDATION-DISPLAY-SESSION.md](VALIDATION-DISPLAY-SESSION.md) | 使用者 / 维护者 | 显示、会话同步、撤销和输入法的验证与边界 |
| [../CHANGELOG.md](../CHANGELOG.md) | 所有人 | 版本变更 |

## 历史记录

这些文件记录各阶段当时的取证、验证和决策，按写作时的状态保留，不随版本更新。其中的版本号、设置页名称（旧称“下一条消息”“预测”）和“尚未启用”等表述以当时为准。

| 文档 | 阶段 | 内容 |
|---|---|---|
| [p0-host-contract.md](p0-host-contract.md) | P0 | Host 侧扩展点的逐项取证 |
| [p0-client-contract.md](p0-client-contract.md) | P0 | 浏览器侧扩展点、输入框与 slot 的逐项取证 |
| [p0-load-verification.md](p0-load-verification.md) | P0 | 隔离 profile 的最小装载与可复现步骤 |
| [VALIDATION.md](VALIDATION.md) | P1 | 无模型交互矩阵的验证结果 |
| [VALIDATION-P2P4.md](VALIDATION-P2P4.md) | P2–P4 | 模型链路、120 条合成样本评测、真实模型试用 |
| [OPTIMIZATION-BATCH1.md](OPTIMIZATION-BATCH1.md) | 0.2.x | 结果记录、上下文配额、脱敏误伤、回合复核、重派发 |
| [OPTIMIZATION-BATCH2.md](OPTIMIZATION-BATCH2.md) | 0.2.x | 失焦补发、建议有效期、重试、长建议显示 |
| [OPTIMIZATION-BATCH3.md](OPTIMIZATION-BATCH3.md) | 0.2.x | 真实会话回放、提示词 v3、语义过滤、固定快模型 |
| [OPTIMIZATION-BATCH4.md](OPTIMIZATION-BATCH4.md) | 0.2.x | 方向键采纳、冲突检测、回合事实摘要 |

评测数据与报告在 [`../eval/`](../eval/)：`fixtures.deidentified.jsonl` 是纯合成样本；`replay-*.json` 是真实会话回放的指标，只有哈希标识和分数，不含对话文字。

<a id="handoff-map"></a>
## 协作与规格映射

[AGENTS.md](../AGENTS.md) 为接手入口。现有 ARCHITECTURE、CONFIGURATION、PRIVACY、COMPATIBILITY 承担 SPEC 职责，DEVELOPMENT 和专题 VALIDATION 提供验收要求；本页现有“历史记录”继续承担 LOG-INDEX 职责，CHANGELOG 保持版本变更定位。

<a id="maintenance-log"></a>
## 维护记录索引

| 记录 ID | 日期 | 行为 | 原记录 | 状态 |
| --- | --- | --- | --- | --- |
| 20261229-wave-24-378kb-redteam-aria-intel8 | 2026-12-29 | Wave 24A–24D `382,381 B` 极简包（`-41.7%` / `0 NUL`）、红队 P0/H1–H4 清零、真 ARIA 1.2 Deck 与智能一致性修复：修复局部缩短器控制关键字/对象解构误拦截、平衡单行 `const`/`let` 合并、`null`/`void 0` 别名与低阈值字符串驻留（0 新增语言键）；修复转义 JSON `\"value\"`、正向 K8s `'''` 尾行泄露、环境变量/K8s/CLI/命令白名单/伪代码引用/`openLoopTarget`、不可见 Unicode、`isNegatedAt` `and`、批准检测/代选、`results-log` `Object.hasOwn`、`budget-ledger` 热重载空原型迁移；修复 `peekHostCache` 锁/索引对齐/中止与权威失效、`srLiveRegion` `willSend` 与文案更新、Deck 兄弟 `<button>` 消除 `nested-interactive`、空筛选 Tab 陷阱、TDZ 修复与 `summary7d` 指标对齐；`npm run check` 722/722 与隔离 Web 双窗口 E2E 10/10 通过 | [Wave 24 382 KB、红队清零与真 ARIA 1.2 记录](maintenance/20261229-wave-24-378kb-redteam-aria-intel8.md#20261229-wave-24-378kb-redteam-aria-intel8) | 已自测与隔离 Web 实机验证，待用户桌面端实机验收 |
| 20261229-wave-23-395kb-redteam-intel7 | 2026-12-29 | Wave 23A–23D 突破 `<400 KB` 客户端包（`398,439 B` / `-39.3%` / `0 NUL`）、红队安全/并发加固与 ARIA 1.2：词法安全重复字符串驻留 + 2 字节短符号池 + 边界空格修复 + 删除 `fastHash128`（0 新增语言键）；H1–H8/M1–M7/L1–L3 脱敏/命令白名单/提示词/`atomic-json` 0600 LRU/`model-provider` 严格 JSON/`budget-ledger` 原型键防护与 `reserveBackups` 跨午夜清理修复/`results-log` `droppedCount` 计账；`peekHostCache` 临时预览保活、`storageCfgTimer` 尾触发与 `claimSend` 复核；`errorClass` 精准分流（`FAIL`→`test`、`cleanTestPass` 清理）、Deck ARIA 1.2 `combobox`+`listbox`、`srLiveRegion` 防刷屏与 `showRate`/10s Blob 撤销；`npm run check` 718/718 与隔离 Web 双窗口 E2E 10/10 通过 | [Wave 23 突破 400 KB、红队加固与 ARIA 1.2 记录](maintenance/20261229-wave-23-395kb-redteam-intel7.md#20261229-wave-23-395kb-redteam-intel7) | 已自测与隔离 Web 实机验证，待用户桌面端实机验收 |
| 20261229-wave-22-420kb-p1-intel6 | 2026-12-29 | Wave 22A–22D LZ77 V5 无 NUL 打包（`420,463 B` / `-35.9%` / `0 NUL`）、`typeof`/局部安全缩短、P1/安全加固、`errorClass` 分流与实机 E2E 回归修复：`PLAN_LIST_HEADER_RE` `/m`、混合文档+代码分句检测、命令白名单/脱敏/`openLoopTarget`/`prompt.js` 加固、`routeKeyFor` 与 `local-provisional:` 并发修复、`results-log` `droppedCount` 暴露与 `statWithRetry`；LZ77 V5（全局最低频 60 ASCII）+ `replaceTypeofChecks` 修复 + 保守局部缩短；Deck 无障碍、`srLiveRegion` 续写播报、`showRate`/`triggerBreakdown`/`copyFailed`/Blob 导出回退（+2 键×9 语言）；隔离 Web E2E 实机捕获并修复 `syncComposing` 与 `Number._pf` 回归；`npm run check` 711/711 与隔离 Web 双窗口 E2E 10/10 通过 | [Wave 22 LZ77 V5、P1 加固与实机 E2E 回归修复记录](maintenance/20261229-wave-22-420kb-p1-intel6.md#20261229-wave-22-420kb-p1-intel6) | 已自测与隔离 Web 实机验证，待用户桌面端实机验收 |
| 20261229-wave-21-438kb-redteam-intel5 | 2026-12-29 | Wave 21A–21D LZ77 V4（`438,544 B` / `-33.1%`）、跨标签/安全/语义深度加固、热路径 5.5x–7.1x 加速与体验闭环：修复 `CFG_REV_STORAGE_KEY` FNV-1a 哈希序缺陷、新增 `nmp.local-demote.v1` 软降权与 `local-provisional:` 续写/重试保活；修复 `RECALL_ERR_RE` 冲突覆盖与 Go `panic:`、Cookie/Bearer/K8s/URL/CLI 脱敏、跨语言角色头转义、`LGTM`/`truncate`/`never hesitate`/混合代码与分句选择防护；LZ77 V4（123 字母表 + CJK `len=1`）+ 微助手 + `NMP_MONO` 突破 `<440 KB`；`redactSecrets` 提速 **5.5x**（`0.151 ms`）、`isAskingHighImpactApproval` 提速 **2.3x / 7.1x vs 18D**（`1.874 ms`）；补齐 `settings.sourceContext`（+1 键×9 语言）与口径/阈值修正；`npm run check` 702/702 与隔离 Web 双窗口 E2E 10/10 通过 | [Wave 21 LZ77 V4、安全加固与热路径加速记录](maintenance/20261229-wave-21-438kb-redteam-intel5.md#20261229-wave-21-438kb-redteam-intel5) | 已自测与隔离 Web 实机验证，待用户桌面端实机验收 |
| 20261229-wave-20-lz77v3-430kb-redteam-intel4 | 2026-12-29 | Wave 20A–20D LZ77 V3 极致瘦身（`442,509 B` / `-32.5%`）、P1 安全/并发加固、智能引擎 v4 与跨标签同步：修复 `dpDist` 溢出、宏导入/K8s YAML/命令标志注入/语义问句/流式根键/临时预览边界；落地 LZ77 V3（122 字母表 + 15 SHORT2 + 12 SHORT3）、类型微助手与安全顶层标识符缩短；`handleDismiss` 降权、`context-builder` 末条有效召回与 pytest `::` ID、只读 Git 冲突与 PR 摘要规则、Deck 筛选高亮/计数与续写 `partial-cue`、`intentReversed` 可撤销洞察与 `src=`/`trig=` 比率、`CFG_REV_STORAGE_KEY` 跨标签同步（+3 键×9 语言）；`handleSessionState` `0.007 ms/call`、`contextReader.read` 热命中 `0.136 ms`（**60.8x**）；`npm run check` 694/694 与隔离 Web 双窗口 E2E 10/10 通过 | [Wave 20 LZ77 V3、安全加固与智能引擎 v4 记录](maintenance/20261229-wave-20-lz77v3-430kb-redteam-intel4.md#20261229-wave-20-lz77v3-430kb-redteam-intel4) | 已自测与隔离 Web 实机验证，待用户桌面端实机验收 |
| 20261229-wave-19-p0-redteam-15x-perf-ux | 2026-12-29 | Wave 19A–19D P0 崩溃清零、安全/并发加固、10x–60x 性能突破与 `<458 KB` 打包：修复 Deck 筛选框 `ReferenceError` 与 `too-long` 反馈；加固命令白名单/宏降级 `SOURCE_CONTEXT`/`handleSendClaim`/语义问句 fail-closed/`results-log` 微批/流式 fail-fast/K8s YAML 与 `lastVerified*`；`classifyDisplayDecision` 提速 **10.2x**（`1.244 ms`）、`contextReader.read` 热命中 `0.124 ms`（**60.9x**）；增量 base-36+LZ77 键表与 DP V2 LZ77 使 `lib/client.js` 降至 `457,951 B`（`-30.2%`）；新增 `Tab`/`Tab ↵` 与宽屏局部分词提示、`sourceStats`/`triggerStats`/`intentReversed` 遥测、`validatePinnedImport` JSON 导入盒（+8 键×9 语言）；`npm run check` 679/679 与隔离 Web 双窗口 E2E 10/10 通过 | [Wave 19 P0 加固、性能突破与体验升级记录](maintenance/20261229-wave-19-p0-redteam-15x-perf-ux.md#20261229-wave-19-p0-redteam-15x-perf-ux) | 已自测与隔离 Web 实机验证，待用户桌面端实机验收 |
| 20261229-wave-18-security-0ms-bundle-ux | 2026-12-29 | Wave 18A–18D 安全加固、`<440 KiB` V2 LZ77、0ms 临时预览、热路径 H1–H8 与体验升级：封堵 `SOURCE_CONTEXT`/回退直发漏洞与多子句语义绕过，加固 YAML/ENV 脱敏、转述过滤、`surfaceCache` 无原文与 1-RTT 校验；V2 UTF-8 LZ77 + ASI 安全压缩（18B `444,604 B`，18C 含全部新功能与 23×9 文案后 `465,522 B` / `-29.0%`）；depth-1 根键/类型流式 fail-fast、`local-provisional:` 0ms 临时预览与上游取消、H1–H8 热路径（`contextReader.read` 100 轮热命中 `0.159 ms` / `47.6x`，`handleSessionState` O(1) `0.010 ms/call`）；智能引擎 v3、微交互 2.0、零 RPC 快捷键沙盒、变量预览与 7 日遥测优化顾问；`npm run check` 664/664、隔离 Web 双窗口 E2E 10/10 通过 | [Wave 18 安全加固、0ms 预览与体验升级记录](maintenance/20261229-wave-18-security-0ms-bundle-ux.md#20261229-wave-18-security-0ms-bundle-ux) | 已自测与隔离 Web 实机验证，待用户桌面端实机验收 |
| 20261229-wave-17-hardening-200x-ux | 2026-12-29 | Wave 17A–17D 对抗加固、200x 增量性能与体验升级：LZ77 先压缩后转义+代理对安全+9 语言回环自检、语义/即时建议/账本/遥测/WeakMap 漏洞清零与 `originalIndices` 保真；O(delta) `surfaceCache`（30.3x warm / 12.0x +1 delta）、`trimMessages` `clipCache` 与早停（0.121 ms）、1-RTT `session.state` 顺带恢复缓存与自适应轮询、`domEnv` 分离与设置页叶子隔离、`@nmp-host-only` 剥离（`503,731 B` / `-23.2%`）；即时引擎 v2（10 条规则）、全场景 Deck 与 `📌` 一键固定（零正文跨重载提示）、宿主/客户端零云端偏好排序与 9 语言模板包+JSON 导入导出；修复实时 Web E2E 捕获的 `overlay.js` TDZ；`npm run check` 645/645 与隔离 Web 双窗口 E2E 10/10 通过 | [Wave 17 对抗加固与 200x 体验升级记录](maintenance/20261229-wave-17-hardening-200x-ux.md#20261229-wave-17-hardening-200x-ux) | 已自测与隔离 Web 实机验证，待用户桌面端实机验收 |
| 20261229-wave-16-perf-and-features | 2026-12-29 | Wave 16A–16D 100x 性能突破与旗舰特性：Host 热路径 LRU/零漏报预筛/BMP 快速路径（49.8x）/增量裁剪/单次 fsync 合并与 WeakMap 缓存；客户端 60fps 作用域监听/缓存光标度量/RTT 重叠与 LZ77+去缩进打包瘦身（655 KB → 492 KB，-25.0%）；新增零延迟上下文即时跟进引擎（`SOURCE_CONTEXT`）、`{cmd}/{file}/{error}` 动态固定短语宏、Deck 2.0（KV 友好意图转向/子串筛选/单条隐藏）与 4 格 Hero KPI + 7 日柱状图遥测看板（9 语言同步）；`npm run check` 623/623，基准 `tools/bench-perf.mjs` 与隔离 Web 双窗口 E2E 10/10 通过 | [Wave 16 100x 性能与旗舰特性记录](maintenance/20261229-wave-16-perf-and-features.md#20261229-wave-16-perf-and-features) | 已自测与隔离 Web 实机验证，待用户桌面端实机验收 |
| 20261227-wave-15-hardening | 2026-12-27 | 第 11 轮对抗审查与 Wave 15A–15C 升级：真实宿主 `requireSessionState` 下 `Ctrl+Z` 零 RPC/零发送复活与 `↺` 提示、弹层滚动条与 `1–9` 快捷键、词法压缩 Unicode/私有字段/对象字面量修复、固定短语行内编辑/批量粘贴与一键复制诊断、ReDoS 消除与元数据/结构名/CLI/K8s 脱敏精准化、Turn-0 不可变 Excerpt KV-Cache + 长程命令/待办召回、整环忽略降权与同义动词去重、O(1) 增量 `results-log.summary()` 与合并异步 `ledger.settle()`/`markShown()` 落盘；`npm run check` 610/610，隔离 DSH `0.4.0-rc.1` 双套 Web E2E 通过 | [Wave 15 对抗审查与全面 100x 加固记录](maintenance/20261227-wave-15-hardening.md#20261227-wave-15-hardening) | 已自测与隔离 Web 实机验证，待用户实机验收 |
| 20261227-wave-14-hardening | 2026-12-27 | 第 10 轮对抗审查与 Wave 14A–14C 升级：单遍词法压缩器 P0 修复、弹层 `1–5`/`Home`/`End` 与 `Ctrl+Z` 撤销复活及 FNV-1a 隐私哈希 MRU、9 语言按键图例、`.env`/CLI/K8s/驼峰脱敏与约束/反否定语义过滤加固、容量驱动 Excerpt KV-Cache + Turn-0 防饥饿、被动 `cacheOnly` 槽位与流式超时归类修复、两阶段异步预热与 Windows 465ms 抗锁读写；`npm run check` 598/598，隔离 DSH `0.4.0-rc.1` 双套 Web E2E 通过 | [Wave 14 对抗审查与全面 100x 升级记录](maintenance/20261227-wave-14-hardening.md#20261227-wave-14-hardening) | 已自测与隔离 Web 实机验证，待用户实机验收 |
| 20261227-wave-13-hardening | 2026-12-27 | 第 9 轮对抗审查与 Wave 13A–13C 升级：词法状态机客户端压缩、弹层聚焦/固定定位/续写筛选与空会话 Turn-0 启动短语、YAML/JSON/env 脱敏与否定过滤补洞、自适应 Excerpt KV-Cache 与零 LLM 命令召回、0.8.0 热更新防复活/`request-id-reused` 400/`tool-calls` 权威用量/异步构建应用与并发 `summary()` 合并；`npm run check` 586/586，隔离 DSH `0.4.0-rc.1` 双套 Web E2E 通过 | [Wave 13 对抗审查与全面 100x 升级记录](maintenance/20261227-wave-13-hardening.md#20261227-wave-13-hardening) | 已自测与隔离 Web 实机验证，待用户实机验收 |
| 20261227-wave-12-hardening | 2026-12-27 | 第 8 轮对抗审查与 Wave 12A–12C 升级：修复 Turn-0 不可见 P0、新增视口自适应候选清单弹层与修饰键悬停分块采纳及 `useLayoutEffect` 零闪烁同步（打包再减 -70 KB 至 617 KB）、封堵语义否定/只读/脱敏绕过并落地 Excerpt 模式跨轮单调 KV-Cache 前缀锚定（12 轮字节级一致复用）、修复热更新 `sessionState`/`requestId` 复用/`dsh-adapter` 代际竞态并补齐 5 组随机混沌压力测试 | [Wave 12 对抗审查与 100x 突破记录](maintenance/20261227-wave-12-hardening.md#20261227-wave-12-hardening) | 已自测与隔离 Web 实机验证，待用户实机验收 |
| 20261227-wave-11-hardening | 2026-12-27 | 第 7 轮对抗审查与 Wave 11A–11C 升级：清零 `local-pin:` 渲染循环/退格升级/Esc 复活 P0 缺陷并新增 Turn-0/习惯短语 0ms 补全与 `Alt+1..5` 微圆点直选、封堵语义跨转折否定与 6 处脱敏绕过并保留数组 `system` 与 Turn-0/尾段重排/会话软忽略惩罚、修复 `cacheOnly` 与热更新 `sessionState` 并发漏洞并实现非阻塞 `inspectLocalBuildAsync`；`npm run check` 559/559，隔离 DSH `0.4.0-rc.1` 双套 Web E2E 通过，双平台 CI 绿灯 | [Wave 11 对抗审查与全面 100x 升级记录](maintenance/20261227-wave-11-hardening.md#20261227-wave-11-hardening) | 已自测、隔离 Web 实机与 CI 通过，待用户实机验收 |
| 20261227-wave-10-hardening | 2026-12-27 | 第 6 轮对抗审查与 Wave 10A–10C 升级：YAML/export/引号脱敏与意图保真去重+实体重排、修复 `readStatus` 丢更新与 `0ms` 本地常用短语自动补全/自适应续写栏、流式无效输出 fail-fast、O(N) 裁剪、`turn/end` 零 LLM 投机预热及热更新/跨午夜/CAS 加固；`npm run check` 549/549，隔离 DSH `0.4.0-rc.1` Web 20/20 + 官方 `web-session-sync-e2e` 0 退出 | [Wave 10 对抗审查与 100x 速度/交互/准确度记录](maintenance/20261227-wave-10-hardening.md#20261227-wave-10-hardening) | 已自测、隔离 Web 实机通过，待用户实机验收 |
| 20261227-wave-9-hardening | 2026-12-27 | 第 5 轮对抗审查与 Wave 9A–9C 加固：脱敏精准度与单次交付记账、KV 缓存系统提示词不变与多候选去重、DSH `0.4.0+` 单原语 `useChat` 选择器、零依赖九语言打包减重 -111 KB（652 KB）、Windows 抗锁读盘/原子构建、配置 CAS 串行化与 `results-log` 逆序早停；`npm run check` 537/537，隔离 DSH `0.4.0-rc.1` Web 20/20 + 官方 `web-session-sync-e2e` 0 退出 | [Wave 9 对抗审查与性能/0.4 升级记录](maintenance/20261227-wave-9-hardening.md#20261227-wave-9-hardening) | 已自测、隔离 Web 实机通过，待用户实机验收 |
| 20261227-waves-1-8-hardening | 2026-12-27 | 四轮对抗审查与 Wave 1–8 加固及 100x 体验/质量升级：修复手动预测与切会话丢失、脱敏/约束/账本/并发 P0–P1 缺陷、光标跟随前缀续写与 `Ctrl+→` 分步采纳、DSH `0.4.0-rc.1` `ChatSnapshot` 双版本兼容及文档同步；`npm run check` 527/527，隔离 DSH `0.4.0-rc.1` Web 20/20 + `i18n-e2e` 14/14，CI 双平台绿灯 | [Wave 1–8 全面加固与 0.4.0 兼容记录](maintenance/20261227-waves-1-8-hardening.md#20261227-waves-1-8-hardening) | 已自测、隔离 Web 实机与 CI 通过，待用户实机验收 |
| 20261226-v4-five-stage | 2026-12-26 | 完成 V4.0 五阶段施工与验收：宿主可行性与调用/候选遥测、确定性仅纠错修复（N02/N04/N09/N10/N12/N18/N19/N20/V3.2）、增强上下文裁剪与 `v4-short` 提示词（`nmp-v4-short`）、§05 主前缀模块与 89.3% KV 缓存实测、真实 Dev/Val/Holdout 评测（Holdout 等价命中 +7.7pp、越权 0 次）、DSH 0.3.0-rc.5 隔离 Web 与原生 Desktop E2E 及 N22 回退演练；完整 check 460/460 | [V4.0 五阶段施工记录](maintenance/20261226-v4-five-stage.md#20261226-v4-five-stage) | 已自测与隔离双端验证，待用户实机验收；Codex 同台对比外部不可观测 |
| 20261214-dsh-030-compat | 2026-12-14 | 核对 DSH 0.3.0-rc.2 兼容性：Host 接口/Client 槽位与状态字段核对，隔离 Host 15/15、P1 13/13、P2 9/9；`engines.dsh` 放宽为 `<0.4.0`，`agents` 能力按需解析；发布 0.8.0 | [兼容性与发布](maintenance/20261214-dsh-030-compat.md#20261214-dsh-030-compat) | 已自测，已发布；桌面交互与部分环境未验证 |
| 20261214-review-followups | 2026-12-14 | 按独立复审收紧脱敏标识符豁免（随机密钥漏遮 11.88% → 0.24%）、修复删除活动日志后 D04 轮换卡死、本地构建失败原因丢失、预留回滚误报待写；完整 check 434/434 | [复审与修复](maintenance/20261214-review-followups.md#20261214-review-followups) | 已自测，真实界面与用户验收待完成 |
| 20261214-tab-send-fallback | 2026-12-14 | 修复 Tab 一键发送失败时无声吞键：授权被拒或超时后仍只在安全时填入草稿并提示未发送，授权后插入失败不再静默；完整 check 430/430 | [复现与修复](maintenance/20261214-tab-send-fallback.md#20261214-tab-send-fallback) | 已自测，真实界面与用户验收待完成 |
| 20261118-085604-ledger-feedback | 2026-11-18 | 账本恢复反馈移入统计卡，区分重建入口与最终确认；428/428，隔离 Host 核实新构建 | [复现与验证](maintenance/20261118-080-ledger-feedback.md#20261118-085604-ledger-feedback) | 已自测，GUI 与用户验收待完成 |
| 20261117-080-gui | 2026-11-17 | 重试隔离 GUI，Browser 仍被管理员策略阻塞；准备 5 组可一键切换的合成场景、后台预检与 G01～G08 人工验收 | [界面验证与人工步骤](maintenance/20261117-080-gui.md#manual) | GUI 未完成；人工场景已准备，待执行；未改产品源码 |
| 20261117-080-policies | 2026-11-17 | 按 D02=A / D03=B / D04=B 实施时间归属、账本暂停与恢复、统计封顶及持久缺口；完整 check 428/428，真实隔离 Host 18/18 | [策略实施与验证](maintenance/20261117-080-policies.md#20261117-080-policies) | 已自测，待用户验收；GUI 目视仍受策略阻塞；未提交、未发布 |
| 20261117-080-validation | 2026-11-17 | 完整 check 419/419；修复零请求遗漏不完整提示；真实隔离 Host/HMR 14/14；整理 D02～D04 具体选项 | [验证与决策提案](maintenance/20261117-080-validation.md#20261117-080-validation) | 当轮已自测待验收；GUI 被浏览器管理员策略阻塞；D02～D04 后续已批准，见策略实施记录 |
| 20261117-080-followup-fixes | 2026-11-17 | 按 F080-01～05 续修：路径检查、最终输入硬上限与诊断、账本结构损坏、空闲保留期、回退指令更正 | [续修记录](maintenance/20261117-080-followup-fixes.md#20261117-080-followup-fixes) | 已自测，待用户验收；D01 已按 B2 实现；未提交、未发布 |
| 20261117-release-0.8.0-prep | 2026-11-17 | 0.8.0 发布准备：升版本、CHANGELOG、RELEASE 验证范围、九语言 README 与生成件重建 | [发布准备](maintenance/20261117-release-0.8.0-prep.md#20261117-release-0.8.0-prep) | 已自测，待用户验收；未提交、未发布 |
| 20261117-host-data-fixes | 2026-11-17 | 按修复计划修 Host 数据层：脱敏漏网/误伤、上下文硬上限与诊断、统计截断与轮换、建议正文生命周期、账本持久化与异常可见性、构建校验原因细分 | [实施记录](maintenance/20261117-host-data-fixes.md#20261117-host-data-fixes) | 阶段自测记录；D01 及 D02/D03/D04 后续已落定，见续修与策略实施记录 |
| 20261116-release-070 | 2026-11-16 | 0.7.0 验收回执与发布 | [发布记录](maintenance/20261116-release-0.7.0.md#20261116-release-070) | 用户已验收，已发布 |
| 20261115-local-update-implementation | 2026-11-15 | 自动检测同版本本地构建差异及手动应用 | [实施记录](maintenance/20261115-local-update-implementation.md#20261115-local-update-implementation) | 用户已确认本地更新 |
| 20261115-local-update-investigation | 2026-11-15 | 调查本机更新生效与必要时重启 DSH | [调查记录](maintenance/20261115-local-update-investigation.md#20261115-local-update-investigation) | 隔离验证完成，方案已批准 |
| 20261115-focus-tab-send | 2026-11-15 | 修复焦点显示，增加默认关闭的 Tab 一键发送 | [维护记录](maintenance/20261115-focus-tab-send.md#20261115-focus-tab-send) | 用户已确认焦点显示及一键发送 |
| 20261115-085644-rules-alignment-predictor | 2026-11-15 | 明确生成 README 与人工验收的边界 | [规范修订](maintenance/20261115-085644-rules-alignment.md#20261115-085644-rules-alignment-predictor) | 已自测，待用户验收（规范修订） |
| 20261114-project-docs-audit | 2026-11-14 | 补齐协作规则与文档职责映射 | [文档维护](maintenance/2026-11-14-project-docs.md#20261114-project-docs-audit) | 文档检查见记录；用户已确认（文档整理） |

原历史记录按原文状态理解，不把早期通过结果当成当前版本验证。新增施工继续在此追加稳定 ID、摘要、证据入口与状态；不复制整份历史报告。
