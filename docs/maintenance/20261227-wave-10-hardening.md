# Wave 10 对抗审查与 100x 准确度 / 交互 / 速度架构升级记录

<a id="20261227-wave-10-hardening"></a>

- **记录 ID**：`20261227-wave-10-hardening`
- **日期**：2026-12-27
- **提交范围**：`d2fe4ee`（Wave 10A）、`66a6514`（Wave 10B）与本轮 Wave 10C
- **触发原因**：第 6 轮 3 路并行对抗审查（安全与准确度、客户端 100x 体验、Host 速度与运行时可靠性），按用户持续自主优化授权完成 P0–P2 缺陷清零与零额外 token 的百倍加速/体验升级。

## 变更清单

### Wave 10A（安全脱敏、意图保真去重、实体重排与工具时序）
- `src/host/context-builder.js`、`src/host/semantic-filter.js`、`src/host/prompt-template.js`、`src/host/main-prefix.js`、`src/host/predictor-service.js`、`src/shared/validation.js`、`test/wave10a-security-accuracy.test.mjs`：
  - **P0 脱敏加固**：修复 YAML 多行块标量（含 `|2-`）全部缩进行遮蔽；将 `export` 规则收敛为 O(N) 并优先匹配引号密码；取消带引号秘密值仅含空格的限制；收紧 `NOT_A_SECRET_VALUE` 避免 `[`/`<` 开头密码逃逸；补充 OAuth 1.0 参数与带引号 `Authorization: Token` 遮蔽。
  - **P1 语义与约束**：支持中英混排高影响审批（如“现在要执行 git push 吗？”）、裸中文约束（“不改代码，不提交，不推送”）、带文件路径中文修改指令及只读“merge conflict / delete failed”豁免；无冲突条件化 KV 缓存输出契约；语言识别剥离 CLI 命令行；`stateCue` 透传至 `main-prefix`；补齐 `\u2800`/`\u3164` 零宽空白检测与反引号命令关键子句保护。
  - **100x 准确度**：意图保真多候选去重（不误删反极性、疑问 vs 祈使、不同数字/命令/首动词候选）+ 零额外调用的实体锚定与阶段对齐重排 + 跨回合 1 轮未测状态记忆 + 裸确认短语降权。

### Wave 10B（客户端 P0 状态同步与 0ms 本地补全 / 自适应续写栏）
- `src/client/controller.js`、`src/client/dom.js`、`src/client/i18n.js`、`src/client/overlay.js`、`src/client/settings.js`、`test/wave10b-client-100x-ux.test.mjs`、`lib/client.js`、`lib/build-manifest.json`、`src/shared/build-id.js`：
  - **P0 状态刷新**：移除 `readStatus` 中有损的 `fastSame` 判断，确保配置保存后的 `budget` / `route` / `capabilities` / `mainPrefixStatus` 更新绝不丢失；`409 config-changed` 自动刷新并附带一键 `Retry` 按钮；跨 `detachView` 保留 `lastSessionId` 使全局设置面板路由自检生效。
  - **DSH `0.4.0+` 精准度**：`selectChatTurnKey` 优先读 `timeline`、使用显式 `-` 哨兵保护 `turn === 0`、忽略无 `anchorSeq` 的历史节点。
  - **100x 体验**：新增 **0ms 本地常用短语前缀自动补全**（`local-pin:*`，0 RPC、0 token、严格仅填草稿不发送且不关闭当前回合）；续写幽灵栏升级为自适应单行弹性条（溢出省略号、`[Tab]`/`[↻]` 永不裁切出屏、`borderBottomWidth` 精准光标探测）；按平台区分修饰键高亮与 ~90ms 节流连续按词采纳；保护 `1,000` 与 URL `?x=1` 查询串不被拆断。

### Wave 10C（Host 运行时可靠性与 100x 速度架构）
- `src/host/budget-ledger.js`、`src/host/results-log.js`、`src/host/session-state.js`、`src/host/model-provider.js`、`src/host/context-builder.js`、`src/host/predictor-service.js`、`src/host/index.js`、`src/host/diagnostics.js`、`test/wave10c-speed-runtime.test.mjs`：
  - **流式无效输出 fail-fast**：对非 JSON 前缀散文、超过 8192 字符失控流与闭合 `{...}` 后多余散文毫秒级中断并返回 `partialUsage`；合法及围栏 JSON 流保持原样以完整接收 `usage`。
  - **零 LLM 成本 `turn/end` 投机预热**：`turn/end (completed)` 延迟 50ms 并发预读上下文与 `prepareOnly`（0 模型调用、0 账本写盘、8 条上限 / 10s TTL、失效或配置变更即取消），命中后预测前开销降至 0ms。
  - **O(N) `trimMessages`**：移除 `assemble(plans[0])` 冗余首轮、提升固定开销计算并在配额已满时提前终止循环。
  - **运行时 P1–P2**：账本损坏备份按解析时间戳排序清理且重置备份统一 ISO 命名、`reserveBackups` 保存预留日防跨午夜结算漂移；`results-log` 逆序扫描按数值后缀排序（`-10 > -2 > -1 > base`）；热更新 `upgradeSessionState` 补齐失效纪元拦截，`MAX_TERMINALS` 淘汰保护 `accepted`；回退路由前清零 `resolvedModelInfo`，中断工具流改报 `partialUsage`；跨纤维重启的串行 `config.set` 保留 `lastCommittedRevision` 使并发旧写准确返回 `409 config-changed` 并支持 `signal` 取消。

## 验证证据

1. **全量自测（`npm run check`）**：
   - Wave 10A (`d2fe4ee`)：`541/541 PASS`，GitHub Actions CI `52072123324`（Windows + Ubuntu）绿灯。
   - Wave 10B (`66a6514`)：`544/544 PASS`，隔离 DSH `0.4.0-rc.1` Web Chromium E2E `20/20 PASS`（0 console/page errors），GitHub Actions CI `52073266925`（Windows + Ubuntu）绿灯。
   - Wave 10C（本轮）：`npm run check` `549/549 PASS` + 隔离 DSH `0.4.0-rc.1` Web `wave3-live-e2e`（20/20）与官方 `tools/web-session-sync-e2e.mjs --isolated-web`（退出码 0）。
2. **安全与默认契约**：`sendOnTab: false`、`reuseMainPrefix: false`、本地常用短语补全与分步续写均严格零自动发送；仓库无本机绝对路径、无令牌、无真实会话正文。

## 未验证项与交接状态

- **未验证项**：DSH 原生 Electron 桌面窗口实机目视检查与真实付费云端模型长时段压测；**待用户实机验收**。
- **回退参考**：`git revert <wave10c-sha> 66a6514 d2fe4ee` 可按波次无损回退。
