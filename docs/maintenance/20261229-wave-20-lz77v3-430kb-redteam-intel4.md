<a id="20261229-wave-20-lz77v3-430kb-redteam-intel4"></a>
# Wave 20 维护记录：LZ77 V3 极致瘦身（442.5 KB）、P1 安全/并发加固、智能引擎 v4 与跨标签同步

- **记录 ID**：`20261229-wave-20-lz77v3-430kb-redteam-intel4`
- **日期**：`2026-12-29`
- **基线提交**：`95ca547`（Wave 19D）
- **本轮提交**：`f022e78`（20A+20B）、`20241c9`（20C）、20D 文档提交
- **交接状态**：已自测、隔离 DSH Web 双窗口 E2E 验证通过，待用户桌面端实机验收
- **回退参考**：`git revert` 对应 Wave 20 提交或回退至 `95ca547`

## 1. 目标与变更摘要

### Wave 20A（`f022e78`）— P1 对抗审查与安全/并发/边界加固
- `scripts/build-client.mjs`：`dpDist` 升级为 `Uint32Array(n + 1)`（修复 `dist > 32767` 的 `Int16Array` 溢出），严格收紧 `!0`/`!1`/`void 0` 折叠白名单并跳过注释，增加 `\n`/`\r` 文案键守卫。
- `src/shared/config.js` & `src/client/settings.js`：修复 `validatePinnedImport` 与 `pastePinnedLines` 对 `{cmd}`/`{file}`/`{error}` 宏短语的处理，拒绝空 `"[]"`；`pinnedPhraseProblem` 拦截不可见填充字符与全角前缀；收紧 `previewPinnedMacro` 不允许占位符内含空白；修复宏预览三态无法关闭问题，补齐导入清空按钮、`res.reason === 'full'`、粘贴可见反馈、移动时取消 `editingPinnedIdx` 及 `results?.available === true` 空值保护。
- `src/client/overlay.js`：Deck 筛选框补齐 `isComposingEvent`、`Home`/`End` 与修饰键守卫。
- `src/host/results-log.js`：修正 `intentReversedRate` 分子/分母口径（恒 `<= 100%`），收紧 `negRe` 避免误伤 `特别`/`区别`/`识别`/`whenever`，暂停/满额早退时清空 `pendingBatch`，对齐推断采纳的 `sourceStats.shown` 计数。
- `src/host/context-builder.js`：逐 token 执行 `ABSOLUTE_PATH_RE` 与危险命令标志检查；K8s YAML 脱敏覆盖反向块、缩进纯量、未加引号 `#`、流式 `{ name, value }` 与 `_AUTH/_PASS/_PWD/_CRED/_SECRET`；统一 `RECALL_SKIP_ERR_RE`/`RECALL_SKIP_FILE_RE`（保留正常源码文件 `auth.js`）；`hasRecentTopicReset` 接入 `computeUserConstraintEffect` 并重置 `excerptPrefixAnchor`；补齐 `verified.isCurrent()`、`curTurnNum >= lastVerified*Turn` 与 6 轮 `lastVerifiedTestCmd` TTL。
- `src/host/instant-candidates.js` & `src/host/semantic-filter.js`：加固 `openLoopTarget` 危险命令/文档/审批守卫与 `isSafePathOrErrorEntity` 白名单；`isNegatedAt` 豁免 `why don't`/`为什么不` 建议性问句；扩展 `PLAN_LIST_HEADER_RE`、转折感知 `PROPOSAL_NEGATED_OR_RO_RE`、`HIGH_IMPACT_KEYWORD_FAST_RE` 同义词、`doc` 作用域与 `别` 词边界。
- `src/host/predictor-service.js`、`src/host/model-provider.js`、`src/client/controller.js`：`routeLatencyRing` 记录 `outcome.route`/`effort`；校验 `body.source === offer.sources[claimedIndex]`；限制 `provisionalOffer.expiresAt` 上限；`decodeRootKey` 精确反转义、严格 `null` 状态机、拒绝嵌套 `[`/`{`、`rootWsRun <= 128` 与拼接前 `MAX_STREAM_CHARS` 检查；`controller.js` 导入 `validateSuggestionText`，收紧临时预览与 `PIN_TOAST_STORAGE_KEY` 清理及 `before.revision >= 0` 守卫。

