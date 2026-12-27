# Wave 13 对抗审查与全面 100x 升级记录

<a id="20261227-wave-13-hardening"></a>

- **记录 ID**：`20261227-wave-13-hardening`
- **日期**：2026-12-27
- **范围**：第 9 轮三路对抗审查（Client 候选弹层与 100x UX、Excerpt KV-Cache 与安全准确度、Host 并发与真实延迟/持久层）及 Wave 13A–13C 实施
- **状态**：已自测与隔离 DSH Web 实机验证，待用户实机验收

## 1. 原因与目标

在 Wave 12 落地视口候选清单弹层、修饰键悬停分块采纳与 Excerpt 跨轮 KV-Cache 前缀锚定后，第 9 轮对抗审查发现并推动解决以下高优先缺陷与 100x 体验/性能突破：

1. **Client 弹层与打包器（Wave 13A，`c5b0d67`）**：
   - 将 `scripts/build-client.mjs` 中按行 `compactJsChunk` 升级为完整词法状态机，彻底消除多行模板字符串、行内尾随代码与正则字面量误裁风险（`lib/client.js` 保持 640 KB < 680 KB）。
   - 修复 `selectCandidateIndex` / `stepPreviousCandidate` / `predictNow` / `nmpAdoptPrefixChunk` 同步 `visibleRef.current` 过时窗口、补齐 N20 展开预览 + `textRef.textContent` 核验与左键限定保护、支持弹层 `ArrowDown`/`ArrowUp` 按住连续滚动。
   - 修复未聚焦输入框时点击弹层无法采纳、变换祖先下 `position: fixed` 坐标偏移与动态 `maxHeight` 限制、防鼠标抖动指针门控悬停及键盘导航 `scrollIntoView`；续写模式弹层同步支持前缀筛选与弹层内 `Ctrl/Option+Click` 分块直采。
   - 修复 `nmpNextPartialChunk` 英文撇号（`don't` / `user's`）、成对分隔符内标点保护（`(a, b)`、`"foo, bar"`）与 CJK 书名号/方括号；修复多行续写右侧芯片边距冲突、反向修饰键隔离与零悬停重排 `useLayoutEffect`、`NmpHelp` 捕获阶段 `Escape`。
   - **100x 零成本 UX 升级**：新增空会话 Turn-0 零 Token 启动短语弹层（`manualLocalPin`、严格零发送）与内存级 `localPhraseRecency` 排序、修饰键悬停切点高亮胶囊与跨平台快捷键图例格式化。

2. **安全脱敏、语义过滤、自适应 KV-Cache 与零 LLM 命令召回（Wave 13B，`055ace0`）**：
   - 封堵 YAML 纯量冒号/注释/代码引用/`pwd` 脱敏边界、JSON 引号内 `Cookie` 与 `Authorization: Digest/OAuth/AWS4`、Python `os.getenv(...) or "secret"` 与 JS `process.env?.KEY || "secret"` 绕过。
   - 封堵列表项审批、英文否定部署（`not ready to deploy`）、转折否定（`不要马上推送`/`don't just push`/`勿直接`）、礼貌问句事实保护与 `.test.`/`.spec.` 代码豁免，并修正 `extractTurnConstraints` 疑问句与正向“不错”解锁。
   - `main-prefix` 接入真实 `predReasoningEffort`、`prompt.js` 修正引号 CLI 参数与短中文语言锁定、`extractMeta` 反引号归一化与单字动词识别、`handleDismiss`/`handleAccepted` 仅按模型索引严格空安全判断。
   - **100x KV-Cache 与准确度升级**：Excerpt 锚定升级自适应回合配额（`secondaryTokenLimit` / `secondaryMaxCodePoints` + `hardCapped` 锚点清理）及“换一条”前缀保真压缩（`earlier.slice(-3)` 优先于重裁）；`turnFacts` 新增零 LLM 脱敏转录命令与失败目标召回。

