# 开发与验证

适用版本 0.8.0。

## 环境

- Node.js 22 或更高（使用了 `Promise.withResolvers`、`AbortSignal.any`）。开发时使用 24。
- 无第三方依赖，不需要 `npm install`。
- 端到端脚本另外需要本机的 DeepSeek Harness、Chrome 或 Edge，以及一份 `playwright-core`，见下面的“本机环境”。

## 本机环境

仓库里不写任何机器相关的路径。`tools/` 和 `eval/` 下的脚本在运行时由 `tools/lib/local-env.mjs` 查找这三样东西，每一样依次看：环境变量 → `tools/local.config.json` → 系统上的常见位置。

| 需要什么 | 环境变量 | `local.config.json` 字段 | 都没有时 |
|---|---|---|---|
| `playwright-core` 包目录 | `NMP_PLAYWRIGHT_PATH` | `playwrightPath` | 按 Node 的常规方式查找（在本仓库运行过 `npm install --no-save playwright-core` 即可） |
| Chrome 或 Edge 可执行文件 | `NMP_BROWSER_PATH` | `browserPath` | 在系统的标准安装位置查找 |
| DeepSeek Harness 安装目录 | `DSH_INSTALL_DIR` | `harnessRoot` | 报错并说明如何设置（也可以给 `launch-scratch-web.ps1` 传 `-HarnessRoot`） |

`tools/local.config.json` 不入库（已在 `.gitignore` 中）。复制 `tools/local.config.example.json` 为该文件名，填上实际位置，用不到的字段删掉即可。

DSH 的数据目录取环境变量 `DSH_HOME`，未设置时为用户主目录下的 `.dsh`。

`npm test` 中的 `test/no-local-paths.test.mjs` 会检查已入库的文件，发现盘符开头的路径或某个用户的主目录就失败。文档里需要举例时用 `<插件目录>`、`<DSH 安装目录>` 这样的占位符。

## 日常命令

```powershell
npm run build   # 生成 lib/client.js、lib/build-manifest.json、src/shared/build-id.js
npm test        # 全部单元与集成测试
npm run check   # build + README 是否过期 + test + node --check
npm run readme  # 重新生成各语言 README
```

改动运行时源文件、元数据、`cordis.patch.yml`、`icon.svg`、Host 入口或构建器后，运行 `npm run build` 同步三个生成文件。构建标识的输入由 `src/host/build-integrity.js` 定义，覆盖 `scripts/build-client.mjs`。README、文档和测试不改变构建标识。`test/v030.test.mjs` 检查 bundle 版本与 `package.json` 一致。

## 修改代码时的约定

- `src/shared/` 和 `src/client/` 的文件会被拼成一个函数作用域：只写普通的顶层声明；顶层名字在所有文件间唯一（客户端辅助函数习惯加 `nmp` 前缀）；新增文件要加进 `scripts/build-client.mjs` 的 `INPUTS`，顺序即依赖顺序。
- 新增配置项：在 `src/shared/config.js` 的 `DEFAULT_CONFIG` 加默认值，并登记到 `NUMBER_FIELDS` / `STRING_FIELDS` / `BOOLEAN_FIELDS`（数组类的选项登记到 `LIST_FIELDS`：每个条目是一个整体校验整张列表、返回新副本的函数，目前只有 `pinnedPhrases`）；要在设置页显示数值项再加 `SETTING_LIMITS`。同步更新 [CONFIGURATION.md](CONFIGURATION.md)。
- 新增界面文字：在 `src/client/locales/` 的九个语言文件里都加上同一个键，位置相同（`test/i18n.test.mjs` 检查键、顺序和 `{key}` 这类占位符）。先写 `zh.js` 和 `en.js`，其余语言照英文翻译。
- 新增一种语言：加 `src/client/locales/<语言>.js`，登记到 `src/shared/config.js` 的 `LANGUAGE_IDS`、`src/client/i18n.js` 的字典和语言名称、`scripts/build-client.mjs` 的 `INPUTS`，再加 `locale/<语言>.json`，以及 README（见下面的“README 的生成”）。
- 新增原因码：给它加 `reason.<code>` 文案。带细节的原因码写成 `<code>:<细节>`，文案只需覆盖冒号前的部分（见 `src/client/labels.js`）。
- 修改提示词：递增 `src/shared/prompt.js` 的 `PROMPT_VERSION`（它是结果缓存键的一部分）。
- 发版：同时改 `package.json` 的 `version` 和 `src/shared/version.js` 的 `PLUGIN_VERSION`，更新 `CHANGELOG.md`，然后 `npm run check`。

