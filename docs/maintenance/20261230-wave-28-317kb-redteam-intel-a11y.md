<a id="20261230-wave-28-317kb-redteam-intel-a11y"></a>
# Wave 28：317 KB 成员访问驻留包（`-51.6%`）、红队/云凭据/提示词加固与智能/无障碍修复

- **日期**：2026-12-30
- **版本**：`0.9.1`（`PROMPT_VERSION = 'nmp-v4-short'` 未变，0 新增语言键）
- **状态**：已自测与隔离 Web 实机验证，待用户桌面端实机验收
- **回退参考**：`3bcb7eb`（Wave 27 文档提交）/ `de79ea9`（Wave 27 代码提交）

## 原因与目标

在 Wave 27 达成 `340,359 B`、735/735 与双窗口 E2E 10/10 后，执行四路并行审查并一次性落地高价值修复：

1. **包体积跌破 `320 KB`（Wave 28D）**：通过词法安全的计算成员访问驻留（`.prop` / `?.prop` → `[sym]` / `?.[sym]`）、修复 `[xx]:` 后的 `STYLE_RE` 风格对象提升、空闲 1 字节标识符（`O/Q/R/V/W/X/Y`）晋升与 4 项构建器词法缺陷根治，将 `lib/client.js` 压缩至 **`317,270 B`**（累计减半 `-51.6%`）。
2. **红队安全与脱敏/校验清零（Wave 28A）**：补齐三层 JSON `Basic`/`Cookie`、PyPI/SendGrid/GOCSPX/Databricks/GitLab/age/Discord/Telegram、XML/SQL/Dockerfile `ARG`/HCL/Rust `env::var`/单行三引号/base64 `==` 闭合/联合类型/Go typed const/`\uFE55`/大写 `HTTP`、`isSafeCmdEntity` 写操作拦截、提示词与输出校验 smuggling、`回滚` 自相矛盾与高危 CLI/婉语、`isSessionId('__proto__')` 持久化账本自拒防线。
3. **宿主智能与状态一致性（Wave 28A）**：修复 `phaseCue` 漏挂测试失败目标、`RECALL_ERR_RE` 未脱敏路径先写入、`errorClass === 'type'` 跳过 `errScan`、`summarizeTurn` 跨命令误清 `exit-nonzero`、新增 `HTTP-429`/5xx/`EADDRINUSE`/`ECONNREFUSED`/`ENOENT`/`non-fast-forward`/无实体 `type` 即时跟进、`macroList` 预算双扣与 `LEAD_VERB_SYNONYMS` 扩展。
4. **客户端与无障碍完善（Wave 28B）**：`nmpPlainOf` 循环保护与仅缓存父语言；`isClientHighImpactText` 位置否定与转折拆句；`applySessionSnapshot` `branchEpoch`；全角 `／`/`@`/`＠` 命令拦截；`notePartialInserted` `suspendedOffers` 备份；`dismissCurrent` `local-provisional:` `offersBySession` 清理；Deck `< 2` 自动关闭；`settings.js` live regions/`aria-invalid`/`aria-describedby`/`confirmLedgerReset` `alertdialog` 与 RTL 逻辑属性。

## 修改文件清单

- **构建与国际化**：`scripts/build-client.mjs`、`src/client/i18n.js`、`lib/client.js`、`lib/build-manifest.json`、`src/shared/build-id.js`
- **共享模块**：`src/shared/protocol.js`、`src/shared/prompt.js`、`src/shared/output-validation.js`、`src/shared/config.js`
- **宿主逻辑**：`src/host/context-builder.js`、`src/host/semantic-filter.js`、`src/host/instant-candidates.js`、`src/host/results-log.js`、`src/host/budget-ledger.js`、`src/host/session-state.js`、`src/host/predictor-service.js`
- **客户端与无障碍**：`src/client/controller.js`、`src/client/overlay.js`、`src/client/settings.js`
- **测试**：`test/wave28-317kb-redteam-intel-a11y.test.mjs`、`test/wave27-340kb-redteam-intel-a11y.test.mjs`

## 关键变更摘要

