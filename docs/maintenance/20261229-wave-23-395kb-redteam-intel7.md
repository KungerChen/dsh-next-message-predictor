<a id="20261229-wave-23-395kb-redteam-intel7"></a>
# Wave 23 维护记录：突破 400 KB 客户端包（398.4 KB / -39.3%）、红队安全与并发加固、智能分流与 Deck ARIA 1.2

- **记录 ID**：`20261229-wave-23-395kb-redteam-intel7`
- **日期**：`2026-12-29`
- **基线提交**：`a762ccb`（Wave 22D）
- **本轮提交**：`7ad2f52`（Wave 23A+23B+23C）、23D 文档提交
- **交接状态**：已自测、隔离 DSH Web 双窗口 E2E 10/10 验证通过，待用户桌面端实机验收
- **回退参考**：`git revert 7ad2f52` 或回退至 `a762ccb`

## 1. 目标与变更摘要

### Wave 23A（`7ad2f52`）— 红队安全、语义、并发与账本/日志加固
- **脱敏与命令白名单（`src/host/context-builder.js`）**：
  - URL Basic Auth 与 Digest/OAuth 正则收紧，覆盖引号、IPv6 与下划线凭据及尾引号；CLI 短参数合并（`curl -sSu`/`-sSb`/`-U`/`--proxy-user`/空用户名、`docker login -p`、`ConvertTo-SecureString`）逐项拦截。
  - `os.getenv`/`os.environ.get`/`process.env` 回退链支持 `b/r/f` 前缀、`key=`、`.strip()`/`.trim()` 与 LHS 秘密名及元数据后缀；`ASSIGNMENT_RE` 的 `isCleanOneArgEnvCall` 支持可选 `, [REDACTED]` 与 `.strip()` 且仅在无未脱敏 `or` 回退时放行，修复双重脱敏与幂等性缺陷。
  - JSON/K8s YAML 补齐双转义引号、反向空值、中间属性缩进校验与单引号 `''` 转义（上限 48 行）；`hasSecretCodeSegment` 检查全部非根点分段并将 `CODE_REF_SECRET_LOOK_RE` 收紧为 `(?:super|my|real)(?:secret|pass...|token)\w*` 搭配 `CODE_REF_PASCAL_SECRET_RE`，兼顾 `config.mySecretVal.value` 拦截与 `config.redactSecrets`/`this.getSessionToken()` 零误报。
  - `UNSAFE_CMD_SUBCMD_RE` 扩展长参数与粘连短参数（`-[prcfIsbCZot]\S+`、`dotnet test -[las]`、`mvn -s/-f`、`gradle -b/-g`、`cargo -Z`）；`openLoopTarget` 收紧字符与提示词注入词守卫。
- **语义过滤与提示词转义（`src/host/semantic-filter.js`、`src/shared/prompt.js`）**：
  - 修复只读主题名词遮蔽同句独立高影响动词（H6）；补齐英文 `and` 转折、双重否定与中文边界词（H7）；保留 1 句衰减边界（`nonProposalStreak >= 2`）。
  - `extractPositiveActionScopes` 返回 `new Set(result)` 防缓存污染，`ASK_HIGH_IMPACT_CACHE` 增加 `<= 8192` 长度上限；`classifyDisplayDecision` 拆分分句时保留 `？?` 问号、`COMPARE_RE` 恢复 `vs|versus|compare` 并结合 `PICK_INNER_RE` 精准拦截 `I prefer Option A vs Option B` 同时放行对比与问句。
  - `prompt.js` 转义零宽/bidi/NBSP/全角空格、`补充：`、`Note:`、Markdown 前缀、裸 `System:`/`Assistant:`/`Developer:` 以及带属性的 `</?next_user_message_prediction\b[^>]*>`。
