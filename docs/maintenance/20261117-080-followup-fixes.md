# 20261117-080-followup-fixes：0.8.0 候选按 F080-01～F080-05 续修

<a id="20261117-080-followup-fixes"></a>

- 记录 ID：`20261117-080-followup-fixes`
- 日期：2026-11-17（America/Los_Angeles）
- 依据：[0.8.0 候选复核补充](../../../audit/070/02-host-data-fix-plan.md#followup-080-review)（修订 `20261117-102714-host-data-followup-review`）、[Lead 独立复审](../../../audit/070/05-lead-fix-review.md)、[上一轮 Host 数据层施工记录](20261117-host-data-fixes.md#20261117-host-data-fixes)。
- 基线：`main@54e7b08962d1d59255edc814a11040b8705bb7e6` 上的未提交 0.8.0 工作树。任务开始时：`buildId=25238e65…`、`client sha256=2520ff85…`；工作树已有 52 个修改 + 2 个未跟踪记录。任务开始快照（清单、diff patch、未跟踪哈希）在 `audit/070/080-followup/baseline-*`。
- 状态：**已自测，待用户验收**。未提交、未发布、未重启日常 DSH、未点击日常“应用本地更新”；未调用真实模型、未改真实账本/会话。D01（最终请求超限行为）已由用户决定为 B2（硬上限 + 手动回退本机短语），F080-02 已实现并验证。

## 改动摘要

| 文件 | 内容 |
| --- | --- |
| `src/host/context-builder.js` | F080-01：WSL 注释示例改用 `<user>` 占位符（不修改脱敏正则） |
| `test/no-local-paths.test.mjs` | F080-01：git 不可用时的回退扫描按 `.gitignore` 排除（不再整段跳过 scratch），并新增“会入库的未跟踪文件仍被扫描”回归 |
| `src/host/budget-ledger.js` | F080-03：归一化前校验账本真实结构；区分 invalid-json / invalid-structure / data-dropped / unsupported-version，备份失败如实记录 |
| `test/p2-ledger.test.mjs` | F080-03：结构损坏、未知版本、数据丢弃、备份字节一致、重建后状态仍为损坏等回归 |
| `src/host/results-log.js` | F080-04：共享 store 上一份 unref 到期定时器，空闲时也按 2 小时保留期释放正文；重载不重置保留期 |
| `src/client/locales/*.js`（九语言） | F080-02/D01：新增 `reason.context-over-budget` 文案 |
| `test/d01-over-budget.test.mjs` | F080-02/D01：超限行为矩阵（自动弃权、手动回退本机短语、无短语弃权、未超限正常派发、按最终请求判定） |
| `src/host/diagnostics.js` | F080-02：新增 `finalOverBudget` 计数（无正文） |
| `src/host/predictor-service.js` | F080-02/D01：按实际发送的 system + input 计算最终输入估算并记录 `final-request`；超限时自动弃权、手动回退本机短语，在写账本预留之前返回 |
| `test/results-log.test.mjs` | F080-04：空闲释放、共享定时器、重载、未过期仍可匹配、容量淘汰、默认定时器 unref 回归 |
| `test/bundle-smoke.test.mjs` | F080-03：设置页显示账本损坏状态及其后果 |
| `docs/CONFIGURATION.md`、`CHANGELOG.md`、`docs/PRIVACY.md`、`docs/ARCHITECTURE.md` | 预算口径与保留期措辞与实现对齐（不再声称三项都是硬上限；区分“模块移除引用”与 V8 GC） |
| `docs/maintenance/20261117-host-data-fixes.md` | 追加历史更正（空闲清理缺口已补齐），保留原文 |
| 生成件 | 重建 `lib/client.js`、`lib/build-manifest.json`、`src/shared/build-id.js`（buildId `e6ec0bea…`） |

## F080-01 路径检查与验证记录更正

- 修前证据：`node test/no-local-paths.test.mjs` 在任务开始时真实命中 `src/host/context-builder.js:102` 的 WSL 主目录注释（两种写法各带一个真实用户名，不是环境失败）；同时回退扫描因 `git` 子进程不可用而把 `.gitignore` 忽略的 `scratch/*` 工作产物一并扫描。原始输出在 `audit/070/080-followup/`（任务开始时另行记录）。
- 修复：注释示例改为 `<user>`；回退扫描解析 `.gitignore`（目录前缀、`*` 通配、锚定路径；不扩大 `ALLOWED`、不排除 Host 源码、不删除断言），并新增测试断言“`docs/maintenance/*` 等拟入库未跟踪文件仍会被扫描、`scratch/` 工作产物被忽略”。
- 修后：`node test/no-local-paths.test.mjs` → 3/3 通过；`git ls-files` 复算 0 命中。
- 证据：`test/no-local-paths.test.mjs`；本记录验证节。

## F080-02 最终输入预算、诊断与超限行为（D01=B2，已完成）

- 修前证据：`audit/070/02-host-data-fix-plan.md` 记录 trim=989、手动单候选 1079 / 三候选 1162 > 1000，而诊断只反映裁剪阶段。Lead 复核确认生产代码已把最终 system+input 计入预留估算，但**没有把最终估算与目标比较、也没有对应诊断**。
- 修复：在 `predictor-service.js` 按实际将要发送的 `system` 与 `input` 计算 `finalInputTokens`，记录 `final-request` 诊断（trigger、候选数、estimatedInputTokens、targetInputTokens、overBudget）并计数 `finalOverBudget`；账本继续按该最终值预留。观测与派发检查都在读取上下文之后、写账本预留之前。
- 用户决定（D01）：**B2 硬上限 + 手动回退本机短语**。最终估算超过 `targetInputTokens` 时不调用模型、不写账本预留、不占预测次数：自动请求弃权；手动请求复用既有 `localFallback` 回退为本机短语（`fallback: true`），没有本机短语时同样弃权。诊断记录 `context-over-budget`，新增九语言 `reason.context-over-budget` 文案。
- 修后：
  - `node audit/repro/080-f080-02-final-input.mjs` 10/10：手动实际发送三候选 system + 手动说明，最终 7159 > 1000，诊断 `overBudget=true`、计数器 =1、账本预留 =7159；自动发送单候选 system、无手动说明。
  - 新增 `test/d01-over-budget.test.mjs` 5/5：自动超限弃权（无模型调用、无预留）；手动有本机短语回退（`fallback:true`、无模型调用、无预留）；手动无短语弃权；目标 16000 时正常调用并预留；判定基于最终请求而非裁剪估算（候选 3 时仍弃权）。
- 证据：`audit/070/080-followup/080-02-after.txt`、`test/d01-over-budget.test.mjs`、`test/bundle-smoke.test.mjs`（设置页异常行）。

## F080-03 账本结构损坏漏报

- 修前证据：`node audit/repro/080-f080-03-ledger-evidence.mjs` → `{"schemaVersion":2}`、`budgetDays:"damaged"`、`dispatches:null`、`turns:[]`、`schemaVersion:99` 全部返回 `state=ok, requests=0`，伪装成合法空账本（原始输出 `audit/070/080-followup/080-03-before.txt`）。
- 修复：`inspectLedgerStructure()` 校验已知版本、必需映射为对象、记录为对象；`normalizeState()` 统计被丢弃记录并在 >0 时标记 `data-dropped`；损坏时保留原文备份，备份失败记录原因。恢复策略仍是“重建并提示”（D03 未改）。
- 修后（`080-f080-03-ledger-evidence.mjs`，`080-03-after.txt`）：五类结构/版本损坏均为 `corrupt` + 精确 `ledgerError` + 备份；合法空账本、旧版 v1（无 turns）、缺失文件、正常含用量保持正确状态；备份与原文逐字节一致。回归测试 `test/p2-ledger.test.mjs` 11/11；设置页异常可见性由 `test/bundle-smoke.test.mjs` 新增用例覆盖（“账本文件损坏 / 当日数字可能偏少”）。
- 限制：未在隔离 DSH GUI 目视该文案（见未验证项）；D03（是否恢复备份/暂停）未改。

## F080-04 两小时保留承诺与惰性清理

- 修前证据：`node audit/repro/080-f080-04-evidence.mjs` → 记录一条建议后推进 2 小时且不调用任何方法，`pending` 仍为 1（正文仍被引用），无定时器状态（`080-04-before.txt`）。
- 修复：共享 results store 上增加一份到期定时器（`unref`，不阻止退出），按最早一条的保留期调度；到期清理并重新武装；保存设置重载共用同一定时器、不重置保留期；到期的正文由 `prunePending()` 释放，匹配后 ring 收缩的既有行为保留。
- 修后（`080-04-after.txt`）：2 小时后无任何操作，`pending=0`，`verdict=RELEASED`，定时器自清；`test/results-log.test.mjs` 19/19（新增：空闲释放、共享单定时器、重载、未过期仍可匹配且晚到采纳可归属、容量淘汰、默认定时器 `hasRef()===false`）。
- 文档：`PRIVACY.md` 与 `ARCHITECTURE.md` 说明空闲清理、unref，以及“只移除模块引用，不代表 V8 已 GC”。

## F080-05 回退指令与证据覆盖

- 核对结论：`audit/070/02-host-data-fixes.patch` 只覆盖首轮 Host 修复（29 文件），**不包含** `package.json`、`src/shared/version.js`、九语言 README、`tools/readme/strings/*`，且其 `lib/*` 与 `build-id` 是旧基线；因此不能用于回退 0.8.0 发布准备阶段。原 Lead 报告与发布准备记录里的 `git checkout -- .` 会越出单轮边界，已追加更正（保留原文）。
- 演练：`audit/repro/080-05-rollback-drill.ps1` 在系统临时目录重建“任务开始基线”（补丁文件 `baseline-tracked-lf.patch`；原基线补丁因 PowerShell 重定向变成 UTF-16/CRLF，已保留原文件并另存可用的 LF 版），模拟本轮修改、无关修改与未跟踪文件，再按文件清单逐文件恢复。
- 结果（`audit/070/080-followup/080-05-drill.txt`，7/7）：10 个本轮文件逐文件恢复且哈希等于基线；模拟无关修改与未跟踪文件保留；回退后源码与生成件三方一致、buildId 等于基线 `25238e65…`；差异范围仅模拟项；演练前后当前工作树 `lib/client.js` SHA 不变（未被触碰）。
- 限制：临时副本演练不等于日常安装已回退；未对真实安装执行回退。

## 验证记录

| 检查 | 结果 |
| --- | --- |
| 定向测试 | `no-local-paths` 3/3、`p2-ledger` 11/11、`results-log` 19/19、`bundle-smoke` 29/29、`p2-service` 33/33、`v050` 26/26、`host-service` 15/15、`integration-session-sync` 6/6 |
| 全量（逐文件直跑） | **415 通过 / 3 失败**（418 项，25 个测试文件）。3 项均为本沙箱环境限制：`i18n` 的 README 检查 `execFile` spawn EPERM、`local-build` 的 `spawnSync` EPERM 与沙箱 `realpathSync` 不解析 junction；与任务开始基线一致，非本轮改动 |
| 独立脚本 | F080-02 10/10、F080-03 证据脚本、F080-04 证据脚本、F080-05 演练 7/7 |
| 生成件 | 临时副本重建 `lib/client.js`：repo/rebuilt/manifest 三方 SHA-256 均为 `fadc01b3…`；`buildId=e6ec0bea…` 与 `src/shared/build-id.js`、bundle 内嵌值一致 |
| `npm run check` | `cmd /c npm.cmd run check` 执行到 build 与 README 一致性通过；测试段因本沙箱禁止 `node --test` 子进程（spawn EPERM）中断。等价逐文件验证见上。**完整 `npm run check` 需在非沙箱环境重跑** |
| 差异检查 | `git diff --check` 退出码 0 |

## 未验证 / 待办

- 隔离 DSH + mock 的 GUI 目视（账本异常行、统计“不完整”文案、新增的 `reason.context-over-budget` 文案）。设置页异常分支与九语言键由 bundle 冒烟与 i18n 测试覆盖，但未做真实窗口截图；本轮未提交、未重启日常 DSH，因此没有在真实窗口中触发该原因码。
- 真实桌面/Web 端到端、Linux 平台、真实宿主 `update.apply`、物理掉电下的 fsync/rename、九语言母语校对。
- D02（统计归属）、D03（损坏恢复策略）、D04（长期轮换策略）仍按交接保持未决策。

## 回退参考

- **不要**在仓库根执行 `git checkout -- .`、`git reset --hard` 或 `git clean`（会覆盖其他任务与不同阶段的改动）。
- 本轮净改动文件清单（逐文件恢复）：`src/host/context-builder.js`、`src/host/budget-ledger.js`、`src/host/results-log.js`、`src/host/diagnostics.js`、`src/host/predictor-service.js`、`test/no-local-paths.test.mjs`、`test/p2-ledger.test.mjs`、`test/results-log.test.mjs`、`test/bundle-smoke.test.mjs`、`test/d01-over-budget.test.mjs`、`src/client/locales/*.js`（九语言）、`docs/CONFIGURATION.md`、`CHANGELOG.md`、`docs/PRIVACY.md`、`docs/ARCHITECTURE.md`、`docs/RELEASE.md`、`docs/README.md`、`docs/maintenance/20261117-host-data-fixes.md`、`docs/maintenance/20261117-release-0.8.0-prep.md`、生成件三个。同文件若有其他任务改动，按片段合并，不整文件覆盖。
- 本轮开始快照：`audit/070/080-followup/baseline-status.txt`、`baseline-tracked.patch`（UTF-16 原样）、`baseline-tracked-lf.patch`（可用 LF 版）、`baseline-untracked.txt`、`baseline-meta.txt`。
- 逐文件回退演练与验证：`audit/repro/080-05-rollback-drill.ps1`、`audit/070/080-followup/080-05-drill.txt`。
