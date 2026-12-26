# 发布与启用

## 版本

| 字段 | 值 |
|---|---|
| 包名 | `dsh-next-message-predictor` |
| 版本 | `0.9.0`，2026-12-26 已打标签并推送。[GitHub Release](https://github.com/KungerChen/dsh-next-message-predictor/releases/tag/v0.9.0) · [变更日志](../CHANGELOG.md)。上一版 `0.8.0` 已于 2026-12-14 发布。[GitHub Release](https://github.com/KungerChen/dsh-next-message-predictor/releases/tag/v0.8.0) |
| 目标 DSH | `>=0.2.2-rc.1 <0.4.0`（实测范围见 [兼容性](COMPATIBILITY.md)；已在 `0.2.2-rc.3`、`0.3.0-rc.2` 与 `0.3.0-rc.5` 上验证） |
| 提示词版本 | `nmp-v4-short`（结果缓存键的一部分） |
| 构建 | `scripts/build-client.mjs` 生成 `lib/client.js`、`lib/build-manifest.json` 和 `src/shared/build-id.js`。Host 入口为 `lib/index.js`。 |
| 0.9.0 分发文件 | `lib/index.js`、`lib/client.js`、`lib/build-manifest.json`、`scripts/build-client.mjs`、`src/`、`cordis.patch.yml`、`locale/*.json`、`icon.svg`、`README.md`、`README.<语言>.md`、`CHANGELOG.md`、`LICENSE`、`NOTICE`（`package.json` 的 `files`；不含 `test/`、`tools/`、`eval/`、`docs/`） |
| 分发方式 | GitHub 或本地目录安装（`package.json` 标记 `private`） |

## 发版步骤

1. 同时修改 `package.json` 的 `version` 和 `src/shared/version.js` 的 `PLUGIN_VERSION`。
2. 在 `CHANGELOG.md` 顶部写本次变更。
3. `npm run check`（构建 + 测试 + 语法检查）。构建会拒绝不一致的版本号。
4. 在隔离 profile 上跑端到端矩阵（[DEVELOPMENT.md](DEVELOPMENT.md#端到端验证隔离-profile)）。
5. 提交、打标签 `v<版本>`、推送。

<a id="release-validation-090"></a>

## 0.9.0 的验证

| 验证层次 | 结果 |
|---|---|
| 本地正式检查 | 完整 `npm run check` **460/460 通过、0 失败/0 跳过**；build、九语言 README 一致性、无本机路径校验与两项语法检查均通过。 |
| 真实模型隔离评测（DSH `0.3.0-rc.5`） | 全量本地会话零泄漏切分 Dev 37 / Val 27 / Holdout 39（`deepseek-official/deepseek-flash`, `effort: off`）。封存 Holdout（仅开封一次）：等价命中 `15.4%`（vs `0.8.0` `7.7%`，+7.69pp）、覆盖率 `92.3%`（+7.69pp）、越权违规 `0`（vs `0.8.0` 全 103 条共 9 次）、反事实红队 `10/10`、P95 延迟 `723ms`（100.1%）、总输入 Token `98.7%`。§05 主前缀受控 KV 缓存实验达 `89.33%` 命中率（默认关闭 opt-in）。 |
| 隔离 Web E2E（DSH `0.3.0-rc.5` + mock） | Host `status` 6/6、`p1-e2e` **13/13**、`p2-e2e` **9/9**、`web-session-sync-e2e` **10/10**、`phrases-e2e` **18/19**（`no-local` 实证 R37 自动单字段严格拒绝多候选数组）。 |
| 隔离原生 Desktop E2E（DSH `0.3.0-rc.5` + mock） | `desktop-electron-layout` **11/11**（正常/窄窗口/150% 缩放零重叠零裁剪）、`desktop-session-e2e` **9/9**、`desktop-focus-e2e` **4/4**；`desktop-display-e2e` 因新建 `userData` 首次欢迎弹窗超时未计为通过。 |
| 恢复与回退演练 | `test/v4-n22-rollback.test.mjs` **3/3**（账本损坏暂停/确认重建、0.8.0 配置/账本/去重/无正文日志兼容与 `build-manifest` 校验）。 |
| 未验证 / 待验收 | 物理键鼠、系统中文输入法、原生多窗口、OS DPI 切换与日常长周期使用待用户实机验收；Codex 同台对比属外部不可观测（未验证）；Holdout 样本量 `n = 39` 的统计置信边界已如实记录于 [V4.0 五阶段施工记录](maintenance/20261226-v4-five-stage.md#20261226-v4-five-stage)。 |

<a id="release-validation-080"></a>

## 0.8.0 的验证

| 验证层次 | 结果 |
|---|---|
| 独立复审（Lead，历史阶段） | 不复用修改者测试，单独写 48 项行为断言：脱敏命中/不误杀 21/21、旧配置回退默认、消息条数硬上限、`hardCapped/overBudget` 透传、统计 60000 行 205 ms 与不完整标记、账本写盘失败重试不重复计费、损坏备份。全部通过。见 [Lead 复审](../../audit/070/05-lead-fix-review.md)（仓库同级本地审计材料，不随分发）。 |
| F080 续修（交接复核项） | F080-01 路径检查与 `.gitignore` 回退扫描（3/3）、F080-02 最终请求硬上限（用户决定 D01=B2：自动弃权、手动回退本机短语；实际发送 system/input 与诊断 10/10、行为矩阵 5/5）、F080-03 账本结构损坏（结构/版本/丢弃/备份一致，11/11 + 设置页可见）、F080-04 空闲保留期（2 小时无操作后释放，19/19）、F080-05 回退演练（临时副本逐文件恢复 7/7）。见 [续修记录](maintenance/20261117-080-followup-fixes.md#20261117-080-followup-fixes)。 |
| 本地正式检查 | D02=A、D03=B、D04=B 经用户批准并实施后，最终完整 `npm run check` **428/428 通过、0 失败/跳过，退出 0**；build、README 一致性与两项语法检查通过。此前 418/419 项结果按阶段保留。见 [策略实施与验证](maintenance/20261117-080-policies.md#20261117-080-policies)。 |
| 真实隔离 Host | DSH `0.2.2-rc.3`、独立目录及插件副本，本轮 **18/18**：最终 build 装载、暂停与持久标记、窗外建议排除、缺口状态、未确认重建拒绝、失败保持暂停、确认重建恢复及原件备份；模型/发送调用均为 0。前轮 Host/HMR 14/14 为历史证据；本轮没有验证 GUI 或客户端 HMR。 |
| 界面自动化 | 构建产物夹具覆盖恢复确认/取消/失败/成功，以及零请求的暂停和缺口提示；不能代替真实 DSH 目视验证。 |
| 11 月 18 日设置页优化 | 恢复反馈位于统计卡内，最终按钮明确为“确认重建”。当日完整检查 428/428；隔离 Host 的 Paused 与 RebuildFails 场景加载同一构建，client SHA-256 `70f06851…`、buildId `08bf2722…`。上列 Host 18/18 和前轮五场景预检对应 `5fa597eb…`。[本轮证据与回退](maintenance/20261118-080-ledger-feedback.md#20261118-085604-ledger-feedback) |
| 12 月 14 日 Tab 发送失败路径 | 修前探针 3 通过 / 4 失败（授权被拒或超时不填草稿、授权后插入失败静默）。修复后探针 7/7，完整 `npm run check` **430/430 通过、退出 0**；buildId `763f3124…`、client SHA-256 `6a3fe642…`。真实界面 Tab 交互与用户验收未完成。[本轮证据与回退](maintenance/20261214-tab-send-fallback.md#20261214-tab-send-fallback) |
| 12 月 14 日独立复审核对 | 修前探针 7 项失败 + 构建原因 2 项失败：随机密钥漏遮 11.88%、删除活动日志后 D04 永久暂停、预留回滚误报待写、构建失败原因被客户端丢弃。修复后探针全过（漏遮 0.24%），完整 `npm run check` **434/434 通过、退出 0**；buildId `7fc5365e…`、client SHA-256 `b1a50dec…`。真实界面与用户验收未完成。[本轮证据与回退](maintenance/20261214-review-followups.md#20261214-review-followups) |
| 发布前最终检查 | 兼容性调整与文档更新后完整 `npm run check` **435/435 通过、0 失败/0 跳过，退出 0**；build、九语言 README 一致性与语法检查通过。最终 buildId `509f65e9…`、client SHA-256 `6be2f202…`。 | `audit/070/080-dsh-030-compat-20261214/check-final.txt` |
| DSH 0.3.0-rc.2 兼容性 | 2026-12-14：`latest`/`next` 与已安装 Desktop 均为 `0.3.0-rc.2`。隔离 Web（无 BOM 的 profile 补丁、独立数据目录、mock LLM）：Host 核对 **15/15**，`tools/p1-e2e.mjs` **13/13**，`tools/p2-e2e.mjs` **9/9**；浏览器装载断言中插件模块、全局对象、RPC 与 `[data-nmp-anchor]` 通过，旧 P0 hello 标记不适用，无页面错误。真实桌面只读：Loader `active`、五个槽位 `active`。`engines.dsh` 放宽为 `<0.4.0`，`agents` 能力改为按需解析。无真实模型调用、无发送。见 [兼容性记录](maintenance/20261214-dsh-030-compat.md#20261214-dsh-030-compat)。 |
| GitHub CI | [发布提交](https://github.com/KungerChen/dsh-next-message-predictor/commit/9968498291b49112ccc8471aefed9a590e9b5812) 的 Windows、Linux 各 **435 项通过**，零失败、零跳过，生成文件一致。[CI 记录](https://github.com/KungerChen/dsh-next-message-predictor/actions/runs/49357559133) |
| 未验证 / 待验收 | 早期 Browser 重试仍被管理员策略检查拒绝，隔离 G01～G08 人工步骤尚无人工通过回执；真实 DSH Desktop 0.3.0-rc.2 窗口中的鼠标/键盘交互、Linux 当前候选、物理掉电、母语校对、真实模型服务商未验证。D01=B2、D02=A、D03=B、D04=B 已落定并随 0.8.0 发布。 |

发布状态：0.8.0 已按用户 2026-12-14 的授权提交、打标签 `v0.8.0`、推送并发布。发布后回填的 GitHub CI 结果与发布链接见下方“0.8.0 的发布记录”。回退按各轮基线与净差异处理，本轮见 [策略回退与交接](maintenance/20261117-080-policies.md#rollback)。旧代码不识别新增暂停/缺口文件，回退代码不能视为继续保持新保护；首轮 Host 修复补丁不覆盖整个 0.8.0 工作树，不能用于全阶段回退。

### 0.8.0 的发布记录

- 发布：2026-12-14，`v0.8.0` — [GitHub Release](https://github.com/KungerChen/dsh-next-message-predictor/releases/tag/v0.8.0)。
- 发布提交：`9968498291b49112ccc8471aefed9a590e9b5812`；附注标签 `v0.8.0`（对象 `86202db3e0128933dc2cddecc0496b3ee6a37c69`）。
- CI：[Windows / Linux 均通过（435 项）](https://github.com/KungerChen/dsh-next-message-predictor/actions/runs/49357559133)。
- 发布说明：GitHub Release 正文；变更见 [CHANGELOG.md](../CHANGELOG.md)；本地证据见 [兼容性记录](maintenance/20261214-dsh-030-compat.md#20261214-dsh-030-compat)。

<a id="release-validation-070"></a>

## 0.7.0 的验证

| 验证层次 | 结果 |
|---|---|
| 本地正式检查 | `npm run check` 389 项通过，含本地构建校验、更新状态和混用构建的防护。 |
| GitHub CI | [发布提交](https://github.com/KungerChen/dsh-next-message-predictor/commit/dbe3a0ad6961dde82dd9e32429b45c3fff7dc353) 的 Windows、Linux 各 389 项通过，零失败、零跳过，生成文件一致。[CI 记录](https://github.com/KungerChen/dsh-next-message-predictor/actions/runs/43896654147) |
| 隔离 DSH Web | `0.2.2-rc.3` 高层流程中，显示与一键发送 57 项通过；后续使用实际产品副本复测本地更新 20 项通过，覆盖同版本换载、草稿保留和目标变化拒绝。 |
| 用户桌面验收 | 2026-11-15 确认焦点显示和 Tab 一键发送；2026-11-16 确认本地更新功能。 |

详细证据和未覆盖场景见 [焦点与一键发送](maintenance/20261115-focus-tab-send.md#20261115-focus-tab-send) 及 [应用本地更新](maintenance/20261115-local-update-implementation.md#20261115-local-update-implementation)。

## 0.6.0 的验证

2026-11-14，在 Windows 的 DSH Desktop `0.2.2-rc.3` 和独立 Web Host 上验证，模型请求使用本机 mock。完整证据与验证边界见 [显示、会话与撤销验证](VALIDATION-DISPLAY-SESSION.md)。

| 检查 | 结果 |
|---|---|
| `npm run check` | 344 项通过，含原生编辑器适配、待提交编辑及不兼容版本的回归 |
| 原生采纳、撤销与重做 | 严格焦点流程连续三轮，每轮 23 项通过；已有用户编辑历史的独立检查 10 项通过 |
| 原生窗口与页面缩放 | 中英文正常窗口、窄窗口及窄窗口 150% 页面缩放的实际截图通过；当前显示器缩放比例为 225%，未改变 Windows 的 DPI 设置 |
| 用户手动验收 | 用户确认真实 Windows 中文输入法、Tab 采纳、Ctrl+Z 撤销及 Ctrl+Shift+Z 重做符合预期；此为用户回执，不等同于自动采集的最终草稿或消息计数 |
| Web 会话同步 | 同一认证上下文的两个独立页面连接同一隔离 Web Host，10 项通过；浏览器无界面运行，不代替原生多窗口测试 |
| 分发范围 | `npm pack --dry-run` 检查 61 个发布文件，包含撤销适配源文件，不含测试数据、日志或隔离环境 |

撤销适配仅应用于已核验的 Lexical `0.49.0+prod.esm`；未知版本仍使用宿主原生插入。没有修改 DSH 安装文件，也没有增加运行依赖。

## 0.5.1 的验证

2026-11-14，在 Windows 的 DSH `0.2.2-rc.3` 安装包中启用隔离 Web profile，模型请求指向本地模拟服务。

| 检查 | 结果 |
|---|---|
| `npm run check` | 299 项通过，含导入回合的 Host 路由回归 |
| 输入框交互、设置开关、模型链路 | 13、9、9 项通过。采纳建议只填草稿，发送请求为 0 |
| 语言跟随和固定短语 | 16、19 项通过 |
| 导入会话 | 打开历史时没有预测请求。手动预测分别验证默认模型、用户新选的会话模型和指定模型。续聊后自动预测使用完成该回合的模型 |
| 侧栏 | 验证添加提示、取消固定后从“更多”打开、移除再添加后仍从“更多”打开，以及通过 DSH 重新固定 |
| 卸载并重启 | 插件界面、客户端入口与 Host 路由均已卸载 |

## 0.5.0 的验证

- `npm run check`：294 项测试全部通过，README 与生成结果一致；CI 在 Linux 和 Windows 上运行同一命令。
- 隔离 profile（`predictor-scratch`，DSH 0.2.2-rc.1，mock 模型）：`p1-e2e.mjs` 13 步、`p2-e2e.mjs` 9 步、`i18n-e2e.mjs` 15 步、`phrases-e2e.mjs` 19 步全部通过。
- `phrases-e2e.mjs` 在真实界面上确认：固定短语的添加、排序、删除和一次保存；候选按“模型建议、常用短句、固定短语”的顺序排列并带标记，在其中切换不调用模型；手动预测而模型没有可用结果时给出本机短语；每日上限用尽时给出本机短语且不调用模型；保存设置后，屏幕上那条建议的去向和下一条消息的匹配仍然写入统计。

未做的验证：AltGr 的处理只用模拟的按键事件验证过。0.5.0 没有重跑真实模型评测（发给模型的内容和提示词版本都没有变化；0.4.1 的对比见 [`eval/compare-0.3.0-0.4.0.md`](../eval/compare-0.3.0-0.4.0.md)）。0.4.1 的账本改动仍然只用 mock 模型验证过。Desktop 原生窗口未单独验收，端到端验证都在 Web GUI 上进行。九种语言的界面文案和各语言 README 中，中文和英文之外的七种没有经过母语者校对。

## 安装到 profile 与更新

普通用户从 GitHub 安装，一条命令即可（无依赖、无构建步骤）：

```powershell
dsh plugin --profile desktop add github:KungerChen/dsh-next-message-predictor
```

开发时从本地目录安装：

`<DSH 安装目录>` 是 DeepSeek Harness 的安装位置，`<插件目录>` 是本仓库在你机器上的位置。

```powershell
$dsh = '<DSH 安装目录>\resources\runtime\cli\bin\dsh.cmd'
& $dsh plugin --profile desktop add '<插件目录>'
```

本地目录以 `link:` 方式进入 profile：profile 直接引用这个目录，不复制文件。因此：

- **首次升级。** 更新本地文件并运行 `npm run build`。如果当前运行的构建没有本地更新功能，请完整退出并重新打开 DSH 一次，加载支持此功能的构建。
- **后续本地构建。** 更新同一目录并运行 `npm run build`，再到“设置 → 消息预测”点“应用本地更新”。该操作可能一起重载当前 profile 中其他已变更插件。宿主不支持热加载、应用失败或需要恢复时，按 [使用指南](USER-GUIDE.md#应用本地更新) 修复本地文件或手动重启。

同一个 profile 只启用一个输入框预测插件。本插件检测到另一个幽灵文字插件时会自动暂停并在设置页说明，但两个插件仍会各自调用模型，应停用其中一个。

启用后在 **设置 → 消息预测** 打开“启用预测”，选择模式，确认“预测模型”。使用真实模型会按次产生 token 费用，“近 7 天统计”和“今日额度使用”可以查看用量。

## 回退

卸载：

```powershell
& $dsh plugin --profile desktop remove dsh-next-message-predictor
# 重启 DSH
```

卸载移除路由、监听器、界面入口和运行时状态，不修改会话历史。profile 中已写入的配置和 `<DSH_HOME>/next-message-predictor/` 下的文件需要手动删除，见 [PRIVACY.md](PRIVACY.md#数据删除)。

只想退回某个版本：把本目录检出到对应的标签（`git checkout v<版本>`），`npm run build`，重启 DSH。仓库的版本历史从 `v0.3.0` 开始，更早的版本没有提交记录。从更新的版本退回 0.3.0 之前的代码时：0.3.0 新增的配置字段 `sidebarEntry` 在旧版本中会被报告为未知字段（列在诊断的“配置错误”里），不影响预测；介意的话先在 0.3.0 里点“从左侧栏移除”再回退。从 0.4.0 退回 0.3.0 时同理：选过界面语言的话，`language` 字段在 0.3.0 中会被报告为未知字段，不影响预测；先把“界面语言”改回“跟随 DSH”并不会删除这个字段，介意的话在 profile 的配置里手动删掉它。从 0.4.1 退回 0.4.0 时：账本文件里新增的估算 token 和每回合调用次数会被旧版本忽略，当天的估算部分不再计入每日上限，手动预测次数恢复为重启后重新计数。从 0.5.0 退回 0.4.1 时：配置里的 `pinnedPhrases` 会被旧版本报告为未知字段并忽略，不影响预测；“常用短句”恢复为代替模型直接给出。

## 日常使用时值得留意的事

日常使用中可以留意：

- 建议是否干扰输入（误吞 Tab / Esc、抢焦点）。
- 建议是否像你会说的话；信息不足或任务已结束时是否保持安静。
- 是否出现越权的建议（提交、发布、删除、付费、替你编造事实）。
- 回答结束到建议出现的等待时间。
- 每日请求数与 token，是否触到上限。

出现严重误触或越权建议时，先关闭“启用预测”，并保留“高级选项 → 诊断信息”里的内容以便排查。

## 后续可做

1. 更多真实会话回放。
2. 原生配置 schema 与热更新（保存设置不再重启插件）。
3. 跨进程的预测状态协调与账本锁；同一 Host 的会话状态已支持同步。
4. 扩大原生桌面验收范围，覆盖更多 Windows 输入法、DSH 版本、显示器 DPI 组合及原生多窗口。