- **原子 IO、流式解析、账本与日志（`src/host/atomic-json.js`、`src/host/model-provider.js`、`src/host/budget-ledger.js`、`src/host/results-log.js`）**：
  - `atomic-json.js` 升级为 64 容量 LRU `markDirEnsured`、`randomBytes(8).toString('hex')`、`open(temp, 'wx', 0o600)` 与单次 `EEXIST` 重试。
  - `model-provider.js` 加固 `rootNullPos > 0`、`rootExpectComma` 与严格 JSON 空白集 `[ \t\r\n]`。
  - `budget-ledger.js` 改用 `Object.create(null)`、`UNSAFE_OBJ_KEYS`（`__proto__`/`constructor`/`prototype`）与 `Object.hasOwn`；修复 `prune()` 清理 `reserveBackups` 时按 `rv.dispatchKey`（而非 UUID 键）匹配，避免跨午夜翻日误删在途预留备份。
  - `results-log.js` 在序列化异常、批次丢弃与损坏 JSONL 行时准确累加 `droppedCount`/`droppedLines` 并标记 `partial`。
- **客户端状态与竞态防护（`src/client/controller.js`）**：
  - `peekHostCache` 支持 `awaitingBackground` 时经 `setAssist` 保留 `provisional`/`upgrading` 标记并在全部非 offer/错误出口调用 `clearPeekUpgrading()`；`stashOfferRecord` 实施 LRU 上限并在锁定临时预览前优先响应宿主权威 `stale`/`stale-context`。
  - 500ms 节流补齐 `storageCfgTimer` 尾部刷新（`dispose` 清理）；`local-demote` 写入前先校验 JSON 对象；`claimSend` 在 `await` 后二次校验 `sendOnTab`、`revision`、`provisional`、`expiresAt` 与 `sessionVersion`。

### Wave 23B（`7ad2f52`）— 字符串驻留与 2 字节短符号池（首次突破 400 KB）
- **`scripts/build-client.mjs`**：
  - 引入词法感知的重复字符串驻留器（`scanStringTokens`），在 `replaceTypeofChecks` 后自动将高收益无转义字面量（跳过 `'use strict'` 与 `'data-nmp-*'`）驻留至 2 字节无冲突短符号池；对象键采用 `[sym]` 计算属性，并在相邻标识符边界（如 `return` 与符号之间）自动补空格，消除 `returnCW` 类粘连。
  - 扩充 `TYPE_HELPER_GLOBALS`（纳入 `Map`/`Set`/`Promise`/`Symbol`/`JSON`/`Math`/`Date`/`Array`/`Object`/`String`/`Number`/`Boolean`/`RegExp`/`Error`/`SVGElement`/`HTMLInputElement`/`Buffer`/`structuredClone`）、修复 `...spread` 点号边界、新增 `_g`/`_js`/`_mf`/`_dn`/`_ae`/`_re`，局部唯一声明缩短阈值降至 `{5,}` 并排除单参箭头函数。
  - `context-builder.js` 删除较慢的纯 JS `fastHash128`，统一使用原生 OpenSSL SHA-256。
  - `overlay.js` `onPortalMutation` 提前判断 `portalScheduled`，叶子节点跳过深层 `querySelector`。
  - **0 个新增语言键**（维持 512 键 × 9 语言不变）。

### Wave 23C（`7ad2f52`）— 智能分流、ARIA 1.2 与设置页遥测完善
- **`context-builder.js` / `instant-candidates.js` / `predictor-service.js`**：新增 `recalledErrorFromFail`（正确将 `FAIL <path>` 归为 `test`）、从 `ERROR_CLASS_TYPE_RE` 移除 `TypeError`、`cleanTestPass` 清理 `lastVerifiedErrorTarget`、收紧 `ERROR_CLASS_BUILD_RE`；`provisionalOffer` 为宏展开固定短语预留槽位并支持偏好 tie-break；`configSet` 清理 `lastEffortByRoute`；单遍 `habitOut` 排序与 LLM 重排加入 `openLoopTarget`/`hasPassPhase`/`hasConflictPhase`/`errClass === 'test'` 加权。
- **`overlay.js`**：Deck 升级为 ARIA 1.2 `combobox` + `listbox`（`role="option"` 与外层兄弟固定/忽略按钮，无嵌套 `<button>`）；`srLiveRegion` 采用稳定挂载的 `lastAnnouncedRef` 防键入刷屏并保留续写后缀与 `sendOnTab` 提示。
- **`settings.js`**：优先采用权威 `summary.showRate`（含 `shownNum <= reqNum` 回退）、展示触发方式采纳百分比、`summary7d:` 增补 `showRate=` 与 `fb=`；Blob 导出 URL 撤销延长至 `10000` ms 并在异常分支即时释放。

