# Wave 31：ReDoS 修复、ARIA 1.2 listbox 合规、语义/脱敏加固与 294.8 KB 包体优化

<a id="20261230-wave-31-redos-aria-intel-bundle"></a>

- **记录 ID**：`20261230-wave-31-redos-aria-intel-bundle`
- **日期**：2026-12-30
- **基线提交**：`2f15773`（Wave 30 CI `52803858814` 已通过，58s）
- **状态**：已自测、隔离 Web 双窗口实机验证通过；待用户桌面端实机验收
- **回退参考**：`git revert <wave-31-commit>`（仅涉及本记录文件清单）

## 原因与目标

基于 Wave 31 四路只读审计（Security & Concurrency Red-Teamer、Adversarial Bug Hunter、UX & Intelligence Scout、Perf & Bundle Architect），在不增加 i18n 键（保持 512 × 9）、不改 `PROMPT_VERSION = 'nmp-v4-short'`、保持默认零发送（`sendOnTab: false`）与 Node 22 CI 兼容（零 ES2025 内联正则修饰符）的前提下，集中修复两处 O(N²) ReDoS、未脱敏凭据、`send.claim` TOCTOU、重复 JSON 键与 HTML/Markdown 绕过、双重否定与同形字绕过、ARIA 1.2 `role="listbox"` 结构违规、跨标签页同步/多行局部采纳缺陷，并进一步压缩客户端包体至 **`294,851 B`**（较基线 `655,888 B` 节省 **`361,037 B` / `-55.0%`**）。

## 文件清单与改动摘要

- `src/shared/output-validation.js`
  - 新增 O(N) 顶层重复键扫描器 `hasDuplicateTopLevelJsonKeys`，在 `parsePredictionJson` 与 `parseCandidatesJson` 中先于 `JSON.parse` 拒绝重复键及 `\uXXXX` 逃逸重复键（`duplicate-keys`）。
  - 修复双空格绕过（`text.includes(']') && text.includes('(')`），新增 `hasUnsafeMarkdownLink` 解码数字实体/`%XX`/空白/`\`/全角冒号后拦截 `javascript:`/`data:`/`vbscript:`/`file:`。
  - 拦截未闭合高危标签、全角 `＜script＞` 与带 `on*=` 的自定义元素，保留 `--input <input>` 占位符豁免。
- `src/shared/prompt.js`
  - `detectConversationLanguage`：扩展 `LANG_CLI_EN_PROSE_RE` 排除 `failed`/`hangs`/`crashed` 等故障描述词，支持 `docker-compose`/`docker compose`（最多 5 参数），收紧 `LANG_TRACE_LINE_RE` 中 `at ` 堆栈匹配以免误删 `"at least two files failed"`。
  - `escapeTranscriptBody`：支持 `< |im_start| >` 带空格分隔符、未闭合高危标签与 NFKC/西里尔/希腊同形字行首角色头转义。
- `src/host/semantic-filter.js`
  - 修复 `isNegatedAt` 提前切片导致 `REMINDER_POSITIVE_PIVOT_RE` 前瞻失效的死代码缺陷，补齐 `别不推送`/`不要不合并`/`不得不推送`/`别漏了推送`/`don't neglect to push`。
  - 新增 `foldConfusables`（NFKC + 西里尔/希腊同形字折叠），覆盖 `extractScopesNormalized`、`BARE_APPROVAL_RE` 与 `classifyDisplayDecision`。
  - 补齐 `合进`、`Approve deleting...`、`I'll push after you confirm.`、`deleting`/`pushing`/`merging` 分词形态，以及裸批准与选项偏好的常见中英文表达。