### Wave 20B（`f022e78`）— LZ77 V3、安全标识符缩短与热路径加速
- **LZ77 V3**（`scripts/build-client.mjs` & `src/client/i18n.js`）：采用 122 字符安全延续字母表、15 个 `SHORT2` + 12 个 `SHORT3` + `FULL(93×122×122)`（最大回溯 80,554）+ `LONG4`；引入 `_iA`/`_is`/`_if`/`_io`/`_in` 类型微助手（含 `TYPE_HELPER_GLOBALS` 保护）并安全缩短受保护清单外的顶层标识符，首轮降至 `443,052 B`。
- **宿主热路径**：`context-builder.js` 使用 `fastHash128`；`instant-candidates.js` 惰性正则；`results-log.js` 单遍环形/offer 聚合；`prompt.js` 零分配 `countRegexMatches` 与单遍 `detectConversationLanguage`；`predictor-service.js` 64 位 FNV-1a `affinityKey` 与 6 小时半衰期平滑衰减 `affinityBoost`（上限 `+2.5`）。
- **客户端热路径**：`dom.js` 接入 `hasAssistantText`、早停反向扫描与顶层提升 `PAGE_DIALOG_SELECTOR_STR`/`POPUP_ROLES`；`overlay.js` 惰性 `getNmpWordSegmenter()` 与 `selectionchange` 的 `activeElement` 守卫；`controller.js` `loadStatus` 前置浅比较减少 `JSON.stringify`。

### Wave 20C（`20241c9`）— 智能引擎 v4、微交互 3.0、跨标签同步与进一步瘦身（+3 键 × 9 语言）
- `src/host/predictor-service.js`：`handleDismiss` 对 `recentAcceptedByHash` 降权（计数归 1 删除，否则减 1），使偏好学习闭环可逆。
- `src/host/context-builder.js`：尾消息召回改为全局 `/gu` 选取最后一条有效匹配（同步更新 `wave18c` 既有混合句断言至 `ENOENT`）；允许 pytest `::` 节点 ID（仍拦截单冒号驱动器/键值对）；新增 `ERR_TEST_FAILURE`、`CONFLICT (content)`、`<<<<<<<`。
- `src/host/instant-candidates.js`：新增 2 条严格只读 `SOURCE_CONTEXT` 即时规则（Git 合并/变基冲突排查；测试全绿且提及 PR 时的简洁 PR 说明草稿，绝不自动推送或发送）。
- `src/client/overlay.js`：Deck 筛选时以 `effectiveDeckIdx` 保持高亮与 `aria-selected` 一致，并在筛选非空时显示 `data-nmp-deck-filter-count`（`命中/总数`）；幽灵文本 `<span>` 镜像 `data-nmp-upgrading` 与 `0.72` 透明度过渡；续写模式下满足宽屏聚焦条件（`continuationSuffix.length >= 18`）时显示 `data-nmp-partial-cue`。
- `src/client/settings.js` & 9 语言：新增 `settings.insightReversed`、`settings.sourceHabit`、`settings.sourcePinned` 3 键（9 语言齐平并重建全部 README）；`data-nmp-source-stats` 展示可读标签、百分比与 `title` 提示；`computeTelemetryInsights` 增加可撤销 `intentReversed` 洞察（与 `preferManual` 去重）；`NmpDiagnosticsSection` 追加脱敏整数比率 `src=M:a/s,C:a/s,H:a/s,P:a/s trig=auto:a/s,manual:a/s`。
- `src/client/controller.js`：新增 `CFG_REV_STORAGE_KEY`（`'nmp.cfg-rev.v1'`），`noteLocalRecency` 写前与 `localStorage` 合并（`max(c)`、`max(t)`、上限 50），注册并在 `dispose()` 移除 `window` `storage` 监听以同步跨标签近期短语与配置修订号。
- `scripts/build-client.mjs`：安全拓展 `SAFE_SHORTEN_RE` 覆盖顶层 `UPPER_SNAKE`（>= 7 字符）与 `nmp[A-Z]*`（继续排除 `PLUGIN_`、`NMP_LOCALE_`、`NMP_DICTIONARIES`、`__NMP_`、`nmpBracket`、`nmpUnpackLzAll`、`nmpLzTables`、`nmpTranslate`、`nmpHostDictionaries`），并修正展开点/逗号误判守卫；包含全部 Wave 20C 新功能与 27 条新增本地化文案后，`lib/client.js` 进一步降至 **`442,509 B`**（较 Wave 20B 再减 `543 B`）。

