<a id="20261230-wave-29-300kb-redteam-intel-a11y"></a>
# Wave 29：308 KB LZ77 驻留表打包、红队/脱敏/语义加固与无障碍修复

- **记录 ID**：`20261230-wave-29-300kb-redteam-intel-a11y`
- **日期**：2026-12-30
- **回退参考**：`4e07028`（Wave 28 + Node 22 正则兼容修复）

## 背景与目标

继续推进自动优化循环：突破 `310 KB` 客户端包体积门槛、封堵红队/云凭据/提示词/Markdown 绕过、修复 `overlay.js` / `controller.js` / `settings.js` 的状态与 RTL/无障碍缺陷，并同步修复 `4e07028` 未重跑构建导致的 CI 运行时产物漂移问题。

## 变更文件清单

- 构建与生成产物：`scripts/build-client.mjs`、`lib/client.js`、`lib/build-manifest.json`、`src/shared/build-id.js`
- 宿主安全与智能：`src/host/context-builder.js`、`src/host/instant-candidates.js`、`src/host/predictor-service.js`、`src/host/semantic-filter.js`
- 共享契约：`src/shared/prompt.js`、`src/shared/output-validation.js`
- 客户端与无障碍：`src/client/controller.js`、`src/client/i18n.js`、`src/client/overlay.js`、`src/client/settings.js`
- 测试：`test/wave29-300kb-redteam-intel-a11y.test.mjs`、`test/wave28-317kb-redteam-intel-a11y.test.mjs`
- 维护索引：`docs/maintenance/20261230-wave-29-300kb-redteam-intel-a11y.md`、`docs/README.md`

## 核心改动摘要

1. **构建瘦身（`317,270 B` → `308,417 B`，`-8,853 B` / 累计 `-347,471 B` / `-53.0%`，`0 NUL`）**：
   - 修复 `STYLE_RE` 中 `\b` 位于 `[sym]` 前导致失效的缺陷，恢复 65 处纯字面量样式提升；
   - 放开 `data-nmp-*` 对象键驻留（保留 `'data-nmp-setting'` 经 `_ds` 契约）；
   - 将驻留字符串表排序后通过已提升的 V5 `nmpUnpackLzAll` 压缩拆解（保留 `const __NMP_I18N_KEYS`..`function nmpBracket` 切片边界）；
   - 安全折叠 `x===_N||x===_u`→`x==_N` 与 `x!==_N&&x!==_u`→`x!=_N`；
   - 将 18 个非契约 3B 预处理助手缩为无碰撞 2B 符号（完整保留 `_iA`/`_is`/`_if`/`_io`/`_in` 兼容 Wave 22+ 契约）；
   - 扩展全局 1B 频次晋升池（`[a-zA-Z_$]` 经严格 `usedSingleIds` 过滤）覆盖预处理/驻留/局部/钩子符号，并修复展开运算符 `...ww` 的 lookbehind；
   - 在 `compactJsChunk` 中安全移除 `closeBlock` `}` 后的冗余换行，并增加尾部逗号清理后处理。
2. **红队与安全加固**：
   - `context-builder.js`：修正 `ASSIGNMENT_RE` 模板字符串内 `\\\\{0,7}` 转义及 `Bearer` 多层 JSON 转义；支持 PowerShell `NetworkCredential` 与多行 splatting（跳过表达式）；增强 `looksLikeSlashKey` 高熵路径判定；收紧 `isSafeCmdEntity`（点号标志、`npm test -u`、`tsc -b`）；加固 `EXTRA_CLOUD_RULES`（修复 XML `<add>` ReDoS 并支持多行/倒序、元数据键放行、修正 `ARG` 大写秘密名匹配与 Rust `env::var().unwrap_or(...)` 括号、SQL `ENCRYPTED`/`ALTER ROLE`、HCL 单引号、Telegram/Discord/AGE 及 19 类 SaaS 前缀）。
   - `prompt.js`：补齐全角/Llama/Gemini 分隔符（`＜｜...｜＞`、`<start_of_turn>`/`<end_of_turn>`、`CDATA`/`<!--`）、`Human:` 与全角尖括号角色标签转义。
   - `output-validation.js`：修复 `text.includes('](')` 快筛绕过漏洞（补上 `|| text.includes('![')`），拦截 `![img][ref]`、`file:`、`java&#`、`<math>`/`<mtext>`、`<?`。
   - `semantic-filter.js`：新增 `terraform apply`/`pulumi destroy`/`npm unpublish`/`redis-cli flushall`/`shred -u`/`drop column`/`docker compose down --volumes` 等高危指令及中英文软批准词；收紧 `PICK_INNER_RE`（拦截 `比较完选择 A 路线` 同时放行 `先按 1 2 3 的顺序说明下区别`）。