## CI

`.github/workflows/ci.yml` 在推送到 `main` 和每个 pull request 上运行，矩阵是 ubuntu-latest 与 windows-latest（Node 22）。步骤只有 `npm run check`，随后用 `git diff --exit-code -- lib/client.js lib/build-manifest.json src/shared/build-id.js` 确认入库的生成文件与输入一致；没有依赖，所以不执行 `npm install`。测试要在两个系统上都通过：不要在测试里写死路径分隔符、本机时区或 `git` 之外的外部程序。README 顶部的 CI 徽章指向这个工作流。

## README 的生成

中文 `README.md` 和其余八份 `README.<语言>.md` 都通过同一个模板生成：

- 修改版式时编辑 `tools/readme/template.md`。调整文字时编辑 `tools/readme/strings/<语言>.txt`。模板的 `{{键}}` 对应文案文件中一行 `键: 文字`，`{ui:<界面文案键>}` 取对应的设置或按钮文案。
- 版本徽章和 DSH 安装范围来自 `package.json`。`{fact:<键>}` 可引用仓库名称、安装范围、默认模型、上下文和模式限额。配置默认值和预设取自 `src/shared/config.js` 与 `src/shared/presets.js`。

```powershell
npm run readme                        # 重新生成
node tools/build-readmes.mjs --check  # 只检查；有差异时退出码为 1（npm run check 会调用它）
```

新增 README 语言：先按上面“新增一种语言”加好界面语言，复制 `tools/readme/strings/en.txt` 为 `<语言>.txt` 并逐行翻译（键和顺序必须与其他语言一致），把语言 id 加到 `tools/build-readmes.mjs` 的 `ORDER`，运行 `npm run readme`。其他语言 README 的语言栏会随之更新。

<a id="readme-acceptance-boundary"></a>
### README 同步与验收边界

- 已授权的源码、配置、预设、语言或模板变更影响 README 生成结果时，允许并要求在正式自测前通过生成源与 `npm run readme` 同步各语言 README，不必为这一必要同步另等人工验收或重复请求确认；审阅差异，确保内容都对应本轮已授权变更。此规则是全局 README 更新时机在本项目生成文件上的具体例外。
- 生成一致性只说明文档与当前实现相符，不代表功能已通过用户验收、已上线或已发布。未验收状态及具体验证缺口记录在本轮维护日志；没有相应证据和用户确认时，不得把验收/上线陈述提前写成已完成。
- 不涉及生成依赖的能力说明、运行方式、限制和验收状态，仍按用户确认后更新的约定处理；用户明确要求本轮直接交付文档的，按该授权执行并区分已验证与待验证内容。
- `npm run check` 的 README 一致性门槛保持不变；不得跳过该检查、修改断言或放宽标准来避免同步。文档生成不构成服务启用、正式发布或自动发送的授权。

## 测试

`node --test "test/*.test.mjs"`。

| 文件 | 覆盖 |
|---|---|
| `shared.test.mjs` | 配置校验、协议、提示词、输出解析、快捷键 |
| `controller.test.mjs` | 浏览器状态机：触发、去重、切会话恢复、手动预测、候选切换 |
| `host-service.test.mjs` / `host-plugin.test.mjs` | Host 服务与插件入口（固定测试建议路径） |
| `p2-context.test.mjs` | 上下文提取、脱敏、裁剪、回合复核 |
| `p2-model-provider.test.mjs` | 模型调用、推理强度选择、回退 |
| `p2-ledger.test.mjs` | 预算预留与结算、跨日、重启后的重派发 |
| `p2-service.test.mjs` | 模型路径上的完整服务：缓存、并发、常用短句、多条候选 |
| `results-log.test.mjs` | 结果记录、轮换、汇总 |
| `request-registry.test.mjs` / `semantic-filter.test.mjs` / `ghost-conflict.test.mjs` | 各自的模块 |
| `v030.test.mjs` | 版本、模式、左侧栏选项、原因码文案、0.3.0 修复的回归 |
| `v050.test.mjs` | 固定短语的校验与 `config.set` 请求体下限、候选环的顺序与去重（模型、常用短句、固定短语，合计上限）、本机短语不进入模型输入、手动预测的回退及其对次数和额度的影响、没有调用模型时退回次数、按来源的统计、重启后待匹配的建议仍在、AltGr |
| `v041.test.mjs` | 用量未知调用的计费（各种结束方式）、实测/估算/预留三类与每日上限、上一进程遗留的预留、0.4.0 账本升级、每回合调用次数落盘与重启后生效、清理、写盘失败不占用次数 |
| `v040.test.mjs` | 0.4.0 修复的回归：遮蔽范围、配置字段名、快捷键限制、行分隔符、片段上限、次数与额度的退还、切会话恢复、后台无响应 |
| `i18n.test.mjs` | 九种语言的字典一致性、语言解析、`language` 配置项、打包内容、各语言 README 的语言栏与 CI 徽章、README 生成器的 `--check` |
| `bundle-smoke.test.mjs` | 对 `lib/client.js` 的冒烟测试，见下（0.5.0 起包括固定短语列表的操作和统计卡片的新文字） |
| `no-local-paths.test.mjs` | 已入库的文件里没有本机路径 |