3. **Host 并发、热更新状态机与热路径性能（Wave 13C）**：
   - `session-state.js`：补齐 0.8.0 遗留单例热更新后对重载前旧 offer ID 的防复活探测、`offerEpochs` 有界淘汰及采纳后 `tracked` 即时清理。
   - `index.js` & `predictor-service.js`：增加 `fiberDisposed` 门禁防止销毁后迟到注册或 50ms 预热误触；在 `prepareOnly` 后、`buildMainPrefixRequest` 与 `ledger.reserve` 前补齐 `invalidated()` 早退；在两处 `awaitUnwindingForTurn` 后与 `registry.attach` 返回 `request-id-reused` 时严格返回 400 且不污染 `requestMemory`；为 `prewarmTurn` 补齐子 `eagerAbort` 防止丢弃预热泄漏；为 `handleRouteTest` 增加调用方 `signal` 立即中断竞速。
   - `model-provider.js`：修复 `finishKind: 'tool-calls'` 正常结束时误降级权威 `usage`、`prepareOnly` 异常路径优先返回 `cancelled`、流式前缀空白增量扫描与 >128 字符空白 fail-fast（消除 O(N²) 退化）。
   - `atomic-json.js`、`budget-ledger.js`、`results-log.js`、`build-integrity.js`、`dsh-adapter.js`：新增 `copyFileWithRetry` 覆盖账本损坏/重置备份、`results-log` 清理改用 `unlinkWithRetry`、汇总读取先判时间窗再计配额（消除窗口外旧行误报 `partial: true`）并合并并发 `summary()` 调用、`budget-ledger` 单遍 `snapshot()` 与零分配 O(1) `usedTokensToday()`、`applyBuildUpdate` 全面异步非阻塞、`dsh-adapter` 增加 `configEditor.documentPath` 回退/15s 构建缓存与模块级 `UTF8_DECODER`。

## 2. 修改文件清单

- **Wave 13A（`c5b0d67`）**：`scripts/build-client.mjs`、`src/shared/config.js`、`src/client/overlay.js`、`src/client/settings.js`、`test/wave13a-client-deck-and-ux.test.mjs`、`lib/client.js`、`lib/build-manifest.json`、`src/shared/build-id.js`
- **Wave 13B（`055ace0`）**：`src/host/context-builder.js`、`src/host/semantic-filter.js`、`src/host/main-prefix.js`、`src/shared/prompt.js`、`src/host/predictor-service.js`、`test/wave13b-security-adaptive-kvcache.test.mjs`、`lib/client.js`、`lib/build-manifest.json`、`src/shared/build-id.js`
- **Wave 13C**：`src/host/session-state.js`、`src/host/index.js`、`src/host/predictor-service.js`、`src/host/model-provider.js`、`src/host/atomic-json.js`、`src/host/budget-ledger.js`、`src/host/results-log.js`、`src/host/build-integrity.js`、`src/host/dsh-adapter.js`、`test/wave13c-host-perf-concurrency.test.mjs`、`docs/maintenance/20261227-wave-13-hardening.md`、`docs/README.md`、`lib/client.js`、`lib/build-manifest.json`、`src/shared/build-id.js`

## 3. 验证证据

- **本地自动化构建与单测**：`npm run check` 全量通过（含 `wave13a`、`wave13b`、`wave13c` 及全部历史测试，586/586 PASS，客户端构建产物 640 KB < 680 KB）。
- **隔离 DSH `0.4.0-rc.1` Web 实机 E2E**：
  - 隔离 Web 实时交互与多轮验收脚本（`wave3-live-e2e`，独立端口 + mock-llm + 隔离 `NMP_DATA_HOME`）：20/20 PASS（退出码 0）；
  - `tools/web-session-sync-e2e.mjs --isolated-web --headless`：退出码 0。
- **远端 CI**：GitHub Actions `windows-latest` 与 `ubuntu-latest` 双平台绿灯。

## 4. 未验证项与交接状态

- **未验证项**：真实生产模型与用户日常 DSH Desktop 环境下的长期交互体验与主观命中率评估（待用户实机验收）。
- **交接状态**：Wave 13A–13C 已全部合入 `main` 并推送远端；默认零发送与默认关闭主前缀复用等安全不变量保持不变。
- **回退参考**：可按需 `git revert` 对应提交（Wave 13A `c5b0d67`、Wave 13B `055ace0` 及 Wave 13C 提交）并重跑 `npm run check`。
