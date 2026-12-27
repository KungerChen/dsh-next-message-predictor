# 配置参考

适用于 0.9.1+。配置定义见 `src/shared/config.js`（`DEFAULT_CONFIG`、取值范围）和 `src/shared/presets.js`（模式）。

配置保存在 DSH profile 中本插件的 loader 条目（id `next-message-predictor`）下。通常在设置页修改；也可以在 profile 的 `cordis.patch.yml` 里写：

```yaml
- id: next-message-predictor
  config:
    enabled: true
    manualOnly: false
    sidebarEntry: true
    pinnedPhrases:
      - 继续
      - 跑一下测试
```

未写的字段取默认值。类型或范围不合法的字段不会被悄悄替换成别的值：该字段取默认值，问题列在设置页“高级选项 → 诊断信息 → 配置错误”里。未知字段同样会被报告。列表类的字段（目前只有 `pinnedPhrases`）整体校验：任何一条不合格，整个字段取默认值（空列表），不会只丢掉那一条。

## 全部选项

“设置页范围”是设置页允许输入的范围；手写配置时存储层接受的范围略宽，见 `NUMBER_FIELDS`。

### 基础

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `enabled` | 布尔 | `false` | 总开关。关闭时不显示建议、不调用模型。 |
| `manualOnly` | 布尔 | `false` | `true` 时回答结束后不自动预测。设置页以反义显示为“回答结束后自动预测”。 |
| `showPredictButton` | 布尔 | `true` | 输入框为空时在右侧显示“预测”按钮。 |
| `requireInputFocus` | 布尔 | `false` | `true` 时仅在输入框聚焦时显示；`false` 时前台空输入框聚焦或失焦都可显示。切换焦点复用仍有效的建议。 |
| `sendOnTab` | 布尔 | `false` | “Tab 一键发送”。缺字段时按关闭处理。启用需要确认误发风险。在聚焦输入框中执行 Tab 或对应按钮，且满足发送保护时，经 DSH 提交当前建议。发送未获授权、超时或未确认时不提交；建议仍可采纳时改为只填入草稿并提示未发送。高级选项的“恢复默认值”会关闭。 |
| `predictShortcut` | 字符串 | `Alt+Backslash` | 写法 `Ctrl+Alt+Shift+Meta+<KeyboardEvent.code>`。必须含 Ctrl、Alt 或 Meta；主键不能是 Tab、Escape、Enter、Backspace、Delete 或方向键；Ctrl 或 Meta（不带 Alt）加编辑键（A、C、V、X、Z、Y、F、S、P、R、W、T、N、Q、L）不可用。 |
| `sidebarEntry` | 布尔 | `false` | 把“消息预测”加入 DSH 的侧栏导航。DSH 管理入口是否固定，取消固定后可从“更多”打开。 |
| `language` | 字符串 | `auto` | 插件自身文字的语言。`auto` 跟随 DSH 的界面语言；也可以是 `zh`、`en`、`ja`、`ko`、`es`、`fr`、`de`、`ru`、`pt` 之一。不影响建议本身的语言。 |

### 建议来源

| 字段 | 类型 | 默认 | 设置页范围 | 说明 |
|---|---|---|---|---|
| `habitSuggestions` | 布尔 | `true` | | 同一会话里重复发过的短消息（常用短句）排在可用的模型建议之后，用“换一条”切换可达。常用短句作为本机候选时无需调用模型或占用额度。已发送的消息仍可能属于模型看到的最近对话。设置页的名称是“在模型建议之后附上常用短句”。 |
| `habitMinCount` | 整数 | `2` | 2–5 | 短消息至少出现几次才算常用短句。 |
| `pinnedPhrases` | 字符串数组 | `[]` | 最多 10 条 | 你自己维护的短语，排在常用短句之后，两类本机候选合计最多 5 条，先和已有候选去重。每条 1–40 字且不超过 160 字节（UTF-8），去掉首尾空白后为单行，不含控制字符、HTML 或协议标记，不以 `/` 或 `@` 开头。按“忽略空白、结尾标点和大小写”的规则互不重复。列表保存在 DSH 插件配置中，作为本机候选时原样显示。三种模式和“恢复默认值”都不改列表。 |
| `multiCandidates` | 布尔 | `true` | | 手动预测一次调用返回多条候选。自动预测始终一条。 |
| `candidateCount` | 整数 | `3` | 2–5 | 多条候选时一次返回几条。 |