## 2. 验证证据

- **完整检查（`npm.cmd run check`）**：**718/718 测试通过**（含新增 `test/wave23-395kb-redteam-intel7.test.mjs`、`wave22`、`wave21`、`bundle-smoke`、`i18n`、`no-local-paths`），README 同步检查通过，`node --check lib/index.js` / `lib/client.js` 通过。
- **产物体积与安全审计**：`lib/client.js` = **`398,439 B`**（相较基线 `655,888 B` 累计节省 **`257,449 B` / `-39.3%`**，较 Wave 22 再减 **`22,024 B`**），`NULS: false`、`RETURN_GLUED: 0`、`DESTR: 0`、`MEMBER_CORRUPT: 0`、`TYPE_GLOBAL_WRAP: 0`，全部受保护契约与 9 语言 LZ77 回环校验通过。
- **基准测试（`node tools/bench-perf.mjs`，Node v24.21.0 · win32 x64）**：
  - `extractTurnConstraints`（100 轮热 / 冷）：`0.058 ms` / `0.072 ms`（`17,182` / `13,908 ops/s`）
  - `redactSecrets`（200 条热 SHA-256 LRU / 秘密样本）：`0.407 ms` / `0.251 ms`
  - `trimMessages`（100 轮增强 / 40 轮紧凑）：`0.190 ms` / `0.091 ms`
  - `countGraphemes` BMP 快速路径：`1.764 ms / 10k`（**50.5x** vs `Intl.Segmenter` `89.110 ms`）
  - `isAskingHighImpactApproval`（3k 字符）：**`0.015 ms`**（`6.67M ops/s`）
  - `classifyDisplayDecision`（缓存布尔）：**`0.539 ms`**（`1.85M ops/s`）
  - `buildInstantCandidates`：`1.952 ms`（`51,243 ops/s`）
  - `contextReader.read`（100 轮冷 / 热命中 / 101 轮增量）：`7.203 ms` / **`0.127 ms`（56.5x）** / `0.987 ms`（**7.3x**）
  - `detectConversationLanguage`（120 轮简短）：`0.321 ms`（`155,715 ops/s`）
  - `handleSessionState` O(1) piggyback：**`0.007 ms/call`**（`147,395 ops/s`）
  - `budget-ledger reserve()`（延迟落盘后中位数）：`4.018 ms`
- **隔离 DSH Web 双窗口 E2E（`tools/web-session-sync-e2e.mjs --isolated-web --headless`，端口 `3091`/`3095`）**：`LAUNCH_EXIT=0`（`bootSeconds: 6.2`），`SESSION_SYNC_EXIT=0`，`error: null`，**10/10 检查全部通过**，`predictionCallsForTurns: [1, 1]`；测试结束后端口全部释放（`PORTS_LEFT=none`）。
- **未验证项**：真实 DSH 桌面端实机 UI 与快捷键交互（待用户桌面端实机验收）。

## 3. 主要文件清单

- `scripts/build-client.mjs`、`lib/client.js`、`lib/build-manifest.json`、`src/shared/build-id.js`
- `src/client/controller.js`、`src/client/overlay.js`、`src/client/settings.js`
- `src/shared/prompt.js`
- `src/host/atomic-json.js`、`src/host/budget-ledger.js`、`src/host/context-builder.js`、`src/host/instant-candidates.js`、`src/host/model-provider.js`、`src/host/predictor-service.js`、`src/host/results-log.js`、`src/host/semantic-filter.js`
- `test/wave21-hardening-430kb-intel5.test.mjs`、`test/wave23-395kb-redteam-intel7.test.mjs`
- `docs/maintenance/20261229-wave-23-395kb-redteam-intel7.md`、`docs/README.md`