### 1. Wave 28D：`317,270 B`（`-23,089 B` vs W27 / `-51.6%` vs `655,888 B`）
- **计算成员访问驻留（`.prop` / `?.prop` → `[sym]` / `?.[sym]`）**：在跳过 `isSkippedChunk`（保留 `nmpUnpackLzAll` 热循环）及 `['__proto__', 'constructor', 'prototype', 'createElement', 'toString', 'valueOf']` 后复用已有字符串符号并追加高频属性，保留全部 7 个字面量对象键契约。
- **风格提升恢复与 1B 晋升**：`STYLE_RE` 支持 `[sym]` 键；`ukey` 阈值降至 `5`；值位置 `data-nmp-*` 驻留；剩余空闲 1B 标识符（`O/Q/R/V/W/X/Y`）晋升给最高频 2B 字符串符号。
- **构建器词法缺陷根治**：`scanStringTokens`/`scanAlphaTokens` 增加 `justClosedCaseColon` 与 `caseTernaryStack`（修复 `case 'a': { myLabel: break }`）；`pendingClass` 排除对象键 `{ class: 1 }`；`afterDot` 阻断 `obj.return/2` 误入正则与 `mod.default` 误置 `inCaseHead`；`replaceGlobalsFullChunk` 改为整块单遍词法扫描，防止跨字符串重置括号栈。

### 2. Wave 28A：安全、脱敏、召回与意图
- **共享协议与校验**：`isSessionId` 与 `budget-ledger.reserve()` 拒绝 `__proto__`/`constructor`/`prototype`；`prompt.js` 规范化 `\r` 并转义 `<｜...｜>`、`<<SYS>>`、`### System`、角色 XML 标签及 `\uFE13/\u02D0/\uA789/\u2236`；`output-validation.js` 阻断 Zalgo `\p{M}{4,}`、孤立 `\u20E3`、Markdown 图片/`javascript:` 链接及未闭合 `<!--`/`<![CDATA[`；`NMP_EQUIV_PUNCT` 新增全角括号 `（`/`）`。
- **脱敏与 ReDoS 防护**：Rule 23/24 支持 `\\{0,7}["']`（三层 JSON `Basic`/`Cookie`）；新增 `EXTRA_CLOUD_RULES`（PyPI、SendGrid、GOCSPX、Databricks、GitLab、age、Discord、Telegram、XML、SQL、Dockerfile `ARG`、HCL `variable`、Rust `std::env::var`）且锚定 `EXTRA_CLOUD_FAST_RE` 消除 O(N²) 回溯（`wave5b` 线性时间回归通过）；补齐 `\uFE55`（含 `ASSIGNMENT_RE`）、大写 `HTTP`、Rust `r##`、Python 单行 `"""` 及 base64 `==` 闭合、Go typed const 与联合类型注解；`isSafeCmdEntity` 阻止 `format`/`-u`/`updateSnapshot` 并仅放行白名单 `=` 选择器；`looksLikeBase64UrlSecret` 不再豁免含 ≥24 位随机段的带前缀令牌。
- **语义与召回**：同步 `回滚` 至 `ACTION_PATTERNS`，修复 `git checkout -- .` 末尾词边界，补齐 `helm`/`kubectl`/`aws s3 rm`/`git tag -d`/`删库`/`强推`/`照办`/`send it`/`我要 A`；`RECALL_ERR_RE` 在写入 `recalledFileTarget` 前完成路径安全与脱敏检查；`summarizeTurn` 记录 `lastErrorCmd`，仅在同命令 `exit-zero`（或 `tool-error`）时清除非测试错误；`errorClass === 'type'` 补充扫描 `errScan`；`phaseCue` 补充 `测试失败`/`failure` 目标挂载与 `testOnlyEdit`/`configOnlyEdit` 分支；`instant-candidates.js` 新增 `HTTP-429`/5xx/`EADDRINUSE`/`ECONNREFUSED`/`ENOENT`/`non-fast-forward` 与无实体 `type` 跟进；`results-log.js` `dayKey` 补齐 `NaN` 防护；`predictor-service.js` 修复 `macroList` 双扣预算并扩展 `LEAD_VERB_SYNONYMS`/`BARE_GENERIC_RE`。