### 模型

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `modelMode` | `fixed` \| `session` | `fixed` | `fixed` 使用下方指定的模型。`session` 跟随完成回合的模型。手动预测导入的 DeepSeek 回复时，使用 DSH 为该会话选择的下一轮模型，尚未选过模型则使用 DSH 默认模型。 |
| `provider` | 字符串 | `deepseek-official` | 模型服务商 ID。`fixed-test` 是离线测试路径（不调用模型）。 |
| `model` | 字符串 | `deepseek-flash` | 模型 ID。 |
| `reasoningEffort` | 字符串 | `off` | 推理强度档位。空字符串表示自动选择（优先 off / none / minimal / low，否则取模型的第一档）。只对指定模型严格校验；会话模型不支持该档位时退回自动选择。 |

在准备请求时如果无法解析指定模型，且 DSH 有可用的其他默认模型，后台会尝试用该默认模型完成本次预测。模型请求最多派发一次。

### 触发与次数

| 字段 | 类型 | 默认 | 设置页范围 | 说明 |
|---|---|---|---|---|
| `triggerDelayMs` | 整数 | `250` | 0–30,000 | 回答结束后等待多久再自动预测（毫秒）。 |
| `autoWindowMinutes` | 整数 | `30` | 5–240 | 回答结束超过该时长不再自动预测（含窗口重新获得焦点后的补发）。手动预测不受限。 |
| `manualLimit` | 整数 | `3` | 1–5 | 每次回答最多调用模型做几次手动预测。次数记在 `ledger.json`，保存设置或重启 DSH 后不重新计数（24 小时后清除）；调低后对已用过的回答立即生效。高于 3 时设置页提示费用风险。 |

### 发送内容

