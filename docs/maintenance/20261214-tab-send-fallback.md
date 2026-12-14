# 20261214-tab-send-fallback：Tab 一键发送失败不再吞键

<a id="20261214-tab-send-fallback"></a>

- 记录 ID：`20261214-tab-send-fallback`
- 日期：2026-12-14（America/Los_Angeles）。
- 依据：用户要求「检查 DSH 预测插件的情况，修复其中的 bug」；[0.7.0 复审 F1/F2](../../../audit/070/03-client-controller.md) 指出发送授权被拒或超时后 Tab 已被吞掉且不填草稿、授权后插入失败完全静默，与 `overlay.js` 的 “Any failure falls through untouched” 自述及 [发送保护原则](20261115-focus-tab-send.md) 不符。0.8.0 候选未修改 `overlay.js`，两项问题仍在。
- 基线：`main@54e7b08962d1d59255edc814a11040b8705bb7e6` 上的未提交 0.8.0 候选；开始构建 `buildId=08bf27225eea77d5b2257f1f8c6a396f783130cfbc19dfebc0a95a1dd3f53fd9`、client SHA-256 `70f06851…`（与 11 月 18 日交接一致，重建复核通过）。原件与净差异保存在 `../../../audit/070/080-tab-send-fallback-20261214/`。
- 状态：**已自测，待用户验收**。未提交、未推送、未发布、未重启日常 DSH、未点击日常“应用本地更新”、未调用真实模型、未发送真实消息。

## 复现与修改

修前在未改动的 `overlay.js` 上运行独立探针：发送授权返回拒绝时 `insert=0`、反馈仍是 `session-state-changed`、建议停留在 offered；授权成功但 `insertText` 返回 false 时没有任何反馈（3 项核心断言失败）。用户按 Tab 后既没有发送也没有填入草稿，只看到 3.5 秒的“本次未发送”。

- `src/client/overlay.js`
  - 新增 `nmpFallbackToDraft()`：发送手势未提交时，若建议仍可采纳（焦点、草稿、输入法、菜单等复核通过）就只填入草稿（`send=false`，绝不调用 `submit`），并显示 `ghost.sendDraftOnly`“已填入草稿，未发送”；否则保留建议并显示 `ghost.sendNotSent`。
  - `nmpClaimAndAdopt()`：只有 `reason === ''`（Host 已授权）才提交一次；授权后插入失败提示 `send-interrupted`，不再静默。授权被拒、超时或宿主缺少发送能力时改为上述只填草稿的失败路径，不再把 Tab 白白吞掉。
  - 发送等待超时（`SEND_CLAIM_TIMEOUT_MS`）时同样走 `nmpFallbackToDraft()`，然后才取消等待。
  - 发送反馈提示不再在草稿变为非空时被立即清掉（仍按 3.5 秒自动收起和切换会话清除），使“已填入草稿，未发送”/“未能确认发送”能被读到。
- `test/display-focus.test.mjs`：更新拒绝与无能力分支的期望（只填草稿、不提交）；补充授权后插入失败必须反馈的断言；新增“被拒发送只填草稿且绝不提交”“建议已不可采纳时保留建议并提示”两项用例。
- 文档：`docs/ARCHITECTURE.md` 发送前复核与一键发送段落、`docs/USER-GUIDE.md`、`docs/CONFIGURATION.md`、`CHANGELOG.md` 0.8.0 条目同步已实现的失败行为；`docs/README.md` 与 `docs/RELEASE.md` 追加本轮记录和验证指针。九语言 README 未改动（原表述仍成立，未重新生成）。
- 三个生成件随源码重建：`lib/client.js`、`lib/build-manifest.json`、`src/shared/build-id.js`。

## 验证与证据

证据目录：[`../../../audit/070/080-tab-send-fallback-20261214/`](../../../audit/070/080-tab-send-fallback-20261214/)。

