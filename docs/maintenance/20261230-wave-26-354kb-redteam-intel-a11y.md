<a id="20261230-wave-26-354kb-redteam-intel-a11y"></a>
# Wave 26 维护记录：354.1 KB 客户端包（-46.0%）、红队 P0/P1 脱敏与提示词清零、Chromium 实机缺陷根治及无障碍完善

- **记录 ID**：`20261230-wave-26-354kb-redteam-intel-a11y`
- **日期**：`2026-12-30`
- **基线提交**：`e558ba7`（Wave 25D）
- **本轮提交**：`91b5b4d`（Wave 26A+26B+26C）、26D 文档提交
- **交接状态**：已自测、隔离 DSH Web 双窗口 E2E 10/10 验证通过，待用户桌面端实机验收
- **回退参考**：`git revert 91b5b4d` 或回退至 `e558ba7`

## 1. 目标与变更摘要

### Wave 26A（`91b5b4d`）— 红队 P0/P1 脱敏、语义审批、提示词防注入与智能/热路径升级
- **脱敏与规则组对齐（`src/host/context-builder.js`）**：
  - **P0-1**：修复双层 JSON 序列化 `Digest` 凭据（支持 `\\\\\\"` 等多层转义引号）、JSON `name`/`value` 含内嵌转义引号（支持 `\\\\{3}"` 与嵌套前置对象）以及未加引号 JSON `Bearer` 内含转义引号的泄漏。
  - **P0-2**：新增 `redactHeredocAndTripleBlocks()`，在单行赋值规则前完整遮蔽 Terraform/Shell `<<EOF`/`<<-EOF` 与三引号 `"""..."""` / `'''...'''` 秘密块并保留后续兄弟字段。
  - **P0-3**：修复 `httpie`（规则 25 不再误吞 `-a`）、`wget --(http-|proxy-)password`、`curl --oauth2-bearer` / 无空格 `-b"..."` / 反斜杠续行（间隔放宽至 1024）、PowerShell 圆括号管道 `("...") | ConvertTo-SecureString` / 反引号续行 / `PSCredential(user, pass)` / `Invoke-RestMethod -Token` / `@{ String = ...; Password = ... }`（`REDACT_CLI_FAST_RE` 增补 `@{`）。同步整体更新 `RULE_GROUP_*`（`RULE_GROUP_HOME_PATH = [54, 56]`，57 条规则零错位、零重叠）。
  - **P1-6**：支持 `os.environ[...]`、`config.get(`/`settings.get(`、链深 `{0,6}`、JS/TS 解构默认值（`RULE_GROUP_ENV_FB` 触发条件增补 `{`）、YAML `name:` 尾部逗号、K8s 兄弟属性上限提升至 `24`、主目录路径大小写不敏感。
- **语义过滤与提示词/输出加固（`src/host/semantic-filter.js`、`src/shared/prompt.js`、`src/shared/output-validation.js`）**：
  - **P0-4**：`ASKS_EN_1_RE` 尾句支持词内点号 `\.(?=\S)` 并放宽中英文尾部窗口；`drop ... table/database/db` 支持至多 2 个修饰词；修复 `rm\s+-[a-z]*r[a-z]*` 漏拦 `rm -rf`；`INLINE_PLAN_RE` 覆盖裸 `下一步：`；`ACTION_PIVOT_RE` 增补 `;` 与 `, and`；新增 `rmdir /s`、`remove-item`、`terraform destroy`、`git checkout -- .`、`git branch -D`、`chmod 777` 与下划线/点号/中文空格混淆检测；英文选择问句与 `select|proceed with|go for` 纳入 `unilateral-choice` 拦截。
  - **P1-5**：`prompt.js` 增补 `\uFE00-\uFE0F`/`\u180B-\u180D`、将 `\v\f\u0085\u2028\u2029` 折叠或作为行锚点、列表前缀补 `+`、`sanitizePromptSnippet` 复用角色转义与反引号围栏剥离；`output-validation.js` 增补 `STRAY_VS16_RE`（保留合法 emoji VS16、拦截非 emoji `\uFE0F` 与 `\uFE00-\uFE0E`）、`ZERO_WIDTH_BLANK_RE` 覆盖 `\u200D`/`\uFE00-\uFE0F`、`PROTOCOL_MARKER_RE` 拦截带空格标签及 `instructions|prompt|rules`。
