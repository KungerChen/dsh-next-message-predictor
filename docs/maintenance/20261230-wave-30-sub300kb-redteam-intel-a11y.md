<a id="20261230-wave-30-sub300kb-redteam-intel-a11y"></a>
# Wave 30：突破 `< 300 KB` 客户端包、5.1x LZ77 解压加速、红队 P0/P1 清零与无障碍/RTL 加固

- **记录 ID**：`20261230-wave-30-sub300kb-redteam-intel-a11y`
- **日期**：2026-12-30
- **回退参考**：`4987cb2`（Wave 29，CI `52800701156` 绿灯通过）

## 背景与目标

基于 Wave 30 四路并行研究子代理报告，攻克 **`lib/client.js < 300,000 B`** 里程碑（`308,417 B` → **`299,704 B`**），落地 `nmpUnpackLzAll` 非重叠 `slice` 加速，并清零实测复现的 P0/P1 安全绕过、状态机竞态、构建器词法隐患、智能召回/分类偏差与无障碍/RTL 问题。

## 变更文件清单

- 构建与生成产物：`scripts/build-client.mjs`、`lib/client.js`、`lib/build-manifest.json`、`src/shared/build-id.js`
- 宿主安全与智能：`src/host/context-builder.js`、`src/host/instant-candidates.js`、`src/host/predictor-service.js`、`src/host/semantic-filter.js`
- 共享契约：`src/shared/prompt.js`、`src/shared/output-validation.js`、`src/shared/protocol.js`
- 客户端与无障碍：`src/client/controller.js`、`src/client/i18n.js`、`src/client/overlay.js`、`src/client/settings.js`
- 测试：`test/wave30-sub300kb-redteam-intel-a11y.test.mjs`、`test/wave24-378kb-redteam-aria-intel8.test.mjs`、`test/wave25-355kb-redteam-intent-ux.test.mjs`、`test/wave29-300kb-redteam-intel-a11y.test.mjs`
- 维护索引：`docs/maintenance/20261230-wave-30-sub300kb-redteam-intel-a11y.md`、`docs/README.md`

## 核心改动摘要

1. **突破 `< 300 KB`（`308,417 B` → `299,704 B`，`-8,713 B` / 累计 `-356,184 B` / `-54.3%`，`0 NUL`）+ `5.1x` 解压加速**：
   - `i18n.js`：`nmpUnpackLzAll` 4 处回拷改用非重叠 `out.slice(start, start + len)` 快路径（九语言全量回环耗时 **`1,124 ms` → `219.6 ms`，`5.1x`**）；`NMP_DICTIONARIES` 改用 `LANGUAGE_IDS.reduce`；移除不可达 `!raw.__lz` 分支。
   - `build-client.mjs`：修复 `compactJsChunk` 对 `undefined` 绑定位误改 `void 0`（P1-6）、修复 `scanStringTokens`/`scanAlphaTokens` `${` 未压入 `caseTernaryStack`（P1-7）、修复 `replaceGlobalsFullChunk` `isParam` 误跳过调用参数、修复 `promoRe` 未转义 `$` 导致 `n$` 失配、修复 `F_CALL_RE` 紧接 `return` 粘连；新增 `settings.js` 局部 `_ts` 前缀助手、`i18n.js` 自包含压缩、全局 `const `→`let ` 与合并、失败返回对象助手、`bEqH`/`nMpH`/`nStH`、`typeof document`/`window` 折叠、`D/E/F` 复用 `react.createElement`、扩充经验证安全的 `SAFE_ALPHA_LOCALS`；完整保留 `_iA`/`_is`/`_if`/`_io`/`_in` 等全部契约。
2. **安全与红队 P0/P1 加固**：
   - `semantic-filter.js`：抽取共享 `extractScopesNormalized()` 同步封堵 `semanticViolation` 对 `d.e.l.e.t.e`/`p_u_s_h`/`p-u-s-h`/`推\u3000送`/`推·送` 及缺证据模式的混淆绕过；补齐 `deploy(?:ment)?`、`合到主干`、`kubectl apply`/`terraform apply`/`helm upgrade`、`sound good?`、`吗`/`要不要`（修复 `PROPOSAL_NEGATED_OR_RO_RE` 的 `不要` 误吞 `要不要`）、`i can / should i / shall i run|execute` 与 `continue?`、`PICK_INNER_RE`（`我们用 B`、`感觉 A 更好`、`I lean toward A`）及短批准词。
   - `context-builder.js`：扩展 `SECRET_NAME`（`auth|hmac|jwt|encrypt|decrypt`）；修复 `Authorization` 无引号 `Digest`/`OAuth`/`AWS4-HMAC-SHA256`、`=` 分隔 `Basic`、`Bearer -...`（同步上移 `RULE_GROUP_*` 索引 `+1`）；支持内联首行 `"""`/`'''` 多行、Python 单引号字典（同步放宽 `REDACT_JSON_VALUE_FAST_RE` 至 `["']`）、JSON `name`/`value` 512 字符间距；收紧 `isSafeCmdEntity`（`yarn-path`/`node-gyp`/`ldflags`/`outDir`/`make test` 尾锚定等）；修复 `extractTurnConstraints` 双重否定（`不能不推送`）与缺失禁止词；禁止 `openLoopTarget` 包含 `/` 或 `\`。
   - `output-validation.js` / `prompt.js` / `protocol.js`：封堵 `[click](<javascript:...>)`、`&#106;avascript:`、`[click] (javascript:...)`、`<javascript:...>`、`<foreignObject>`/`<marquee>`/`<keygen>`、未闭合标签、全角 `＜next_user_message_prediction＞` 与混合 `＜|im_start|＞`；保留 `--input <input>` 占位符豁免；`PROTO_KEY_DENY` 增加 `toString`/`valueOf` 并校验 `validateTurnAnchor`。
   - `predictor-service.js`：`handlePredict` / `handleSendClaim` 补齐 `sessionManageable`（拦截 `subagent` 会话）；`results.recordCall`/`recordRequest` 包裹 `.catch(() => {})`；`prewarmInflight`/`prewarmHit` 补齐 `branchEpoch` 校验；`ensureIdleSweep` 覆盖剩余 3 个缓存 Map。