- `src/host/context-builder.js`
  - 修复两处 O(N²) ReDoS：引号赋值规则 `[ \t]+` → `(?<=[ \t])`（32k 空白从 653 ms 降至亚毫秒）；`Authorization: Digest` 参数引号值增加 `{1,512}` 长度上界并消除回溯歧义（32k 反斜杠从 264 ms 降至亚毫秒）。
  - 补齐 `setx`、`Set-Item(Property) Env:`（含 `_PASS/_PWD/_TOKEN/_KEY/_AUTH/_CRED/_SECRET`）、`echo/printf | docker login --password-stdin`、Redis `AUTH`/`ACL SETUSER`、`;jsessionid=`/`;phpsessid=`、6–7 位查询令牌、含 `?`/`#` 的 URL Basic Auth、JSON `\u00xx` 转义键解码与多行 INI 空赋值遮蔽。
  - 扩展 `UNSAFE_CMD_SUBCMD_RE` 拦截 `--spec`/`--tsconfig`/`--watch`/`--pdb`/`--bin`/`--env` 等高风险参数。
  - `OPEN_LOOP_CHECKBOX_RE` 支持 `* [ ]`，`OPEN_LOOP_LABEL_RE` 保留文件名中的 `.`（如 `config.js`），并对 `openLoopTarget` 增加 NFKC/下划线拆分与提示注入词拦截。
  - 扩展 `RECALL_ERR_RE`（`ENOTFOUND`/`EAI_AGAIN`/`EMFILE`/`ENFILE`/`EEXIST`/`EISDIR`/`ENOTDIR` 及 `401 Unauthorized`–`504 Gateway Timeout` 短语），同步冲突已解决括号容错，完善 `docsOnly`/`testOnly`/`configOnly`/`isUntestedPhase` 与继承 `errorClass` 的 `0 errors` 清洗。
- `src/host/instant-candidates.js`
  - Step 6 在 `hasError && entities.file === entities.error` 时去重；`ENOSPC`/`non-fast-forward` 响应 `codeRestricted`。
  - 同步 `hasNonDocCodeMention`，移除死 `entities.errorClass` 分支，合并重复 `isTimedOut`，补齐 `TimeoutError`/`JSONDecodeError`/`SyntaxError`/`ReferenceError`/`TypeError`/`RangeError`/`KeyError`/`AttributeError`/`ENOTFOUND`/`EMFILE`/`EEXIST` 定制文案。
- `src/host/predictor-service.js`
  - `handleSendClaim` 在异步 `readState()` / `verifyAnchor()` 之后重检 `sessionManageable` 与 `sendClaimAvailable`，保持返回 `'send-unavailable'`。
  - `LEAD_VERB_SYNONYMS` 补齐缺失动词并在 `discTokens` 中做同义词规范化；统一复数 `VERIFY_PHASE_RE`；英文 `shorter` 改按词数计分并纳入 MMR。
  - `resultCache` 升级为 O(1) LRU；`lookupCachedOfferByAnchor` 明确 `attemptNum`/有效期决胜；`localPhrases` 循环 `macroList` 至 `addedMacros >= macroCap`（保留 `regularPinned` 先于 `instantCandidates` 顺序）；`hydratePiggybackedOffer` 先过滤 `dismissedHashed` 再截断并透传 `contextEntities`/`openLoopTarget`。
- `src/client/overlay.js`
  - ARIA 1.2：`[role="listbox"]` 仅直接持有 `[role="option"]` 子节点，置顶/忽略按钮移出至紧邻 `[data-nmp-deck-footer]` 上方的 `[data-nmp-deck-actions]` 工具栏。
  - 切换 `assist.suggestionId` 时重置 `deckFilter`；提升 `DECK_INTENTS` 到模块作用域；抽取 `nmpRunInsertWithUndo` 与 `buildViewEnv`；移除遗留 `right: undefined`；避免 `adopt`/`another` 重复显示来源标记。
- `src/client/controller.js`
  - `onStorage` 处理 `localStorage.clear()`（`event.key === null`），`cfg-rev` 比较改为 `incomingRev <= curRev`，字符串更新先校验再清空重合并。
  - `bad-response` / `invalid-response` 保留活跃 `local-provisional`（仅设 `upgrading: false`）；允许 `candidateRec.matchedPrefix === env.draft` 时的多行前缀续接；空草稿时优先尝试 `restoreCachedOffer`；清理 `programmaticInsertTurnKey`。
