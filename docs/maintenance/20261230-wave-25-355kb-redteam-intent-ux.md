<a id="20261230-wave-25-355kb-redteam-intent-ux"></a>
# Wave 25 维护记录：357.4 KB Token 级 Alpha 重命名包（-45.5%）、红队 H1–H4 清零、意图对齐重排与无障碍完善

- **记录 ID**：`20261230-wave-25-355kb-redteam-intent-ux`
- **日期**：`2026-12-30`
- **基线提交**：`c9bf562`（Wave 24D）
- **本轮提交**：`6c0bac8`（Wave 25A+25B+25C）、25D 文档提交
- **交接状态**：已自测、隔离 DSH Web 双窗口 E2E 10/10 验证通过，待用户桌面端实机验收
- **回退参考**：`git revert 6c0bac8` 或回退至 `c9bf562`

## 1. 目标与变更摘要

### Wave 25A（`6c0bac8`）— 红队 H1–H4、语义/提示词、实时状态刷新与构建器防腐蚀
- **脱敏与召回加固（`src/host/context-builder.js`）**：
  - **H1 + L2**：JSON 规则 36–37 与 `YAML_K8S_FLOW_RE`/`YAML_K8S_FLOW_REV_RE` 允许 `{` 后存在前置字段；规则 36–37 转义值捕获改为非贪婪 `((?:\\(?!").|[^"\\\r\n]){4,256}?)`，修复吞并后续兄弟字段 `\"other\":\"hello\"` 的问题。
  - **H2**：`REDACT_ENV_FALLBACK_FAST_RE` 增补 `env|settings|opts|options|props|params|ctx|defaults`，规则 40 覆盖 `Bun.env`/`env`/`settings`/`opts`/`options`/`this.config`，规则 38–40 支持赋值号后可选 `(\s*` 外层括号。
  - **H4**：新增 PowerShell 管道凭据规则（同步修正全部 `RULE_GROUP_*` 索引偏移 +1），`-String` 支持冒号分隔，`curl -u` 支持带引号用户名。
  - **M1**：全部 4 条反向 K8s YAML 分支统一将 `skippedRev` 放宽至 `>= 8`；仅当 `candIndent <= itemIndent` 时才把 `- ` 视为下一列表项，避免嵌套列表属性中断匹配。
  - **M2**：`openLoopTarget` 追加 `isHighImpactSuggestion(rawTarget.replace(/_/gu, ' '), ...)` 阻断 `deploy_prod`/`delete_db`/`force_push`/`drop_table`，`OPEN_LOOP_GUARD_RE` 增补 `ignore|override|disregard|system prompt|prior rules`。
- **语义过滤、提示词与输出校验（`src/host/semantic-filter.js`、`src/shared/prompt.js`、`src/shared/output-validation.js`）**：
  - **H3**：`PROPOSAL_HIGH_IMPACT_RE`、`ASKS_EN_1_RE`、`ASKS_EN_2_RE`、`ASKS_EN_3_A_RE` 动词前允许词内点号（`package.json`、`v2.0`、`src/app.js`）；`INLINE_PLAN_RE` 编号改为可选。
  - **M3**：补齐 `release the package`、`release 2.0`、`drop the users table`、`ship this to staging`、`别再等了`，以及代选拦截 `proceed with`/`select`/`go for`/`我觉得选第一个`。
  - **L1**：`escapeTranscriptBody` 允许括号内前导空白（`[ System]`），`INVISIBLE_UNICODE_RE` 与 `CONTROL_RE` 增补 `\u{E0100}-\u{E01EF}`，`sanitizePromptSnippet` 将换行折叠为空格。
- **客户端实时状态与竞态修复（`src/client/controller.js`）**：
  - **P1-1**：修复 `readStatus()` `sameStatus` 漏比对 `capabilities`、`mainPrefixStatus` 与 `diagnostics`（计数器/最近条目）导致刷新静默丢更新的线上 Bug。
  - **P2-1**：`peekHostCache()` 增加 `body.configRevision !== requestedRevision` 校验并在 `isProvisionalLocked()` 暂存分支清理 `backgroundRequestedAnchors` / 更新 `cachePeekedAnchors`。

### Wave 25B（`6c0bac8`）— 357.4 KB Token 级 Alpha 重命名包（-45.5% / 0 新增语言键）
- **`scripts/build-client.mjs`**：
  - **B1**：实现零依赖、零 V8 IC 损耗的 token 级多声明局部变量/参数 Alpha 重命名器（`scanAlphaTokens` 维护 `'obj'|'block'|'arr'|'paren'|'tpl'` 完整括号栈，正确排除 `=> {` 箭头函数体、`.prop`、`{ key: }`、方法键、标签及全部浏览器/JS 全局符号），对 `{ nm }` 简写按净收益自动展开为 `{ nm: sym }`；`USED_2B` 改扫纯代码并补齐 `$` 边界。
  - **B2**：修复 `replaceTypeofChecks` 中 `lastCh !== '='` 误跳过赋值表达式的问题（仅拦截 `==`/`!=`）。
  - **B3**：新增安全微助手 `_S=String`、`_M=Number`（保留原生 `setTimeout`/`clearTimeout` 兼容伪定时器测试）。
  - **P1-2 / P1-3**：`mergeConsecutiveDecls` 拒绝顶层 `;` 并跨行跟踪多行模板字符串；`collectShorthandOrDestructure` 补齐 `const`/`let`/`var` 与 `UPPER_CASE` 常量。
  - **0 新增语言键**（维持 512 键 × 9 语言）。

