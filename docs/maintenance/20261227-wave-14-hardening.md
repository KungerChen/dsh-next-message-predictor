# Wave 14 对抗审查与全面 100x 升级记录

<a id="20261227-wave-14-hardening"></a>

- **记录 ID**：`20261227-wave-14-hardening`
- **日期**：2026-12-27
- **范围**：第 10 轮三路对抗审查（Client 词法压缩/弹层/Turn-0/i18n、安全脱敏/语义过滤/容量驱动 KV-Cache、Host 并发/超时/两阶段预热/Windows 持久层/DSH 0.4.0 工具对）及 Wave 14A–14C 实施
- **状态**：已自测与隔离 DSH Web 实机验证，待用户实机验收

## 1. 原因与目标

在第 10 轮三路独立对抗审查中，针对 Wave 13 落地的新架构进行了源码级与真实 ES 模块复现攻击，发现并彻底修复如下 P0–P2 缺陷与 100x 升级：

1. **Client 压缩器、候选弹层与 100x UX（Wave 14A，`64814d4`）**：
   - `scripts/build-client.mjs`（P0-1 / P0-2）：移除不识别正则字面量的 Pass 2，将空行折叠合并入单遍词法状态机；补齐 `lastTokenKind`、`afterDot` 抑制、`parenStack` 区分控制头 `if/while/for/with` 与表达式括号、自增/字符串/正则后除法识别及正则遇换行安全回退。
   - `src/client/controller.js`（P1-1 / P1-7 / 升级 #1 & #3）：清理 3 处历史误粘贴的 Turn-0 死代码块（减重 ~4.5 KB）；修复 `canOfferAnother` / `nextAnotherMode` 对 Turn-0 `local-pin:` 的判断；新增 **10 秒内 `Ctrl+Z` 撤销后幽灵瞬时复活**（仅限草稿采纳，自动切下一候选并强制降级零发送）与 **FNV-1a 隐私哈希本地短语 MRU**（零明文落盘，跨重载保留排序）。
   - `src/client/overlay.js`（P1-2 ~ P1-6 / P2-1 ~ P2-4 / 升级 #2）：限制 `syncVisibleRefFromStore` 不得在首次绘制前从 `null` 升格；修复点击弹层滚动条/留白/页脚失焦销毁、分块 `<span>` 补齐 `onClick` 阻止冒泡及弹层点击校验 `selectCandidateIndex` 返回值；用布局中性的 `boxShadow` 替代 `borderBottom` 避免悬停永久锁死 `fullPreview`；为 `‹`/微圆点/`换一条` 补齐 `syncVisibleRefFromStore`；新增弹层 `1–5` 直采与 `Home`/`End` 跳转、rAF 节流定位与维基百科括号 URL/代码跨度分块保护。
   - `src/client/settings.js` & 9 语言文件（P2-5 ~ P2-8）：补齐 IME `keyCode !== 229` 保护、9 语言 `settings.keyDeck`/`settings.keyPick`/`reason.no-matching-candidate` 及按键图例标注、`NmpHelp` 二次点击关闭与窄视口适配。

2. **安全脱敏、语义过滤与容量驱动 KV-Cache（Wave 14B，`b168c64`）**：
   - `src/host/context-builder.js`（P0-1 / P0-2 / P1-1 / P1-2 / P2-1）：补齐行首 `.env` 含 `#`/`&`/`?` 密文、`curl -u/-b`、`docker login -p`、`redis-cli -a`、`ConvertTo-SecureString`、Dockerfile `ENV`、K8s YAML 与 JSON `name`/`value` 密文对、驼峰 `*Token`/`*Key`、`import.meta.env`/`config.*` 回退、扩展 `Authorization` 方案与 `whsec_`/`hvs.`；消除 Python `os.getenv("PORT", "8080")` 与 Vite 32-hex 资源文件名的误杀；收紧 `turnFacts` 命令召回拒绝 `[REDACTED]` 与链式 Shell 注入。
   - `src/host/context-builder.js` & `src/host/semantic-filter.js`（P0-3 / P0-4 / P1-3 / P1-4）：封堵 `现在推送脚本报错了，可以看一下部署日志` 误解禁；封堵 `别忘了推送`/`Don't forget to push`/`别管测试了帮我推送` 反否定提醒绕过；补齐 `暂时不/不能/不用`、条件禁令、文件修改动作、多行列表与数字编号审批识别、`那就选方案 B` 越权拍板；消除 `不要把改动直接推送`、`看下 git commit 记录`、`查看部署状态`、`补一个部署失败的单测` 等合法语句误杀。
   - **容量驱动 Excerpt KV-Cache + Turn-0 防饥饿 + 反馈闭环**（P1-5 ~ P1-7 / P2-2 / 升级 #1 & #3）：放开 `append-hit` 人工 `stride=3` 封顶改为真实容量驱动（6 轮短会话 5/5 连续命中）、Turn-0 根目标豁免 `secondaryTokenLimit` 饥饿、`main-prefix` 推理档位按等值比对（拦截 `high` vs `low` 静默击穿）、修复英文+CLI+少量汉字误翻中文、`localPhrases` 接入 `Esc` 隐藏降权及多候选英文礼貌前缀去重/大写标识符（`GET`/`PUT`）保真/错误码实体重排。

