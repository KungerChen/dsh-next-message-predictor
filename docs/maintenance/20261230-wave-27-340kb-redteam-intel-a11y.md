<a id="20261230-wave-27-340kb-redteam-intel-a11y"></a>
# Wave 27：340 KB 跨语言 LZ77 种子树、红队加固、召回/意图与无障碍修复

- **日期**：2026-12-30
- **版本**：`0.9.1`（`PROMPT_VERSION = 'nmp-v4-short'` 未变，0 新增语言键）
- **状态**：已自测与隔离 Web 实机验证，待用户桌面端实机验收
- **回退参考**：`8b59e92`（Wave 26 文档提交）/ `91b5b4d`（Wave 26 代码提交）

## 原因与目标

在 Wave 26 达成 `354,055 B`、731/731 与双窗口 E2E 10/10 后，继续并行推进四路专项审查：

1. **包体积与构建器安全（Wave 27C）**：在零 NUL、零协议破坏、9 语言无损往返前提下进一步压缩至 `<345 KB`，并修复构建器 5 处潜在 P2 边界缺陷。
2. **红队安全与脱敏/提示词加固（Wave 27A）**：补齐三层 JSON 序列化、Terraform `<<~EOF`/`r"""`、Go/Rust/Python/PowerShell/`httpie`、Unicode `/u` 折叠、孤立 `\u200D`/键帽 VS16、ChatML/Markdown 角色标签伪装与高危/代选混淆绕过。
3. **宿主智能与状态机修复（Wave 27A）**：修复 `summarizeTurn` 非测试错误清除条件、`RECALL_ERR_RE` 具体错误优先与 `HTTP-429`/文件行列剥离、新增 `testOnlyEdit`/`configOnlyEdit`、`dayKey(NaN)` 防护、以及 `handleSendClaim` 后端斜杠命令兜底拦截。
4. **客户端与无障碍修复（Wave 27B）**：修复 `isClientHighImpactText` 子句级否定与英文词边界、`dismissCandidate` 临时预览清理与 `suspendedOffers` 防护、Deck 筛选框卸载焦点恢复、RTL `insetInlineEnd`、`confirmSend` `alertdialog`、固定短语键盘编辑与 7 日图 `aria-label`。

## 修改文件清单

- **构建与国际化**：`scripts/build-client.mjs`、`src/client/i18n.js`、`lib/client.js`、`lib/build-manifest.json`、`src/shared/build-id.js`
- **共享校验与提示词**：`src/shared/output-validation.js`、`src/shared/prompt.js`
- **宿主逻辑**：`src/host/context-builder.js`、`src/host/semantic-filter.js`、`src/host/instant-candidates.js`、`src/host/results-log.js`、`src/host/budget-ledger.js`、`src/host/session-state.js`、`src/host/predictor-service.js`
- **客户端与无障碍**：`src/client/controller.js`、`src/client/overlay.js`、`src/client/settings.js`
- **新增测试**：`test/wave27-340kb-redteam-intel-a11y.test.mjs`

## 关键变更摘要

### 1. Wave 27C：`340,359 B`（`-48.1%`）与构建器 P2 修复
- **LZ77 跨语言种子树（`__p`）+ 55 码 `SHORT2`**：`en` 作为根字典，8 个子语言全部实现更小打包体积（`zh: 8,662 B <- en`、`en: 10,038 B`、`ja: 9,864 B <- zh`、`ko: 9,564 B <- en`、`es: 10,289 B <- en`、`fr: 10,730 B <- en`、`de: 11,114 B <- en`、`ru: 11,699 B <- en`、`pt: 9,403 B <- es`）；`nmpPlainOf` 与 `NMP_PLAIN_CACHE` 惰性缓存父明文，`settings.nav` 仍通过 `__nav` 零水合直读。
- **计算属性键驻留 `[xx]:`**：在排除 6 个契约键（`completedEventSeq`、`draftRev`、`pendingInteraction`、`summary`、`pinned`、`phase`）、`createElement` 与原型/保留名后，对重复长对象键执行 `[xx]:` 驻留。
- **安全 WebIDL 包装别名**：新增 `clearTimeout`、`setTimeout`、`.getBoundingClientRect()`、`Object.entries`、`Object.create`、`JSON.parse`、`Array.from` 别名；清理未使用的 `docRe`/`winRe`/`rafRe`/`cafRe` 变量。
- **5 处构建器 P2 修复**：`style:{...}` 3 字符局部标识符校验与 `transformCodeOutsideStrings` 包裹；`scanAlphaTokens` 跳过 `CTRL_KW`、追踪 `caseTernaryDepth` / `pendingClass` / 生成器 `*`；`replaceGlobalsSafe` 保护对象简写；`mergeConsecutiveDecls` 修正多行 `${...}` 模式判断；`replaceTypeofChecks` 阻断 `*/%^` 与 `delete`/`new`/`in`/`instanceof` 及 `?.`。