3. **智能引擎、状态机与无障碍/RTL 修复**：
   - `instant-candidates.js` / `context-builder.js` / `predictor-service.js`：`detectConflictPhase` 支持逗号/分号拆句与 `resolved`/`冲突已解决` 否定（含 `CONFLICT(content)` 括号）；剥离 `0 errors` 避免 `lint` 误判；收窄 `make:` 仅匹配 `***`；`HTTP-429` 只读安全提示、15+ 常见故障类（`ECONNRESET`/`ENOSPC`/`OOMKilled`/`SQLITE_BUSY`/`CERT_HAS_EXPIRED`/`ERR_REQUIRE_ESM`/`index.lock` 等）、英文 `non-fast-forward` 对称性；`docsOnlyEdit`/`testOnlyEdit`/`configOnlyEdit` 与 `phaseCue` 超时/拒权目标挂载；`intentBucketOf` 顺序修正与 `BARE_ACK_HABIT_RE` 防升权、`hasStrongPhase` 排除 `docsOnlyEdit`、`macroCap` 强阶段限 1 保留即时建议空间且维持用户置顶顺位、英文冠词去重。
   - `controller.js` / `overlay.js` / `settings.js`：修复临时预览+输入前缀+退格卡死、`globalThis.localStorage` `try/catch` 沙盒保护、重试定时器保留活跃续写临时预览、`invalidateSessionWork` `sessionId` 校验；修复 RTL `data-nmp-predict` 按钮物理右侧遮挡、`hoverChunkIdx` 依赖 `matchedPrefix`、滚动条 `mouseup` 与意图/置顶按钮焦点恢复、`deckFilter` 空筛选 `Tab` 关闭弹层、单候选隐藏 `1–9 · Del`、`retryableNotice` 复用布尔变量；修复 `confirmLedgerReset` 残留吞 `Escape`、撤销/保存/导入清理 `editingPinnedIdx`、数字输入框补齐 `aria-invalid`/`aria-describedby`/`role="alert"`。

## 验证证据

- **Wave 29 CI 回查**：Run `52800701156` 在双平台（Node v22.24.0）**`completed success`（57s）**。
- **静态兼容检查**：`src/` 与 `scripts/` 零 ES2025 内联正则修饰符。
- **完整检查 `npm.cmd run check`**：**744/744 通过，0 失败**（耗时 `14.20s`，`READMEs are up to date`，`node --check lib/index.js && node --check lib/client.js` 全绿）。
- **产物审计**：`AUDIT_BYTES: 299704`、`NULS: false`、`RETURN_GLUED: 0`、`DESTR: 0`、`BAD_SHORT_KEYS: []`，九语言 LZ77 回环校验 **`219.6 ms`**（较 Wave 29 的 `1,124 ms` 提速 **`5.1x`**）。
- **性能基准 `node tools/bench-perf.mjs`**：`contextReader.read` 冷读 `10.192 ms` / 热命中 `0.179 ms`（`56.9x`）/ +1 增量 `1.069 ms`（`9.5x`），`countGraphemes` `1.750 ms`（`50.4x`），`handleSessionState` `0.007 ms/call`，`budget-ledger reserve()` `3.936 ms`。
- **隔离 Web 双窗口 E2E（`3091`/`3095`，`predictor-scratch`）**：`LAUNCH_EXIT=0`（`bootSeconds: 6.15`），`SESSION_SYNC_EXIT=0`，`error: null`，**10/10 项全绿**，`predictionCallsForTurns: [1, 1]`，`LISTEN_LEFT=none`。

## 未验证项与交接状态

- **状态**：已自测与隔离 Web 实机验证，待用户桌面端实机验收（未触碰日常 DSH Desktop 环境）。
- **后续**：推送 `origin/main` 触发双平台 GitHub Actions CI，并继续推进 Wave 31（冲刺 `< 290 KB` 客户端包与深度审查）。