- **回合状态、智能排序与热路径（`context-builder.js`、`instant-candidates.js`、`predictor-service.js`、`results-log.js`、`budget-ledger.js`）**：
  - `summarizeTurn()` 记录 `lastErrorOutcome` 并收紧 `cleanNonTestSuccess` 仅在同一工具 `tool-error` 时清除；`deniedOnly` 排除 `signaled`，`timedOut` 改看末次未解错误而非累计计数。
  - `errorClass` 前置至 `phaseCue` 生成之前（并保证 `type`/`lint`/`build` 优先于 `lastErrorKind === 'test'` 回退，修复 `tsc --noEmit` 报 `TS2322` 被误归为 `test` 的问题）；扩展 `RECALL_ERR_RE`（`[Hh][Tt][Tt][Pp]`、`429`、`ELIFECYCLE`、`ERR_PNPM_`、`ERESOLVE`、`non-fast-forward`、`IndentationError`/`NameError`、`--- FAIL:`、`test result: FAILED`、`not ok`、`undefined:`）及 `ERROR_CLASS_BUILD_RE`/`ERROR_CLASS_TEST_RE`。
  - `docsOnlyEdit` 覆盖根级代码/配置文件并由 `instant-candidates.js` 复用；`detectConflictPhase` 改为分句判定冲突否定；`predictor-service.js` 本地习惯/固定短语排序补齐 `docsOnlyEdit` 守卫，显式 `request.intent` 提升至 `+3.5/+4.0`（位置先验降至 `1.5`）并扩展 `errClass` 关键词。
  - `dayKey` 不再缓存非法时区降级，`prune()` 修复时钟回拨卡死；热路径去掉纯 ASCII 预筛正则 `/u`、门控 `ENV_FB`/`ASSIGN_KW`、复用只读 `extractPositiveActionScopesInternal`、无分配 `countCodePoints`。

### Wave 26B（`91b5b4d`）— 客户端实时状态、零发送预检与 ARIA 1.2 / 看板修正
- **`src/client/controller.js`**：`readStatus()` `sameStatus` 由不存在的 `diagnostics.recent` 修正为 `diagnostics.events`（比对长度与末项 `at`/`kind`/`reason`）；`dismissCandidate()` 取消对 `SOURCE_CONTEXT` 的全局降权；`isClientHighImpactText` 对齐提醒/反否定前缀与破坏性/确认关键词；`claimSend` RPC 前预检 `painted.provisional === true` 与前导 `/`；`tryLocalTypeAhead` 校验 `suppressedTurns`/`dismissedTurns`/`acceptedTurns`；`requestPrediction` `provisionalByAnchor` 先过滤 `provEntries` 对齐数组并收紧 `sessionVersion`。
- **`src/client/overlay.js`**：`updateCaret`/`onSelChange` 复用已连接 `input`；`paintedLocalPin` 纳入 `painted.provisional === true`；空草稿弹层仅 `Delete` 隐藏候选（`Backspace` 安全无操作）；空筛选 `Enter`/`Tab` 关闭弹层防吞键；`deckOpen && deckFilterFocused` 时暂停 `srLiveRegion` 防双播报；弹层容器补 `role="region"`、`pin-feedback` 补 `'aria-atomic': 'true'`。
- **`src/client/settings.js`**：7 日柱状图 `maxDayReqs` 改取 `recentDays = days.slice(-7)`；来源占比进度条分母改用 `sourceDenom = modelAcc + localAcc`。

### Wave 26C（`91b5b4d`）— 354.1 KB 打包升级与实机 Chromium 两项缺陷根治
- **`scripts/build-client.mjs`**：
  - 修复 `replaceTypeofChecks` 一元前缀/右值优先级边界与 `prevCh` 更新，放行 `return`/`case`/`throw`/`yield`/`await` 后 `typeof`。
  - `scanAlphaTokens` 前移至 `mergeConsecutiveDecls` 之前，补齐 `const[...]` 数组解构与安全函数/箭头参数重命名、防护 `async`/`static`/`class` 方法与浏览器全局符号；`mergeConsecutiveDecls` 支持正则字面量/`//` 注释/嵌套模板栈。
  - 新增 `return _u`→`return`、纯字面量（含引号值）`style:{...}` 提升、动态 1 字节 DOM 助手（`D`/`E`/`F` 调 `react.createElement`）、SSR 保护浏览器全局别名及 React Hook 解构短别名；**0 新增语言键**（维持 512 键 × 9 语言）。
