# Wave 15 对抗审查与全面 100x 加固记录

<a id="20261227-wave-15-hardening"></a>

- **记录 ID**: `20261227-wave-15-hardening`
- **日期**: 2026-12-27
- **提交范围**: Wave 15A (`a8e36e0`)、Wave 15B (`5e4e341`)、Wave 15C（本提交）
- **状态**: 已自测（`npm run check` 610/610）与隔离 DSH `0.4.0-rc.1` 双套 Chromium Web E2E 通过，待用户实机验收

## 背景与原因

基于第 11 轮三路对抗审查（Client UX/Undo/Deck、Security/Quality/KV-Cache、Host Concurrency/100x Perf）结果，以及 CI 在 Node 22 下暴露的 `AbortSignal.timeout` unref 定时器行为，分 Wave 15A / 15B / 15C 落地修复与性能突破，并严格保持默认零自动发送（`sendOnTab: false`）、默认关闭主会话前缀复用（`reuseMainPrefix: false`）、9 语言严格对齐与客户端产物体积控制（`< 680 KB`）。

## 关键变更

### Wave 15A（Client UX、真实宿主 `Ctrl+Z` 复活、词法压缩与设置页效率）
- **`src/client/controller.js`**:
  - 修复 `requireSessionState: true` 真实宿主协调下 `Ctrl+Z` 采纳后撤销复活被 `terminal === 'accepted'` 立即清空的问题：复活为本地只读 `local-undo:` 候选环，校验 `hostId`/`pauseRevision`/`!paused` 与 `acceptedText.startsWith(previous.draft)`，保持 `acceptedTurns` 不变、零 Host RPC、零自动发送；
  - `dismissCurrent()` 携带 `{ index, source }` 给 Host，打通整环忽略降权闭环。
- **`src/client/overlay.js`**:
  - 修复候选清单弹层滚动条拖拽判定（`scrollHeight > clientHeight`、RTL 与 `clientLeft`）并挂载窗口级一次性 `mouseup`/`blur` 清理监听，避免拖出弹层后状态卡死；
  - 弹层按键分支补齐 IME/菜单保护，空草稿裸数字直选扩展至 `1–9`，复活态采纳芯片显示 `↺` 标记且强制仅填草稿；
  - `nmpNextPartialChunk` 尾部吸收中文子句标点 `[，。；：！？]`，不再孤立标点。
- **`src/client/settings.js` & `src/client/locales/*.js`**:
  - 统一 `NmpHelp` 悬停/固定状态，修复键盘 `Enter`/`Space` 无法关闭已聚焦提示的问题；
  - 新增固定短语行内点击编辑（`Enter` 提交、`Esc` 取消）、输入框多行粘贴批量导入，以及诊断区一键“复制诊断信息”按钮（补齐全部 9 种语言文案 `settings.copyDiagnostics` / `settings.copied`）。
- **`scripts/build-client.mjs`**:
  - `compactJsChunk` 支持 Unicode 标识符（`\p{ID_Start}` / `\p{ID_Continue}`）、私有字段 `this.#in / 2` 与对象字面量除法 `{ ... } / 2`（区分语句块与表达式大括号）。
- **`src/host/predictor-service.js` & `test/wave14c-host-prewarm-timeout-concurrency.test.mjs`**:
  - 将 `runProduction` 内的 `AbortSignal.timeout` 替换为显式 `AbortController` + `setTimeout`（`finally` 中 `clearTimeout`），消除快速请求遗留的 8s 定时器句柄并修复 Node 22 CI 误判事件循环排空。

### Wave 15B（ReDoS/脱敏精度、安全语义、Turn-0 不可变 KV-Cache 与长程召回）
- **`src/host/context-builder.js`**:
  - 收紧 `os.environ.get` / `process.env` / `import.meta.env` / `Deno.env.get` / `config.*` 回退密文正则长度上界，消除 O(N²) ReDoS；
  - 放行 GitHub Actions `${{ secrets.* }}`、元数据后缀（`_TTL`/`_LENGTH`/`_EXPIRES_IN`/`_HEADER_NAME`/`_ROUNDS` 等）与结构性驼峰键名（`nextToken`/`cacheKey`/`primaryKey`），消费驼峰 `*Token`/`*Key` 闭合引号；
  - 补齐含 `:` 的 Bearer、多行/反序 JSON `name`/`value`、K8s YAML 引号 `#`/块标量/反序键值对、`mysql -p<pass>`、`redis-cli --pass`、引号含空格 `curl -u`、`sshpass`、`htpasswd -b`、`aws configure set` 与行内 shell `run: KEY=VAL cmd` 脱敏；
  - 修正 `extractTurnConstraints` 反否定误禁（“别忘了推送”“Skip tests and deploy”）、支持顿号并列禁止（“先不要推送、部署…”）、补充 `动文件` / `no force-push`，并封堵 6 类误解禁场景；
  - Excerpt KV-Cache 移除人为 `< 12` 轮截断上限、修正 R34 检查边界至 `anchor.lastTurnIdx`、重锚时复用已锚定的 Turn-0 原文切片防 600→300 抖动，同时将 Turn-0 纳入 `secondaryMaxMessages` 保障后续轮 `append-hit`；
  - 活会话内存缓存最近安全测试命令（`lastVerifiedTestCmd`）支持跨 6+ 轮命令召回，并从末段 `- [ ]` / `下一步：` 提取具体未完成项写入 `openLoopCue`。