### 3. Wave 28B：客户端与无障碍
- `src/client/i18n.js`：`nmpPlainOf` 加入循环防护且仅对父语言（`en`/`zh`/`es`）缓存明文。
- `src/client/controller.js`：`isClientHighImpactText` 升级为去混淆 + 位置否定 + 转折分句；`applySessionSnapshot` `sameTurn` 补 `branchEpoch`；`claimSend`/弹层统一 `/^[/／@＠]/u`；`notePartialInserted` 备份 `suspendedOffers`；`dismissCandidate` 校对锚点并同步 `text`；`dismissCurrent` 清理 `local-provisional:` 对应的 `offersBySession`。
- `src/client/overlay.js` & `src/client/settings.js`：候选 `< 2` 时调用 `setDeckOpen(false)`；复用 `NMP_IS_MAC`/`NMP_IS_LINUX`；补齐 `loading`/`hostUnavailable`/`resultNote` 语义角色、`nmp-pinned-error`/`aria-invalid`/`aria-describedby`、`pinnedImportInput` 标签与 `Escape`、`confirmLedgerReset` `alertdialog` 及 RTL 逻辑属性。

## 兼容回退备注
本轮同步核实并保留了 3 项既有契约：
- `handlePredict` 未知会话保持由 `contextReader.verifyAnchor` 返回 `{ kind: 'stale' }`（未改为 403，兼容 `host-plugin`/`host-service` 既有测试）。
- `handleSendClaim` 保留 `offer.slashIndices?.[claimedIndex] === true`（兼容 `wave19a` 合成 offer 夹具，所有 Wave 27/28 新生成 offer 均包含完整 `slashIndices`）。
- `nmpNextPartialChunk` 保持允许前导 `\n`（兼容 `wave12a` 单测契约）；`results-log` `prunePending` 保留完整扫描以确保模拟定时器测试即时清理。

## 验证证据

1. **构建、README 与全量测试（`npm.cmd run check`）**：退出码 `0`
   - `lib/client.js` = **`317,270 B`**（较 Wave 27 `340,359 B` 减少 **`23,089 B`**；较初始 `655,888 B` 累计减少 **`338,618 B` / `-51.6%`**）。
   - 审计：`AUDIT_NULS: false`、`RETURN_GLUED: 0`、`DESTR: 0`、`BAD_SHORT_KEYS: []`；9 语言 LZ77 种子树回环校验通过。
   - `READMEs are up to date`，**738 / 738** 测试通过，`node --check lib/index.js` 与 `node --check lib/client.js` 通过。
2. **性能基准（`node tools/bench-perf.mjs`，Node v24.21.0 · win32 x64）**：
   - `extractTurnConstraints` `0.061 / 0.068 ms`
   - `redactSecrets`（200 条 LRU）`0.464 ms`
   - `countGraphemes` BMP 快路径 `1.739 ms / 10k`（**49.5x**）
   - `isAskingHighImpactApproval` `0.028 ms`（`3.60M ops/s`）
   - `classifyDisplayDecision` `0.424 ms`（`2.36M ops/s`）
   - `buildInstantCandidates` `2.132 ms`（`46,909 ops/s`）
   - `contextReader.read` 冷 `10.063 ms` / 热 **`0.149 ms`（67.7x）** / +1 增量 `1.059 ms`（**9.5x**）
   - `handleSessionState` O(1) 顺带 **`0.007 ms/call`**
   - `budget-ledger reserve()` **`3.973 ms`**
3. **隔离 DSH Web 双窗口 E2E（`3091`/`3095`，无头 Chromium）**：
   - `LAUNCH_EXIT=0`（`bootSeconds: 5.39`）、`SESSION_SYNC_EXIT=0`、`error: null`、**10/10 PASS**、`predictionCallsForTurns: [1, 1]`、`PORTS_LEFT=none`。
4. **未验证项**：
   - 原生桌面端（DSH Desktop）实机目视与快捷键/输入法体验待用户实机验收。
   - 推送后的 GitHub Actions 双平台 CI 状态见汇报输出。
