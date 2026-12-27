# Wave 12 对抗审查与 100x 突破记录

<a id="20261227-wave-12-hardening"></a>
## 20261227-wave-12-hardening

- **日期**：2026-12-27
- **触发原因**：第 8 轮三路对抗性红队审查（客户端实时交互与 100x 体验、安全脱敏/语义过滤/KV-Cache 架构、Host 并发与随机混沌压力测试），围绕“更好用 100 倍”目标分 Wave 12A / 12B / 12C 落地修复与架构突破。
- **范围与变更摘要**：
  - **Wave 12A（客户端 P0–P2 + 三项零 LLM 100x 交互突破 + 打包减重）**：
    - 修复 Turn-0 `completedEventSeq` 严格相等导致新会话 0ms 常用短语补全不可见的 P0 问题；
    - 恢复幽灵文本 `pointerEvents: 'none'`（不拦截右键/中键粘贴与拖拽），新增视口自适应固定定位候选清单弹层（`data-nmp-deck`，`Alt+↓` 或 `▾`/`…` 切换，方向键预览、`Enter`/`Tab`/点击强制仅填入草稿零发送、`Esc` 仅关弹层不弃置建议），并在 `dom.js` 排除自身弹层避免自触 `hasOpenMenuOrDialog`；
    - 新增修饰键悬停“点到哪采到哪”分块采纳（`nmpSplitPartialChunks` + `nmpAdoptPrefixChunk`，强制零发送）；
    - `useLayoutEffect` 同步视图快照消除输入/分步采纳/退格 1 帧闪烁；多行续写升级 Flex + 2 行截断防右侧按钮被裁切；
    - 修复 `nmpNextPartialChunk` 对成对分隔符（反引号/括号/引号）与前导换行的切分；`Alt+1..5` 适配续写子集映射、AltGraph 守卫与跨平台防冲突修饰键；微圆点扩大 18×12 触控热区并加滑动窗口；
    - `controller.js` 在 `habitMinCount` 变更或关闭习惯建议时即时清空内存缓存；`settings.js` 将全局 `Escape` 确认关闭迁入捕获阶段并守卫快捷键录制/IME/帮助浮层，统一 `restoreAdvanced`/`changeModelMode`/`changeLanguage` 409 重试路径与 7 处未传本地化标签的 `help(...)`；
    - `scripts/build-client.mjs` 增加非 locale JS 注释行压缩，`lib/client.js` 体积由 ~687 KB 降至 ~617 KB（-70 KB）。
  - **Wave 12B（安全/准确度 P0–P1 + Excerpt 模式跨轮单调 KV-Cache 前缀锚定突破）**：
    - `semantic-filter.js` 收紧裸“不”否定范围、扩展转折阻断词（`就/马上/立刻/赶紧/顺手`）与英文 `without X <verb>` 邻接判定；`localReadOnly` 补齐冒号分句与 12 字间距上限；礼貌问句纳入 `should`/`i` 与动作领衔短问句并仅对末分句判事实问句；审批识别支持英文句点分句、同句提案+确认、拒绝否定/只读提案及 1 句衰减；`code` 测试豁免排除夹带非测试源码文件；
    - `context-builder.js` 引号字面量禁止通过 `isCodeRefValue` 豁免；扩展 Python `default=`/变量键与 JS `process.env.X || / ??` 回退密文脱敏；修复 YAML 列表项 `- db_password: |` 保留兄弟键、多行首行占位、引号键及跨行缩进纯标量；支持 JSON 引号 `Authorization`、单引号 `Cookie` 与中文弯引号；对齐 `noteEvent` 无 `liveEnum` 测试结果判定与英文词数风格指纹阈值；
    - **Excerpt 模式跨轮单调 KV-Cache 前缀锚定（100x 延迟/成本突破）**：在 `trimMessages` 新增可选 `prefixAnchor`（默认省略保持 100% 纯函数向后兼容），在活会话 `enhanced` 模式下维护带自检指纹的 3 轮步长单调前缀（保留 `secondaryMaxMessages` 与 token 预留裕量，支持 `same-turn-hit` / `append-hit` / `re-anchor` 并在回退/压缩/切分支时即时失效），12 轮连续对话验证字节级一致前缀复用；
    - `main-prefix.js` 新增推理模式冲突拦截（`reasoning-mode-mismatch`）、优先非空 `toolHistory.tools` 与空数组 `header.system` 归一化；`prompt.js` 修复 `-a`/`-it`/`my-feature`/`a/src/...` CLI 标志误判英语；`predictor-service.js` 修复 `下`/`个` 去重误剥（保留 `下载/下一步/下个/每个`）、连字符实体边界与 15 分钟软忽略 TTL/采纳清除/全候选存储。
  - **Wave 12C（Host 并发 P1–P2 加固 + 5 组确定性随机混沌压力测试）**：
    - `session-state.js` 修复 `upgradeSessionState` 在 `invalidateSessionOffers` 后误拒新建议 ID 的 P1 缺陷、为 `claimSend` 补齐失效校验、修复 `createSessionState.registerOffer` 已过期同 ID 短路；
    - `request-registry.js` 新增 `hasRequestForOtherProduction` 供 `handlePredict` 在扣减额度/启动生产前直接 400 拒绝进行中 `requestId` 复用；修复 `cancel()` 先置 `abort()` 再清理被动等待者消除二次方重入；
    - `predictor-service.js` 与 `model-provider.js` 收紧 `shouldRetryFallback` 仅在 `fallbackEligible === true` 触发并透传 `primaryErrorReason`；`preemptableAuto` 校验同视图独占等待并在 `awaitUnwindingForTurn` 后复查缓存；
    - `dsh-adapter.js` 新增单调 `buildInspectGen` 代际号防止旧异步探测覆盖 `fresh: true` 或配置写入/热更新结果；`results-log.js` 读状态文件与日志统一使用 `readFileWithRetry`。
- **主要修改文件**：
  - `scripts/build-client.mjs`、`src/client/dom.js`、`src/client/overlay.js`、`src/client/controller.js`、`src/client/settings.js`
  - `src/host/semantic-filter.js`、`src/host/context-builder.js`、`src/host/main-prefix.js`、`src/shared/prompt.js`、`src/host/predictor-service.js`、`src/host/diagnostics.js`
  - `src/host/session-state.js`、`src/host/request-registry.js`、`src/host/model-provider.js`、`src/host/dsh-adapter.js`、`src/host/results-log.js`
  - `test/wave12a-client-live-ux.test.mjs`、`test/wave12b-security-excerpt-kvcache.test.mjs`、`test/wave12c-host-chaos-fuzz.test.mjs`
  - 生成件：`lib/client.js`、`lib/build-manifest.json`、`src/shared/build-id.js`
- **验证证据**：
  - 本地自测：`npm run check`（`build` + `readme --check` + `node --test` + `node --check`）全绿（含 5 组随机混沌压力测试与 12 轮 Excerpt KV-Cache 字节一致验证）；
  - 隔离 Web 实机验证：DSH `0.4.0-rc.1` 隔离 profile + 本地 `mock-llm`，运行 `wave3-live-e2e`（20/20 通过）与官方 `tools/web-session-sync-e2e.mjs --isolated-web --headless`（通过）；
  - 远端 CI：GitHub Actions `windows-latest` + `ubuntu-latest` 双平台检查。
- **未验证项与状态**：
  - 原生桌面窗口快捷键/真实外部模型延迟对比仍需用户实机确认；状态：**已自测与隔离 Web 验证，待用户实机验收**。
- **回退参考**：
  - 回退至 Wave 11C 基线提交 `35a1fa7` 并运行 `npm run check`。