- `src/client/settings.js`
  - 抽取 `nmpCopyOrDownload` 复用剪贴板与 Blob 下载回退；为诊断遥测、`triggerBreakdown` 与 `pinnedImport` 文本框补齐 `dir: 'ltr'`。
  - `recoverLedger` 改调 `setMessageState(null)` 保留有效 Undo 横幅；`save()` 在涉及路由变更时取消在途 `routeTest`；`maxContextCodePoints` 不再缩小更大的用户配置；补齐 `isComposing`/`keyCode === 229`、`pinnedImport` 清错与 `pinned-edit` ARIA + `onBlur` 保护。
- `src/client/dom.js` / `src/client/i18n.js`
  - `pageFocused()` 增加 SSR `typeof document === 'undefined'` 保护；`selectChatTurnKey` 支持空 `timeline.turnOrder` 混合快照回退至 `legacy.nodes`。
  - `NMP_DICTIONARIES` 改用 `Object.create(null)`；`nmpUnpackLzAll` 合并共享 `cp(dist, len)` 并批处理连续字面量 `s.slice(i, j)`。
- `scripts/build-client.mjs` & 生成产物（`lib/client.js`、`lib/build-manifest.json`、`src/shared/build-id.js`）
  - 修复 `compactJsChunk` 匿名 `function() {}` 后的 `/` 误判正则（`pendingFuncExpr`）；将 `compactI18nChunk` 重命名/替换移入 `transformCodeOutsideStrings` 并在 `USED_2B` 注册 `_0.._9`/`a0..a4`；`failHelpers` 改按 `F_CALL_RE` 计数。
  - 合入 Perf 审计收益：解除 `allSkippedCode`/`isMethodKey`/`len>=3` 阻塞、`_ts` 改用单字节局部变量、将 `styleHoist` 移至 `memMap` 之后、`data-nmp-` 与 `next-message-predictor` 前缀常量化、`flexCol`/`flexRow` 助手、`bEqH` 覆盖 `?.[`/`()`、`D`/`E` 复用 `divSym`/`spanSym`。
- 测试更新与新增
  - 新增 `test/wave31-redteam-intel-ux.test.mjs`。
  - 同步 3 条历史源码正则断言：`test/wave21-hardening-430kb-intel5.test.mjs`、`test/wave29-300kb-redteam-intel-a11y.test.mjs`。

## 验证证据

1. **ES2025 正则修饰符扫描**（Node 22 CI 兼容）：`ES2025_INLINE_MOD_HITS: 0`。
2. **`npm.cmd run check`**：`EXIT 0` — `lib/client.js = 294,851 B`（较 Wave 30 `299,704 B` 再降 `-4,853 B`，较基线 `655,888 B` 累计 `-361,037 B` / `-55.0%`），`READMEs are up to date`，**751/751** 全部通过（14.09s），`node --check` 通过。
3. **本机路径扫描**（`node --test test/no-local-paths.test.mjs`）：**3/3** 通过。
4. **客户端产物审计**：`BYTES: 294851`，`NULS: false`，`RETURN_GLUED: 0`，`DESTR: 0`，`_is(135) _if(81) _io(58) _in(42)`，九语言 LZ77 全量回环 100% 一致（`wave9c` `241.10 ms`）。
5. **性能基准**（`node tools/bench-perf.mjs`）：`contextReader.read` 冷 `10.087 ms` / 热 **`0.219 ms`（`46.1x`）** / +1 增量 `1.142 ms`（`8.8x`），`countGraphemes` **`49.9x`**，`handleSessionState` **`0.007 ms/call`**，`budget-ledger reserve()` `3.999 ms`。
6. **隔离 DSH Web 双窗口 E2E**（`3091`/`3095`，`scratch/e2e-w31-sync`）：`LAUNCH_EXIT=0`（`bootSeconds: 7.22`），`SESSION_SYNC_EXIT=0`，**10/10** 全部通过，`error: null`，`predictionCallsForTurns: [1, 1]`，`LISTEN_LEFT=none`。

## 未验证项与交接说明

- 待用户桌面端实机验收（本轮仅覆盖离线单测与隔离 Web 双窗口实机，未触碰用户日常桌面端 `3080`/`59158`）。
- 词法作用域感知按函数 1B 局部重命名与 8 个次级词法分析器 `controlClose` 统一重构留待 Wave 32。
