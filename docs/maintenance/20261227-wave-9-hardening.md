# Wave 9 对抗审查修复与性能/DSH 0.4 升级记录

<a id="20261227-wave-9-hardening"></a>
## 20261227-wave-9-hardening

- **时间**：2026-12-27
- **触发原因**：第 5 轮三路独立对抗审查（宿主安全/质量/KV 缓存、DSH `0.4.0-rc.1` 与续写交互、性能/持久化/打包体积）以及隔离真实 DSH `0.4.0-rc.1` 实机浏览器回归。
- **核心改动清单**：
  - **Wave 9A（宿主安全、单次交付统计、KV 缓存与多候选多样性）**（`4c87970`）：
    - `src/host/context-builder.js`：补齐 `*_token` / `*_key` 的 `process.env.*` / 代码引用 / 纯小写标识符豁免；收紧 URL 查询参数脱敏边界（遇中文标点/Markdown 括号/引号即止）；新增引号口令、YAML 多行密码、Google `ya29.`、`Authorization: Digest/OAuth/AWS4-HMAC-SHA256`、`export TOKEN=` 脱敏与 `Set-Cookie` 标准属性放行；将 `summarizeTurn` / `noteEvent` 升级为按时间顺序跟踪的 `dirtyAfterLastTest` 与 `lastErrorUnresolved`，移除 0 工具回合的冗余 `styleCue`，并在增强裁剪中保留首轮多步议程与未完成/提问子句。
    - `src/shared/prompt.js` & `src/host/predictor-service.js`：保持 `system` 提示词在自动/手动/多候选间字节不变以提升 KV 缓存命中（多候选 JSON 格式移至 `manualSuffix`）；将非缓存 offer 统计改为首次真实交付时按原请求元数据单次记账（消除已取消 keep-alive 虚增展示分母）；多候选解析后新增字符二元组 Dice 相似度去重（`>= 0.65`）；为 `eagerPrep` 增加子 `AbortController` 并排除 `deepseek-chat-export`；`mainPrefixCap` 同步扣除 `reservedTokens`；中文会话保留用户固定短语原始顺序。
    - `src/host/semantic-filter.js`：补齐“把改动提交一下”类前置宾语提交动作识别。
  - **Wave 9B（DSH 0.4+ 单原语选择器与续写零发送加固）**（`4bbdff4`）：
    - `src/client/dom.js` & `src/client/overlay.js`：以单一原语字符串 `useChat(selectChatTurnKey)` 替代 5 个订阅 + `useMemo`，既捕获 DSH `0.4.0+` 原地修改 `turn-tail` / `assistant-step` 的更新，又消除流式输出期间的无意义 React 重渲染；严格校验 `reason.kind === 'completed'`、拦截尾随 `turn-trigger`、兼容小数 `anchorSeq` 尾扫描；`adopt()` 同步检查 `painted.matchedPrefix` 杜绝快速 `Ctrl+→` 后按 `Tab` 触发一键发送；`nmpNextPartialChunk` 在 `Intl.Segmenter` 中粘连 `:` 保护 URL 与 `line:42`；光标测量补齐代理对表情步退与边界 fail-closed；续写多匹配候选新增点击 `↻` 切换按钮；完善 `partialModHeld` 聚焦/AltGr/失焦清理。
    - `src/client/controller.js` & `src/client/settings.js`：修复 `applySessionSnapshot` 暂停变更守卫、补齐 `stepPreviousCandidate` 资格检查、`canOfferAnother`/`nextAnotherMode` 续写感知、`readStatus` 快速浅比较、设置页失焦防劫持扩展与失败保存不清空 `sessionStorage` 撤销条。
  - **Wave 9C（零依赖九语言打包压缩 -111 KB、原子构建、空闲清理与持久化抗锁）**（本轮提交）：
    - `scripts/build-client.mjs` & `src/client/i18n.js`：引入零依赖共享键表 + 模板字面量打包（`__NMP_I18N_KEYS` + 按需单语言懒解包 + 精简 `nmpHostDictionaries`），`lib/client.js` 体积由 ~763 KB 降至 **652 KB（-14.5%）**；Windows 抗锁 `writeAtomicSync` 并将 `build-id.js` 临时文件隔离在 `lib/`。
    - `src/host/atomic-json.js` & `src/host/budget-ledger.js`：新增 `readFileWithRetry` 抗 Windows 瞬态文件锁；为 `state.dispatches` 增加 `MAX_DISPATCHES = 2000` 上限并将 `.corrupt-*` 备份封顶为 5 份；暂停状态下仍清理 `reserveBackups`。
    - `src/host/predictor-service.js` & `src/host/dsh-adapter.js` & `src/host/index.js` & `src/client/controller.js`：新增 `unref` 空闲过期缓存清理器并在 `dispose()` / 配置修订变更 / 会话失效时彻底回收；串行化 `config.set` 并支持 `expectedConfigRevision` CAS（`409 config-changed`），且经实机 E2E 验证修正了宿主重启期间 `disposed` 误报问题；支持 `status({ fresh: true })` 与单调时钟 `localBuild` 缓存；`registerRoute` 改用动态 `bodyLimitBytes` getter。
    - `src/host/session-state.js` & `src/host/request-registry.js` & `src/host/results-log.js`：采纳后释放 `projectedOffers`、补齐 `invalidateSessionOffers` 与 `MAX_TERMINALS` 淘汰；`hasCredit()` 改为只读；`results-log` 改为 `matched` 优先淘汰、逆序早停读取、`>4096` 超长行计入 `droppedLines` 及异常隔离 `logger`。
- **验证证据**：
  - `npm run check`（构建 + README 校验 + 单测 + 语法检查）：**537/537 全绿**（新增 `test/wave9a-quality-security-cache.test.mjs`、`test/wave9b-dsh04-continuation.test.mjs`、`test/wave9c-perf-persistence.test.mjs`）。
  - 隔离真实 DSH `0.4.0-rc.1` Chromium Web E2E（652 KB 打包版）：自定义全链路脚本 **20/20 PASS（0 控制台/页面报错）** + 官方 `tools/web-session-sync-e2e.mjs --isolated-web` **EXIT 0 PASS**。
  - GitHub Actions CI（`windows-latest` + `ubuntu-latest`）：Wave 9B (`52069717288`) 绿灯，Wave 9C 推送后同步核验。
- **未验证项**：真实原生桌面窗口手动目视验收与真实在线模型长期采样（沿用既有边界）。
- **交接状态**：已自测、隔离 Web 实机与 CI 验证，待用户实机验收。
- **回退参考**：`git revert <wave9c-sha> 4bbdff4 4c87970`（或回到 `79139ff`）后执行 `npm run check`。
