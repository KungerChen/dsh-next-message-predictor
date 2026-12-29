# Wave 17 对抗加固、200x 增量性能与体验升级记录

<a id="20261229-wave-17-hardening-200x-ux"></a>

- **记录 ID**：`20261229-wave-17-hardening-200x-ux`
- **日期**：2026-12-29
- **状态**：已自测与隔离 Web 实机双窗口 E2E 验证，待用户桌面端实机验收
- **回退基准**：`e2b41a9`（Wave 16 绿灯提交）
- **相关提交**：
  - Wave 17A（安全 / 编解码 / 缺陷加固）：`7ec739d`
  - Wave 17B（200x 增量性能 / 1-RTT 恢复 / 渲染隔离 / 包瘦身）：`dc0be44`
  - Wave 17C（即时引擎 v2 / 全场景清单一键固定 / 零云端 Frecency / 模板包 / 9 语言同步）：`872e5bc`
  - Wave 17D（真实 Web E2E 捕获 `overlay.js` TDZ 修复）：`7f019cd`
  - Wave 17D（基准工具扩展、维护记录与索引）：本次提交

## 一、变更摘要

### Wave 17A：安全、编解码与对抗缺陷修复（`7ec739d`）
- **LZ77 编解码安全**：`scripts/build-client.mjs` 分离 `escapePackedLine` 与 `escapeTemplateLiteral`（先压缩后转义），补齐 UTF-16 代理对边界保护、UTF-8 字节长度对比、构建期 UTF-8 完整性与 9 语言全量回环自检。
- **语义与输入加固**：
  - `src/shared/output-validation.js` 排除日文 NFD 浊音/半浊音组合记号（`\u3099` / `\u309A` / `\uFF9E` / `\uFF9F`）走 BMP 快速路径；
  - `src/shared/protocol.js` 仅在 `trigger === 'manual'` 时透传 `intent`；
  - `src/host/semantic-filter.js` 扩展中文报错修复模式（`报错/错误/异常/故障`）与英文/引号前缀单方面代选拦截（`Next: Option A`、`继续处理「方案 A」`）；
  - `src/host/instant-candidates.js` 强制 `evidenceStatus === 'readable'` 门禁，收紧命令白名单、路径穿越/HTML 注入校验与高影响 `openLoopTarget` 拦截；
  - `src/host/context-builder.js` 导出 `clearContextCaches()`，SHA-256 键改用 `utf16le`，补充 `无需`/`only` 限制识别与 `trimMessages` token 下界预检。
- **缓存、账本与遥测修复**：
  - `src/host/main-prefix.js` 将 `TOOLS_TOKEN_CACHE`/`CONTENT_TOKEN_CACHE` 提升至模块顶层并校验 `Object.isFrozen(tools)` 与内容引用；
  - `src/host/budget-ledger.js` 将 `persistPending` 判定移入串行队列，异常回滚时重武装延迟落盘并在下次 `reserve()` 主动刷盘；
  - `src/host/results-log.js` 记录 `context` 条数（`nc`），修复冷重载默认来源判定并在 `noteUserMessage` 清理时保留 `{ source, len }` 以保真 `sendOnTab` 的 `accLen`/`savedChars`；
  - `src/host/predictor-service.js` 在 `dispatchKeyFor` 纳入 `intent`，`cacheOnly` 跨 `attempt 9..0` 与 `['', ...PREDICT_INTENTS]` 探测，并在 `dispose()` 清理上下文缓存。
- **客户端 Deck 2.0 与渲染修复**：
  - `src/client/dom.js` 扁平化盒模型字段，`src/client/overlay.js` 实时计算 `scrollbarW`、提升 `signalsStoreGetComposing` 并监听 `writable`/`hasInput` 变更；
  - `src/client/controller.js` 与 `src/client/overlay.js` 完整维护 `originalIndices`（在 `noteShown`/`prepareAdoption`/`claimSend`/`markAccepted`/`dismissCurrent` 上报宿主原始索引），修复 `predictNow({ intent })` 缺失 `saveManualFallback` 问题，补齐 `deckFocused`、筛选框 `↑↓/Home/End/Enter/Tab/Esc`、`/` 聚焦筛选框、空筛选提示与续写态隐藏意图栏。

### Wave 17B：200x 增量性能、1-RTT 恢复、渲染隔离与包瘦身（`dc0be44`）
- **O(delta) `surfaceCache` 与裁剪早停**（`src/host/context-builder.js`）：抽取 `applyConstraintMessage` 共享累加器；在 `liveStates` 缓存闭合回合的提取、脱敏与约束状态（结构性事件 `compact|revert|rewind|rollback|truncate|reset|clear|branch/` 时失效）；`trimMessages` 新增局部 `clipCache` 与 `assistantOrder` 连续 4 次超限早停。
- **1-RTT `session.state` 顺带恢复缓存与自适应轮询**（`src/host/predictor-service.js`、`src/client/controller.js`）：在 `session.state` 支持 `includeCachedOffer: true` + `expectedConfigRevision`，切回会话单次 RTT 即可直接恢复有效缓存建议，无需额外 `cacheOnly` 往返；轮询间隔按可见性/焦点/活动状态在 `800ms / 1500ms / 3000ms / 4000ms / 5000ms / 10000ms` 动态调整，同步计算动态 `staleThreshold`，并在 `running -> idle` 或草稿清空时立即刷新。
- **客户端渲染隔离与打包瘦身**：
  - `src/client/overlay.js` 提升平台与快捷键常量至模块级，对 `keyLabel`/`parsedShortcutObj`/`activeHoverChunks` 应用 `useMemo`，并将 `domEnv`（7 个 DOM 字段）与 React 派生状态分离以减少打字时的冗余同步重渲染；
  - `src/client/settings.js` 提取 `NmpLiveStateNote` 与 `NmpDiagnosticsSection` 叶子组件，移除顶层对 `assistStore`/`displayStore` 的订阅；
  - `scripts/build-client.mjs` 支持剥离 `/* @nmp-host-only-start */ ... /* @nmp-host-only-end */`（已标记 `src/shared/{output-validation,protocol,config}.js` 中仅宿主使用的辅助函数）并移除非语言块注释横幅。