### 2. Wave 27A：安全、脱敏、召回与意图
- `src/shared/output-validation.js` & `src/shared/prompt.js`：增加 `STRAY_ZWJ_RE`、收紧 `STRAY_VS16_RE` 键帽条件；转义 `<|...|>`、`[INST]`/`[/INST]`、Markdown/编号包裹角色头、带空格 `</ next_user_message_prediction>` 与 `\uFE55`。
- `src/host/context-builder.js`：
  - `SECRET_NAME` 扩展 `db_pass`/`auth_pass`/驼峰 `*Pass`；Rule 22/38/39 与 `REDACT_JSON_VALUE_FAST_RE`（修复三层 JSON `\\\"value\\\"` 被快筛漏过）支持 `\\{0,7}"`；`httpie` 要求 `-a`/`--auth` 前置空白与大小写敏感 `(?-i:-a)`（修复 `--auth-type=bearer` 误伤）；补充 Go `:=`、Rust `r#"..."#`、Python `os.environ.setdefault`、PowerShell `Connect-AzAccount`/`ConvertFrom-SecureString -Key`、JS/TS 多行解构；恢复快筛 `/u` 标志。
  - `redactHeredocAndTripleBlocks` 支持 `<<~EOF`、连字符结束符、`r"""`、尾随标点与 `#` 注释；新增反转嵌套 `JSON_NESTED_NV_REV_RE`。
  - `RECALL_ERR_RE` 支持 `RateLimitError`→`HTTP-429`、剥离 `:line(:col)` 并回填 `recalledFileTarget`，保留 `genericErr` 回退使 Go `panic:` 不丢失且不覆盖 `TS2322`。
  - `summarizeTurn` 仅在显式 `exit-zero` 且同工具此前为 `exit-nonzero`（或 `tool-error`）时清除非测试错误，保留 `denied`/`timed-out`/`signaled`。
  - 区分 `docsOnlyEdit`、`testOnlyEdit`、`configOnlyEdit` 并扩展子句级冲突否定。
- `src/host/semantic-filter.js`：同步补齐 `docker rm` 至 `ACTION_PATTERNS` 与全部高影响审批检测正则；补充 `ship v2.0`、`走起吧`、`删\u200D除数据库`、点号混淆与 `结论：方案 A`/`the first one` 单方面代选拦截。
- `src/host/results-log.js`、`src/host/budget-ledger.js`、`src/host/session-state.js`、`src/host/predictor-service.js`：BMP/ASCII 快路径与模块级 `Uint32Array(513)` `levenshtein` 缓冲；`dayKey(NaN)` 返回 `'1970-01-01'`；`slashIndices` 服务端兜底阻断 `/` 开头的 `send.claim`；`localPhrases` 与 MMR 结合 `request.intent` 对齐排序。

### 3. Wave 27B：客户端与无障碍
- `src/client/controller.js`：子句级否定 + 英文词边界高影响检测；`dismissCandidate` 清理 `SOURCE_CONTEXT` 对应临时缓存并校验 `suggestionId` 后再更新 `suspendedOffers`；`dismissCurrent` 同步删除 `local-provisional:` 缓存。
- `src/client/overlay.js` & `src/client/settings.js`：Deck 筛选框卸载时恢复焦点至输入框；`isLocalPinOffer` 纳入 `assist.provisional === true`；RTL `insetInlineEnd: '8px'`；`confirmSend` `role="alertdialog"`；固定短语支持 `Enter`/`Space` 键盘触发编辑；7 日柱状图补充 `aria-label`。

## 验证证据

1. **构建、README 与全量测试（`npm.cmd run check`）**：退出码 `0`
   - `lib/client.js` = **`340,359 B`**（较 Wave 26 `354,055 B` 减少 **`13,696 B`**；较初始 `655,888 B` 累计减少 **`315,529 B` / `-48.1%`**）。
   - 审计：`AUDIT_NULS: false`、`RETURN_GLUED: 0`、`DESTR: 0`、`BAD_SHORT_KEYS: []`、`MEMBER_BAD: []`；9 语言 LZ77 种子树回环校验通过。
   - `READMEs are up to date`，**735 / 735** 测试通过，`node --check lib/index.js` 与 `node --check lib/client.js` 通过。
2. **性能基准（`node tools/bench-perf.mjs`，Node v24.21.0 · win32 x64）**：
   - `extractTurnConstraints` `0.060 / 0.066 ms`
   - `redactSecrets`（200 条 LRU）`0.433 ms`
   - `countGraphemes` BMP 快路径 `1.726 ms / 10k`（**50.8x**）
   - `isAskingHighImpactApproval` `0.029 ms`（`3.48M ops/s`）
   - `classifyDisplayDecision` `0.432 ms`（`2.31M ops/s`）
   - `buildInstantCandidates` `1.835 ms`（`54,490 ops/s`）
   - `contextReader.read` 冷 `9.177 ms` / 热 **`0.141 ms`（65.0x）** / +1 增量 `1.079 ms`（**8.5x**）
   - `handleSessionState` O(1) 顺带 **`0.007 ms/call`**
   - `budget-ledger reserve()` `4.005 ms`
3. **隔离 DSH Web 双窗口 E2E（`3091`/`3095`，无头 Chromium）**：
   - `LAUNCH_EXIT=0`（`bootSeconds: 25.42`）、`SESSION_SYNC_EXIT=0`、`error: null`、**10/10 PASS**、`predictionCallsForTurns: [1, 1]`、`PORTS_LEFT=none`。
4. **未验证项**：
   - 原生桌面端（DSH Desktop）实机目视与快捷键/输入法体验待用户实机验收。
   - 推送后的 GitHub Actions 双平台 CI 状态见汇报输出。