### bundle 冒烟测试

`node --check` 只能证明 bundle 语法正确。`bundle-smoke.test.mjs` 像 DSH 一样加载它（ModuleLoader 工厂 + 宿主提供的 React），用假的 slot 注册表和一个进程内的真实 Host 服务把两半接起来，然后渲染设置页并点击：

- 所有扩展点都已注册，版本号正确；
- 设置页在九种语言下都能渲染，没有漏出未翻译的键或未替换的占位符；
- “跟随 DSH”随 DSH 的语言变化，在语言列表里选一项后页面和入口名称随之切换；
- 点“添加到左侧栏”后入口出现，再点一次入口消失而面板仍在；
- 点模式卡片后配置变成对应模式，改一项后变成“自定义”；
- 插件卸载时面板开着，会留下重新打开的标记；
- 固定短语：点添加、上移 / 下移、删除、保存（配置只写一次）、撤销和放弃修改，各种不合格的输入给出对应的错误，统计卡片显示“其中 N 条是你自己的短语”。

它用一个极简的 React 替身（只调用组件并遍历返回值；0.5.0 起能保存组件的状态，上面点击固定短语列表需要它），不测真实的 DOM 行为；那部分由下面的端到端脚本覆盖。

## 端到端验证（隔离 profile）

不要在日常使用的 profile 上跑。脚本使用名为 `predictor-scratch` 的独立 profile 和 3090 端口，模型请求指向本机的 mock 服务（3091 端口），不消耗真实额度。

首次准备（`<DSH 安装目录>`、`<插件目录>` 换成实际位置）：

```powershell
$dsh = '<DSH 安装目录>\resources\runtime\cli\bin\dsh.cmd'
& $dsh --profile predictor-scratch --from-default-profile web
& $dsh plugin --profile predictor-scratch add '<插件目录>'
```

mock 模型路由写在该 profile 的 `cordis.patch.yml` 中（`llm-pi-ai` 的 `mock` 服务商，`agent-default-model` 指向它），做法见 `docs/p0-load-verification.md`。

每次验证：

```powershell
.\tools\launch-scratch-web.ps1 -ForceRestart        # 启动隔离的 Web GUI，URL 写入 scratch\logs\web-3090.url.txt
.\tools\mock-llm-control.ps1 -Action start          # 启动 mock 模型
$u = (Get-Content scratch\logs\web-3090.url.txt -Raw).Trim()

# 输入框交互矩阵（离线固定建议）
node tools/set-config.mjs --url $u --patch-file scratch/config-fixed.json
node tools/p1-e2e.mjs --url $u --out scratch/evidence --tag p1

# 模型链路矩阵（mock 模型，含非法 JSON、超时、预算耗尽的故障注入）
node tools/set-config.mjs --url $u --patch-file scratch/config-model.json
node tools/p2-e2e.mjs --url $u --out scratch/evidence --tag p2

# 界面语言跟随 DSH（需要先打开一个会话，输入框为空）
node tools/i18n-e2e.mjs --url $u --out scratch/evidence --tag i18n

# 固定短语、候选环、手动回退、统计（mock 模型；脚本自己设置插件配置，结束时恢复）
node tools/phrases-e2e.mjs --url $u --out scratch/evidence --tag phrases   # 会读取统计文件：启动实例时如果设置了 NMP_DATA_HOME，运行脚本时也要设成同一个目录

.\tools\mock-llm-control.ps1 -Action stop
.\tools\stop-scratch-web.ps1
```

