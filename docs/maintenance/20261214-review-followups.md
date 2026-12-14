# 20261214-review-followups：独立复审后的四项修复

<a id="20261214-review-followups"></a>

- 记录 ID：`20261214-review-followups`
- 日期：2026-12-14（America/Los_Angeles）。
- 依据：用户要求检查并修复插件 bug；Lead 在 [Tab 发送失败修复](20261214-tab-send-fallback.md#20261214-tab-send-fallback) 之后安排了一次独立只读复审。复审对当前 0.8.0 候选（构建 `763f3124…`）逐项复现出 4 条问题：1 条隐私级 P1、3 条 P2。本轮按这 4 条修复，未改动复审未列入的问题。
- 基线：`main@54e7b08962d1d59255edc814a11040b8705bb7e6` 上的未提交 0.8.0 候选，开始构建 `763f31244f44182f3283795eea4a1c2a600ecbe084a17506587acc9d33e318d5`、client SHA-256 `6a3fe642…`（即上一轮 Tab 修复后的状态）。原件与净差异在 `../../../audit/070/080-review-followups-20261214/`。
- 状态：**已自测，待用户验收**。未提交、未推送、未发布、未重启日常 DSH、未点击日常“应用本地更新”、未调用真实模型、未发送真实消息。

## 复现与修改

| # | 问题（复现证据见下） | 修改 | 回归测试 |
| --- | --- | --- | --- |
| 1 | **P1 隐私回归**：0.8.0 为修“驼峰标识符被误遮”加入的 `looksLikeIdentifier` 过宽。40/48 位随机字母数字密钥（正是 `BASE64_LIKE_RE` 要兜的裸密钥）约 11.9% 被当标识符放行，原样进入预测上下文；0.7.0 会遮蔽这些串 | `src/host/context-builder.js` 的 `looksLikeIdentifier` 改为按驼峰拆词：至少 3 个字母词（1 个 ≥5 位、3 个 ≥3 位）；数字至多两段（词中合计 ≤8 位，末尾 ≤12 位）；小写字母占比 ≥60%（随机 base64 串约 42%）。普通驼峰标识符仍不误遮 | `test/p2-context.test.mjs`：新增 3 个标识符样例、固定漏网样例 `gigei…Y20siq` 与 2000 个确定性随机串漏遮率 <1% 断言；原 PGP/PuTTY/AWS 样例与标识符样例继续通过 |
| 2 | **P2 D04**：轮换失败暂停记录后，按 [PRIVACY 的清除做法](../PRIVACY.md#数据删除) 删除活动文件 `events.jsonl` 而不重启 DSH，10 分钟重试仍对已不存在的文件 `rename`，每轮 ENOENT，统计永久停在暂停直到重启 | `src/host/results-log.js` 的 `rotateIfNeeded` 在重命名前 `stat` 活动文件；`ENOENT` 时把 `store.bytes` 置 0，按空文件走恢复分支（清轮换失败、把暂停段记入缺口、保存状态），随后正常追加 | `test/results-log.test.mjs`：轮换失败暂停 → 删除活动文件 → 10 分钟后写入恢复、`rotationFailing=false`、`recordingGaps=true`、新文件落盘 |
| 3 | **P2 本地构建原因丢失**：Host 已细分“安装目录缺失/不可读/移动、清单缺失/无效/可读、构建不完整/不可读”等原因，但客户端 `nmpLocalBuildStatus` 丢弃 `reason`，设置页对 unknown 只显示通用提示，用户无法按原因处理 | `src/client/controller.js` 保留 `reason`（截断 64 字符）；`src/client/settings.js` 在“无法核实本地更新状态”后用括号附 `nmpCodeLabel(t, 'reason', …)`；九语言各新增 12 个 `reason.*` 文案 | `test/local-build-client.test.mjs` 新增 reason 透传断言；`test/bundle-smoke.test.mjs` 新增“括号内显示本地化原因且不显示原始码”用例；`test/i18n.test.mjs` 14/14 |
| 4 | **P2 状态误报**：预算预留写盘失败时 `reserve` 回滚了内存状态，却仍设 `persistPending=true`，设置页误报“最新结算尚未写盘”直到下一次成功写盘 | `src/host/budget-ledger.js` 的 `reserve` 在 `flushPendingPersist()` 后记录 `pendingBeforeReserve`；写盘失败回滚时恢复该值而不是无条件设为 true（此前确有未落盘结算时仍保留） | `test/p2-ledger.test.mjs`：先成功预留，再把 `ledger.json` 换成目录使第二次预留失败 → `requests=1`、`reservedTokens=150`、`persistPending=false`、未留下派发/回合记录 |

文档同步：`docs/PRIVACY.md`（标识符与随机串判定）、`docs/ARCHITECTURE.md`（D04 活动文件被删恢复、本地构建原因显示）、`docs/USER-GUIDE.md`（统计恢复与“无法核实”原因）、`CHANGELOG.md` 0.8.0 条目；`docs/README.md` 与 `docs/RELEASE.md` 追加本轮索引与验证指针。三个生成件随源码重建。

## 验证与证据

证据目录：[`../../../audit/070/080-review-followups-20261214/`](../../../audit/070/080-review-followups-20261214/)。

| 层次 | 实际结果 | 证据 |
| --- | --- | --- |
| 修前复现 | 基线源码上 `probe-review-fixes` **7 项失败**：随机密钥漏遮 594/5000（11.88%）、固定漏网样例未遮蔽、删除活动文件后仍暂停/仍失败/无新文件、预留回滚后 `persistPending=true`；`probe-build-reason` **2 项失败**：客户端丢弃 `reason`、设置页无具体原因 | `probe-before.txt`、`probe-build-before.txt`、`baseline/`、`baseline-src/` |
| 修后复现 | 同一组探针全部通过：随机密钥漏遮 12/5000（0.24%）、固定样例遮蔽、驼峰标识符不变；D04 删除后 10 分钟恢复写入且报缺口；预留回滚无待写误报；客户端保留 `reason`、设置页显示“缺少本地构建清单 lib/build-manifest.json”且不露原始码 | `probe-after.txt`、`probe-build-after.txt` |
| 定向测试 | 修后 `node --test test/p2-context.test.mjs test/results-log.test.mjs test/p2-ledger.test.mjs` 59/59；`test/i18n.test.mjs` 14/14 | 完整检查日志包含这些文件 |
| 正式检查 | `npm run check` 退出 0，**434/434 通过、0 失败/0 跳过**；build、九语言 README 一致性、`node --check` 均通过 | `check-after.txt` |
| 构建身份 | 修后 `buildId=7fc5365edd9d4356d12d267fe7ba19ac654c2d29f0b3aaf35fa130ab90f88ab5`，`lib/client.js` SHA-256 `b1a50decd8456a02a95458d328af62749a360018ec7d9230899baeb68b5dbcdf`；基线为 `763f3124…` / `6a3fe642…` | `build-after.json`、`baseline/lib/*` |
| 差异检查 | `git diff --check` 退出 0；本轮净差异 `round-changes.patch`，对当前工作树 `git apply --reverse --check` 通过 | `patch-check.txt` |

修前复现的独立脚本原件保存在 `reviewer-scripts/`（`redact-ident-false-negative.mjs`、`d04-deleted-file-stuck.mjs`、`build-reason-dropped.mjs`），参数化后的复现探针为 `probe-review-fixes.mjs`、`probe-build-reason.mjs`。

## 未验证 / 待验收

- 真实 DSH 界面：设置页原因文案的实际渲染、窄窗口、其他八种语言的实际显示；本轮只做了 bundle-smoke 夹具渲染与控制器/模块级验证。
- 真实 DSH `0.3.0-rc.2` 桌面交互、客户端热更新、真实用户数据、Linux、物理掉电下的 fsync/rename、九语言母语校对。
- 复审列出但本轮未改动的低现实可达项：畸形 `summary` 元素导致设置页渲染中断（仅异常 Host 响应）、保存失败后不刷新 `configErrors`、`sendClaims`/`pauses` 容量上限、`lastRoute` 单槽。它们是已知限制，不是本轮承诺修复项。
- 日常 `desktop` profile 通过 `link:` 指向本仓库；需完整退出并重启 DSH（或设置页“应用本地更新”）后才加载 `7fc5365e…`。

## 交接与回退

- 本轮原件在 `baseline/`（`src/host/context-builder.js`、`results-log.js`、`budget-ledger.js`、`src/client/controller.js`、`settings.js`、`src/client/locales/*.js`、受影响测试、文档与三个生成件）；修复前基线源码副本在 `baseline-src/`。
- 本轮净差异：`round-changes.patch`（含新增维护记录与九语言文案）。回退时只撤回本轮片段与文件，不要 `git checkout -- .` 或删除上一轮 Tab 修复及 0.8.0 候选其他改动；回退后重建并核对 `buildId` 回到 `763f3124…`。
- 后续仍需用户验收 0.8.0 候选；提交、推送、发布与更新日常安装另行授权。
