# 20261229-wave-18-security-0ms-bundle-ux

## 概述

Wave 18（18A–18D）围绕安全与零发送边界加固、V2 UTF-8 感知 LZ77 与 `< 440 KiB` 打包瘦身、0ms 临时即时预览、Host 热路径优化（H1–H8）、智能引擎 v3 以及交互体验升级（微交互 2.0、零 RPC 快捷键沙盒、动态变量实时预览、7 日遥测优化顾问）完成四阶段连续施工与实机验证。

## 变更范围

### Wave 18A（`840a866`）：安全、零发送与 1-RTT 正确性加固
- `src/host/session-state.js`、`src/host/predictor-service.js`、`src/client/controller.js`、`src/client/overlay.js`：封堵 `SOURCE_CONTEXT` 即时建议与 `fallback: true` 回退 offer 在 `sendOnTab: true` 下的直发漏洞（Host/Client/Overlay 三层拦截返回 `send-unavailable` / 强制草稿填充）。
- `src/host/semantic-filter.js`：扩展高影响动作关键词与逐子句问句豁免判定，封堵“直接推送，顺便看下原因？”类多子句绕过；`isAskingHighImpactApproval` 逐子句判断只读前缀；新增 `clearSemanticFilterCache()` 在 `dispose()` 释放。
- `src/host/context-builder.js`：扩展 YAML 未加引号密码与 `SCREAMING_SNAKE_CASE` 密钥/令牌脱敏；加固话题重置/解锁的假设、问句、否定与转述过滤（含第三人称）；`surfaceCache` 不再保留未脱敏原文；锚定 `SAFE_TEST_CMD_ANCHORED_RE`（兼容 `test:unit` 等脚本后缀）并拒绝不安全子命令；停止静默截断 `openLoopTarget`。
- `src/host/instant-candidates.js`：锚定 `SAFE_TEST_CMD_ALLOW_RE`；规则 7 允许两位步骤编号并要求计划线索；规则 9 排除 `txt/text/log/output` 代码块；规则 10 在存在任意用户限制时关闭。
- `src/host/predictor-service.js`：异步校验 `handleSessionState(includeCachedOffer)` 的 `verifyAnchor` / `isCurrent()` / `resumedAt` 与单次记录；`recentDismissedKeysBySession` 改为 SHA-256 哈希键并随 `recentAcceptedByHash`（24h TTL）统一清扫。
- `src/client/controller.js`、`src/client/overlay.js`、`src/client/settings.js`、`scripts/build-client.mjs`：加固 `nmp.local-recency.v1` 键校验与时间戳夹紧；`pinSuggestion` 增加并发锁与 `hostError`/`too-long` 区分；修复自适应轮询优先级与 Deck 筛选器陷阱及 `ArrowUp`/`ArrowDown` 连按导航；剪贴板异常异步捕获；构建脚本校验 `@nmp-host-only` 标记成对并彻底剥离。
- 新增测试：`test/wave18a-security-zerosend-hardening.test.mjs`。

### Wave 18B（`d27c255`）：V2 LZ77 瘦身、流式 Fail-Fast、0ms 临时预览与 H1–H8 热路径
- `scripts/build-client.mjs`、`src/client/i18n.js`、`src/shared/config.js`、`src/shared/protocol.js`、`src/client/overlay.js`、`src/client/settings.js`：升级 `compactJsChunk` 为 ASI 安全空白/换行压缩器（保留 `PLUGIN_VERSION` 与 `test/wave13a` 切片契约）；引入 V2 UTF-8 字节增益感知 LZ77（92 字符安全 ASCII 字母表 + 26 个单字节控制标记 2 字节超短回引 + 1 步懒匹配 + 代理对安全）；抽离共享 CSS 变量常量与样式辅助函数并剥离额外 `@nmp-host-only` 常量。18B 构建产物降至 `444,604 B`（`434.2 KiB`）。
- `src/host/model-provider.js`、`src/host/predictor-service.js`：新增零分配 depth-1 根键与值类型 fail-fast 状态机（非白名单根键、非字符串值、第二根键立即中止；不提前中止合法 `{"suggestion":null}` 以便保留精确 usage）。
- `src/host/predictor-service.js`、`src/client/controller.js`、`src/client/overlay.js`：从 `prewarmCache` 顺带下发零成本、仅内存建议性的 `provisionalOffer`（`local-provisional:`），在自动预测 LLM 飞航期间实现 0ms 临时预览、三层零发送保护、交互锁定（Deck/修饰键/续写/切候选）、无缝升级以及采纳/忽略时立即 `OPERATION_RELEASE` 取消上游请求。
- 热路径 H1–H8：`cachedKeysByAnchor` O(1) 缓存索引；`detectConversationLanguage` 逆序有界扫描（12 条 / 4,000 字符）；`userTextsForStyle` 有界 20 条；`textFingerprint` 改双 32-bit FNV-1a、嵌套 `clipCache`/`msgStatsCache`、`assemble()` 增量预算计数；`habitCacheBySession` 会话习惯缓存；`verifyAnchor` 逆序查找与零切片 `summarizeTurn`；`results-log.js` 受 `maxBytes` 约束的微批写入与 `lastIndexOf('\n')` 逆序扫盘；提升静态 RegExp/Set/Map 到模块顶层。
- 新增测试：`test/wave18b-latency-bundle-hotpath.test.mjs`。