### Wave 17C：即时引擎 v2、全场景清单一键固定与零云端 Frecency（`872e5bc`）
- **即时跟进引擎 v2（6 → 10 条规则）**（`src/host/instant-candidates.js`）：新增多步计划推进、多文件改动总结、代码块逻辑解释与普通非高影响继续确认（全部经过 `validateSuggestionText` 与 `classifyDisplayDecision` 过滤）。
- **全场景 Deck 与 `📌` 一键固定**（`src/client/overlay.js`、`src/client/controller.js`）：放宽 `canOpenDeck` 至所有非多匹配续写场景；在非固定候选行新增 `📌` 按钮调用 `runtime.pinSuggestion()`，写入零正文 `sessionStorage` 提示 `nmp.pin-toast.v1` 以跨重载显示 `已固定短语 (n/max)`。
- **零云端偏好排序与模板包**（`src/host/predictor-service.js`、`src/client/controller.js`、`src/client/settings.js`）：
  - 宿主内存级 `recentAcceptedByHash`（SHA-256 短哈希，`dispose()` 清空），为近期采纳的本机候选提供 `+Math.min(4, count * 2)` 排序加权；
  - 客户端 `nmp.local-recency.v1` 升级为 `{ c, t }` FNV-1a frecency 评分（兼容旧版纯时间戳）；
  - 设置页新增「开发调试包」「代码评审包」一键导入、`导出 JSON` 复制与剪贴板 JSON 数组自动导入；
  - 9 种语言（`zh/en/ja/ko/es/fr/de/ru/pt`）同步新增 10 个词条并通过 `pinnedPhraseProblem` 全量校验。

### Wave 17D：实时 E2E 回归修复（`7f019cd`）
- 隔离 Web E2E 首次运行时捕获 `src/client/overlay.js` 中 `deckOpen`/`deckFilterFocused` 在 `useLayoutEffect` 依赖数组内先于 `useState` 声明触发的 TDZ `ReferenceError`。已将相关 hooks 声明上移至 `env` 计算之前，并在 `test/wave17c-instant-v2-pin-frecency.test.mjs` 新增 `NextMessageGhostOverlay` 同步执行冒烟测试。

## 二、验证证据

### 1. 自动化构建与单测
- 命令：`npm.cmd run check`
- 结果：**645 / 645 全部通过**（`fail 0`），`readme --check` 一致，`node --check lib/index.js` 与 `lib/client.js` 通过。
- 构建体积：`lib/client.js` = `503,731 B`（对比 Wave 16 基准 `655,888 B`，缩减 `152,157 B` / `-23.2%`，且已包含 9 语言 LZ77 压缩与 Wave 17C 新增功能）。

### 2. 可复现性能基准（`node tools/bench-perf.mjs`，Node v24.21.0 · win32 x64）

| 基准项 | 中位耗时 | 备注 |
| --- | ---: | --- |
| `contextReader.read` 100 轮（cold） | `6.222 ms` | 首次全量解析与脱敏 |
| `contextReader.read` 100 轮（`surfaceCache` warm hit） | `0.205 ms` | **30.3x vs cold** |
| `contextReader.read` 101 轮（`+1 delta`） | `0.518 ms` | **12.0x vs cold** |
| `trimMessages`（100 轮 enhanced） | `0.274 ms` | `3,656 ops/s` |
| `trimMessages`（40 轮 tight re-anchor） | `0.121 ms` | `8,237 ops/s` |
| `extractTurnConstraints`（100 轮 warm LRU） | `0.427 ms` | `2,344 ops/s` |
| `redactSecrets`（200 msgs warm SHA-256 LRU） | `0.419 ms` | `2,389 ops/s` |
| `countGraphemes` BMP fast-path（10k 次） | `1.756 ms` | 对比 `Intl.Segmenter` `86.877 ms`（**49.5x**） |
| `buildInstantCandidates`（100 次） | `1.898 ms` | 约 `0.019 ms/次`（`52,693 ops/s`） |
| `budget-ledger reserve()`（deferred settle 后） | `5.889 ms` | 10 次中位数 |

### 3. 隔离 Web 双窗口 E2E
- 环境：独立 `predictor-scratch` 配置档，回环 mock LLM 端口 `3091`，隔离 Web 端口 `3095`（未触碰日常桌面实例 `3080` / `59158`）。
- 命令：`node tools/web-session-sync-e2e.mjs --isolated-web --headless --url-file scratch/logs/web-3095.url.txt --mock-log scratch/mock-w17-fixed.jsonl --out scratch/e2e-w17-sync-fixed`
- 结果：`SESSION_SYNC_EXIT=0`，`error: null`，**10 / 10 项全通过**（含配置保存、首轮建议展示、双窗口会话同步、暂停/恢复跨窗口传播、采纳/忽略跨窗口撤销），`predictionCallsForTurns: [1, 1]`。测试结束后已确认 `3091` / `3095` 监听全部释放。

## 三、未验证项与交接状态
- **未验证项**：原生桌面客户端交互（非隔离 Web）、真实云端模型计费/长上下文端到端体验，以及用户在常用配置档下的手动验收。
- **交接状态**：待用户桌面端实机验收。
- **回退方式**：如需回退至 Wave 16 绿灯基线，可参考 `e2b41a9`。