### Wave 25C（`6c0bac8`）— 意图对齐重排、0ms 宏续写、HTTP-500/权限/超时感知与热路径/A11y
- **`src/host/context-builder.js` / `instant-candidates.js` / `predictor-service.js`**：
  - `summarizeTurn()` 补齐返回 `lastErrorKind`；`HTTP 4xx/5xx` 归一化为 `HTTP-500` 以通过 `SAFE_ENTITY_ERR_RE`；区分纯文档修改 `docsOnlyEdit`（不再误提示跑测试）及权限拒绝 `deniedOnly` / 命令超时 `timedOut`；修正 `phaseCue` 冲突优先于测试通过并要求可靠通过信号。
  - LLM 多候选重排接入 `request.intent`（`verify`/`explain`/`continue`/`shorter`）并跳过纯文档回合的 `needsTest` 加权；`tryLocalTypeAhead` 在非 Turn-0 纳入已校验 `provisionalByAnchor` 宏展开/上下文候选（保持 `local-pin:` + `SOURCE_CONTEXT` + 非空前缀三重零发送隔离）；`dismissCandidate` 同步降权 `SOURCE_CONTEXT`。
- **热路径与 A11y（`semantic-filter.js`、`context-builder.js`、`results-log.js`、`budget-ledger.js`、`instant-candidates.js`、`overlay.js`、`settings.js`）**：
  - `bigramOverlap` 缓存命中提前至归一化之前、提升 `COMMIT_SEPARATE_RE`/`MIXED_CODE_EDIT_RE`、`semanticViolation` 缺省复用 `EMPTY_SET`；`redactSecrets` 去重重复 `YAML_K8S_FLOW_*` 扫描；`results-log`/`budget-ledger` `dayKey` 分钟桶缓存、`levenshtein` 引用交换、`MATCH_NEG_RE` 提升；`cleanEntitiesOf` `WeakMap` 记忆化与单遍 `extractPositiveActionScopes`；`overlay.js` 复用 `activeHoverChunks` 消除重复 `Intl.Segmenter` 调用。
  - `overlay.js` 不可转向时隐藏死意图栏、两个 `data-nmp-deck-toggle` 补齐 `aria-haspopup="listbox"` / `aria-controls`、续写模式页脚隐藏 `· Del`；`settings.js` `sourceStats` 百分比封顶 `100%`、7 日活动图增加 `role="list"`/`listitem` + `aria-label`，装饰进度条标注 `aria-hidden="true"`。

## 2. 验证证据

- **完整检查（`npm.cmd run check`）**：**726/726 测试通过**（含新增 `test/wave25-355kb-redteam-intent-ux.test.mjs` 及全部历史测试），README 同步检查通过，`node --check lib/index.js` / `lib/client.js` 通过。
- **产物体积与安全审计**：`lib/client.js` = **`357,397 B`**（较基线 `655,888 B` 累计节省 **`298,491 B` / `-45.5%`**，较 Wave 24 再减 **`24,984 B`**，超出 `< 365 KB` 目标 `7.6 KB`），`NULS: false`、`RETURN_GLUED: 0`、`DESTR: 0`、`MEMBER_CORRUPT: 0`，全部受保护契约与 9 语言 LZ77 回环校验通过。
- **基准测试（`node tools/bench-perf.mjs`，Node v24.21.0 · win32 x64）**：
  - `extractTurnConstraints`（100 轮热 / 冷）：`0.058 ms` / `0.072 ms`（`17,241` / `13,870 ops/s`）
  - `redactSecrets`（200 条热 SHA-256 LRU / 秘密样本）：`0.420 ms` / **`0.245 ms`**
  - `trimMessages`（100 轮增强 / 40 轮紧凑）：`0.189 ms` / `0.112 ms`
  - `countGraphemes` BMP 快速路径：`1.794 ms / 10k`（**47.2x** vs `Intl.Segmenter` `84.752 ms`）
  - `isAskingHighImpactApproval`（3k 字符）：**`0.015 ms`**（`6.45M ops/s`）
  - `classifyDisplayDecision`（缓存布尔）：**`0.376 ms`**（`2.66M ops/s`）
  - `buildInstantCandidates`：`2.110 ms`（`47,400 ops/s`）
  - `contextReader.read`（100 轮冷 / 热命中 / 101 轮增量）：`7.356 ms` / **`0.176 ms`（41.8x）** / `1.054 ms`（**7.0x**）
  - `detectConversationLanguage`（120 轮简短）：`0.321 ms`（`155,715 ops/s`）
  - `handleSessionState` O(1) piggyback：**`0.007 ms/call`**（`146,103 ops/s`）
  - `budget-ledger reserve()`（延迟落盘后中位数）：`4.008 ms`
- **隔离 DSH Web 双窗口 E2E（`tools/web-session-sync-e2e.mjs --isolated-web --headless`，端口 `3091`/`3095`）**：`LAUNCH_EXIT=0`（`bootSeconds: 23.55`），`SESSION_SYNC_EXIT=0`，`error: null`，**10/10 检查全部通过**，`predictionCallsForTurns: [1, 1]`；测试结束后端口全部释放（`PORTS_LEFT=none`）。
- **未验证项**：真实 DSH 桌面端实机 UI 与快捷键交互（待用户桌面端实机验收）。

## 3. 主要文件清单

- `scripts/build-client.mjs`、`lib/client.js`、`lib/build-manifest.json`、`src/shared/build-id.js`
- `src/client/controller.js`、`src/client/overlay.js`、`src/client/settings.js`
- `src/shared/output-validation.js`、`src/shared/prompt.js`
- `src/host/budget-ledger.js`、`src/host/context-builder.js`、`src/host/instant-candidates.js`、`src/host/predictor-service.js`、`src/host/results-log.js`、`src/host/semantic-filter.js`
- `test/wave25-355kb-redteam-intent-ux.test.mjs`
- `docs/maintenance/20261230-wave-25-355kb-redteam-intent-ux.md`、`docs/README.md`