## 2. 验证证据

- **完整检查（`npm.cmd run check`）**：**694/694 测试通过**（含 `wave20a-p1-redteam-hardening`、`wave20b-lz77v3-440kb-perf`、`wave20c-intelligence-v4-ux3`、`wave9c-perf-persistence`、`bundle-smoke`、`i18n`、`no-local-paths`），README 同步检查通过，`node --check lib/index.js` / `lib/client.js` 通过。
- **产物体积**：`lib/client.js` = `442,509 B`（`432.1 KiB`，相较基线 `655,888 B` 累计节省 `213,379 B` / `-32.5%`，严格低于 `445,000 B` 门槛）。
- **基准测试（`node tools/bench-perf.mjs`，Node v24.21.0 · win32 x64）**：
  - `extractTurnConstraints`（100 轮热 / 冷）：`0.065 ms` / `0.069 ms`（`15,314` / `14,556 ops/s`）
  - `redactSecrets`（200 条热 LRU）：`0.234 ms`（`4,281 ops/s`）
  - `trimMessages`（100 轮增强 / 40 轮紧凑）：`0.182 ms` / `0.093 ms`
  - `countGraphemes` BMP 快速路径：`1.735 ms / 10k`（**49.8x** vs `Intl.Segmenter` `86.498 ms`）
  - `isAskingHighImpactApproval`（3k 字符）：`4.306 ms`（`23,221 ops/s`）
  - `classifyDisplayDecision`（缓存布尔）：`1.299 ms`（`769,704 ops/s`）
  - `buildInstantCandidates`：`1.961 ms`（`50,997 ops/s`）
  - `contextReader.read`（100 轮热命中 / 101 轮增量）：`0.136 ms`（**60.8x** vs 冷读 `8.241 ms`）/ `0.598 ms`（**13.8x** vs 冷读）
  - `detectConversationLanguage`（120 轮简短）：`0.435 ms`（`114,811 ops/s`）
  - `handleSessionState` O(1) piggyback：`0.007 ms/call`（`148,148 ops/s`）
  - `budget-ledger reserve()`（延迟落盘后中位数）：`3.942 ms`
- **隔离 DSH Web 双窗口 E2E（`tools/web-session-sync-e2e.mjs --isolated-web --headless`，端口 `3091`/`3095`）**：`SESSION_SYNC_EXIT=0`，`error: null`，**10/10 检查全部通过**，`predictionCallsForTurns: [1, 1]`；测试结束后端口全部释放（`PORTS_LEFT=none`）。
- **未验证项**：真实 DSH 桌面端实机 UI 与快捷键交互（待用户桌面端实机验收）。

## 3. 主要文件清单

- `src/client/overlay.js`、`src/client/controller.js`、`src/client/settings.js`、`src/client/dom.js`、`src/client/i18n.js`
- `src/client/locales/{zh,en,ja,ko,es,fr,de,ru,pt}.js`
- `src/shared/config.js`、`src/shared/prompt.js`、`src/shared/build-id.js`
- `src/host/context-builder.js`、`src/host/instant-candidates.js`、`src/host/semantic-filter.js`、`src/host/results-log.js`、`src/host/predictor-service.js`、`src/host/model-provider.js`
- `scripts/build-client.mjs`、`lib/client.js`、`lib/build-manifest.json`
- `test/wave18c-ux-intelligence-advisor.test.mjs`、`test/wave20a-p1-redteam-hardening.test.mjs`、`test/wave20b-lz77v3-440kb-perf.test.mjs`、`test/wave20c-intelligence-v4-ux3.test.mjs`
- `docs/maintenance/20261229-wave-20-lz77v3-430kb-redteam-intel4.md`、`docs/README.md`
