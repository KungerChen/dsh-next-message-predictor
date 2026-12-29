<a id="20261229-wave-19-p0-redteam-15x-perf-ux"></a>
# Wave 19 维护记录：P0 崩溃清零、安全/并发加固、10x–60x 性能突破与 `<458 KB` 打包

- **记录 ID**：`20261229-wave-19-p0-redteam-15x-perf-ux`
- **日期**：`2026-12-29`
- **基线提交**：`32bdf79`（Wave 18D）
- **本轮提交**：`0ac6c1f`（19A）、`392bb26`（19B）、`8fe41b1`（19C）、19D 文档提交
- **交接状态**：已自测、隔离 DSH Web 双窗口 E2E 验证通过，待用户桌面端实机验收
- **回退参考**：`git revert` 对应 Wave 19 提交或回退至 `32bdf79`

## 1. 目标与变更摘要

### Wave 19A（`0ac6c1f`）— P0 崩溃修复与安全/并发加固
- 修复 `src/client/overlay.js` 中误置于 `[data-nmp-deck-filter]` `onKeyDown` 内的 `Delete`/`Backspace` 分支（引用未定义 `input` 的 `ReferenceError`），并修复 `notice.reason === 'too-long'` 误显示 `reason.invalid-config`（改为 `settings.pinnedErrorLong`）。
- 在 `src/host/context-builder.js` 导出并复用 `ABSOLUTE_PATH_RE`、`SAFE_TEST_CMD_ALLOW_RE`、`UNSAFE_CMD_SUBCMD_RE`、`isSafeCmdEntity`（`src/host/instant-candidates.js` 零环导入），修复下划线子命令绕过、危险标志（`-r`/`--require`/`--import`/`--loader`/`-c`/`--config`/`--fix`/`--script-shell`/`--prefix`）、绝对路径与非 `test` 的 `npx playwright` 调用；将宏展开后的固定短语降级为 `SOURCE_CONTEXT`（严格零发送）。
- 加固 `src/host/predictor-service.js` `handleSendClaim`（拒绝非整数/负值/越界 `body.index` 与缺失 `offer.sources`）、`lookupCachedOfferByAnchor` 精确尾段校验（策略/版本/`PROMPT_VERSION`/`providerMode`）、`cacheOffer` `parts[4] === 'auto'`、`prewarmCache` `branchEpoch` + `autoAllowed` 校验、`routeLatencyRing`（`<450 ms` 快路由跳过临时预览闪烁）以及 `habitCacheBySession` 全消息滚动 FNV-1a 哈希。
- 加固 `src/host/semantic-filter.js` 多子句问句豁免与高影响问句 fail-closed；加固 `src/host/results-log.js` 批次字段初始化、`initialize()` 先于 `room`、O(1) `head` 游标、逐条 `JSON.stringify` 捕获与 `finally` 安全重调度；在 `src/host/index.js` 卸载时调用 `resultsLog.flush()`。
- 加固 `src/client/controller.js`（`PIN_TOAST_STORAGE_KEY` 过期上限、修订变更与回合级清理 `provisionalByAnchor`、严格校验 `provisionalOffer.local`、失败兜底保留临时预览、锁定暂存补全 `originalIndices` 并在接受临时预览时关闭暂存、卸载/切会话重置 `provisionalInteractionLocked`）。
- 加固 `src/host/context-builder.js`（`!canReusePrefix` 与话题重置清理 `lastVerified*`、`verified.isCurrent()` 写入保护、扩大错误/文件实体召回并拦截敏感文件名、拓展转述词表、K8s YAML `env:` 跳过注释/空行并覆盖 `*_TOKEN`/`*_KEY`）。
- 修复 `scripts/build-client.mjs` `compactJsChunk`（`\r` 归一化与函数表达式闭括号）与 `src/host/model-provider.js` `checkStreamValidity`（`arrayDepth`、`rootState === 0` 拒绝 `{`、`\u` 转义根键延迟解析、围栏空白无条件超限检测）。

### Wave 19B（`392bb26`）— 10x–60x 热路径优化与 `<458 KB` 打包
- `src/host/results-log.js`：移除持久化失败时的无界 `unshift` 自旋重试，改为 `failed` 标记仅在非错误退出时继续调度剩余批次。
- `src/host/semantic-filter.js`：共享 `EMPTY_SET`、消除 `[...positiveScopes]` 分配、`text.length >= 20` 短路避免无效 `Array.from`、单句无分隔符跳过切分与非关键词/非计划头快跳（`classifyDisplayDecision` 提速 **10.2x**、`isAskingHighImpactApproval` 提速 **3.9x**）。
- `src/host/context-builder.js`：移除 `CONSTRAINT_ASST_CACHE` 的 SHA-256 开销改为直接正则判定、精确 `surfaceCache` 命中跳过 `computeTurnBounds` 与缓存重写、将召回/待办正则提升至模块顶层。
- `src/host/predictor-service.js`：`handleSessionState` 在 `resultCache` 与 `prewarmCache` 均为空时跳过 `verifyAnchor`；在 `prewarm` 上缓存 `buildInstantCandidates` 结果。
- `scripts/build-client.mjs`：`__NMP_I18N_KEYS` 增量 base-36 前缀编码（保留字面量前缀 `const __NMP_I18N_KEYS = [`）、DP V2 LZ77 最优反向动态规划（零解码器改动）、`safeBefore` 拓展。
- `src/client/overlay.js` 与 `src/client/settings.js`：精简放弃提示定时器依赖避免重置、守卫 `setProvisionalInteractionLocked` 冗余调用、折叠状态下惰性跳过快捷键沙盒计算、粘贴固定短语限制 `16384` 字符。