启动脚本设置 `NMP_DATA_HOME=scratch\data-home`，测试产生的账本和统计不会混入真实数据。URL 带有本次启动的访问令牌，`scratch/logs/` 和 `scratch/evidence/` 不入库。

`tools/i18n-e2e.mjs` 检查“界面语言：跟随 DSH”是否真的跟随：它在 DSH 自己的设置里把界面语言依次切到英语、日语、俄语再切回中文，每次都在不刷新和刷新后各记录一遍插件的语言、设置导航和左侧栏里的入口名称、页面标题、“预测”按钮的文字以及跟随所用的时间；再确认显式选择的语言（韩语）不受 DSH 影响、改回“跟随 DSH”后重新跟随；最后把 DSH 和插件选项恢复原样。

`tools/phrases-e2e.mjs` 覆盖 0.5.0 的固定短语和候选环，尽量走真实界面。脚本开始时把插件配置设成确定的状态（会话模型、简体中文、每次一条候选、没有固定短语），结束时恢复（`pinnedPhrases: []`，`language`、`sidebarEntry` 等回到开始前的值）。报告里只有计数、开关和快捷键，没有对话文字、建议文字和访问令牌。步骤：

| 步骤 | 检查 |
|---|---|
| `settings-edit`、`settings-reload`、`settings-discard` | 设置页添加三条、上移一条、删除一条；有未保存提示和“n / 10”计数；点“保存”只发出一次 `config.set`；刷新页面后列表与保存的一致；“放弃修改”丢掉草稿且不写配置 |
| `settings-errors` | 空、重复（含结尾标点不同的重复）、以 `/` 或 `@` 开头、41 个字、第 11 条，各自给出对应的错误 |
| `ring-auto`、`ring-model-calls` | 新会话里同一条短消息发两次成为常用短句；自动预测的第一条来自模型，只调用一次模型；按钮显示 `1/4` |
| `ring-walk`、`tab-pinned` | `Alt+\` 依次走到常用短句、两条固定短语，各自有标记和悬停提示，环内没有任何模型请求、每日请求数不变；固定短语上按 `Tab` 填入的正是这一条，没有发送 |
| `stats-own` | “近 7 天统计”的“已采纳”行出现“其中 N 条是你自己的短语” |
| `habit-session` | 刷新页面后新开会话，重新造出常用短句，供后面的步骤使用 |
| `auto-unusable` | 模型输出不可用时，自动预测什么都不显示，也没有“本次没有建议” |
| `manual-fallback` | 同样的输出下按 `Alt+\`：给出常用短句和固定短语；这次手动预测确实调用了模型，所以模型请求数和每日请求数各 +1，`localFallbacks` +1；继续切换仍是本地的 |
| `manual-exhausted` | 每日请求上限用完：自动预测没有建议，按 `Alt+\` 给出本机短语，没有模型请求、每日请求数不变 |
| `narrow-marked` | 输入框宽度压到 200 像素，逐条切换整个环（含一条很长的固定短语）：按钮保持一行高、不溢出输入框、不与“Tab 采纳”重叠，宽度不随条目变化 |
| `save-keeps-stats` | 屏幕上有模型建议时保存一项设置（插件后台重启）：页面随配置版本变化撤回这条建议，后台仍记下它的去向，并给下一条消息打匹配分数 |
| `no-local` | 没有固定短语、关闭常用短句：环里只有模型候选，没有任何标记；往后切换会再次请求模型（受手动次数上限限制） |
| `altgr-synthetic` | `getModifierState('AltGraph')` 为真的合成 `keydown` 不触发预测、也不被拦截；去掉 AltGraph 的同一事件则触发。这是合成事件，不是真实的 AltGr 键盘布局 |
| `events-file` | 本次新增的 `events.jsonl` 行里没有任何短语或建议的文字，并统计新字段 |

0.5.0 的结果（2026-11-11，DSH 0.2.2-rc.1）：

| 脚本 | 结果 |
|---|---|
| `p1-e2e.mjs` / `p2-e2e.mjs` | 13 步、9 步全部通过 |
| `i18n-e2e.mjs` | 15 步全部通过（另有初始化一项 `setup`） |
| `phrases-e2e.mjs` | 19 项全部通过（含最后的 `restore`）。`save-keeps-stats` 观察到：保存设置后页面撤回屏幕上的那条建议，所以保存之后不能再采纳它；后台对它的去向和匹配分数的记录没有丢 |

0.4.1 的结果（2026-11-11，DSH 0.2.2-rc.1）：

| 脚本 | 结果 |
|---|---|
| `p1-e2e.mjs` / `p2-e2e.mjs` | 13 步、9 步全部通过 |
| `i18n-e2e.mjs` | 15 步全部通过 |
| 手动（浏览器） | `manualLimit` 为 2 时用完两次手动预测，保存两次设置（插件后台重启两次）并刷新页面，再次手动预测得到“本次回答的预测次数已用完”，模型调用数和当日请求数都没有增加 |

0.4.0 的结果（2026-11-11，DSH 0.2.2-rc.1）：

| 脚本 | 结果 |
|---|---|
| `p1-e2e.mjs` | 13 步全部通过：加载、自动触发、Tab 采纳、撤销、Esc、输入法、菜单守卫、多输入框、占位符恢复、窄输入框、方向键采纳、冲突让位、零发送审计 |
| `p2-e2e.mjs` | 9 步全部通过：模型建议上屏、证据核对、采纳、撤销、非法 JSON、超时、预算耗尽、恢复 |
| 手动（浏览器） | 设置页标题显示 `v0.4.0`；“界面语言”选 English 后页面立即变为英文并出现“撤销”，面板保持打开；语言列表以各语言自己的名称列出九种语言；“跟随 DSH”时显示 DSH 的语言，且不受 `<html lang>` 被改动的影响；在页面不知情的情况下把配置改为韩语，左侧栏入口和输入框的“预测”按钮随即变为韩语 |

0.3.0 的结果（2026-11-10，DSH 0.2.2-rc.1）：

| 脚本 | 结果 |
|---|---|
| `p1-e2e.mjs` | 13 步全部通过：加载、自动触发、Tab 采纳、撤销、Esc、输入法、菜单守卫、多输入框、占位符恢复、窄输入框、方向键采纳、冲突让位、零发送审计 |
| `p2-e2e.mjs` | 9 步全部通过：模型建议上屏、证据核对、采纳、撤销、非法 JSON、超时、预算耗尽、恢复 |
| 手动（浏览器） | 设置页标题显示 `v0.3.0`；“添加到左侧栏”后左侧栏出现“消息预测”并可打开面板，刷新后入口仍在，移除后面板不关闭；切换“省流”后选项与卡片状态一致，“撤销”恢复原配置；近 7 天统计的“已采纳”对旧记录正确计数 |

更早阶段的记录见 `VALIDATION.md`、`VALIDATION-P2P4.md`。

### 重新生成 README 的截图

`docs/images/` 的内容图由 `tools/capture-screenshots.mjs` 从隔离的 DSH **Web 界面**截取，模型和对话均由本机 mock 合成；这些截图不代表原生桌面交互验证。`suggestion.png` 展示默认失焦状态；`demo.png` 的五帧依次展示失焦提示、聚焦、切换两条候选和 Tab 填入；`phrases.png` 展示固定短语；`pause.png` 展示本会话已暂停时的恢复按钮。脚本还截取模式卡片、侧栏入口、含版本与焦点开关的设置页，并把英文、日文、西班牙文和俄文页面拼成 `languages.png`。

在单独的 PowerShell 会话中运行下例；每次使用新的隔离目录，避免读写日常工作区、会话、统计或配置。先按上文“本机环境”配置 `DSH_INSTALL_DIR` 和 Playwright；`3090` 与 `3091` 需空闲。

```powershell
$captureRun = Join-Path $PWD ("scratch\data-home-screenshots-" + [guid]::NewGuid())
$env:USERPROFILE = Join-Path $captureRun 'user'
$env:DSH_HOME = Join-Path $captureRun 'home'
$env:APPDATA = Join-Path $captureRun 'appdata'
$env:LOCALAPPDATA = Join-Path $captureRun 'localappdata'
$env:NMP_DATA_HOME = Join-Path $captureRun 'predictor'
$captureLogs = Join-Path $captureRun 'logs'
New-Item -ItemType Directory -Force -Path "$env:USERPROFILE\Documents", $env:DSH_HOME, $env:APPDATA, $env:LOCALAPPDATA, $env:NMP_DATA_HOME, $captureLogs | Out-Null
$dsh = Join-Path $env:DSH_INSTALL_DIR 'resources\runtime\cli\bin\dsh.cmd'
& $dsh --profile homepage-scratch --from-default-profile web --dump-config *> (Join-Path $captureLogs 'profile.log')
& $dsh plugin --profile homepage-scratch add $PWD.Path *> (Join-Path $captureLogs 'plugin.log')