| 字段 | 类型 | 默认 | 设置页范围 | 说明 |
|---|---|---|---|---|
| `contextMessages` | 整数 | `12` | 2–40 | 发送的最近消息条数上限（硬限制：返回的消息条数不会超过它）。高于 20 时提示。 |
| `targetInputTokens` | 整数 | `2000` | 1,000–16,000 | 单次预测最终请求的估算 token 上限，包含固定的任务说明（约 700 token）、对话片段、手动说明与多候选提示词。最终估算超过它时不调用模型：自动预测弃权，手动预测回退为本机短语（没有短语则弃权）；不占预测次数、不写账本预留。高于 4,000 时提示。 |
| `maxContextCodePoints` | 整数 | `6000` | （不单独显示） | 对话片段的字符上限（硬限制）。设置页修改 token 上限时自动设为其 3 倍（最多 60,000）。 |
| `includeTurnFacts` | 布尔 | `true` | | 附带一行上一回合的统计（工具调用、文件修改、测试命令的次数），不含正文。 |
| `redactSecrets` | 布尔 | `true` | | 发送前遮蔽疑似私钥、密钥、令牌、密码、邮箱、手机号、身份证号和个人文件夹路径中的用户名，范围见 [PRIVACY.md](PRIVACY.md#发送前的遮蔽)。关闭需在设置页二次确认。 |
| `reuseMainPrefix` | 布尔 | `false` | | 自动预测尝试复用当前主会话前缀以命中服务端 KV 缓存。需同时关闭 `redactSecrets`、与主对话使用相同模型路由、且会话为纯文本未超输入预算；任一前提不满足时自动安全回退到普通摘要模式。开启需在设置页二次确认。 |

消息条数与码点是硬限制；`targetInputTokens` 是最终请求的估算上限，任何实际派发都满足不超过它（自动弃权或手动回退本机短语），诊断记录 `overBudget` 与 `context-over-budget`。存储校验范围与设置页、本文一致：旧配置里越界的值会作为 `configErrors` 报告并回退默认值，不会静默改成其它值。

### 输出与限额

| 字段 | 类型 | 默认 | 设置页范围 | 说明 |
|---|---|---|---|---|
| `maxSuggestionGraphemes` | 整数 | `60` | 20–400 | 建议最大长度（字）。超过则丢弃，不截断。 |
| `maxOutputTokens` | 整数 | `96` | 32–2,048 | 单次预测的输出 token 上限。多条候选时自动提高到至少 200。高于 512 时提示。 |
| `timeoutMs` | 整数 | `8000` | 2,000–60,000 | 单次预测等待模型的最长时间（毫秒）。 |
| `dailyRequestLimit` | 整数 | `200` | 1–5,000 | 每日预测请求上限。高于 500 时提示。 |
| `dailyTokenBudget` | 整数 | `500000` | 10,000–20,000,000 | 每日 token 上限。按三部分之和比较：服务商报告的用量（输入、输出、推理）、用量没有返回的调用的估算、进行中调用的预留。高于 1,000,000 时提示。 |
| `budgetTimeZone` | 字符串 | `''` | （不显示） | 计算“每日”的 IANA 时区。空字符串表示跟随系统时区。 |

账本损坏或无法读取时暂停新的模型调用（`ledger-paused`），不新增预留；手动预测仍可提供本机短语。首次安装没有账本文件正常。暂停状态由 `ledger-paused.json` 保留，不因保存设置、重启或跨日解除。

设置页提供“重新检查账本”：手动修复文件后校验并重新加载，保留其中的用量和去重记录；也可选择“重建账本”，再确认历史用量无法补回后从空账本恢复。重建先备份原文件，备份或写入失败则保持暂停。该操作会清空历史用量与回合去重，当日额度可能少计；它不是从 `.corrupt-*` 自动恢复历史。

以上恢复策略与统计日志的 5 MiB 轮换、10 MiB 活动文件封顶、10 分钟重试间隔是固定行为，没有新增配置开关。统计暂停不影响模型预测与预算账本，见 [统计与恢复](USER-GUIDE.md#近-7-天统计)。

### 其他

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `announceSuggestions` | 布尔 | `true` | 建议出现时向读屏软件播报一次。 |
| `fakeSuggestion` | 字符串 | `''` | 离线测试用的固定建议，仅在 `modelMode: fixed` 且 `provider: fixed-test` 时使用。 |
| `fakeSuggestionDelayMs` | 整数 | `0` | 离线测试时模拟的延迟（0–30,000 毫秒）。 |
| `requestBodyLimitBytes` | 整数 | `8192` | 插件路由接受的请求体上限（1,024–1,048,576 字节）。保存设置的请求（`config.set`）例外：至少允许 4,096 字节，即使这里设得更低，这样一整张固定短语列表（10 条、每条最多 160 字节，约 2.1 KB）总能保存；其他请求仍按这个上限。 |

## 模式取值

模式是一组选项的命名组合。三种模式设置的字段完全相同，所以互相切换是确定的，当前配置属于哪个模式也可以从配置反推（`matchPreset`）。

| 字段 | 均衡 `balanced` | 省流 `saver` | 高质量 `quality` |
|---|---|---|---|
| `manualOnly` | `false` | `true` | `false` |
| `modelMode` | `fixed` | `fixed` | `session` |
| `multiCandidates` | `true` | `true` | `true` |
| `candidateCount` | 3 | 3 | 3 |
| `manualLimit` | 3 | 2 | 3 |
| `contextMessages` | 12 | 6 | 20 |
| `targetInputTokens` | 2,000 | 1,200 | 4,000 |
| `maxContextCodePoints` | 6,000 | 3,600 | 12,000 |
| `maxOutputTokens` | 96 | 96 | 160 |
| `timeoutMs` | 8,000 | 8,000 | 15,000 |
| `dailyRequestLimit` | 200 | 60 | 200 |
| `dailyTokenBudget` | 500,000 | 150,000 | 1,000,000 |

“均衡”等于出厂默认值，因此全新安装时显示为“当前模式：均衡”。

切换模式时写入的补丁由 `presetPatch(id, config)` 生成，除上表外还有两条保证结果可用的规则：

1. 目标模式是指定模型（均衡、省流），而当前 `provider` 或 `model` 为空，或 `provider` 是 `fixed-test`：同时写入推荐路由 `deepseek-official / deepseek-flash` 和 `reasoningEffort: off`。已有路由时不动。
2. 目标模式是仅手动（省流），而 `showPredictButton` 为 `false`：同时写入 `showPredictButton: true`，保证有一个看得见的触发方式。

模式预设保留 `enabled`、`requireInputFocus`、`sendOnTab`、`predictShortcut`、`sidebarEntry`、`language`、`habitSuggestions`、`pinnedPhrases`、`redactSecrets`、`reuseMainPrefix`、`includeTurnFacts`、`announceSuggestions`、`fakeSuggestion`。预设只写其自身管理的字段。

## 配置版本

本地更新按生成的构建标识检测，由设置页按钮触发。它没有配置开关，且构建标识独立于以下配置指纹。

后台对生效配置计算一个 32 位指纹（`configRevision`）。每个预测请求带上发出时的指纹；配置在请求途中变化时，后台回答“设置刚刚发生变更”，页面重新读取配置，不显示过期结果。
