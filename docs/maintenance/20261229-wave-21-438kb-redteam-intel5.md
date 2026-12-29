<a id="20261229-wave-21-438kb-redteam-intel5"></a>
# Wave 21 维护记录：LZ77 V4（438.5 KB / -33.1%）、安全/跨标签加固、热路径 5.5x–7.1x 加速与体验闭环

- **记录 ID**：`20261229-wave-21-438kb-redteam-intel5`
- **日期**：`2026-12-29`
- **基线提交**：`9c4887d`（Wave 20D）
- **本轮提交**：`6df625d`（21A+21B+21C）、21D 文档提交
- **交接状态**：已自测、隔离 DSH Web 双窗口 E2E 验证通过，待用户桌面端实机验收
- **回退参考**：`git revert` 对应 Wave 21 提交或回退至 `9c4887d`

## 1. 目标与变更摘要

### Wave 21A（`6df625d`）— 跨标签同步、安全脱敏、语义防护与召回修复
- **跨标签同步与临时预览（`src/client/controller.js`）**：
  - 修复 `CFG_REV_STORAGE_KEY` 将无序 32 位 FNV-1a 哈希按单调递增比较的严重缺陷（约 50% 更新漏刷新且可被极大值永久毒化），改为 `${nextRev}:${now()}` 令牌并校验 `0 <= incomingRev <= 0xFFFFFFFF && incomingRev !== curRev` 与 `event.storageArea`，仅在 `loadStatus` 成功后更新已确认令牌。
  - `LOCAL_RECENCY_STORAGE_KEY` 将时间戳钳位至 `now()` 并在 `newValue === null` 时清空内存表；新增零明文 FNV-1a `nmp.local-demote.v1`（30 分钟 TTL、上限 20、跨标签同步），Deck 移除单项（`×`/`Delete`）后在本地联想与 Turn-0 启动器中软降权，主动采纳后自动恢复。
  - 允许 `local-provisional:` 在升级期间进入前缀续写（不污染真实 offer 统计与 `suspendedOffers`）；瞬时重试（网络抖动/后台繁忙）保留同回合可见临时预览并维持 `upgrading: true`。
- **召回、脱敏、命令白名单与提示词注入防护（`src/host/context-builder.js`、`src/shared/prompt.js`、`src/shared/config.js`、`src/host/instant-candidates.js`、`src/host/model-provider.js`）**：
  - `RECALL_ERR_RE` 移除 `CONFLICT (content)`/`<<<<<<<` 捕获避免覆盖真实错误码（如 `TS2322`/`ERR_TEST_FAILURE`），修复 Go `panic: runtime error:` 匹配并拦截 `a:::b` 三重冒号。
  - 脱敏补齐 JSON 转义 Cookie/Bearer、K8s YAML 单行/反向 flow 映射、中间非 value 兄弟键（最多 3 行）与多行引号值（优先于单行规则匹配）、URL 密码上限升至 512、`session_id`/`jwt` 查询参数、无空格 `sshpass -p`/`redis-cli -a` 与 `config.mySuperSecret123` 代码引用收紧。
  - `isSafeCmdEntity` 拦截 `deno test --allow-all`/`--unstable-ffi`、`npx eslint --rulesdir`/`--rule`、`pytest -p*`、`mvn test -s`、`gradle test -b`、`cargo test -Z`、`unittest discover -s`、`npm test @...`；`openLoopTarget` 增加 `<`/`>`、`validateSuggestionText`、`isHighImpactSuggestion` 与通用解释器/shell 前缀拦截。
  - `prompt.js` 跨语言模式同时转义中英文 `[User]`/`[Assistant]`/`[用户]`/`[助手]` 与 `Turn facts`/`回合事实` 标题。
  - `config.js` 补齐 `\u00AD\uFE00-\uFE0F` 前导不可见字符拦截与组合字符上限（置于字节数检查之后保持 `too-many-bytes` 语义）、`previewPinnedMacro` `Object.hasOwn` 保护及 `validatePinnedImport` `{cmd}` 前缀判断。
  - `instant-candidates.js` 增加 Git 冲突与 PR 摘要的否定词守卫；`model-provider.js` 收紧 `rootState === 4` 数组元素/逗号校验、累计空白预算与尾部闭合围栏容忍度。