- **隔离 DSH Web 实机 E2E 捕获并根治两项 Chromium 独有缺陷**：
  1. 裸别名 `requestAnimationFrame`/`cancelAnimationFrame` 丢失 `this` 绑定引发 WebIDL `TypeError: Illegal invocation` → 改为 `f=>requestAnimationFrame(f)` / `i=>cancelAnimationFrame(i)` 包装并补充回归断言。
  2. `scanAlphaTokens` 在三元表达式 `: { ... }` 分支误压入 `'block'` 栈帧，将 `completedEventSeq:`、`draftRev:`、`phase:`、`pendingInteraction:`、`summary:`、`pinned:` 6 个对象键静默重命名为 2 字符符号（导致 `overlay.js` 读不到 `env.completedEventSeq`、`showGhost` 恒为 `false`）→ 修复 `isColonObj`/`inCaseHead` 并增加全局对象键防重命名兜底及回归断言。

## 2. 验证证据

- **完整检查（`npm.cmd run check`）**：**731/731 测试通过**（含新增 `test/wave26-345kb-redteam-intel-a11y.test.mjs` 及全部历史测试），README 同步检查通过，`node --check lib/index.js` / `lib/client.js` 通过。
- **产物体积与安全审计**：`lib/client.js` = **`354,055 B`**（较基线 `655,888 B` 累计节省 **`301,833 B` / `-46.0%`**，较 Wave 25 再减 **`3,342 B`**），`NULS: false`、`SUSPECT_SHORT_KEYS: []`，全部受保护契约与 9 语言 LZ77 回环校验通过。
- **基准测试（`node tools/bench-perf.mjs`，Node v24.21.0 · win32 x64）**：
  - 修复 `scanAlphaTokens` 前（功能与热路径一致，`347,467 B`）：`extractTurnConstraints` `0.060 ms` / `0.075 ms`、`redactSecrets`（200 条热 LRU）`0.479 ms`、`countGraphemes` `1.740 ms/10k`（**51.2x**）、`isAskingHighImpactApproval` **`0.015 ms`**（`6.54M ops/s`）、`classifyDisplayDecision` **`0.331 ms`**（**3.02M ops/s**）、`buildInstantCandidates` **`1.622 ms`**（`61,667 ops/s`）、`contextReader.read` 热命中 **`0.158 ms`（59.9x）** / +1 增量 `1.063 ms`（**8.9x**）、`handleSessionState` **`0.007 ms/call`**、`budget-ledger reserve()` **`4.000 ms`**。
- **隔离 DSH Web 双窗口 E2E（`tools/web-session-sync-e2e.mjs --isolated-web --headless`，端口 `3091`/`3095`，报告 `scratch/e2e-w26-sync-v4/web-session-sync.json`）**：`LAUNCH_EXIT=0`（`bootSeconds: 5.32`），`SESSION_SYNC_EXIT=0`，`error: null`，**10/10 检查全部通过**，`predictionCallsForTurns: [1, 1]`；测试结束后端口全部释放（`PORTS_LEFT=none`）。
- **未验证项**：真实 DSH 桌面端实机 UI 与快捷键交互（待用户桌面端实机验收）。

## 3. 主要文件清单

- `scripts/build-client.mjs`、`lib/client.js`、`lib/build-manifest.json`、`src/shared/build-id.js`
- `src/client/controller.js`、`src/client/overlay.js`、`src/client/settings.js`
- `src/shared/output-validation.js`、`src/shared/prompt.js`
- `src/host/budget-ledger.js`、`src/host/context-builder.js`、`src/host/instant-candidates.js`、`src/host/predictor-service.js`、`src/host/results-log.js`、`src/host/semantic-filter.js`
- `test/wave18c-ux-intelligence-advisor.test.mjs`、`test/wave26-345kb-redteam-intel-a11y.test.mjs`
- `docs/maintenance/20261230-wave-26-354kb-redteam-intel-a11y.md`、`docs/README.md`