# 只在新建的 homepage-scratch profile 的 cordis.patch.yml 中配置本地 mock；
# 配置内容见 docs/p0-load-verification.md 的“local mock route”。
.\tools\mock-llm-control.ps1 -Action start -LogDir $captureLogs
.\tools\launch-scratch-web.ps1 -Profile homepage-scratch -LogDir $captureLogs | Out-Null
$captureUrlFile = Join-Path $captureLogs 'web-3090.url.txt'
node tools/capture-screenshots.mjs --url-file $captureUrlFile --isolated-profile --frames (Join-Path $captureRun 'frames')
.\tools\stop-scratch-web.ps1 -Profile homepage-scratch -LogDir $captureLogs
.\tools\mock-llm-control.ps1 -Action stop -LogDir $captureLogs
```

截图脚本只截取插件或合成演示对话区域，侧栏会话列表不入图；结束时恢复该隔离 profile 的插件配置及 mock 回复，演示会话仍留在隔离目录。URL 含访问令牌，不要公开日志或 URL。`demo.png` 是 APNG，不支持动画的查看器显示第一帧；提交前还需逐张检查每个静态图片和 `--frames` 输出的每帧，确认行为、版本和隐私内容正确。

其他脚本：

| 脚本 | 用途 |
|---|---|
| `tools/p1-config-toggle.mjs` | 设置页开关与配置写入 |
| `tools/p4-real-e2e.mjs` | 真实模型试用（需要把 scratch profile 的默认模型切到真实路由，会产生费用） |
| `tools/dsh-driver.mjs` | 通用浏览器驱动：`inspect` / `smoke` / `load-proof` |
| `tools/session-turn.mjs`、`tools/replay-context.mjs`、`tools/debug-probe.mjs` | 造一个回合、回放上下文构建、读取运行时状态 |
| `eval/*.mjs` | 质量评测：合成样本（`evaluate.mjs`、`merge-reports.mjs`）、真实会话回放（`replay-eval.mjs`）、“换一条”与多条候选（`regen-eval.mjs`、`candidates-eval.mjs`） |

## 调试入口

DSH 窗口的开发者工具控制台：

```js
__nextMessagePredictor.version        // 浏览器 bundle 的版本
__nextMessagePredictor.state()        // 当前建议状态、配置、最近一次视图快照
__nextMessagePredictor.config()       // 生效配置、配置版本、后台版本
__nextMessagePredictor.predictNow()   // 手动请求一次（受次数与预算限制）
__nextMessagePredictor.suggest('测试') // 只在本地画一条建议，不经过后台
__nextMessagePredictor.clear()
__nextMessagePredictor.openPanel()    // 在主区域打开插件面板（等同点击左侧栏入口）
__nextMessagePredictor.reloadConfig()
```

Host 日志以 `[next-message-predictor]` 开头，只有原因码、耗时、模型标识和用量，不含对话或建议的文字。启动时打印一行 `host ready v<版本>`。

## 排查

| 现象 | 先看 |
|---|---|
| 设置页空白或面板空白 | 控制台里的 `slot entry crashed`；运行 `npm test` 看冒烟测试 |
| 改了代码不生效 | 先运行 `npm run build`，再根据设置页提示应用本地更新。若宿主不支持热加载或旧构建没有更新入口，请完整重启 DSH。本地更新只核对本地运行文件与构建产物的一致性（构建标识、清单和产物哈希），不验证发布者签名或来源；能写安装目录的进程本就能改下次启动加载的代码。 |
| 一直不出建议 | 设置页“当前状态”；“高级选项 → 诊断信息”的计数；Host 日志里的 `stale` / `abstain` 原因 |
| 保存设置失败 | 提示里的原因；`能力` 一行的 `configEditor` 是否为 `true` |
