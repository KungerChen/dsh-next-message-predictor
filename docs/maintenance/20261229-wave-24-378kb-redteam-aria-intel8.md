<a id="20261229-wave-24-378kb-redteam-aria-intel8"></a>
# Wave 24 维护记录：382.4 KB 客户端包（-41.7%）、红队 P0/H1–H4 清零、真 ARIA 1.2 Deck 与智能一致性修复

- **记录 ID**：`20261229-wave-24-378kb-redteam-aria-intel8`
- **日期**：`2026-12-29`
- **基线提交**：`306037a`（Wave 23D）
- **本轮提交**：`f2f8ec9`（Wave 24A+24B+24C）、24D 文档提交
- **交接状态**：已自测、隔离 DSH Web 双窗口 E2E 10/10 验证通过，待用户桌面端实机验收（按用户指令完成本次修复后停止）
- **回退参考**：`git revert f2f8ec9` 或回退至 `306037a`

## 1. 目标与变更摘要

### Wave 24A（`f2f8ec9`）— 红队安全、语义、并发、脱敏与真实 Bug 清零
- **脱敏与命令白名单（`src/host/context-builder.js`）**：
  - **P0-1**：修复 `REDACT_JSON_VALUE_FAST_RE` 漏检 JSON 转义 `\"value\"` 的缺陷，升级为 `/\\?"value\\?"/iu` 并在规则 35–36 保留原引号定界符。
  - **P0-2**：修复正向 K8s YAML 单引号多行末尾 `'''` 转义引号导致后续行泄露的缺陷（统一使用奇数尾引号判断）。
  - **H1**：环境变量回退规则允许 `\s*` 换行与可选外层括号 `(...)`，`process.env` LHS 支持 `[:=]`，`config` 分支修复 `(?:\?\.)?\[` 方括号访问，并补齐 `if ... else` 回退保护与 `isCleanOneArgEnvCall` 守卫。
  - **H2**：移除反序 JSON/YAML K8s 规则的强制 `}` 锚点，放宽中间字段上限至 `256`、`skippedProps >= 8`。
  - **H3**：补齐 `curl -u user:"pass"` 与未加引号 `ConvertTo-SecureString -String ...`。
  - **M2**：扩展 `UNSAFE_CMD_SUBCMD_RE`（`output-?file`、`env-?file`、`preset`、`testsequencer`、`testresultsprocessor`、`dependencyextractor`、`testrunner`、`python-executable`、`bootstrap`、`prepend`、`options`、`include-dir`、`root`、`log-file`、`junitxml`、`basetemp`、`redirect-warnings`、`toolchains`、`diag`、`scan`、`unsafe-fixes`、`gccgoflags`、`workspaces` 及 `pnpm/yarn/bun test @`）。
  - **M3**：`CODE_REF_SECRET_LOOK_RE` 补充 `(?:super|my|our|real)[_-]?(?:secret|pass...|token)\w*|secret[_-]?(?:key|val)\w*`，拦截 `this.secretKeyValue` / `self.ourSecretPass`，同时保持 `config.redactSecrets`、`env.DB_PASSWORD`、`config.dbPassword`、`this.getSessionToken()` 零误报。
  - **M6**：`openLoopTarget` 先对未剥离 `_` 的文本执行脱敏与安全校验，仅剥离 `*`/`~`/`` ` ``，并封堵不可见 Unicode 与 `git_push`/`rm_rf`/`release prod`/`drop prod db` 等变体。
- **语义过滤、提示词与输出校验（`src/host/semantic-filter.js`、`src/shared/prompt.js`、`src/shared/output-validation.js`）**：
  - **P1-1**：收紧 `isNegatedAt` 的 `and` 转折例外，防止 `"don't run lint and push"` / `"don't edit foo and delete backup"` 吞掉后续高影响动词。
  - **H4**：补齐 `推吧`、`release prod/production/staging`、`ship it to prod`、`drop (the|prod) (database table|table|database|db)`、`^继续吗` 与 `proceed?`/`confirm?`（修正外层 `\b` 词边界与 `v2.0` 小数点问号边界）；`INLINE_PLAN_RE` 分支在 `continue` 前检查 `GENERIC_CONFIRM_TAIL_RE`；保留 1 句衰减 `nonProposalStreak >= 2`。
  - **M1**：为 `ASK_HIGH_IMPACT_CACHE` 两条早退分支补齐 `assistantText.length <= 8192` 守卫。
  - **M4**：单方面代选拦截补充 `倾向|偏向|优先|试试|先做|还是|直接`、`try|prefer`、`1st/2nd/3rd one please` 与混合对比+带问号代选尾巴。
  - **M5**：统一补充 `\u115F\u1160\u17B4\u17B5\u2800\u3164\uFFA0\u{E0000}-\u{E007F}` 不可见 Unicode 过滤、裸 `User:`/`用户：`/`助手：`/`系统：`/`Tool:` 与括号内空白转义，并在 `buildManualSuffix` / `buildTailPredictionPrompt` 对动态片段执行 `sanitizePromptSnippet`；`output-validation.js` 同步扩展 `CONTROL_RE`。
- **日志、账本与客户端竞态防护（`src/host/results-log.js`、`src/host/budget-ledger.js`、`src/client/controller.js`）**：
  - `results-log.js`：`agg.outcomes` 改用 `Object.hasOwn`；常规行 `JSON.parse` 前增加时间戳正则预筛。
  - `budget-ledger.js`：`normalizeLedgerStore` 迁移热重载继承的普通 `{}` 对象至 `Object.create(null)`，`hasDispatch`/`turnCalls`/`markShown` 补齐 `Object.hasOwn`。
  - `controller.js`：**P1-2** `prov.local` 单遍过滤保证 `candidates`/`sources` 索引对齐；**P1-3** `peekHostCache` 尊重 `isProvisionalLocked()` 并暂存权威 offer 到 `offersBySession`；**P1-4** 中止但仍 resolve 时调用 `clearPeekUpgrading()` 并处理权威 `stale`/`stale-context`（补充 `turn-dismissed` 至外层 allowlist）；**P1-6** 修复时钟回拨 `elapsed >= 0 && elapsed < 500`、`storageCfgSeq` 防乱序覆盖及 `local-demote` 逐项校验；**P1-7** `claimSend` `await` 后补充 `!canRunBuild()` 与非有限/过期校验（兼容 `undefined` 测试夹具）；将 `readStatus` 双重 `JSON.stringify` 替换为 `sameConfig`/`shallowEq`。

### Wave 24B（`f2f8ec9`）— 382.4 KB 极简客户端包（-41.7% / 0 新增语言键）
- **`scripts/build-client.mjs`**：
  - 修复局部缩短器两处过度拦截正则：排除控制关键字（`if/for/while/switch/with/catch/return/throw/else`）并引入词法感知的对象/解构简写集合 `collectShorthandOrDestructure`（仅保护真正简写/解构，不再误杀 `if(c){x=1}` 与数组字面量）。
  - 安全合并平衡单行连续 `const`/`let` 声明；新增值位置 `null`（`_N`）与 `void 0`（`_u`）别名（保持 `const _iA=Array.isArray` 前缀不变）。
  - `scanStringTokens` 阈值降至 `raw.length >= 3`、`save >= 4`，排除 `'__proto__'` 与 `get/set/async/static`/字段等号键；扩充 `TYPE_HELPER_GLOBALS` 20 项浏览器/JS 全局符号。
  - **0 新增语言键**（维持 512 键 × 9 语言）。

### Wave 24C（`f2f8ec9`）— 真 ARIA 1.2 Deck、智能一致性与设置页诊断
- **`src/client/overlay.js`**：将 `data-nmp-deck-pin`/`data-nmp-deck-dismiss` 按钮移出 `role="option"` 至外层行内兄弟容器（彻底消除 `nested-interactive`）；`srLiveRegion` 改用 `willSend` 与 `t('ghost.send')` 并在 `lastAnnouncedRef.current.text !== nextText` 时同步播报（覆盖删除/续写/语言切换）；修复筛选空结果时吞 `Tab` 的键盘陷阱、补齐空筛选 `Home`/`End`、重置 `deckPointerPosRef`、`scrollIntoView` 依赖 `deckFilter`（修复 `effectiveDeckIdx` TDZ）；`ResizeObserver(checkFull)` 改用 rAF 节流、`selectionchange` 与 `nmpReadAdoption` 增加快速路径。
- **`src/host/context-builder.js` / `instant-candidates.js` / `predictor-service.js`**：跨轮持久化 `lastVerifiedErrorFromFail`、`testsGreenNow` 时阻断旧报错污染 `{error}` 宏、`errorClass` 检查 `lastErrorKind === 'test'` 与 `errScan`、增补通过/冲突 `phaseCue`；抽出共享 `detectConflictPhase`（修复 `no <<<<<<<` 误判）；`instant-candidates` 补齐 `lint`/`build` 实体文案、修复 `"0 errors / 0 failed"` 误杀、报错态文件建议改为定位报错、扩充 `hasNonDocCodeMention`；`predictor-service` 统一 `type`/`lint`/`build` LLM 重排、`openLoopTarget` 本地加权与 `instantCandidates` `affinityBoost` 排序。
- **`src/client/settings.js`**：`summary7d:` 对齐 `showRate` 回退并增补 `kv=`、`unaltered=`；`triggerBreakdown` 百分比封顶 `100%`；`copyDiagnostics` 补齐 `Blob` 下载回退（10s `revokeObjectURL`）。

## 2. 验证证据

- **完整检查（`npm.cmd run check`）**：**722/722 测试通过**（含新增 `test/wave24-378kb-redteam-aria-intel8.test.mjs`、`wave23`、`wave22`、`wave21`、`wave17c`、`local-build-client`、`bundle-smoke`、`i18n`、`no-local-paths`），README 同步检查通过，`node --check lib/index.js` / `lib/client.js` 通过。
- **产物体积与安全审计**：`lib/client.js` = **`382,381 B`**（较基线 `655,888 B` 累计节省 **`273,507 B` / `-41.7%`**，较 Wave 23 再减 **`16,058 B`**），`NULS: false`、`RETURN_GLUED: 0`、`DESTR: 0`、`MEMBER_CORRUPT: 0`，全部受保护契约与 9 语言 LZ77 回环校验通过。
- **基准测试（`node tools/bench-perf.mjs`，Node v24.21.0 · win32 x64）**：
  - `extractTurnConstraints`（100 轮热 / 冷）：`0.060 ms` / `0.071 ms`（`16,584` / `14,104 ops/s`）
  - `redactSecrets`（200 条热 SHA-256 LRU / 秘密样本）：`0.421 ms` / `0.262 ms`
  - `trimMessages`（100 轮增强 / 40 轮紧凑）：`0.190 ms` / `0.092 ms`
  - `countGraphemes` BMP 快速路径：`1.817 ms / 10k`（**49.0x** vs `Intl.Segmenter` `89.052 ms`）
  - `isAskingHighImpactApproval`（3k 字符）：**`0.016 ms`**（`6.41M ops/s`）
  - `classifyDisplayDecision`（缓存布尔）：**`0.521 ms`**（`1.92M ops/s`）
  - `buildInstantCandidates`：`1.905 ms`（`52,493 ops/s`）
  - `contextReader.read`（100 轮冷 / 热命中 / 101 轮增量）：`7.695 ms` / **`0.129 ms`（59.7x）** / `0.983 ms`（**7.8x**）
  - `detectConversationLanguage`（120 轮简短）：`0.321 ms`（`156,006 ops/s`）
  - `handleSessionState` O(1) piggyback：**`0.007 ms/call`**（`139,140 ops/s`）
  - `budget-ledger reserve()`（延迟落盘后中位数）：**`3.902 ms`**
- **隔离 DSH Web 双窗口 E2E（`tools/web-session-sync-e2e.mjs --isolated-web --headless`，端口 `3091`/`3095`）**：`LAUNCH_EXIT=0`（`bootSeconds: 6.19`），`SESSION_SYNC_EXIT=0`，`error: null`，**10/10 检查全部通过**，`predictionCallsForTurns: [1, 1]`；测试结束后端口全部释放（`PORTS_LEFT=none`）。
- **未验证项**：真实 DSH 桌面端实机 UI 与快捷键交互（待用户桌面端实机验收）。

## 3. 主要文件清单

- `scripts/build-client.mjs`、`lib/client.js`、`lib/build-manifest.json`、`src/shared/build-id.js`
- `src/client/controller.js`、`src/client/overlay.js`、`src/client/settings.js`
- `src/shared/output-validation.js`、`src/shared/prompt.js`
- `src/host/budget-ledger.js`、`src/host/context-builder.js`、`src/host/instant-candidates.js`、`src/host/predictor-service.js`、`src/host/results-log.js`、`src/host/semantic-filter.js`
- `test/wave23-395kb-redteam-intel7.test.mjs`、`test/wave24-378kb-redteam-aria-intel8.test.mjs`
- `docs/maintenance/20261229-wave-24-378kb-redteam-aria-intel8.md`、`docs/README.md`