### Wave 18C（`6113624`）：智能引擎 v3、微交互 2.0、沙盒与遥测顾问（9 语言同步）
- **Intelligence v3**（`src/host/context-builder.js`、`src/host/instant-candidates.js`、`src/host/predictor-service.js`）：扩展 JS/Python 异常、POSIX/Node 错误码、`pytest FAILED`、`HTTP 4xx/5xx` 与 `.yaml/.vue/.svelte/.toml/.sh/.sql` 及显式相对路径召回并支持 `liveStates` 2 轮 RAM 延续；新增 4 条即时规则（测试全绿 `git diff`/边界测试、评审缺陷按优先级修复、纯文档编辑检查链接、重构兼容确认）；多候选模型重排接入 `affinityBoost` 与轻量 MMR 意图分桶多样性。
- **Composer Micro-UX 2.0**（`src/client/controller.js`、`src/client/overlay.js`）：本地来源微标一致展示与实心/空心候选圆点（`data-nmp-dot-source`）；预测中提示携带意图标签；`model-abstained`/`repeated-suggestion` 且有手动额度时提供 3 枚一键意图转向胶囊；`Ctrl+Z` 撤销复活提示专用 `ghost.undoRestoredHint`；Deck 弹层空草稿下支持 `Delete`/`Backspace` 单条隐藏。
- **Settings 增强**（`src/shared/config.js`、`src/client/settings.js`）：Card 1 新增默认折叠的零 RPC 交互式快捷键沙盒（复用 `nmpNextPartialChunk` 与 `nmpPrefixMatches`，Tab 仅模拟不发送）；Card 3 新增 `previewPinnedMacro` 动态变量实时预览与未识别/超长警告；Card 5 新增采纳来源分布条与 `computeTelemetryInsights` 优化建议卡片（最多 2 条、一键 `withUndo: true`，永不改动 `sendOnTab`/`redactSecrets`）。
- 同步 23 个新文案键至全部 9 种语言（`zh, en, ja, ko, es, fr, de, ru, pt`）并重建九语言 README。
- 新增测试：`test/wave18c-ux-intelligence-advisor.test.mjs`。

## 验证证据

- **静态与全量单测**（`npm.cmd run check`）：
  - `npm.cmd run build`：`lib/client.js` = `465,522 B`（相对原始基线 `655,888 B` 累计节省 `190,366 B` / `-29.0%`；18B 阶段未含 18C 23 键 × 9 语言与沙盒时为 `444,604 B` / `434.2 KiB`）。
  - `npm.cmd run readme -- --check`：九语言 README 全部最新。
  - `npm.cmd test`：**664 / 664 PASS**，0 fail，耗时约 14.1s。
  - `node --check lib/index.js && node --check lib/client.js`：通过。
- **基准测试**（`node tools/bench-perf.mjs`，Node `v24.21.0` · `win32 x64`）：
  - `contextReader.read` 100 轮冷读：`7.544 ms`
  - `contextReader.read` 100 轮热命中：`0.159 ms`（**47.6x** vs cold）
  - `contextReader.read` 101 轮（+1 delta）：`0.558 ms`（**13.5x** vs cold）
  - `trimMessages` 100 轮 enhanced：`0.172 ms`（5,828 ops/s）
  - `trimMessages` 40 轮紧凑重锚：`0.089 ms`（11,211 ops/s）
  - `countGraphemes` BMP 快速路径：`1.752 ms / 10k`（**48.4x** vs `Intl.Segmenter` `84.754 ms`）
  - `detectConversationLanguage` 120 轮简短追问：`0.435 ms / 50 calls`（114,890 ops/s）
  - `handleSessionState` O(1) 顺带缓存检查：`0.010 ms/call`（96,913 ops/s）
  - `buildInstantCandidates`：`2.097 ms / 100 calls`（47,696 ops/s）
  - `results-log` 60,000 行汇总：约 `183 ms`，最大事件循环延迟 `9 ms`
- **隔离 Web 双窗口实机 E2E**（`tools/web-session-sync-e2e.mjs --isolated-web --headless`，独立端口 3091/3095，不触碰日常桌面端）：
  - `SESSION_SYNC_EXIT=0`，`error: null`，**10 / 10 PASS**，`predictionCallsForTurns: [1, 1]`，端口已清理释放。

## 未验证项与交接状态

- 本轮完成离线单测、基准测试与隔离 Web 双窗口实机 E2E 验证，并将推送 `origin/main` 核验双平台 CI。
- 原生桌面端真实会话体验（包括 `Ctrl+Z`、沙盒手势、`sendOnTab` 物理键盘链路与视觉排版）仍**待用户桌面端实机验收**。
- 回退参考：可按阶段回退至 `6113624`（18C）、`d27c255`（18B）、`840a866`（18A）或 Wave 17 终点 `66908c2`。