3. **智能引擎、状态机与无障碍/RTL 修复**：
   - `instant-candidates.js`：移除重复 `type` 分支，补齐 `HTTP-401`/`403`/`404`、`EACCES`/`EPERM`/`EBUSY`/`ERR_MODULE_NOT_FOUND`/`ERESOLVE`/`EPIPE`/`ELIFECYCLE`。
   - `context-builder.js` / `predictor-service.js`：`noteEvent` 镜像 `lastErrorOutcome`/`lastErrorCmd`；`isUntestedPhase` 纳入 `'未重跑'`；修复 `LEAD_VERB_SYNONYMS` 2 字中文动词（`rawLead2` 优先）、扩展文件后缀与故障词、`macroCap` 尾回填与 `lookupCachedOfferByAnchor` 单次切分。
   - `controller.js` / `overlay.js` / `settings.js` / `i18n.js`：修复 `dismissCurrent` 的 `offersBySession` 结构与 `suspendedOffers` 上限驱逐；加固 `isClientHighImpactText`；修复 `overlay.js` 单条长截断候选误关 Deck（`prevCandidatesLenRef` + `fullPreviewRef`）；抽取 `nmpComputeShowRate(summary)`、为 `sendOnTabEnable` 添加危险边框色；补齐多处 RTL 逻辑属性（`paddingInline`、`textAlign: 'start'`、`marginInlineEnd: 'auto'`、`insetInlineStart`）；`i18n.js` 改用 `Object.hasOwn` 与空原型 `seen`。

## 验证证据

- **静态兼容检查**：`src/` 与 `scripts/` 中零 ES2025 内联正则修饰符（兼容 CI Node.js v22.24.0）。
- **完整检查 `npm.cmd run check`**：**741/741 通过，0 失败**（`build`、`readme --check`、`node --test`、`node --check lib/index.js && node --check lib/client.js` 全绿，耗时 `14.17s`）。
- **产物审计**：`AUDIT_BYTES: 308417`、`NULS: false`、`RETURN_GLUED: 0`、`DESTR: 0`、`BAD_SHORT_KEYS: []`，九语言 LZ77 回环校验通过。
- **性能基准 `node tools/bench-perf.mjs`**：`contextReader.read` 冷读 `9.869 ms` / 热命中 `0.153 ms`（`64.5x`）/ +1 增量 `1.079 ms`（`9.1x`），`countGraphemes` `1.803 ms`（`48.5x`），`handleSessionState` `0.007 ms/call`，`budget-ledger reserve()` `3.923 ms`。
- **隔离 Web 双窗口 E2E（`3091`/`3095`，`predictor-scratch`）**：`LAUNCH_EXIT=0`（`bootSeconds: 6.87`），`SESSION_SYNC_EXIT=0`，`error: null`，**10/10 项全绿**，`predictionCallsForTurns: [1, 1]`，已停止托管进程（仅剩内核 `TimeWait`，无监听端口）。

## 未验证项与交接状态

- **状态**：已自测与隔离 Web 实机验证，待用户桌面端实机验收（未触碰日常 DSH Desktop 环境）。
- **后续**：推送 `origin/main` 触发双平台 GitHub Actions CI（同时核实 `4e07028` 构建漂移告警消除），并继续推进 Wave 30（冲刺 `< 300 KB` 客户端包）。
