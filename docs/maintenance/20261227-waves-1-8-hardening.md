<a id="20261227-waves-1-8-hardening"></a>
# 维护记录：四轮对抗审查、Wave 1–8 全面加固、100x 体验升级与 DSH 0.4.0-rc.1 兼容

- **记录 ID**：`20261227-waves-1-8-hardening`
- **日期**：2026-12-26 至 2026-12-27
- **范围**：修复手动点击预测报错与切会话建议丢失；执行 4 轮独立对抗审查并完成 Wave 1–8 全面加固、100x 体验/质量/性能升级以及 DSH `0.4.0-rc.1` `ChatSnapshot` 兼容适配。

## 主要变更与缺陷闭环

1. **核心故障修复与会话连续性（Wave 1–3）**：
   - 修复手动点击预测偶发报错与切会话建议丢失；实现 Host 侧后台 `keepAliveOnLastWaiter` 续跑与切回 `predict(cacheOnly: true)` 零额外模型调用水合。
   - 修复 React 卸载/切换期间的 `saveDepartingView` 状态保存、并发槽位上限（1/会话、2/自动、3/全局，手动预测抢占无等待者后台任务）及同视图抢占逻辑。
2. **Host 并发、账本、脱敏与预测质量加固（Wave 5A/5B、7A/7B、8A）**：
   - **安全脱敏**：消除邮箱/URL ReDoS，补齐点号密钥、`*_token`/`*_key`、URL 查询参数签名（`?sig=`/`?X-Amz-Signature=` 等）、HTTP `Basic`/`Token`/`Cookie`、Slack/Discord/Telegram Webhook、Basic Auth 含未编码 `@` 密码及 5 段 JWE 脱敏，同时保护 `process.env['KEY']` / `process.cwd()` / `store.getValue()` 零误伤。
   - **输出与语义安全**：阻断 `<svg/onload>`、XML/提示词回显标签（`<next_user_message_prediction>` 等）、Bidi RLO、零宽隐形字符与孤立代理项（保留合法 Emoji/ZWJ）；修复问句与否定词误解锁限制，完善 `pay`/`external`/`test`/`doc`/`delete` 约束与逐句高影响审批识别。
   - **账本与并发**：修复并发 `notDispatched` 回滚与幂等 `settle`、DST 12 小时步进清理、`mainPrefixCap === 0` 假零绕过、`cacheOnly` 与前台等待者竞态单次记账、`statsByTurn` 跨回滚/热更新隔离及 `isInvalidatingEvent` 全量覆盖。
   - **质量与延迟突破**：行优先 `smartTruncateText` 保护编号选项与文件名；剥离代码/路径后的代码密集中文语种识别；`turnFacts` 工作流阶段与极简风格线索；会话模式并发重叠 `prepareOnly`；语种与工作流感知的本机短语重排；消除 `inspectLocalBuild` 双重 737 KB 读盘并加 3 秒 TTL 缓存。
3. **客户端 100x 体验升级与 DSH `0.4.0-rc.1` 兼容（Wave 3/4/5C/5D/7C/8B/8C）**：
   - **DSH `0.4.0-rc.1` 兼容**：实机隔离 E2E 及时捕获 DSH `0.4.0-rc.1` 移除 `useChat(s => s.legacy)` 改用 `ChatSnapshot`（`timeline`/`order`/`nodes`）的破坏性变更；在 `src/client/dom.js` 与 `src/client/overlay.js` 实现新旧双版本兼容（`lastCompletedTurnFromTimeline`），并更新 `engines.dsh` 为 `>=0.2.2-rc.1 <0.5.0`。
   - **光标跟随续写与多步部分采纳**：实现光标锚定前缀续写（容错英文大小写与中英文标点，严格保持续写/部分采纳零发送不变量）、光标非末尾自动隐藏防遮字、坐标系/基线/滚动实时跟踪、Lexical NBSP 归一化、`Ctrl+→`（macOS `Option+→`）按词/子句分步采纳（不截断代码标识符/URL）、同步 `notePartialInserted` 防快敲竞争、按住 `Ctrl`/`Alt` 高亮下一段边界与可点击续写 `Tab` 徽章。
   - **交互与设置页**：`Shift+<key>` / `‹` 反向切换候选（含续写模式匹配候选内循环）、行内 `取消`/`重试` 按钮、零 token `测试路由`（支持中止）、`复用主会话前缀` 显式开关与 4 项前提核对芯片、不劫持按钮点击的数值失焦保存、全 9 语言文案规范化与 `lib/client.js` 原子构建写入。

## 验证证据

- **本地正式检查**：`npm run check`（build + 9 语言 README 一致性 + 全部测试 + 语法检查）**527/527 通过、0 失败/0 跳过**（含 `wave1a`–`wave8b` 回归与 `wave6-fuzz-stress` 模糊/并发压测）。
- **GitHub Actions CI**：`windows-latest` 与 `ubuntu-latest` 双平台推送构建均持续绿灯（最新已验证至 `bbdbf6f`，`cfed90c` 与 Wave 8C 同步推送复核）。
- **真实隔离 DSH Web 实机 E2E（独立 `predictor-scratch` + mock LLM，端口 `3095`/`3091`）**：
  - DSH `0.4.0-rc.1` 完整 20 项交互回归 **20/20 通过，0 控制台报错、0 页面异常**（覆盖自动/手动预测、SPA 会话切回、后台慢预测 `cachePeek` 零额外调用水合、`Ctrl+→` 分步采纳、小写容错光标续写、光标左移防遮字、行内取消、零 token 路由测试与 4 项主前缀核对芯片）；
  - `tools/web-session-sync-e2e.mjs --isolated-web` 通过（exit 0）；
  - `tools/i18n-e2e.mjs` **14/14 步骤全通过**（含实时跟随 DSH 切换语言与重载无闪烁）。

## 未验证项与交接状态

- **状态**：已自测、CI 绿灯、隔离 DSH Web `0.4.0-rc.1` 实机验证通过；**待用户实机验收**。
- **待用户实机验收范围**：日常 DSH Desktop 原生窗口下的物理键鼠与系统中文/日文/韩文 IME 真实组词续写、真实线上 DeepSeek 模型长周期体验及多窗口并发场景。

## 回退参考

- Wave 7C 实机修复基线：`c1053a8`
- Wave 8A（Host 安全/并发/质量）提交：`bbdbf6f`
- Wave 8B（客户端 100x UX 与 DSH 0.4.0 兼容）提交：`cfed90c`
- 如需单波次安全回退，可使用 `git revert <commit>` 并在回退后执行 `npm run check` 复核。