- **语义安全、遥测与多会话路由感知（`src/host/semantic-filter.js`、`src/host/results-log.js`、`src/host/predictor-service.js`、`src/host/atomic-json.js`）**：
  - `BARE_APPROVAL_RE` 扩展 `LGTM`/`Ship it`/`OK! 🚀`/`Sounds good`/`go for it`/`y`/`同意并执行`/`按方案执行`（同步将 `test/v050.test.mjs` 中泛用示例 `'Ship it'` 更新为 `'Check the logs'`）；`isAskingHighImpactApproval` 覆盖 `truncate table`/`rollback`/`git checkout -- .`/`if you confirm`/`回复 yes 即可执行`；补充 `never hesitate to`/`don't pause and`/`avoid waiting and` 反否定转折、`*.md` (`doc`)、`wipe`/`rm -r`/`git clean` (`delete`)、混合文档/代码编辑（如 `fix README.md and src/app.ts` 仍标记 `code`）；`classifyDisplayDecision` 改为按分句判定“对比说明”防止“对比一下，然后选方案 A”绕过。
  - `results-log.js` 限制 `pendingBatch` 上限 2000、跳过无合法时间戳轮转文件并增加 64 文件 / 64 MB 总读取上限；导出 `acceptedReversedCount` 与 `acceptedWithMatchCount`。
  - `predictor-service.js` 将 `isCurrentRouteFast(sessionId)` 升级为按固定配置或按会话 `lastRouteBySession`（有界 32）查询并暴露 `routeP50` 诊断字段；`localPhrases()` 在强阶段信号或宏展开时预留 1–2 个尾部槽位（保持高优先级用户短语在首位，兼容既有 `wave14b`/`wave15b` 排序契约）并增加测试通过/冲突轻量加分；更新 `affinityKey` 过期注释。
  - `atomic-json.js` 缓存 `ensuredDirs` 跳过重复 `mkdir`。

### Wave 21B（`6df625d`）— LZ77 V4（438.5 KB）、安全缩短与 5.5x–7.1x 热路径突破
- **LZ77 V4**（`scripts/build-client.mjs` & `src/client/i18n.js`）：将延续字母表扩展至 `\x00..127`（123 字符表），在 CJK 语言（`zh`/`ja`/`ko`）启用 `len=1` `SHORT2` 编码（`__lz: 2, __l1: 1`，保留全部受保护契约）；修正 `${NAME}` 模板插值误判并扩展 `SAFE_SHORTEN_RE` 至安全内部小写顶层声明（增加跳过块声明与引用自动保护）；新增 `_nf`/`_ni`/`_mx`/`_mn`/`_mr`/`_of`/`_pd`/`_sp`/`_ps`/`_ds` 微助手与共享 `NMP_MONO`，使包含全部新功能与 9 语言文案后的 `lib/client.js` 降至 **`438,544 B`**（`428.3 KiB`，较基线 `655,888 B` 累计节省 **`217,344 B` / `-33.1%`**）。
- **热路径加速**：`output-validation.js` 增加 `text.includes('<')` 快守卫；`context-builder.js` 降低 `redactSecrets` 缓存门槛至 `>= 12` 字符（基准 `0.834 ms → 0.151 ms`，**5.5x**）；`semantic-filter.js` `isAskingHighImpactApproval` 定位 `firstHit` 后回溯分句切片并跳过无用前置切分（基准 `4.306 ms → 1.874 ms`，**2.3x vs Wave 20 / 7.1x vs Wave 18**），`bigramOverlap` 增加 BMP 零分配快速路径。
- **客户端 60fps**：`dom.js` 缓存 `scrollbarW` 供 `overlay.js` 复用避免强制回流；`overlay.js` 复用 `geometry.direction` 并在 `scrollIntoView` 前检测是否已在可视区域内。

### Wave 21C（`6df625d`）— 微交互打磨与统计口径修正（+1 键 × 9 语言）
- `src/client/overlay.js`：续写模式 `data-nmp-partial-cue` 改为依据实际可用宽度（`>= 260px`），镜像 `data-nmp-upgrading` 透明度过渡与 `restoredAfterUndo` `↺` 提示；Deck 筛选框支持 `Alt+ArrowDown` 关闭并恢复焦点、补全 `useEffect` 依赖并以 `/${baseDeckIndices.length}` 显示计数；候选圆点 `0..4` `title` 前置平台直跳快捷键；对 `SOURCE_CONTEXT`/`restoredAfterUndo` 不再误报 `send-draft-only` 反馈。
- `src/client/settings.js` & 9 语言：同步新增 1 键 `settings.sourceContext`（重建全部 README），替换硬编码 `'C'`；将 `acceptedReversedCount` 与 `intentReversedRate` 口径对齐；`reasoning` 洞察增加 `>= 100` 或占比 `>= 15%` 阈值，`intentReversed` 洞察基于 `acceptedWithMatchCount >= 10`；诊断文本追加 `routeP50=<ms>`；修复 `looksJson` 避免 `{branch} check` 误报非法 JSON。

