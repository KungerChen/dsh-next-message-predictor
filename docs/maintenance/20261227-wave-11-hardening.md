# Wave 11 对抗审查与 Client / Security / Concurrency 100x 升级记录

<a id="20261227-wave-11-hardening"></a>

- **记录 ID**：`20261227-wave-11-hardening`
- **日期**：2026-12-27
- **提交范围**：`55958d0`（Wave 11A）、`26ca553`（Wave 11B）与本轮 Wave 11C
- **触发原因**：第 7 轮 3 路并行对抗审查（Client 100x 体验红队、安全脱敏/准确度/KV 缓存红队、Host 并发混沌红队），清零 Wave 10 引入及遗留的 P0–P2 缺陷并落地零额外 token 体验/准确度/性能突破。

## 变更清单

### Wave 11A（客户端 P0 清零 + Turn-0 / 会话习惯 0ms 补全 + 直选微圆点）
- `src/client/controller.js`、`src/client/dom.js`、`src/client/overlay.js`、`src/client/settings.js`、`test/wave11a-client-p0-ux.test.mjs`：
  - **P0 修复**：为 `local-pin:` 同步加入严格数组/标量幂等守卫，消除 React 无限重渲染循环；草稿退格清空时先清 `local-pin:` 再恢复挂起的模型建议，杜绝空输入框误升级与 `sendOnTab` 非法 `send.claim`；新增 `dismissedLocalPinTurn` 防止 `Esc` 隐藏后立即复活；激活 `local-pin:` 时取消排队定时器、在途请求与 `manualFallback`；按文本身份保留前缀收窄选中项。
  - **P1–P2 修复**：单行续写栏去除 `Math.max(48, ...)` 右侧溢出并在窄空间收起按钮保正文可读；长按 `Ctrl+→`/`Option+→` 重复采纳补齐完整前置条件；扣除 Windows 滚动条宽度；修复 `'T:0:0:0:0'` 旧哨兵为 `'T:0:-'`；`nmpNextPartialChunk` 保护反斜杠路径、`@scope/pkg` 与反引号；设置页 `409 Retry` 自动执行表单清理并按最新配置动态计算撤销快照，确认弹窗支持全局 `Escape`，`NmpHelp` 改为本地化标签，关闭状态也记录 `lastSessionId` 供全局测试路由。
  - **100x 体验（零额外 LLM 调用）**：首轮 Turn-0 与已验证会话习惯短语接入 0ms 本地前缀补全；新增 `Alt+1..5` 与可点击候选微圆点直选；两行截断幽灵文字悬停立即展示清晰完整预览浮卡。

### Wave 11B（安全脱敏/语义过滤 P0–P1 加固 + 准确度/KV 缓存升级）
- `src/host/semantic-filter.js`、`src/host/context-builder.js`、`src/host/main-prefix.js`、`src/shared/prompt.js`、`src/host/predictor-service.js`、`test/wave11b-security-accuracy-kv.test.mjs`：
  - **P0 语义与脱敏**：修复 `isNegatedAt` 跨转折词/正面成语“不”导致高影响动作绕过限制（如“不用跑测试直接推送”“Skip tests and push”），局部化只读前缀防多句绕过，补齐中英礼貌请求与跨句高影响审批识别，清零 `git checkout` 误判 `pay`、英文用户分工与代码函数合并误杀；封堵 6 处脱敏绕过（带引号 Bearer、双引号含撇号、超 120 字口令、O(N) YAML 块标量列表/空行/显式缩进、`os.environ.get` 双参硬编码回退密文、`env.ALL_CAPS` 大小写精确边界、带引号 Cookie 与中文“密码是”/反引号密码）。
  - **KV 缓存与上下文**：`main-prefix.js` 保留结构化数组 `header.system`（兼容 Anthropic `cache_control`）；`trimMessages` 优先保留 Turn-0 总目标与持续限制并加入 O(N) token 预算早停与修复第 9 裁剪档；修复 `Make/Go/Node` 英文首词误判中文；冷读 `summarizeTurn` 保持保守不虚报测试通过；将未测/报错状态跨最多 2 轮（含只读工具轮）延续。
  - **100x 准确度（零额外 LLM 调用）**：注入用户风格指纹与末尾待办/错误指向线索；多候选去重保留不同文件/命令目标并合并“跑下/跑一下”填充词；尾段加权词边界精校重排避免 `401` 劫持；新增纯内存会话级软忽略惩罚（最近忽略的套话降权 `-2.0`）。

### Wave 11C（Host 并发混沌修复 + 异步非阻塞构建校验）
- `src/host/request-registry.js`、`src/host/session-state.js`、`src/host/model-provider.js`、`src/host/build-integrity.js`、`src/host/dsh-adapter.js`、`src/host/predictor-service.js`、`test/wave11c-host-concurrency-async.test.mjs`：
  - **P1-1**：修复被动 `cacheOnly` 等待者在未派发时拖住付费 LLM 调用及在已派发时被误淘汰的双向并发缺陷。
  - **P1-2**：修复热更新 `upgradeSessionState` 重复注册误淘汰、失效后复活与省略 `sessionId` 绕过失效的 3 处联动缺陷。
  - **P2-1..P2-4**：修复 `mainPrefixCap` 重复计入 `reservedTokens`；流式 fail-fast 扩展至围栏后多余散文与无换行伪围栏头；收敛 `eagerPrep` 失败重试并支持 `fallbackOnly` 零重复探测主路由；限制 `prewarmInflight` 并发上限；`awaitUnwindingForTurn` 后补齐 `disposed` / `staleReason` 复查。
  - **异步构建校验**：新增 `computeBuildIdAsync` / `inspectLocalBuildAsync` 与合并并发的 `adapter.localBuildAsync`，`OPERATION_STATUS` 轮询不再阻塞 Host 事件循环与 SSE 流。

## 验证证据

1. **全量自测（`npm run check`）**：
   - Wave 11A (`55958d0`)：`551/551 PASS`，隔离 DSH `0.4.0-rc.1` Web `wave3-live-e2e` 20/20 PASS（0 console/page errors）。
   - Wave 11B (`26ca553`)：`555/555 PASS`，并修复 Wave 11A 相对路径测试使 `no-local-paths` 通过。
   - Wave 11C（本轮）：`npm run check` `559/559 PASS` + 隔离 DSH `0.4.0-rc.1` Web 双套实机 E2E（`wave3-live-e2e` 20/20 + 官方 `web-session-sync-e2e --isolated-web` 0 退出）+ GitHub Actions Windows/Ubuntu 双平台 CI 绿灯。
2. **默认安全契约**：`sendOnTab: false`、`reuseMainPrefix: false`、所有本地补全与续写严格零自动发送，仓库无本机绝对路径与真实会话内容。

## 未验证项与交接状态

- **未验证项**：DSH 原生 Electron 桌面端目视验收与长时真实付费云模型压测；**待用户实机验收**。
- **回退参考**：`git revert <wave11c-sha> 26ca553 55958d0` 可按波次无损回退。
