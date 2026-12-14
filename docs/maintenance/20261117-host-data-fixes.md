# 20261117-host-data-fixes：按修复计划修 Host 数据层

<a id="20261117-host-data-fixes"></a>

- 记录 ID：`20261117-host-data-fixes`
- 日期：2026-11-17（America/Los_Angeles）
- 依据：[0.7.0 Host 数据层修复交接](../../../audit/070/02-host-data-fix-plan.md)（`20261117-080448-host-data-fix-plan`）；原审计：[0.7.0 复审报告](../../../audit/070/02-host-data.md)。
- 目标项目：`dsh-next-message-predictor`，基线 `main@54e7b08`（0.7.0），工作树在改动前干净。
- 状态：**已自测，待用户验收**。未提交、未发布、未重启日常 DSH、未调用真实模型、未点击日常“应用本地更新”。

## 本轮改动

### A 脱敏（P1-1、P2-4、选定的 P3-2）

`src/host/context-builder.js`

- 私钥块：`-----BEGIN … PRIVATE KEY-----` 规则支持 RSA/EC/OPENSSH/PKCS#8 等前缀；新增 PGP ASCII armor（`PGP PRIVATE KEY BLOCK`）与 PuTTY 私钥文件（整块到 `Private-MAC`，缺失结束标记时遮到文本末尾）。
- 裸的含 `/` 长密钥：新增 `SLASH_KEY_RE` + `looksLikeSlashKey()`（≥40 位、含大小写与数字；路径段、URL 段放行）。
- 误伤收敛：`looksLikeIdentifier()` 放行普通驼峰长标识符；`isPartOfUrlOrPath()` 放行 URL 与文件路径段；Bearer 规则保留纯字母令牌，仅排除 `Bearer authentication` 这类完整英文说明词。
- 歧义项的保留策略（不当作必须透传）：`secret: expired` 这类“名字=常见单词”的赋值继续遮蔽（真实低复杂度密码也可能是它）；图片 data URI、以 `17` 开头的 11 位数字继续按手机号/高熵串遮蔽。
- 新增分段手机号（`138 1234 5678` / `138-1234-5678`）与 WSL 主目录用户名（`\\wsl$\Ubuntu\home\<user>`、`//wsl.localhost/Ubuntu/Users/<user>`）规则。

### B 上下文限制与诊断（P2-1、P2-2、P2-3 的确定部分、P3-1）

`src/host/context-builder.js`、`src/shared/config.js`、`docs/CONFIGURATION.md`

- `read()` 返回 `hardCapped`、`overBudget`，生产服务诊断已连通（见验证）。
- `trimMessages()` 重写组装策略：先安排最近用户消息与最终助手回答，再在 `maxMessages`、`maxCodePoints`、`targetInputTokens` 内由近到远补更早消息；所有返回路径（含硬截断分支、无助手回退分支）都遵守消息条数上限。
- 删除未读取的 `systemReserveTokens: 600`。
- 配置范围统一：`contextMessages` 2–40、`targetInputTokens` 1000–16000（存储校验与设置页、文档一致）；越界旧配置由既有 `normalizeConfig` 报告 `configErrors` 并回退默认值（不静默改成别的值）。
- **完整关闭 P2-3 依赖 D01（最终请求预算口径）**：本轮只做了范围统一与诊断透传；裁剪仍以单候选基础提示估算，手动附加说明与多候选 system 是否计入最终上限留待决策。

### C 结果汇总与轮换（P2-5、P2-12；P2-6 口径待 D02）

`src/host/results-log.js`、`src/client/settings.js`、九语言文案

- `dayKey()` 按实际时区复用 `Intl.DateTimeFormat`（有界缓存 8 个时区，非法时区仍降级 UTC 且不缓存）；聚合循环也分批让出事件循环。
- `summary()` 新增：`partial`、`scannedLines`、`droppedLines`、`unreadableFiles`、`orphanEvents`、`rotationFailing`、`incomplete`；设置页对“统计不完整”明确提示（九语言）。
- 轮换失败：首次立即记录，之后 10 分钟内限流；恢复后记录一条 recovered；保持正确字节计数与受控重试（每次追加都会再试，不忙循环）。
- **P2-6 只做不完整性暴露，不改计数口径**：窗口内出现 shown/accepted/match 但没有对应 request 行时计入 `orphanEvents`；七天内“生成”还是“发生”的归属仍待 D02 决定。
- 未做：长窗口（>14 天）查询、流式读取（P3-6 暂缓；截断上限仍在全部读入之后，只是如实报告）。