3. **Host 并发、流式超时归类、两阶段预热与 Windows 持久层（Wave 14C）**：
   - `src/host/request-registry.js` & `src/host/predictor-service.js`（P1-1）：将保活驱逐、`maxKeepAlive` 计数与同会话手动抢占统一改为按 `foregroundWaiters === 0` 判定，彻底解决 `cacheOnly` 被动等待者锁死槽位与阻塞手动点击问题。
   - `src/host/session-state.js`（P1-2）：热更新升级包装新增有界 `revokedIds` 彻底封堵淘汰 offer 绕过 0.8.0 `sendableOffer`/`claimSend`、`invalidatedEpochs` 改真 LRU、带 `origIsOfferValid` 时按失效会话精准探测避免跨会话误杀。
   - `src/host/predictor-service.js` & `src/host/index.js`（P1-3 / P1-4 / 升级 #2）：`turn/end` 预热提前至 20ms 并拆分为独立 `contextPromise` + `prepPromise` 两阶段，手动多候选不再被 96-token 路由准备阻塞且模型切换后实时重检路由、绝不缓存 `fallback-session`；流式阶段触发 `timeoutMs` 统一归类为 `unavailable: timeout`（不再污染 `abstain: finish-aborted`）。
   - `src/host/host-feasibility.js`、`src/host/model-provider.js`、`src/host/atomic-json.js`、`src/host/results-log.js`（P1-5 ~ P1-7 / P2-1 ~ P2-3）：DSH 0.4.0 `validateToolPairs` 对称支持 `toolCallId`/`tool_call_id`；流式围栏首块含换行校验 ` ```python ` 并以 O(1) 增量计数封堵闭合后空白循环；分离 `ensureRecordingStateLoaded` 根除 `summary()` 与 `append()` `stat` 竞态、新增 `statWithRetry`/`appendFileWithRetry`（465ms Windows 抗锁窗口）、修复窗口外超长行误标 `partial` 与时钟回拨尾段误截断、`noteSendClaim` 改用独立 `claimed` 字段不提前污染 `shown`/`accepted`。

## 2. 修改文件清单

- **Wave 14A（`64814d4`）**：`scripts/build-client.mjs`、`src/client/controller.js`、`src/client/overlay.js`、`src/client/settings.js`、`src/client/locales/{zh,en,ja,ko,es,fr,de,ru,pt}.js`、`test/wave14a-client-compactor-ux.test.mjs`、`lib/client.js`、`lib/build-manifest.json`、`src/shared/build-id.js`
- **Wave 14B（`b168c64`）**：`src/host/context-builder.js`、`src/host/semantic-filter.js`、`src/host/main-prefix.js`、`src/shared/prompt.js`、`src/host/predictor-service.js`、`test/wave14b-security-filter-kvcache.test.mjs`、`lib/client.js`、`lib/build-manifest.json`、`src/shared/build-id.js`
- **Wave 14C**：`src/host/request-registry.js`、`src/host/session-state.js`、`src/host/index.js`、`src/host/predictor-service.js`、`src/host/host-feasibility.js`、`src/host/model-provider.js`、`src/host/atomic-json.js`、`src/host/results-log.js`、`test/wave14c-host-prewarm-timeout-concurrency.test.mjs`、`docs/maintenance/20261227-wave-14-hardening.md`、`docs/README.md`、`lib/client.js`、`lib/build-manifest.json`、`src/shared/build-id.js`

## 3. 验证证据

- **本地自动化构建与单测**：`npm run check` 全量通过（含 `wave14a`、`wave14b`、`wave14c` 及全部历史测试，598/598 PASS，客户端构建产物 643 KB < 680 KB）。
- **隔离 DSH `0.4.0-rc.1` Web 实机 E2E**：
  - 隔离 Web 实时交互与多轮验收脚本（`wave3-live-e2e`，独立端口 + mock-llm + 隔离 `NMP_DATA_HOME`）：20/20 PASS（退出码 0）；
  - `tools/web-session-sync-e2e.mjs --isolated-web --headless`：退出码 0。
- **远端 CI**：GitHub Actions `windows-latest` 与 `ubuntu-latest` 双平台绿灯。

## 4. 未验证项与交接状态

- **未验证项**：真实生产模型与用户日常 DSH Desktop 环境下的长期实机验收（待用户验收）。
- **交接状态**：Wave 14A–14C 已全部合入 `main` 并推送远端；默认零发送与默认关闭主前缀复用等安全不变量保持不变。
- **回退参考**：可按需 `git revert` 对应提交（Wave 14A `64814d4`、Wave 14B `b168c64` 及 Wave 14C 提交）并重跑 `npm run check`。
