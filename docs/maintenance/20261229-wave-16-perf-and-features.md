# Wave 16 — 100x 热路径性能突破、客户端 60fps/包体瘦身与旗舰新特性（Instant、Deck 2.0、动态宏与遥测看板）

<a id="20261229-wave-16-perf-and-features"></a>

- **记录 ID**：`20261229-wave-16-perf-and-features`
- **日期**：2026-12-29
- **提交范围**：
  - **Wave 16A**：`12c6b11` — Host 100x 热路径性能突破
  - **Wave 16B**：`fcdddb9` — 客户端 60fps 零回流渲染与包体瘦身 -174 KB
  - **Wave 16C**：`363c7d2` — Instant 上下文即时跟进、动态固定短语宏、Deck 2.0（意图转向 / 筛选 / 单条隐藏）与遥测看板
  - **Wave 16D**：本记录、`tools/bench-perf.mjs` 基准脚本与隔离 Web 实机验证归档
- **回退参考**：`git reset --hard 9503438`（Wave 15C 基线）

---

## 一、可复现性能基准（`node tools/bench-perf.mjs`）

测试环境：Node `v24.21.0` · `win32 x64`（中位数，11 轮预热采样）：

| 基准项 | 实测耗时 | 吞吐 / 对比 |
| --- | ---: | ---: |
| `extractTurnConstraints`（100 轮，热 LRU） | **0.479 ms** | 2,088 ops/s（原动态编译 19 正则 14–33 ms，约 **30x–69x**） |
| `extractTurnConstraints`（100 轮，冷） | **0.097 ms** | 10,299 ops/s |
| `redactSecrets`（200 条消息，热 SHA-256 LRU） | **0.490 ms** | 2,041 ops/s（原全历史 43 遍扫描 12–52 ms，约 **25x–107x**） |
| `redactSecrets`（含密文本，冷路径预筛） | **0.856 ms** / 100 次 | 116,850 ops/s |
| `trimMessages`（100 轮，enhanced） | **0.261 ms** | 3,833 ops/s（原 5.2–17.7 ms，约 **20x–68x**） |
| `countGraphemes` BMP 快速路径（10,000 次） | **1.765 ms** vs `87.920 ms` | **49.8x**（5,664,760 ops/s） |
| `isAskingHighImpactApproval`（3k 字符） | **0.073 ms**/次 | 13,714 ops/s |
| `classifyDisplayDecision`（复用布尔值） | **0.013 ms**/次 | 75,940 ops/s |
| `buildInstantCandidates`（6 规则 + 安全过滤） | **0.018 ms**/次 | 56,107 ops/s |
| `budget-ledger reserve()`（合并延迟 settle 后单次 fsync） | **3.962 ms** | 实盘 NTFS 中位数（10 次） |
| **`lib/client.js` 打包体积** | **492,099 B** | 较基线 `655,888 B` 净省 **163,789 B（-25.0%）**；含全部 16C 新特性与 9 语言文案 |

---

## 二、核心变更清单

### Wave 16A — Host 100x 热路径性能优化（`12c6b11`）
- `src/host/context-builder.js`：提升 `extractTurnConstraints` 全部 19 个动态 `new RegExp` 与辅助正则至模块级，新增零漏报子句预筛与有界 SHA-256 效果 LRU（`MAX_CONSTRAINT_CACHE = 512`）；`redactSecrets` 增加零泄漏 SHA-256 LRU（仅存 `{ clean: true }` 或已脱敏结果，绝不留存原始密钥）及严格匹配 `/i` 标志的规则组快速预筛；新增 `countCodePoints`、`truncateText`/`smartTruncateText` 长度短路、`trimMessages` 精确 `(cjk, other)` O(1) 增量计费（仅对胜出方案调用一次 `buildPredictionInput`）与 `findHabitPhrases` 校验缓存；导出已脱敏 `contextEntities`（`cmd`/`file`/`error`）与 `openLoopTarget`。
- `src/shared/output-validation.js`：`countGraphemes` 增加 UAX #29 BMP 快速路径（实测 **49.8x**）；`validateSuggestionText` 对 `length <= 1024` 跳过 `TextEncoder.encode()`。
- `src/shared/prompt.js`：保持 `PROMPT_VERSION = 'nmp-v4-short'`；提升语言检测 11 条正则，缓存 `buildSystemPrompt`/`estimateSystemPromptTokens`，以零分配 `charCodeAt` 代理对循环重写 `estimateTokens` 并导出 `countTokenParts`。
- `src/host/semantic-filter.js`：复用显式布尔 `ctx.assistantAskingHighImpact`（消除 17× 重复扫描），提升正则并加高影响关键词预筛；修复 `FACTUAL_ZH_Q_RE` 跨逗号误判；新增 `bigramOverlap` 单槽缓存。
- `src/host/budget-ledger.js`：`reserve()` 在健康延迟 `settle()` 窗口内合并为单次 `fsync`（保留失败回滚与 `persistFailed` 强刷），`prune()` 限频并缓存 `keepDays`。
- `src/host/predictor-service.js`、`src/host/index.js`：`prewarmTurn` 延迟降至 `0ms`，分离 `PREWARM_CONTEXT_TTL_MS`（60s）与 `PREWARM_HANDLE_TTL_MS`（10s），未命中时回填 `context` 供同轮手动重试复用；实体正则预编译。
- `src/host/main-prefix.js`、`src/host/results-log.js`、`src/host/session-state.js`、`src/host/dsh-adapter.js`：`WeakMap` 缓存 `tools`/`msg.content` token 与倒序查找 `lastAssistant`；缓存 `store.dirReady`；`terminalKey` 改用长度前缀编码并限频 `prune(terminals)`；`readBoundedText` 单分块零拷贝解码。
- 测试：`test/wave16a-host-100x-perf.test.mjs`。