- **`src/host/semantic-filter.js`**:
  - 修复否定后叠加时间/方式副词（“不要现在马上推送”“do not blindly just deploy”）误解否，以及“别管报错推送吧”“Don't wait for tests and push”误当否定的边界；
  - `isAskingHighImpactApproval` 覆盖“计划如下：”“Here is the plan:”“回复 OK 继续”并放宽英文问号窗口，同时放行只读日志/冲突排查问句；
  - `unilateral-choice` 覆盖句中替选表述并放行对比/排序说明。
- **`src/shared/prompt.js` & `src/host/main-prefix.js` & `src/host/predictor-service.js`**:
  - 语言检测剔除 Python/Go/Rust 堆栈与中文冒号后英文报错，扩展 CLI 命令识别并正确识别夹杂中文按钮名的英文句；
  - `main-prefix.js` 在父会话显式非 `off` 推理档位而预测档位未指定时保守回退，防止隐式破坏服务端 KV-Cache；
  - `predictor-service.js` 记录完整候选环（含 `local` 与 `fallback`），`handleDismiss`/`handleAccepted` 按 `{ index, source }` 精准降权/清除，模型忽略惩罚提升至 `-4.0`，并归一化中英文同义首动词去重（`跑/运行/执行`、`看/查看/检查`）。

### Wave 15C（Host 并发修复、O(1) 增量滚动汇总与合并异步账本落盘）
- **`src/host/predictor-service.js` & `src/host/request-registry.js`**:
  - `prewarmTurn` 先注册 `prewarmInflight` 再启动异步体并用显式 `clearTimeout` 替代 `AbortSignal.timeout(4000)`；
  - 预热上下文发出前锁定 `prepRouteKey`，仅在路由键一致时等待 `prewarmPrepPromise`；
  - 同步刷新 `fixed` 与 `session` 模式的实时 `liveSelection` 传入 `prepareOnly`；补齐 `prewarmPrepPromise` 与 `ledger.reserve` 后的超时检查并自动回滚未派发预留；
  - `request-registry.js` 的 `waiterViews` 仅统计前台等待者，避免后台被动 `cacheOnly` 窥探阻断同窗口手动抢占。
- **`src/host/session-state.js`**:
  - `upgradeSessionState` 对无效旧建议先走 O(1) 短路判断，并将 `revokedIds` 升级为带 TTL 自动清理的 `Map`。
- **`src/host/results-log.js`**:
  - 修复时间戳提取正则支持空格，损坏首行保守禁止早停；瞬态锁错误恢复后记录缺口；
  - 落地 **O(1) 增量滚动聚合器（`store.agg`）**：首次干净扫描后在内存维护聚合状态并在 `append` 时 O(1) 折叠，后续 `summary()` 仅通过 O(1) `readdir` + `stat`（文件大小与 inode）核验磁盘一致性即可零读盘返回，外部改写/轮换/超窗时无缝回退全量扫盘。
- **`src/host/budget-ledger.js` & `src/host/index.js`**:
  - 新增 `deferSettlePersist`（测试默认关闭、生产 `src/host/index.js` 开启并在 fiber 销毁时 `flush()`）：`reserve()` / `recover()` 仍保持同步 `fsync` 持久屏障，`settle()` 与 `markShown()` 同步更新内存状态并合并为 150ms 后台异步落盘检查点，消除每次模型返回后 20–60ms 磁盘落盘阻塞。

## 验证证据

- **完整静态与单测检查**: `npm run check`（`build` + `readme --check` + `test` + `node --check`）**610/610 全部通过**，`lib/client.js` 产物体积 `655,888` 字节（`< 680 KB`）。
  - 新增测试：`test/wave15a-client-undo-deck-compactor.test.mjs`、`test/wave15b-security-kvcache-quality.test.mjs`、`test/wave15c-host-incremental-summary-ledger-perf.test.mjs`。
- **真实隔离 DSH `0.4.0-rc.1` Web 实机验证**:
  - `wave3-live-e2e.mjs`（隔离 `predictor-scratch` 配置档，独立端口 `3095`/`3091`）：**PASS (EXIT 0)**；
  - 官方 `tools/web-session-sync-e2e.mjs --isolated-web --headless`：**PASS (EXIT 0)**。
- **GitHub Actions CI**: Wave 15A (`52088098196`)、Wave 15B (`52088898908`) 双平台（`windows-latest` / `ubuntu-latest`）全绿，Wave 15C 推送后同步验证。

## 未验证项与交接状态

- 未覆盖原生 Desktop 窗口实机操作与真实云端付费模型流量；
- 用户已确认完成本次 Wave 15 修复后停止推进，状态为**已自测、隔离 Web 实机通过，待用户实机验收**。
- 回退参考：可按提交逐波回退至 Wave 14C (`929fb7d`)。