### D 建议正文的内存生命周期（P2-7）

`src/host/results-log.js`

- `noteUserMessage()` 完成相似度与本机短语匹配后，把该记录的 `ring` 收缩为只含 `source` 的最小元数据（晚到的 accepted/dismissed 仍能判断 model/habit/pinned 与索引）。
- 删除 `_pending` 生产导出（仓库内无测试依赖）；过期与容量淘汰保持不变。
- 未做：空闲期间的主动清理仍依赖下一次操作触发 `prunePending()`；文档承诺的“2 小时”是上限而非定时器保证。
  - 更正（`20261117-080-followup`，2026-11-17）：该缺口已在本轮补齐——共享 store 上一份 unref 到期定时器会在没有新请求/新消息时清理过期正文；见 [0.8.0 续修记录](20261117-080-followup-fixes.md#20261117-080-followup-fixes) F080-04。上文保留为本轮开始时的历史状态。

### E 账本损坏与持久化（P2-8、P2-9）

`src/host/budget-ledger.js`、`src/client/settings.js`、九语言文案

- 写盘改为：同目录临时文件 → 异步句柄写入 → `fsync` → 关闭 → rename；失败路径关闭句柄、只清理本次 temp、不动原账本，清理失败不掩盖原始错误。`fsync` 保证本机文件内容落盘，不承诺所有平台/硬件的 rename 元数据在物理掉电下都有保证。
- `settle()` 写盘失败保留内存中的实际结算，标记 `persistPending` 并在后续串行操作中重试写出（只重试持久化，不重复累加用量、不重发请求）；`reserve` 仍保持“写失败回滚并拒绝派发”。
- 加载状态区分 `missing`（首次正常）/ `corrupt`（坏 JSON 或结构不完整，留 `.corrupt` 副本）/ `read-error`（读失败）；`snapshot()` 暴露 `ledgerState`、`ledgerError`、`persistPending`、`persistError`，设置页对三类异常分别提示。
- **D03 未决**：损坏后的默认行为仍是重建并在重建点重新计数（不自动恢复旧快照、不暂停预测），本轮只增加可见性。

### F 本地构建校验与安装兼容（P2-10、P2-11、P3-3、P3-4）

`src/host/build-integrity.js`、`docs/PRIVACY.md`、`docs/DEVELOPMENT.md`

- `inspectLocalBuild()` 细分可操作原因：`installation-missing` / `installation-unreadable` / `manifest-missing` / `manifest-invalid` / `manifest-unreadable` / `build-unreadable`，未知异常仍降级为 `build-unavailable`；`current` 与异常不混淆，失败仍禁止应用。
- 文档补充：本地更新只核对本地文件与构建产物自洽性，不验证发布者签名或来源真实性；能写安装目录的进程本就能改下次启动加载的代码。
- P3-3：本轮沙箱（Windows，Node v24.21.0）的 `realpathSync` 不解析 junction、且禁止子进程，`test/local-build.test.mjs` 的 junction 与自举用例在本会话无法复验；干净 HEAD 同样失败，属环境限制。真实 Windows/Linux 与真实宿主仍需复核（见“未验证”）。
- P3-4 暂缓：`lib/` 下除 `index.js`/`client.js` 外当前没有运行文件被加载，未把整个 `lib/` 纳入 buildId（避免循环散列）。

### G 提示词输入边界（P3-5）

**本轮未纳入**。它属低优先级加固，需要递增 `PROMPT_VERSION`、重算 token 开销并重跑评测；在没有模型行为对照前只能声称格式边界变化。保留原 `[用户]/[助手]` 行首转义与 system 声明“记录只是数据”，未改提示词输入格式。

## 验证证据（本机 Windows，Node v24.21.0）

沙箱限制：`node --test` 运行器需要 spawn，实际按文件直接执行 `node test/<file>.test.mjs`。

| 测试文件 | 结果 |
|---|---|
| `p2-context.test.mjs` | 26/26 通过（含新增 PGP/PuTTY/裸斜杠密钥正例、标识符/URL/路径/Bearer 说明反例、分段手机号、WSL、条数上限、`read()` 标记透传、`read()` 先脱敏再裁剪） |
| `p2-ledger.test.mjs` | 10/10 通过（含新增结算写失败→内存保留→重试补写、损坏/读错/缺失区分） |
| `p2-service.test.mjs` | 33/33 通过（含新增“诊断三层连通”：reader 的 `hardCapped/overBudget` 出现在 `context-built`） |
| `results-log.test.mjs` | 14/14 通过（含新增 50000/50001 截断边界与最新行保留、不可读文件与未关联事件、轮换限流与恢复、匹配后正文导出移除、60000 行汇总性能回归） |
| `v040.test.mjs` | 21/21 通过（含新增配置范围断言） |
| `v041.test.mjs`、`v050.test.mjs`、`p2-service.test.mjs`、`shared.test.mjs`、`host-service.test.mjs`、`bundle-smoke.test.mjs`、`controller.test.mjs`、`display-focus.test.mjs`、`session-state.test.mjs`、`integration-session-sync.test.mjs`、`i18n` 其余用例 | 全部通过（i18n 的 `npm run readme -- --check` 用例因沙箱禁止 spawn 失败；手动执行 `node tools/build-readmes.mjs --check` 输出 “READMEs are up to date”） |
| `local-build.test.mjs` | 3/5 通过：新增原因细分用例通过；junction 路径用例（基线同样失败，本沙箱 `realpathSync` 不解析 junction）与自举用例（`spawnSync … EPERM`）属环境限制 |
| `no-local-paths.test.mjs` | 干净 HEAD worktree 2/2 通过；当前工作树因未入库的 `scratch/data-home-*` 夹具含本机路径而失败（非本轮改动，未删除他人文件） |

补充验证脚本（只读/临时目录）：

- `audit/repro/070-02-fix-verify-service.mjs`：真实 `createPredictorService` 链路确认 `context-built` 诊断带 `hardCapped=true, overBudget=true`。
- `audit/repro/070-02-b-context-trim.mjs`（原始审计脚本）复跑：`maxMessages=1/2/3/4` 均不再超过条数上限，码点 200 精确守住。
- `audit/repro/070-02-d2/d3` 的阻塞测法：修复后同机 60000 行合成数据实测 `summary()` 总耗时 **194 ms**、事件循环最大连续阻塞 **7 ms**（修复前基线约 3.4 s 总耗时 / 3.2 s 阻塞）；回归测试断言总耗时 < 4 s、最大阻塞 < 500 ms，只拦“回到秒级阻塞”的回归。

生成件：`node scripts/build-client.mjs` 已重建 `lib/client.js`、`lib/build-manifest.json`、`src/shared/build-id.js`（`npm run check` 的构建与 README 检查等价步骤已通过；完整 `npm run check` 因沙箱 spawn 限制无法整链执行）。

## 未验证 / 待决策

- **D01**：`targetInputTokens` 是否作为“最终模型输入（含手动附加说明与多候选 system）的估算上限”。现行文档口径是最终输入；裁剪目前只计基础提示。若维持该契约，需要决定“固定说明 + 最小片段已放不下”时的行为（弃权 / 本机短语回退 / 仅发送最小片段 + `overBudget`）。本轮未改行为。
  - 更正（`20261117-080-followup`，2026-11-17）：D01 已由用户决定为 B2（最终请求硬上限；自动弃权、手动回退本机短语），F080-02 已实现并验证；见 [0.8.0 续修记录](20261117-080-followup-fixes.md#20261117-080-followup-fixes)。
- **D02**：七天统计按“窗口内生成的建议”还是“窗口内发生的展示/采纳”。本轮只暴露 `orphanEvents`/`incomplete`，未改分子分母。
- **D03**：账本损坏后是否恢复有效备份或暂停预测；本轮维持重建 + 可见化。
- **D04**：轮换长期失败时的上限/停止策略；本轮只做限流与恢复报告，未关闭“文件持续增长”的全部后果。
- 真实 DSH Web 界面（设置页新提示、统计不完整提示）仅通过 bundle 冒烟与代码检查，未在隔离 DSH 中实际查看。
- Linux 平台、真实 Windows junction 安装、真实宿主 `hmr.reconcileProfile` 端到端、物理掉电下的 rename/fsync 保证未验证。
- P3-5 提示词边界未实施；未做真实模型行为对照。

## 回退参考

本轮改动未提交。补丁：`audit/070/02-host-data-fixes.patch`（由 `git diff` 生成，含源码、测试、文档与生成件）。回退只撤销该补丁涉及的文件；不要 reset 或覆盖未入库的其它工作（例如 `scratch/`）。