## 2. 验证证据

- **完整检查（`npm.cmd run check`）**：**702/702 测试通过**（含新增 `wave21-hardening-430kb-intel5` 及 `bundle-smoke`、`wave9c`、`i18n`、`no-local-paths`），README 同步检查通过，`node --check lib/index.js` / `lib/client.js` 通过。
- **产物体积**：`lib/client.js` = **`438,544 B`**（`428.3 KiB`，相较基线 `655,888 B` 累计节省 `217,344 B` / `-33.1%`，严格低于 `440,000 B`、`445,000 B` 与 `458,000 B` 全部门槛）。
- **基准测试（`node tools/bench-perf.mjs`，Node v24.21.0 · win32 x64）**：
  - `extractTurnConstraints`（100 轮热 / 冷）：`0.061 ms` / `0.074 ms`（`16,420` / `13,532 ops/s`）
  - `redactSecrets`（200 条热 LRU / 秘密样本）：`0.236 ms` / **`0.151 ms`**（较 Wave 20D `0.834 ms` 提速 **5.5x**）
  - `trimMessages`（100 轮增强 / 40 轮紧凑）：`0.176 ms` / `0.087 ms`
  - `countGraphemes` BMP 快速路径：`1.738 ms / 10k`（**48.2x** vs `Intl.Segmenter` `83.821 ms`）
  - `isAskingHighImpactApproval`（3k 字符）：**`1.874 ms`**（较 Wave 20D `4.306 ms` 提速 **2.3x**，较 Wave 18D `13.281 ms` 累计提速 **7.1x**）
  - `classifyDisplayDecision`（缓存布尔）：`1.343 ms`（`744,546 ops/s`）
  - `buildInstantCandidates`：`2.256 ms`（`44,336 ops/s`）
  - `contextReader.read`（100 轮冷 / 热命中 / 101 轮增量）：`7.560 ms` / `0.151 ms`（**49.9x**）/ `0.606 ms`（**12.5x**）
  - `detectConversationLanguage`（120 轮简短）：`0.418 ms`（`119,674 ops/s`）
  - `handleSessionState` O(1) piggyback：**`0.007 ms/call`**（`149,198 ops/s`）
  - `budget-ledger reserve()`（延迟落盘后中位数）：`3.961 ms`
- **隔离 DSH Web 双窗口 E2E（`tools/web-session-sync-e2e.mjs --isolated-web --headless`，端口 `3091`/`3095`）**：`SESSION_SYNC_EXIT=0`，`error: null`，**10/10 检查全部通过**，`predictionCallsForTurns: [1, 1]`；测试结束后端口全部释放（`PORTS_LEFT=none`）。
- **未验证项**：真实 DSH 桌面端实机 UI 与快捷键交互（待用户桌面端实机验收）。

## 3. 主要文件清单

- `src/client/controller.js`、`src/client/dom.js`、`src/client/i18n.js`、`src/client/overlay.js`、`src/client/settings.js`
- `src/client/locales/{zh,en,ja,ko,es,fr,de,ru,pt}.js`
- `src/shared/config.js`、`src/shared/output-validation.js`、`src/shared/prompt.js`、`src/shared/build-id.js`
- `src/host/atomic-json.js`、`src/host/context-builder.js`、`src/host/instant-candidates.js`、`src/host/model-provider.js`、`src/host/predictor-service.js`、`src/host/results-log.js`、`src/host/semantic-filter.js`
- `scripts/build-client.mjs`、`lib/client.js`、`lib/build-manifest.json`
- `test/v050.test.mjs`、`test/wave12a-client-live-ux.test.mjs`、`test/wave20c-intelligence-v4-ux3.test.mjs`、`test/wave21-hardening-430kb-intel5.test.mjs`
- `docs/maintenance/20261229-wave-21-438kb-redteam-intel5.md`、`docs/README.md`