### Wave 19C（`8fe41b1`）— 交互提示、有效性遥测与 JSON 导入（+8 键 × 9 语言）
- `src/client/overlay.js`：采纳按钮增加 `<kbd data-nmp-kbd-cue>` `Tab` / `Tab ↵` 提示、宽屏聚焦输入框（`>=480px` 且候选 `>=18` 字符）显示 `data-nmp-partial-cue`、`data-nmp-upgrading` 透明度反馈（`0.72`）。
- `src/host/results-log.js`：新增 `sourceStats`、`triggerStats` 与 `intentReversedCount`/`intentReversedRate`（兼容持久化字段 `line.rev === true`）。
- `src/shared/config.js` & `src/client/settings.js`：导出纯函数 `validatePinnedImport(raw, existing)`（`16384` 上限、严格拒绝非法 JSON 与非字符串数组、换行降级）并接入批量粘贴与 Card 3 可折叠 JSON 导入盒；新增 `{}` 宏徽标、`Shift+Click` `↑`/`↓` 置顶/置底、Card 5 分来源统计/意图反转展示、`preferManual` 可撤销优化建议，以及 `NmpDiagnosticsSection` 脱敏 7 日摘要行（修复 `results?.summary ?? null` 空值保护）。
- 9 语言（`zh/en/ja/ko/es/fr/de/ru/pt`）同步新增 8 键并重新生成全部 9 份 `README*.md`。
- `src/client/i18n.js` & `scripts/build-client.mjs`：延迟初始化 `nmpLzTables()` 以便对增量编码的 `__NMP_I18N_KEYS` 再做 LZ77 压缩；`compactJsChunk` 安全折叠 `!0`/`!1`/`void 0` 与单参箭头函数括号；共享 `NMP_BD1`/`nmpColStyle` 样式助手。

## 2. 验证证据

- **完整检查（`npm.cmd run check`）**：679/679 测试通过（含 `wave19a-p0-security-redteam`、`wave19b-perf-bundle-15x`、`wave19c-effectiveness-import-cues`、`bundle-smoke`、`i18n`、`no-local-paths`），README 同步检查通过，`node --check lib/index.js` / `lib/client.js` 通过。
- **产物体积**：`lib/client.js` = `457,951 B`（相较基线 `655,888 B` 累计节省 `197,937 B` / `-30.2%`，严格低于 `458,000 B` 与 `460,000 B` 双重门槛）。
- **基准测试（`node tools/bench-perf.mjs`，Node v24.21.0 · win32 x64）**：
  - `extractTurnConstraints`（100 轮冷）：`0.079 ms`（`12,626 ops/s`）
  - `classifyDisplayDecision`：`1.244 ms`（`803,988 ops/s`，较 Wave 18D `12.750 ms` 提升 **10.2x**）
  - `isAskingHighImpactApproval`（3k 字符）：`3.400 ms`（`29,411 ops/s`，较 Wave 18D `13.281 ms` 提升 **3.9x**）
  - `contextReader.read`（100 轮热命中）：`0.124 ms`（**60.9x** vs 冷读 `7.545 ms`）
  - `handleSessionState` O(1) piggyback：`0.009 ms/call`（`113,392 ops/s`）
  - `buildInstantCandidates`：`1.821 ms`（`54,927 ops/s`）
  - `countGraphemes` BMP 快速路径：`1.772 ms / 10k`（**49.5x** vs `Intl.Segmenter` `87.790 ms`）
- **隔离 DSH Web 双窗口 E2E（`tools/web-session-sync-e2e.mjs --isolated-web --headless`，端口 `3091`/`3095`）**：`SESSION_SYNC_EXIT=0`，`error: null`，10/10 检查全部通过，`predictionCallsForTurns: [1, 1]`；测试结束后端口已释放（仅剩 `TIME_WAIT`）。
- **未验证项**：真实 DSH 桌面端实机 UI 与快捷键交互（待用户桌面端实机验收）。

## 3. 主要文件清单

- `src/client/overlay.js`、`src/client/controller.js`、`src/client/settings.js`、`src/client/i18n.js`
- `src/client/locales/{zh,en,ja,ko,es,fr,de,ru,pt}.js`
- `src/shared/config.js`、`src/shared/build-id.js`
- `src/host/context-builder.js`、`src/host/instant-candidates.js`、`src/host/semantic-filter.js`、`src/host/results-log.js`、`src/host/predictor-service.js`、`src/host/model-provider.js`、`src/host/index.js`
- `scripts/build-client.mjs`、`lib/client.js`、`lib/build-manifest.json`
- `README.md`、`README.{en,ja,ko,es,fr,de,ru,pt}.md`
- `test/wave19a-p0-security-redteam.test.mjs`、`test/wave19b-perf-bundle-15x.test.mjs`、`test/wave19c-effectiveness-import-cues.test.mjs`
- `docs/maintenance/20261229-wave-19-p0-redteam-15x-perf-ux.md`、`docs/README.md`