### Wave 16B — 客户端 60fps 与 -174 KB 包体瘦身（`fcdddb9`）
- `scripts/build-client.mjs`、`src/client/i18n.js`：为 9 语言词典实现零依赖、UTF-8 安全的同步 LZ77 压缩与按需懒解压（`__nav` O(1) 免解压直读，保持 `const NMP_LOCALE_XX = {` 与 `__packed:` 测试契约）；`compactJsChunk` 在非模板字面量行安全去除缩进，打包前按原始列 0 校验顶层声明防重名。`lib/client.js` 从 `655,888 B` 降至 `481,340 B`。
- `src/client/overlay.js`：收敛 `card` 与 `document.body` `MutationObserver`（跳过输入框打字 `childList`、流式正文标签及无关属性变化）；`nmpMeasureCaretPosition` 复用 `geometry.boxMetrics` 并增加末尾快速路径，移除无条件重复 `scheduleCaret()`，将 `selectionchange` 改为 rAF 合并；`nmpNextPartialChunk` 修复 O(N²) 码点计数；缓存 `updateDeckRect` 固定包含块祖先并忽略弹层内部滚动。
- `src/client/dom.js`、`src/client/controller.js`、`src/client/index.js`：`measureEditor` 缓存 `boxMetrics`；`lastCompletedTurn` 先查 `turnEnds.get(turn)` 再拼文本；零分配 `sameSessionQuery` 替代 `JSON.stringify`；`applySessionSnapshot` 仅在状态变更时 `sync`；`scheduleAuto` 将 `session.state` RTT 与 `triggerDelayMs` 重叠；过滤无关 `focusin`/`focusout`、降低冲突/语言轮询频率；`dispose()` 完整清理全部集合。
- 测试：`test/wave16b-client-60fps-bundle.test.mjs`。

### Wave 16C — 四项旗舰新特性（`363c7d2`）
1. **零延迟上下文即时跟进引擎**：新增 `src/host/instant-candidates.js`（`SOURCE_CONTEXT = 'context'`），基于已脱敏回合信号与限制状态合成 6 类高命中率候选（未测命令、报错修复/只读排查、高影响操作前置 `git diff` 核查、二选一中立对比、具体待办承接、文件边界检查），全部通过 `validateSuggestionText` 与 `classifyDisplayDecision`，强制零发送且排在显式固定短语/习惯短语之后作为智能补充；客户端展示闪电来源图标与说明。
2. **动态上下文变量固定短语宏**：`pinnedPhrases` 支持 `{cmd}`、`{file}`、`{error}`，仅替换已脱敏干净实体，缺失时静默跳过；设置页提供一键插入小标签。
3. **互动候选弹层 Deck 2.0**：新增白名单 `intent` 枚举（`continue`/`verify`/`explain`/`shorter`），仅在尾部提示词追加定向指令（100% 保持 KV-Cache 前缀字节不变与 `PROMPT_VERSION = 'nmp-v4-short'`），`resultCache` 键包含 `intent`；弹层新增意图转向胶囊栏、实时关键词子串筛选（高亮匹配）与单条 `×` 隐藏（不销毁整回合其余候选）。
4. **遥测看板升级**：`results-log.js` 在 O(1) 增量聚合中统计 `savedChars`、`estimatedSavedMinutes`、`kvCacheHitRate`、`zeroCostAccepted` 与 `contextAccepted`（向后兼容 `acceptedBySource` 现有 3 键契约，仅在 `context > 0` 时附带）；设置页卡片 5 新增纯 CSS 4 格 Hero KPI（模型采纳率+直采未改、KV 缓存命中率、响应 P50/P95、累计少打字数/分钟）与 7 日活跃度迷你柱状图。
5. **9 语言文案同步**：`src/client/locales/{zh,en,ja,ko,es,fr,de,ru,pt}.js` 同步新增 15 个键，顺序与占位符严格一致。
- 测试：`test/wave16c-instant-deck2-macros-telemetry.test.mjs`。

---

## 三、验证证据

- **自动化自测（通过）**：`npm.cmd run check` 全部通过（**623/623** 用例通过；`lib/client.js` = `492,099 B`；`readme --check`、`no-local-paths` 与 `node --check` 全绿）。
- **隔离真实 DSH Web 实机 E2E（通过）**：使用独立 `predictor-scratch` 配置与临时数据目录（端口 `3095`/`3091`）运行 `tools/web-session-sync-e2e.mjs --isolated-web --headless`，**10/10 项检查全部通过**（`SESSION_SYNC_EXIT=0`，`predictionCallsForTurns: [1, 1]`，真实走通 `sessionQuery.readSurface` → `mock/mock-1` → 双窗口暂停/恢复/采纳/隐藏同步）；测试结束后已清理全部临时进程。
- **未验证项 / 当前状态**：原生桌面端（Electron/Tauri WebView）与真实云端 LLM 长会话体感尚未覆测，当前状态：**待用户桌面端实机验收**。