| 层次 | 实际结果 | 证据 |
| --- | --- | --- |
| 修前复现 | 独立探针在基线源码（`overlay.js` 为修改前版本）上 3 通过 / 4 失败：拒绝后不填草稿、反馈仍是拒绝原因、建议未转 accepted；授权后插入失败无反馈 | `regression-before.txt`、`probe-fallback.mjs`、`baseline/`、`baseline-src/` |
| 修后复现 | 同一探针在修改后源码上 7/7 通过；拒绝路径 submit=0、insert=1、反馈 `send-draft-only`；授权 + 插入失败反馈 `send-interrupted`；正常授权仍是 insert=1、submit=1 | `regression-after.txt` |
| 定向测试 | `node --test test/display-focus.test.mjs` 37/37 通过 | 本轮终端输出；完整检查包含该文件 |
| 正式检查 | `npm run check` 退出 0，**430/430 通过、0 失败/0 跳过**；build、九语言 README 一致性、`node --check` 均通过 | `check-after.txt`（修后完整检查输出） |
| 构建身份 | 修后 `buildId=763f31244f44182f3283795eea4a1c2a600ecbe084a17506587acc9d33e318d5`，`lib/client.js` SHA-256 `6a3fe6425c1d850fc1ee8dffdcafcfc7d1197ba0418c145c3483bbb984ebd916`；基线重建为 `08bf2722…`/`70f06851…`，与交接一致 | `build-after.json`、`baseline/build-manifest.json.old` |
| 差异检查 | `git diff --check` 退出 0；本轮净差异见 `round-changes.patch`，可对临时副本逆向检查 | 见下 |

本轮核对但未改动的事实：GitHub `KungerChen/dsh-next-message-predictor` 最新发布仍为 `v0.7.0`，无新 issue/PR，CI 最近运行成功；本地 `main` 仍为未提交的 0.8.0 候选；运行中的 DSH Desktop 为 `0.3.0-rc.2`（2026-12-13 升级），本插件在 Loader 中 `active`，`conversation.input.overlay`（`next-message-predictor-ghost`）、`conversation.input.left`（`next-message-predictor-session-pause`）、`settings.section`、`main`（key `next-message-predictor`）、`sidebar.panellist` 槽位均已注册且 `active`；所用 `data-composer-card` / `data-composer-input` / `data-composer-overlay` / `data-composer-placeholder` / `data-composer-composing` 标记和宿主接口在 0.3.0-rc.2 中仍存在。以上是运行时只读核对，不代表界面目视；本轮没有在真实窗口里点击验证。

## 未验证 / 待验收

- 真实界面按 Tab 触发授权拒绝/超时的可见反馈与草稿填入；`display-focus` 与探针只验证控制器/覆盖层函数与真实 bundle 的一致性，不等于桌面或 Web 目视验收。
- DSH `0.3.0-rc.2` 实际桌面交互、客户端热更新、双窗口同时 Tab、真实发送是否成功；本轮未重启日常 DSH，也未在真实会话发消息。
- 九语言母语校对、物理掉电、Linux 当前候选。

日常 `desktop` profile 通过 `link:` 指向本仓库；需完整退出并重启 DSH（或设置页“应用本地更新”）后才会加载本轮 `buildId=763f3124…`。请先确认不再需要旧构建复测，再重启；可先执行 `npm run check` 复核。

## 交接与回退

- 本轮原件在 `baseline/`：`overlay.js.old`、`display-focus.test.mjs.old`、`docs-ARCHITECTURE.md.old`、`docs-USER-GUIDE.md.old`、`docs-CONFIGURATION.md.old`、`CHANGELOG.md.old`、`docs-README.md.old`、`docs-RELEASE.md.old`、三个生成件旧值。修复前基线源码副本在 `baseline-src/`（重建得到旧 `buildId=08bf2722…`）。
- 本轮净差异：`round-changes.patch`。回退时对照基线只撤回本轮片段（尤其 `overlay.js`、`test/display-focus.test.mjs`、文档对应句子和三个生成件），不要执行 `git checkout -- .` 或删除 0.8.0 候选的其他改动；回退后重建并核对 `buildId` 回到 `08bf2722…`。
- 后续：本轮后仍待用户验收 0.8.0 候选；发布、提交、推送、更新日常安装均需另行授权。
