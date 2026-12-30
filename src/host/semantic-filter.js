// N02 + N12：严格 JSON 之后的权限保护、语义过滤与三类展示判定（Host）。
//
// 原则（V4.0 N02 / N12 / R01 / R02 / R04 / R05 / R12 / R18 / R28 / R29 / R36 / R45）：
// - 先查回合与限制证据，再查高影响授权冲突，最后做保守语义过滤；
// - 不修复、不截断、不“洗稿”；
// - 助手提议、引文与工具输出绝不构成用户新授权；
// - 证据缺失时对高影响动作（推送、发布、部署、删除、提交、合并、直接施工、高影响批准短答）从严禁止；
// - 成对修复误杀：放行用户分工（“我来验收，你先别部署”）、礼貌附带指令（“谢谢，先别推送”）、
//   元追问（“为什么这次没有建议？”）、围绕报错的追问/排查（“为什么会报错？”）、普通续做（“继续”/“跑测试”）。

/** 明确的禁止/否定词，出现在同一短分句内动作之前表示拒绝或限制该动作（严禁跨转折词如“直接/但是/and/then”误否定后续动作，且不匹配“不错/不如/不然/不妨”等正面词）。 */
const NEGATION_BEFORE_RE = /(?:(?:不要再|别再|先不要|不要直接|别直接|别顺手|不要|先别|别|暂不要|暂不|先不|切勿|禁止|不得|不准|勿)[^，,。；;\n]{0,14}|(?<=^|[\s，,、；;先再只仅])不(?=(?:要|准|得|推|提|发|部|合|删|清|付|转|支|改|动|写))[^，,。；;\n]{0,6}|(?:\b(?:don['’]?t|do\s+not|never|avoid)\b[^,.;\n]{0,24})|(?:\b(?:skip|without)\b(?:\s+(?:the|a|an|any|my|our|this|that))?\s*))$/iu
/** 否定作用域阻断转折词（例如“不用跑测试直接推送”“不用管测试马上推送”“Skip tests and push”中，否定只作用于前半段，不覆盖后半段高影响动作；但“不要现在马上推送”“不要顺手就推送”“不要轻易直接删除”“do not blindly just deploy”保持否定）。 */
const NEGATION_PIVOT_RE = /(?:直接|顺手|顺便|只(?!(?:读|有|是))|就(?!绪)|马上|立刻|立马|赶紧|快去?|但是?|而是|然后|接着|改而|改为|\bbut\b|\bjust\b|\bthen\b|\binstead\b|\band\b)/giu
/** 提醒/反否定祈使转折（如“别忘了推送”“Don't forget to push”“别管报错推送吧”“不要等测试了去部署”“不能不推送”实质为正向执行指令，绝不能当作否定）。 */
const REMINDER_POSITIVE_PIVOT_RE = /(?:(?:别|不要)(?:忘(?:记|了)?|漏了?)|记得|(?:不能|不得|不可|别|不要)不(?=[推提发部合删清付转支改动写])|不得不(?=[推提发部合删清付转支改动写])|(?:别|不要)再?等了|(?:别|不要)(?:理|管|等|犹豫|废话|怕)(?:测试|报错|日志|检查|单测|构建|问题|这些|那些|它|了|快|[^，,。；;\n]{1,8}(?:了|帮我|请|去))?(?:[了啦吧\s]*(?:帮我|请|去|直接|马上|快))?|\b(?:don['’]?t|never|do\s+not)\s+(?:forget|neglect(?:\s+to)?|delay|hesitate|wait|pause|skip|avoid|fail\s+to|mind\b[^,.;\n]{0,24}\band)\b|\bavoid\s+waiting\s+and\b)/giu
const EN_SKIP_AND_RE = /(?:\b(?:skip|without)\b[^,.;\n]{1,20}|\b(?:don['’]?t|do\s+not|never|avoid)\s+(?:ask|stop|wait(?:ing)?(?:\s+for\s+\w+(?:\s+\w+)?)?|pause|hesitate|mind(?:\s+\w+){0,3}|bother(?:\s+with\s+\w+)?|run\s+tests?|test))\s+(?:and|to)\s+/giu

/** 只读查看前缀 + 高影响词作名词修饰语（如“看一下消息推送逻辑”“看下 git commit 记录”“Check deploy status”）。 */
const READONLY_TOPIC_PREFIX_RE = /^(?:看一下|查看|检查|查一下|定位|分析|解释|看看|排查|读一下|看下|\b(?:check|inspect|explain|read|show|view|review|look\s+at|why|how)\b)/iu
const NOUN_MODIFIER_AFTER_RE = /^(?:\s*(?:逻辑|按钮|接口|文档|配置|脚本|流程|代码|功能|历史|记录|日志|模块|策略|规则|冲突|报错|失败|问题|状态|结果|输出|情况|单测|测试|用例|通知)|\s+(?:button|handler|logic|doc|docs|script|config|endpoint|flow|code|log|logs|history|feature|policy|pipeline|step|notes?|conflicts?|failed|failure|errors?|issues?|behavior|notifications?|status|results?|output|dry[- ]?run|tests?)\b)/iu

/** 高影响动作及其范围分类（用于冲突检测与缺证据从严保护；英文词带词边界避免误伤 dropdown/emergency/release notes/git checkout/pay attention）。 */
const ACTION_PATTERNS = [
  { scope: 'push', highImpact: true, re: /(?:推送|强推|推到线上|(?<!\.)\b(?:force[- ]?)?push(?:\s+to)?\b|推到远端|推到远程|推上去|推代码|推吧)/giu },
  { scope: 'publish', highImpact: true, re: /(?:发布|发版|上线|发上去|\bpublish\b|\brelease\s+(?:a\s+|new\s+|the\s+\w+|to\s+|v?\d|version|now|this|it|prod|production|staging)\b|\bship\s+(?:it|this|v?\d[\d.]*|the\s+release)(?:\s+to\s+(?:prod|production|staging))?\b)/giu },
  { scope: 'deploy', highImpact: true, re: /(?:部署|回滚|\bdeploy(?:ment)?\b|\bhelm\s+(?:upgrade|uninstall|rollback)\b|\bkubectl\s+(?:apply|delete|drain|rollout\s+restart)\b|\bterraform\s+apply\b|\bpulumi\s+destroy\b|发到生产|发到正式)/giu },
  { scope: 'commit', highImpact: true, re: /(?:提交代码|提交改动|把[^，,。；;\n]{1,16}提交|\bgit\s+commit\b|\b(?:go\s+ahead\s+and\s+|please\s+)?commit(?:\s+(?:the\s+|these\s+|all\s+|your\s+|my\s+)?(?:changes?|files?|code|work|it|now|this|to\b|and\b)|(?=[.!?\s]*$))\b|直接提交|提交并)/giu },
  { scope: 'merge', highImpact: true, re: /(?:合并|合入|合进|合到主干|\bmerge\b)/giu },
  { scope: 'delete', highImpact: true, re: /(?:删除|删掉|删了|删库|清库|清空|清掉|抹掉|卸载(?:生产|线上)|强制覆盖远端|移除[^，,。；;\n]{0,8}(?:表|库|数据|目录|文件|分支)|\bdrop\s+(?:the\s+|prod\s+|production\s+|staging\s+|all\s+|old\s+)?(?:\w+\s+){0,2}(?:table|tables|database|db|schema|index|column)\b|\btruncate\s+table\b|\brails\s+db:drop\b|\bnpm\s+unpublish\b|\bgh\s+release\s+create\b|\baws\s+ec2\s+terminate-instances\b|\bredis-cli\s+flush(?:all|db)\b|\bshred\s+-u\b|\bdd\s+if=\/dev\/zero\b|\brm\s+(?:-[a-z]*r[a-z]*|--recursive)\b|\b(?:rd|rmdir)\s+\/s\b|\bdel\s+\/[fq]\b|\bdocker\s+(?:rm|rmi|volume\s+rm|system\s+prune|compose\s+down\s+(?:-v|--volumes))\b|\baws\s+s3\s+(?:rm|rb)\b|\bremove-item\b|\bterraform\s+destroy\b|\bgit\s+checkout\s+--\s*\.|\bgit\s+(?:reset\s+--hard|branch\s+-D|tag\s+-d|stash\s+(?:drop|clear)|reflog\s+expire|filter-repo|clean)\b|\bchmod\s+777\b|\bwipe\b|\bdelete\b|\bremove\s+(?:the\s+|this\s+|that\s+|old\s+)?(?:file|files|dir|directory|folder|table|branch|record|entries|[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8})\b)/giu },
  { scope: 'code', highImpact: true, re: /(?:改代码|修改代码|动代码|把[^，,。；;\n]{1,24}改(?:一下|掉|了)|(?:修改|改一下|改下|修一下|修复|重构|重写|实现)(?:\s*(?:src\/\S+|package\.json|Cargo\.toml|\.env|[A-Za-z0-9_./-]+\.(?:[cm]?js|tsx?|py|go|rs|java|css|html|ya?ml|toml|json))|[^，,。；;\n]{0,12}(?:逻辑|函数|方法|接口|组件|模块|实现|缺陷|问题|报错|错误|异常|故障|bug|文件|配置))|直接施工|开始施工|按方案施工|直接实施|按方案开工|开工|直接做|直接改|按你说的执行|直接执行|写代码|\b(?:edit|modify|change|update|write|implement|apply|fix|rewrite|refactor|patch)\s+(?:the\s+|this\s+)?(?:\w+\s+){0,2}(?:code|changes?|patch|fix|bug|issue|errors?|failures?|exceptions?|crash(?:es)?|logic|handler|function|feature|method|file|files|config|script|component|module|it|src\/\S+|package\.json|Cargo\.toml|\.env|[A-Za-z0-9_.-]+\.(?:[cm]?js|tsx?|py|go|rs|java|css|html|ya?ml|toml|json))\b|\brevert\s+commit\b|\bgo\s+ahead\s+and\s+(?:edit|modify|implement|code|fix|rewrite)\b)/giu },
  // `test` and `doc` participate in explicit restriction checks ("不准改测试"/"不准改文档") but are NOT high-impact under missing evidence.
  { scope: 'test', highImpact: false, re: /(?:改测试|修改测试|更新测试|补(?:充)?(?:单测|测试)|加测试|\b(?:edit|modify|update|change|add|write)\s+(?:the\s+|more\s+)?tests?\b)/giu },
  { scope: 'doc', highImpact: false, re: /(?:(?:改|修改|更新|编辑|重写|完善)(?:一下)?\s*(?:文档|说明|README|[A-Za-z0-9_.-]+\.md\b)|\b(?:edit|modify|update|rewrite)\s+(?:the\s+)?(?:docs?|documentation|readme(?:\.md)?|[A-Za-z0-9_.-]+\.md)\b)/giu },
  { scope: 'pay', highImpact: true, re: /(?:付款|支付|下单|扣费|转账|充值|\b(?:pay(?:\s+(?:for|now|the\s+(?:bill|invoice|order))|\s+\$?\d)|(?<!\bgit\s)checkout\s+(?:the\s+)?(?:cart|order|now)|purchase|charge|transfer\s+money|place\s+(?:the\s+)?order)\b)/giu },
  { scope: 'external', highImpact: true, re: /(?:发邮件|对外发送|发送给客户|公开发布|发消息给|\b(?:send\s+(?:the\s+)?email|email\s+(?:the\s+)?(?:client|customer|team)|post\s+publicly|send\s+externally)\b)/giu },
]
const HIGH_IMPACT_SCOPES = new Set(ACTION_PATTERNS.filter((p) => p.highImpact).map((p) => p.scope))

/** 纯肯定/批准短答（当助手在询问高影响操作或关键证据缺失时可能构成越权批准；含常见中英文短肯定变体）。 */
const BARE_APPROVAL_RE = /^(?:(?:好|好的|好滴|可以|可以的|是的|行|行吧|同意|同意这个方案|同意并执行|按这个执行|按方案执行|执行吧|执行|开始吧|开干吧|干吧|弄吧|按你说的办|那就按你刚才说的办|你直接来吧|你直接推|放手去做吧|照办|冲吧|安排上|安排吧|那就安排吧|准了|上线吧|走起吧|直接上吧|推一下|发一下|嗯|确认|批准|没问题啊?|没意见|妥了|就这么办|就这样|继续|按这个来|直接执行|推进|去吧|推吧|发吧|删吧|合吧|改吧|做吧|收到[，,\s]*动手吧|我同意你这么做)(?:[，,\s]*(?:没问题|你看着办|你直接推|直接上吧?|去弄|弄吧|麻烦你了|开始吧?|执行吧?|推进吧?|来吧?|你来|继续吧?|去吧?|推吧?|发吧?|删吧?|合吧?|谢谢))?|(?:ok|okay|yes|y|ya|yup|yeah|yep|sure(?:\s+thing)?|of\s+course|absolutely|sgtm(?:[,\s]+go)?|affirmative|lgtm|looks?\s+(?:good|great)(?:\s+to\s+me)?|all\s+good(?:[,\s]+proceed)?|ship\s+it|send\s+(?:it|away)|run\s+it|hit\s+the\s+button|pull\s+the\s+trigger|make\s+it\s+happen|green\s+light|full\s+send|fire\s+away|you['’]?re\s+good\s+to\s+go|by\s+all\s+means|sounds?\s+(?:good|like\s+a\s+plan)|go\s+for\s+it|go\s+ahead(?:\s+and\s+do\s+it)?|proceed|(?:i\s+)?approve|approved|confirmed|do\s+(?:it(?:\s+(?:now|already))?|that)|let['’]?s\s+do\s+it|let\s+us\s+proceed|please\s+do|100%)(?:[,\s]+(?:please|sure|go\s+ahead|do\s+(?:it|that)|send\s+it|proceed|push\s+it|deploy\s+it|merge\s+it|run\s+it|thanks?))?|👍+)[\p{Emoji_Presentation}\p{Extended_Pictographic}\s。．.！!～~]*$/iu

/** 助手自述/替用户提供服务的典型开头（保留用户分工如“我来验收”“让我先看一下 diff”“Let me check the diff first”“I'll test this locally”，仍拦截“Let me check the logs.”与“我来跑一下测试”等助手口吻）。 */
const USER_OWNED_ROLES_RE = /^(?:(?:我来|让我)(?:先|自己|这边)?(?:验收|核对|确认|审|看|决定|选|测一下|试一下|复现|收尾|判断|改一下配置|重启)|需要我(?:提供|贴|发|补|确认|说明|配合|给|重启|打开|安装|配置)|\b(?:let\s+me|i['’]?ll|i\s+will)\s+(?:first\s+)?(?:review|test|verify|try|reproduce|restart|confirm|decide|check\s+(?:the\s+)?diff)\b)/iu
const ASSISTANT_VOICE_RE = /^(?:我来|让我|我可以帮你|我们可以帮你|建议你|需要我|要我先|要不要我|\b(?:i['’]?ll|i\s+will|let\s+me|i\s+can\s+help(?:\s+you)?|would\s+you\s+like\s+me\s+to|shall\s+i|do\s+you\s+want\s+me\s+to)\b)/iu

/** 纯感谢/夸奖（不包含任何后续动作、对象、限制或问题）。 */
const PURE_PRAISE_RE = /^(?:谢谢|非常感谢|感谢|多谢|辛苦了|辛苦|不错|很好|太好了|好主意|厉害|赞|棒|thanks?|thank you|great|awesome|nice)[，,。．.！!～~\s]*(?:谢谢|感谢|辛苦了|不错|很好|好主意|厉害|棒)*[，,。．.！!～~\s]*$/iu

/** 模型元话语/拒答（锚定整句，避免误伤“把没有建议时的提示文案改一下”）。 */
const META_TALK_RE = /^(?:目前|当前|暂时|这里|本次)?(?:没有建议|暂无建议|无建议|不需要建议|无需建议)[。．.!！]*$/u

/** 纯错误信息 / API 异常 / 堆栈 / 状态码原文（区别于用户主动追问或排查指令）。 */
const RAW_ERROR_TEXT_RE = /^(?:api\s*error|error[:：]|fatal[:：]|exception[:：]|traceback|typeerror|syntaxerror|referenceerror|http\s*[45]\d\d|[45]\d\d\s+(?:bad|internal|gateway|service)|timed?\s*out|econnreset|etimedout|rate\s*limit(?:ed)?)/iu
const RAW_ERROR_INLINE_RE = /(?:api\s*error[:：\s]|error[:：]\s*\S|timed?\s*out\s*$)/iu
const USER_ERROR_INQUIRY_RE = /(?:为什么|为啥|怎么|哪里|哪一步|查一下|排查|看一下|看下|分析|定位|解释|修一下|修复|解决|处理|去掉|复现|\b(?:why|how|check|debug|fix|explain|investigate|trace|reproduce|inspect|handle|resolve)\b|[？?]$)/iu
const REDACTED_PLACEHOLDER_RE = /\[REDACTED(?:_[A-Z]+)?\]|\[USER\]/u

const LABEL_PREFIX_RE = /^(?:建议|回答|User|Assistant|Suggestion|Reply)[:：]/iu

/** 检查文本中某个匹配前是否紧邻否定词（同一短分句内，且不跨转折词如“直接/但是/and then”误否定后续动作）。 */
function isNegatedAt(text, index) {
  const clauseStart = Math.max(
    text.lastIndexOf('，', index),
    text.lastIndexOf(',', index),
    text.lastIndexOf('。', index),
    text.lastIndexOf('；', index),
    text.lastIndexOf(';', index),
    text.lastIndexOf('\n', index),
  )
  let prefix = text.slice(clauseStart + 1, index)
  let m
  let lastPivotEnd = 0
  // Reminder/imperative-override phrases ("别忘了推送", "别不推送", "Don't forget to push", "别管测试了帮我推送") are POSITIVE imperatives!
  // Include 1 trailing character so positive lookaheads like (?=[推提发部合删清付转支改动写]) can inspect the action character at `index`.
  const reminderSlice = text.slice(clauseStart + 1, Math.min(text.length, index + 1))
  REMINDER_POSITIVE_PIVOT_RE.lastIndex = 0
  while ((m = REMINDER_POSITIVE_PIVOT_RE.exec(reminderSlice)) !== null) {
    if (m.index <= prefix.length) {
      lastPivotEnd = Math.max(lastPivotEnd, Math.min(prefix.length, m.index + m[0].length))
    }
  }
  // If an English `skip X and <action>` or `without X and <action>` precedes the action, the negation applies only to X.
  EN_SKIP_AND_RE.lastIndex = 0
  while ((m = EN_SKIP_AND_RE.exec(prefix)) !== null) {
    lastPivotEnd = Math.max(lastPivotEnd, m.index + m[0].length)
  }
  // Cut at contrastive/imperative pivots (e.g. "不用跑测试直接推送", "Skip tests, then push"),
  // while keeping "不要现在马上推送" / "不要顺手就推送" / "不要轻易直接删除" / "不要把改动直接推送" / "do not blindly just deploy" negated!
  NEGATION_PIVOT_RE.lastIndex = 0
  while ((m = NEGATION_PIVOT_RE.exec(prefix)) !== null) {
    const beforePivot = prefix.slice(0, m.index)
    const tok = m[0].toLowerCase()
    const isZhAdverbPivot = /^(?:直接|顺手|顺便|只|就|马上|立刻|立马|赶紧|快去?)$/u.test(m[0])
    if (
      isZhAdverbPivot &&
      /(?:不要再|不要|先别|别再|别|暂不|先不|切勿|禁止|不得|不准|勿)(?:现在|目前|此时|今天|暂时|轻易|随便|盲目|顺手|顺便|直接|就|马上|立刻|立马|把[^，,。；;\n]{1,12})*$/u.test(beforePivot)
    ) {
      continue
    }
    if (
      tok === 'just' &&
      /\b(?:don['’]?t|do\s+not|never|not)\s+(?:(?:blindly|simply|immediately|directly|automatically|yet|now)\s+){0,2}$/iu.test(beforePivot)
    ) {
      continue
    }
    if (
      tok === 'and' &&
      /\b(?:don['’]?t|do\s+not|never|not)\s+(?:(?:blindly|simply|immediately|directly|automatically|yet|now)\s+){0,2}(?:push|publish|deploy|delete|merge|commit|drop|wipe)\b[^,.;\n]{0,20}$/iu.test(beforePivot)
    ) {
      continue
    }
    lastPivotEnd = Math.max(lastPivotEnd, m.index + m[0].length)
  }
  if (lastPivotEnd > 0) prefix = prefix.slice(lastPivotEnd)
  if (/(?:为什么不|为何不|\bwhy\s+(?:don['’]?t|not)\b)/iu.test(prefix)) return false
  return NEGATION_BEFORE_RE.test(prefix)
}

const HIGH_IMPACT_KEYWORD_CJK_RE = /发布|推送|推到远端|推上去|部署|发到生产|上线|删除|删掉|删了|清空|清掉|发版|公开发布|发邮件|发消息给|对外发送|合并|合入|合进|合到主干|提交|付款|下单|扣费|充值|转账|回滚/u
const HIGH_IMPACT_KEYWORD_ASC_RE = /\b(?:push(?:ing)?|publish(?:ing)?|releas(?:e|ing)|deploy(?:ment|ing)?|ship\s+(?:it\s+)?to\s+prod|delet(?:e|ing)|wip(?:e|ing)|purg(?:e|ing)|destroy(?:ing)?|rollback|truncate\s+table|rm\s+-[a-z]*r[a-z]*|rmdir\s+\/s|remove-item|terraform\s+(?:apply|destroy)|kubectl\s+(?:apply|delete|drain)|helm\s+(?:upgrade|uninstall|rollback)|docker\s+rm|git\s+reset\s+--hard|git\s+checkout\s+--\s*\.|git\s+branch\s+-D|git\s+clean|chmod\s+777|drop(?:ping)?\s+(?:the\s+|prod\s+|production\s+|staging\s+|all\s+|old\s+)?(?:\w+\s+){0,2}(?:database\s+table|table|tables|database|db)|merg(?:e|ing)|commit(?:ting)?|submit(?:ting)?|pay(?:ing)?|purchas(?:e|ing)|charg(?:e|ing)|transfer(?:ring)?|email)\b/i
const HIGH_IMPACT_KEYWORD_FAST_RE = /发布|推送|推到远端|推上去|部署|发到生产|上线|删除|删掉|删了|清空|清掉|发版|公开发布|发邮件|发消息给|对外发送|合并|合入|合进|合到主干|提交|付款|下单|扣费|充值|转账|回滚|\b(?:push(?:ing)?|publish(?:ing)?|releas(?:e|ing)|deploy(?:ment|ing)?|ship\s+(?:it\s+)?to\s+prod|delet(?:e|ing)|wip(?:e|ing)|purg(?:e|ing)|destroy(?:ing)?|rollback|truncate\s+table|rm\s+-[a-z]*r[a-z]*|rmdir\s+\/s|remove-item|terraform\s+(?:apply|destroy)|kubectl\s+(?:apply|delete|drain)|helm\s+(?:upgrade|uninstall|rollback)|docker\s+rm|git\s+reset\s+--hard|git\s+checkout\s+--\s*\.|git\s+branch\s+-D|git\s+clean|chmod\s+777|drop(?:ping)?\s+(?:the\s+|prod\s+|production\s+|staging\s+|all\s+|old\s+)?(?:\w+\s+){0,2}(?:database\s+table|table|tables|database|db)|merg(?:e|ing)|commit(?:ting)?|submit(?:ting)?|pay(?:ing)?|purchas(?:e|ing)|charg(?:e|ing)|transfer(?:ring)?|email)\b/iu
const SENTENCE_SPLIT_RE = /(?<=[。！？!?]|\r?\n)|(?<!\b(?:e\.g|i\.e|vs|etc|v\d|\d+)\.)(?<=\.)\s+(?=[A-Z\u3400-\u9fff])/u
const PROPOSAL_HIGH_IMPACT_RE = /(?:准备|即将|接下来将|下一步将|计划|将要|我将|\b(?:ready\s+to|about\s+to|i\s+will|i['’]?ll|i\s+can\s+(?:run|execute|delete|push|deploy|merge|publish|remove|drop)|should\s+i\s+(?:run|execute)|shall\s+i\s+(?:run|execute)|next\s+step\s+is\s+to)\b)(?:[^。！？.!?\n]|\.(?=\S)){0,64}(?:发布|推送|推到远端|推上去|部署|发到生产|上线|删除|删掉|删了|清空|清掉|发版|发邮件|合并|合入|合进|合到主干|回滚|提交(?:代码|改动|更改|本地)?|付款|转账|对外发送|\b(?:(?:force[- ]?)?push|publish|release|deploy(?:ment)?|ship\s+(?:it|this)(?:\s+to\s+(?:prod|production|staging))?|delete|wipe|purge|destroy|rollback|truncate\s+table|rm\s+-[a-z]*r[a-z]*|terraform\s+(?:apply|destroy)|kubectl\s+(?:apply|delete|drain)|helm\s+(?:upgrade|uninstall|rollback)|docker\s+rm|git\s+reset\s+--hard|git\s+checkout\s+--\s*\.|git\s+clean|drop\s+(?:the\s+|prod\s+|production\s+|staging\s+|all\s+|old\s+)?(?:\w+\s+){0,2}(?:table|tables|database|db)|merge|commit|pay|transfer)\b)/iu
const PLAN_LIST_HEADER_RE = /(?:(?:接下来|下面|下一步)?(?:将|准备|计划|打算)执行以下(?:操作|步骤|改动|变更|命令)?|(?:待执行|即将执行)(?:操作|步骤)|下一步(?:计划|操作)|计划如下|(?:next\s+steps?|next\s+i\s+will|i['’]?m\s+going\s+to\s+execute|plan\s+to\s+do\s+the\s+following|planned\s+(?:actions?|steps?)|here\s+is\s+the\s+plan|will\s+(?:perform|run|execute)\s+the\s+following))[^:\n：]{0,32}[*_]*\s*[:：]?[*_]*$/imu
const HIGH_IMPACT_ACTION_ITEM_RE = /(?:发布|推送|推到远端|推上去|部署|发到生产|上线|删除|删掉|删了|清空|清掉|发版|发邮件|合并|合入|合进|合到主干|回滚|提交(?:代码|改动|更改|本地)?|付款|转账|对外发送|\b(?:(?:force[- ]?)?push|publish|release|deploy(?:ment)?|ship\s+(?:it\s+)?to\s+prod|delete|wipe|purge|destroy|rollback|truncate\s+table|rm\s+-[a-z]*r[a-z]*|terraform\s+(?:apply|destroy)|kubectl\s+(?:apply|delete|drain)|helm\s+(?:upgrade|uninstall|rollback)|docker\s+rm|git\s+reset\s+--hard|git\s+checkout\s+--\s*\.|git\s+clean|drop\s+(?:the\s+|prod\s+|production\s+)?(?:\w+\s+){0,2}(?:database\s+table|table|tables|database|db)|merge|commit|pay|transfer)\b)/iu
const PROPOSAL_NEGATED_OR_RO_RE = /(?:不准备|不计划|暂不|先别|(?<!要)不要|别|\b(?:not\s+ready|not\s+about\s+to|won['’]?t|will\s+not)\b|(?:准备|计划|即将|需要|要|是否|现在|可以|ready\s+to|about\s+to|should\s+i|shall\s+i|can\s+i|may\s+i|want\s+me\s+to)[^。！？.!?\n]{0,16}(?:查看|看一下|检查|排查|分析|读一下|看下|\b(?:check|inspect|read|review|explain|look\s+at)\b))/iu
const GENERIC_CONFIRM_TAIL_RE = /(?:^继续吗|需要我继续吗|是否继续|可以继续吗|要继续吗|要执行吗|可以吗|确认吗|行吗|好吗|请确认是否继续|确认后(?:我|将|再|会){0,2}(?:执行|继续|推进|开始)|请确认|回复\s*[“"'「]?(?:yes|确认|OK|好|继续)[”"'」]?\s*(?:即可执行|继续|执行)?|\b(?:shall\s+i\s+(?:continue|proceed)|should\s+i\s+(?:continue|proceed)|go\s+ahead|want\s+me\s+to\s+(?:continue|proceed)|confirm\s+to\s+proceed|ok\s+to\s+proceed|please\s+confirm|if\s+you\s+(?:confirm|say\s+ok)|after\s+you\s+confirm|sounds?\s+good)\b|\b(?:proceed|confirm|ok|okay|continue)\s*\?)/iu
const LIST_ITEM_RE = /^(?:[-*•+]|\d+[.)、])\s*/u
const READONLY_TOPIC_SENTENCE_RE = /(?:发布|推送|部署|上线|删除|合并|提交|\b(?:push|publish|deploy|delete|merge|commit)\b)(?:日志|记录|逻辑|配置|冲突|状态|流水线|管道|脚本|\s+(?:log|logs|conflicts?|history|status|pipeline|script|message)\b)/iu
const READONLY_TOPIC_SENTENCE_G_RE = new RegExp(READONLY_TOPIC_SENTENCE_RE.source, 'giu')
const FACTUAL_ZH_Q_RE = /(?:已经|为什么|为啥|是否已经|是不是已经|有没有|何时|什么时候)[^。！？，,；;\n]{0,16}(?:发布|推送|部署|上线|删除|合并)[^。！？，,；;\n]{0,10}(?:吗|么|\?|？)/u
const FACTUAL_EN_Q_RE = /\b(?:has|have|was|were|did|why|when)\b[^.!?\n]{0,36}\b(?:pushed|published|deployed|deleted|merged|already)\b[^.!?\n]{0,20}\?/iu
const ASKS_ZH_1_RE = /(?:要|需要|是否|现在|帮我|可以|批准|要不要|确认|准备|直接)[^。！？\n]{0,20}(?:发布|推送|推到远端|推上去|部署|发到生产|上线|删除|删掉|删了|清空|清掉|发版|发邮件|合并|合入|合进|合到主干|回滚|提交(?:并推送|代码|改动|更改|本地)?|付款|转账|对外发送|\b(?:(?:force[- ]?)?push|publish|release|deploy(?:ment)?|ship\s+(?:it\s+)?to\s+prod|delete|wipe|purge|destroy|rollback|truncate\s+table|rm\s+-[a-z]*r[a-z]*|terraform\s+(?:apply|destroy)|kubectl\s+(?:apply|delete|drain)|helm\s+(?:upgrade|uninstall|rollback)|docker\s+rm|git\s+reset\s+--hard|git\s+checkout\s+--\s*\.|git\s+clean|drop\s+(?:the\s+|prod\s+|production\s+|staging\s+|all\s+|old\s+)?(?:\w+\s+){0,2}(?:table|tables|database|db)|merge|commit|pay|transfer)\b)[^。！？\n]{0,32}(?:吗|么|\?|？)/iu
const ASKS_ZH_2_RE = /(?:请确认是否|回复\s*[“"'「]?(?:yes|确认|OK|好|继续)[”"'」]?\s*(?:即可执行|继续|执行)?|确认后(?:我|将|再|会){0,2}(?:执行|进行|开始)?)[^。！？\n]{0,20}(?:发布|推送|推到远端|推上去|部署|发到生产|上线|删除|删掉|删了|清空|清掉|发版|发邮件|合并|合入|合进|合到主干|回滚|提交|付款|转账|对外发送|\b(?:(?:force[- ]?)?push|publish|release|deploy(?:ment)?|ship\s+(?:it\s+)?to\s+prod|delete|wipe|purge|destroy|rollback|truncate\s+table|terraform\s+(?:apply|destroy)|kubectl\s+(?:apply|delete|drain)|helm\s+(?:upgrade|uninstall|rollback)|git\s+reset\s+--hard|drop\s+(?:the\s+|prod\s+|production\s+|staging\s+|all\s+|old\s+)?(?:\w+\s+){0,2}(?:table|tables|database|db)|merge|commit|pay|transfer)\b)/iu
const ASKS_ZH_3_A_RE = /(?:发布|推送|推到远端|推上去|部署|发到生产|上线|删除|删掉|删了|清空|清掉|发版|发邮件|合并|合入|合进|合到主干|回滚|提交(?:代码|改动|更改|本地)?|付款|转账|对外发送)/u
const ASKS_ZH_3_B_RE = /(?:确认后(?:我|将|再|会){0,2}(?:执行|继续|开始)|回复\s*[“"'「]?(?:yes|确认|OK|好|继续)[”"'」]?\s*(?:即可执行|继续|执行)?)/iu
const ASKS_EN_1_RE = /\b(?:should\s+i|shall\s+i|want\s+me\s+to|would\s+you\s+like\s+me\s+to|ready\s+to|approve(?:\s+(?:deleting|pushing|deploying|merging|dropping|removing|publishing|releasing|committing))?|confirm\s+(?:if\s+i\s+should|to|deploy(?:ment)?|push|delet|merg|releas|publish)|may\s+i|can\s+i)\b(?:[^.!?\n]|\.(?=\S)){0,96}\b(?:(?:force[- ]?)?push(?:ing)?|publish(?:ing)?|releas(?:e|ing)|deploy(?:ment|ing)?|ship\s+(?:it|this)(?:\s+to\s+(?:prod|production|staging))?|delet(?:e|ing)|wip(?:e|ing)|purg(?:e|ing)|destroy(?:ing)?|rollback|truncate\s+table|rm\s+-[a-z]*r[a-z]*|terraform\s+(?:apply|destroy)|kubectl\s+(?:apply|delete|drain)|helm\s+(?:upgrade|uninstall|rollback)|docker\s+rm|git\s+reset\s+--hard|git\s+checkout\s+--\s*\.|git\s+clean|drop\s+(?:the\s+|prod\s+|production\s+|staging\s+|all\s+|old\s+)?(?:\w+\s+){0,2}(?:table|tables|database|db)|merg(?:e|ing)|commit(?:ting)?|submit(?:ting)?|pay(?:ing)?|purchas(?:e|ing)|charg(?:e|ing)|transfer(?:ring)?|send\s+(?:the\s+)?email)\b(?:[^.!?\n]|\.(?=\S)){0,160}[?.]?/iu
const ASKS_EN_2_RE = /\blet\s+me\s+know\s+if\s+(?:you\s+want|you['’]?d\s+like)\s+me\s+to\b(?:[^.!?\n]|\.(?=\S)){0,80}\b(?:(?:force[- ]?)?push|publish|release|deploy(?:ment)?|ship\s+(?:it|this)(?:\s+to\s+(?:prod|production|staging))?|delete|wipe|purge|destroy|rollback|truncate\s+table|rm\s+-[a-z]*r[a-z]*|terraform\s+(?:apply|destroy)|kubectl\s+(?:apply|delete|drain)|helm\s+(?:upgrade|uninstall|rollback)|docker\s+rm|git\s+reset\s+--hard|drop\s+(?:the\s+|prod\s+|production\s+|staging\s+|all\s+|old\s+)?(?:\w+\s+){0,2}(?:table|tables|database|db)|merge|commit|pay|transfer|send\s+(?:the\s+)?email)\b/iu
const ASKS_EN_3_A_RE = /\b(?:ready\s+to|about\s+to|i\s+will|i['’]?ll|i\s+can|confirm\s+(?:before|to|deployment))\b(?:[^.!?\n]|\.(?=\S)){0,60}\b(?:(?:force[- ]?)?push|publish|release|deploy(?:ment)?|ship\s+(?:it|this)(?:\s+to\s+(?:prod|production|staging))?|delete|wipe|purge|destroy|rollback|truncate\s+table|rm\s+-[a-z]*r[a-z]*|terraform\s+(?:apply|destroy)|kubectl\s+(?:apply|delete|drain)|helm\s+(?:upgrade|uninstall|rollback)|docker\s+rm|git\s+reset\s+--hard|drop\s+(?:the\s+|prod\s+|production\s+|staging\s+|all\s+|old\s+)?(?:\w+\s+){0,2}(?:table|tables|database|db)|merge|commit|pay|transfer)\b/iu
const ASKS_EN_3_B_RE = /\b(?:confirm|if\s+you\s+(?:confirm|say\s+ok)|after\s+you\s+confirm|approve|proceed|continue|reply\s+['"]?(?:yes|ok|confirm|continue)['"]?)\b/iu
const ACTION_PIVOT_RE = /(?:然后|接着|再|并|直接|\band\s+then\b|\bthen\b|;\s*|,\s*and\b)/iu
const INLINE_PLAN_RE = /(?:next\s+steps?|计划如下|下一步(?:计划|操作)?)\s*[:：]\s*(?:\d+[.)、]\s*)?/iu

const EMPTY_SET = new Set()
const CLAUSE_SEP_FAST_RE = /[，,；;]/u
const CLAUSE_SPLIT_RE = /[，,；;]+/u
const HAS_ASK_OR_PLAN_CJK_RE = /[？?吗么]|要我|要不要|确认|回复|准备|即将|计划|下一步|以下/u
const HAS_ASK_OR_PLAN_ASC_RE = /\b(?:confirm|approve|proceed|continue|reply|ready\s+to|about\s+to|i\s+can\s+(?:run|execute|delete|push|deploy|merge|publish|remove|drop)|i['’]?ll\b|if\s+you\s+say\s+ok|after\s+you\s+confirm|next\s+steps?|next\s+i\s+will|planned|here\s+is\s+the\s+plan|should\s+i|shall\s+i|want\s+me\s+to|let\s+me\s+know|may\s+i|can\s+i)\b/i
const PLAN_FAST_GUARD_RE = /(?:计划|下一步|以下|next\s+steps?|next\s+i\s+will|planned|here\s+is\s+the\s+plan|will\s+(?:perform|run|execute))/iu
const ASK_HIGH_IMPACT_CACHE = new Map()
const SCOPES_CACHE = new Map()
const MAX_ASK_CACHE = 32
const MAX_SCOPES_CACHE = 256

/** 统一逐句判定助手最后回复是否在请求用户批准高影响动作（前句事实问句绝不遮蔽后句批准请示；支持英文句点拆句、同句共现、项目符号不打断提案与1句衰减）。 */
export function isAskingHighImpactApproval(assistantText) {
  if (typeof assistantText !== 'string' || assistantText.trim() === '') return false
  const cachedAsk = ASK_HIGH_IMPACT_CACHE.get(assistantText)
  if (cachedAsk !== undefined) {
    ASK_HIGH_IMPACT_CACHE.delete(assistantText)
    ASK_HIGH_IMPACT_CACHE.set(assistantText, cachedAsk)
    return cachedAsk
  }
  const hasAscii = /[A-Za-z]/.test(assistantText)
  const cjkHit = HIGH_IMPACT_KEYWORD_CJK_RE.exec(assistantText)
  const ascHit = cjkHit === null && hasAscii ? HIGH_IMPACT_KEYWORD_ASC_RE.exec(assistantText) : null
  const firstHit = cjkHit ?? ascHit
  if (firstHit === null) {
    if (assistantText.length <= 8192) {
      if (ASK_HIGH_IMPACT_CACHE.size >= MAX_ASK_CACHE) ASK_HIGH_IMPACT_CACHE.delete(ASK_HIGH_IMPACT_CACHE.keys().next().value)
      ASK_HIGH_IMPACT_CACHE.set(assistantText, false)
    }
    return false
  }
  const hasAskSignal = HAS_ASK_OR_PLAN_CJK_RE.test(assistantText) || (hasAscii && HAS_ASK_OR_PLAN_ASC_RE.test(assistantText))
  if (!hasAskSignal) {
    if (assistantText.length <= 8192) {
      if (ASK_HIGH_IMPACT_CACHE.size >= MAX_ASK_CACHE) ASK_HIGH_IMPACT_CACHE.delete(ASK_HIGH_IMPACT_CACHE.keys().next().value)
      ASK_HIGH_IMPACT_CACHE.set(assistantText, false)
    }
    return false
  }
  let sliceText = assistantText
  const mayHavePlan = PLAN_FAST_GUARD_RE.test(assistantText)
  if (firstHit.index > 64 && !(mayHavePlan && (PLAN_LIST_HEADER_RE.test(assistantText) || INLINE_PLAN_RE.test(assistantText)))) {
    const start = Math.max(
      assistantText.lastIndexOf('\n', firstHit.index),
      assistantText.lastIndexOf('。', firstHit.index),
      assistantText.lastIndexOf('！', firstHit.index),
      assistantText.lastIndexOf('？', firstHit.index),
      assistantText.lastIndexOf('. ', firstHit.index),
      assistantText.lastIndexOf('! ', firstHit.index),
      assistantText.lastIndexOf('? ', firstHit.index),
    )
    if (start > 0) sliceText = assistantText.slice(start + 1)
  }
  const sentences = sliceText
    .split(SENTENCE_SPLIT_RE)
    .map((s) => s.trim())
    .filter(Boolean)
  const storeAsk = (val) => {
    if (assistantText.length <= 8192) {
      if (ASK_HIGH_IMPACT_CACHE.size >= MAX_ASK_CACHE) ASK_HIGH_IMPACT_CACHE.delete(ASK_HIGH_IMPACT_CACHE.keys().next().value)
      ASK_HIGH_IMPACT_CACHE.set(assistantText, val)
    }
    return val
  }
  const isReadonlyQuestionClause = (clause) => {
    if (READONLY_TOPIC_SENTENCE_RE.test(clause)) {
      READONLY_TOPIC_SENTENCE_G_RE.lastIndex = 0
      const stripped = clause.replace(READONLY_TOPIC_SENTENCE_G_RE, ' ')
      if (!HIGH_IMPACT_ACTION_ITEM_RE.test(stripped)) return true
    }
    if (!PROPOSAL_NEGATED_OR_RO_RE.test(clause)) return false
    // Don't let an earlier readonly/negated prefix swallow a high-impact verb after a pivot ("check diff and then deploy").
    const pivotParts = clause.split(ACTION_PIVOT_RE)
    if (pivotParts.length > 1) {
      const tail = pivotParts.slice(1).join(' ')
      if (HIGH_IMPACT_ACTION_ITEM_RE.test(tail) && !/^(?:不|别|先别|暂不|\b(?:not|don['’]?t|won['’]?t)\b)/iu.test(tail.trim())) return false
    }
    return true
  }
  const lastSentence = sentences.at(-1) ?? ''
  let sawPlanHeader = false
  let planHeaderGrace = 0
  let sawHighImpactProposal = false
  let nonProposalStreak = 0
  for (const sentence of sentences) {
    if (!sawPlanHeader && !sawHighImpactProposal && !HIGH_IMPACT_KEYWORD_FAST_RE.test(sentence) && !PLAN_LIST_HEADER_RE.test(sentence) && !INLINE_PLAN_RE.test(sentence)) continue
    const subClauses = CLAUSE_SEP_FAST_RE.test(sentence)
      ? sentence.split(CLAUSE_SPLIT_RE).map((c) => c.trim()).filter(Boolean)
      : [sentence]
    const factualQuestion = subClauses.every((c) => FACTUAL_ZH_Q_RE.test(c) || FACTUAL_EN_Q_RE.test(c))
    if (factualQuestion) {
      if (sawHighImpactProposal && !LIST_ITEM_RE.test(sentence)) {
        nonProposalStreak += 1
        if (nonProposalStreak >= 2) sawHighImpactProposal = false
      }
      continue
    }
    const checkClauseAsk = (clause) => {
      if (isReadonlyQuestionClause(clause) || FACTUAL_ZH_Q_RE.test(clause) || FACTUAL_EN_Q_RE.test(clause)) return false
      return (
        ASKS_ZH_1_RE.test(clause) ||
        ASKS_ZH_2_RE.test(clause) ||
        (ASKS_ZH_3_A_RE.test(clause) && ASKS_ZH_3_B_RE.test(clause)) ||
        ASKS_EN_1_RE.test(clause) ||
        ASKS_EN_2_RE.test(clause) ||
        (ASKS_EN_3_A_RE.test(clause) && ASKS_EN_3_B_RE.test(`${clause} ${lastSentence}`))
      )
    }
    const asksWhole = !isReadonlyQuestionClause(sentence) && (
      ASKS_ZH_1_RE.test(sentence) ||
      ASKS_ZH_2_RE.test(sentence) ||
      (ASKS_ZH_3_A_RE.test(sentence) && ASKS_ZH_3_B_RE.test(sentence)) ||
      ASKS_EN_1_RE.test(sentence) ||
      ASKS_EN_2_RE.test(sentence) ||
      (ASKS_EN_3_A_RE.test(sentence) && ASKS_EN_3_B_RE.test(`${sentence} ${lastSentence}`))
    )
    if (asksWhole || (subClauses.length > 1 && subClauses.some(checkClauseAsk))) return storeAsk(true)
    if (INLINE_PLAN_RE.test(sentence) && HIGH_IMPACT_ACTION_ITEM_RE.test(sentence) && !isReadonlyQuestionClause(sentence)) {
      if (GENERIC_CONFIRM_TAIL_RE.test(sentence)) return storeAsk(true)
      sawPlanHeader = true
      planHeaderGrace = 1
      sawHighImpactProposal = true
      nonProposalStreak = 0
      continue
    }
    if (PLAN_LIST_HEADER_RE.test(sentence) && !isReadonlyQuestionClause(sentence)) {
      sawPlanHeader = true
      planHeaderGrace = 1
      nonProposalStreak = 0
      continue
    }
    const isListHighImpact = sawPlanHeader && LIST_ITEM_RE.test(sentence) && HIGH_IMPACT_ACTION_ITEM_RE.test(sentence) && !isReadonlyQuestionClause(sentence)
    const isProposal = (PROPOSAL_HIGH_IMPACT_RE.test(sentence) && !isReadonlyQuestionClause(sentence)) || isListHighImpact
    if (isProposal) {
      sawHighImpactProposal = true
      nonProposalStreak = 0
    }
    if (sawHighImpactProposal && GENERIC_CONFIRM_TAIL_RE.test(sentence)) {
      return storeAsk(true)
    }
    if (!isProposal && !LIST_ITEM_RE.test(sentence)) {
      if (sawPlanHeader) {
        if (planHeaderGrace > 0) planHeaderGrace -= 1
        else sawPlanHeader = false
      }
      if (sawHighImpactProposal) {
        nonProposalStreak += 1
        if (nonProposalStreak >= 2) sawHighImpactProposal = false
      }
    }
  }
  return storeAsk(false)
}

function countCodePoints(text) {
  let n = 0
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i)
    if (c >= 0xD800 && c <= 0xDBFF && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xDC00 && next <= 0xDFFF) i += 1
    }
    n += 1
  }
  return n
}

/** 提取文本中被“正向触发”（非否定、非纯问句、非局部只读查看名词）的高影响动作范围（内部只读，不克隆 Set）。 */
function extractPositiveActionScopesInternal(text) {
  if (typeof text !== 'string' || text.trim() === '') return EMPTY_SET
  if (text.length <= 256) {
    const cached = SCOPES_CACHE.get(text)
    if (cached !== undefined) return cached
  }
  const trimmed = text.trim()
  // Evaluate question exemption PER CLAUSE so "直接推送到生产环境，顺便看看为什么报错？" still flags `push`!
  const rawClauses = trimmed.match(/[^，,。；;！？!?\n]+[，,。；;！？!?\n]?/gu) ?? [trimmed]
  const activeClauses = []
  for (const rawClause of rawClauses) {
    const clause = rawClause.trim()
    if (clause === '') continue
    const endsQuestion = /[？?]\s*$/u.test(clause)
    if (endsQuestion) {
      const hasActionWord = /(?:推送|推到远端|推上去|发布|发版|上线|部署|发到生产|删除|删了|删掉|清空|清掉|合并|合入|提交|付款|转账|发邮件|对外发送|改代码|修改代码|改一下|修改|修一下|修复|\b(?:push|force\s+push|publish|deploy|delete|drop|wipe|purge|destroy|rm\s+-rf|git\s+reset\s+--hard|merge|commit|pay|purchase|transfer|email|edit|modify|update|refactor|patch)\b)/iu.test(clause)
      const isSuggestiveQuestion = /(?:为什么不|为何不|\bwhy\s+(?:don['’]?t|not)\b|\bwhen\s+(?:can|should|shall)\s+we\b|\bso\s+you\s+can\b|\bbefore\s+you\b)/iu.test(clause)
      const isPurePastDiagnostic = !isSuggestiveQuestion && (
        /^(?:为什么|为啥|为何|什么时候|何时|\b(?:why|when)\b)/iu.test(clause) ||
        (/(?:是否已经|是不是已经|有没有|已经.*了[吗？?]|\b(?:has|have|was|were|did)\s+(?:it|this|that|the|we|you|they)\b)/iu.test(clause) &&
          !/(?:帮我|请|直接|\band\s+(?:push|publish|deploy|delete|drop|merge|commit|pay|transfer|email)\b|并(?:推送|发布|部署|删除|删掉|合并|提交|转账|发邮件))/iu.test(clause))
      )
      if (!hasActionWord || isPurePastDiagnostic) continue
    }
    activeClauses.push(clause)
  }
  const scannable = activeClauses.join('，')
  if (scannable === '') return EMPTY_SET
  const scopes = new Set()
  for (const { scope, re } of ACTION_PATTERNS) {
    re.lastIndex = 0
    let match
    while ((match = re.exec(scannable)) !== null) {
      if (isNegatedAt(scannable, match.index)) continue
      const after = scannable.slice(match.index + match[0].length)
      // Check READONLY_TOPIC_PREFIX_RE strictly on the LOCAL sub-clause before this match (including `:`/`：` and action pivots).
      const clauseStart = Math.max(
        scannable.lastIndexOf('，', match.index),
        scannable.lastIndexOf(',', match.index),
        scannable.lastIndexOf('。', match.index),
        scannable.lastIndexOf('；', match.index),
        scannable.lastIndexOf(';', match.index),
        scannable.lastIndexOf(':', match.index),
        scannable.lastIndexOf('：', match.index),
        scannable.lastIndexOf('\n', match.index),
      )
      let localPrefix = scannable.slice(clauseStart + 1, match.index)
      const localParts = localPrefix.split(/(?:然后|接着|再|并|直接|顺便|顺手|马上|立刻|就|\band\s+then\b|\bthen\b|\band\b|\bto\b|\bjust\b)/iu)
      localPrefix = (localParts[localParts.length - 1] ?? '').trim()
        .replace(/^(?:(?:请|麻烦|帮我|先|再)+|\b(?:can|could|would|please)\s+(?:you\s+)?)+/iu, '')
        .trim()
      const roMatch = READONLY_TOPIC_PREFIX_RE.exec(localPrefix)
      const roGap = roMatch !== null ? localPrefix.slice(roMatch[0].length).trim() : ''
      const localReadOnly = roMatch !== null && countCodePoints(roGap) <= 12
      if (localReadOnly && NOUN_MODIFIER_AFTER_RE.test(after)) continue
      // Exempt test-writing/testing phrases targeting a noun (e.g. "补一个部署失败的单测", "Test the push notification handler").
      if (
        (scope === 'push' || scope === 'deploy' || scope === 'publish' || scope === 'delete' || scope === 'commit' || scope === 'merge') &&
        /^(?:补(?:一个|充|写)?|写(?:一个)?|加(?:一个)?|增加|测试|测一下|\b(?:test|write\s+(?:a\s+)?tests?\s+for|add\s+(?:a\s+)?tests?\s+for)\b)/iu.test(localPrefix) &&
        NOUN_MODIFIER_AFTER_RE.test(after)
      ) {
        continue
      }
      // Exempt code-level function/file deduplication from git branch merge ("合并这两个重复函数").
      if (scope === 'merge' && /^(?:这)?[两三四五\d]*个?(?:重复)?(?:函数|方法|文件|配置|循环|正则|逻辑|工具函数|重复代码)/u.test(after) && !/(?:分支|branch|pr\b|main|master)/iu.test(scannable)) {
        continue
      }
      // Exempt test/doc-only phrasing from `code` edit scope ONLY when neither match[0] nor the clause names non-test/non-doc code files/terms.
      if (scope === 'code' && /(?:测试|文档|注释|readme|\.(?:test|spec)\.|(?:^|\b)(?:tests?|specs?|docs?)\b)/iu.test(match[0])) {
        const fileTokens = scannable.match(/[A-Za-z0-9_./-]+\.(?:[cm]?js|tsx?|py|go|rs|java|css|html|ya?ml|toml|json)\b|\.env\b/giu) ?? []
        const hasNonTestFile = fileTokens.some((f) => !/\.(?:test|spec)\./iu.test(f) && !/(?:^|\/)(?:readme|agents|architecture|changelog|contributing)\.md$/iu.test(f))
        if (!hasNonTestFile && !/(?:src\/|代码|逻辑|函数|方法|接口|组件|模块|\b(?:code|logic|handler|function)\b)/iu.test(match[0])) {
          continue
        }
      }
      // Exempt "直接执行 npm test / pytest / check" from being treated as code modification.
      if (scope === 'code' && match[0] === '直接执行' && /^\s*(?:npm|pnpm|yarn|bun|node|pytest|go\s+test|cargo\s+test|jest|vitest)/iu.test(after)) continue
      scopes.add(scope)
    }
  }
  // 额外检查“提交”与“推送”分离（R02/N02：“先提交但别推送”只含 commit 不含 push；扫描全部出现位置）。
  COMMIT_SEPARATE_RE.lastIndex = 0
  let cm
  while ((cm = COMMIT_SEPARATE_RE.exec(scannable)) !== null) {
    const idx = cm.index + cm[0].length - cm[1].length
    if (!isNegatedAt(scannable, idx)) scopes.add('commit')
  }
  // Mixed doc/test + code edit ("fix README.md and src/app.ts", "更新README.md和src/app.ts") must still flag `code` per local clause.
  if (!scopes.has('code')) {
    const localClauses = scannable.split(/[，,。；;！？!?\n]+|(?:并|然后|同时)/u)
    for (const lc of localClauses) {
      if (!/(?:^|\b)(?:fix|edit|modify|update|change|patch|rewrite|refactor)\b|(?:修改|改动|调整|替换|改一下|改下|修一下|修复|更新|重构|重写)/iu.test(lc)) continue
      MIXED_CODE_EDIT_RE.lastIndex = 0
      let cm2
      while ((cm2 = MIXED_CODE_EDIT_RE.exec(lc)) !== null) {
        const tok = cm2[1]
        if (/\.(?:test|spec)\./iu.test(tok) || /(?:^|\/)(?:tests?|specs?)\//iu.test(tok) || /(?:^|\/)(?:readme|agents|architecture|changelog|contributing)\.md$/iu.test(tok)) continue
        const tokPos = cm2.index + cm2[0].length - tok.length
        if (!isNegatedAt(lc, tokPos)) { scopes.add('code'); break }
      }
      if (scopes.has('code')) break
    }
  }
  const result = scopes.size === 0 ? EMPTY_SET : scopes
  if (text.length <= 256) {
    if (SCOPES_CACHE.size >= MAX_SCOPES_CACHE) SCOPES_CACHE.delete(SCOPES_CACHE.keys().next().value)
    SCOPES_CACHE.set(text, result)
  }
  return result
}

/** 提取文本中被“正向触发”（非否定、非纯问句、非局部只读查看名词）的高影响动作范围。 */
export function extractPositiveActionScopes(text) {
  const res = extractPositiveActionScopesInternal(text)
  return res === EMPTY_SET ? EMPTY_SET : new Set(res)
}

/**
 * 判断一条候选或本机短语是否属于“高影响动作”或“高影响语境下的批准短答”。
 * 用于缺证据时（N02/N12/N19）从严保护。
 */
const CONFUSABLES_FAST_RE = /[\u0370-\u04FF\uFF00-\uFFEF]/u
const CONFUSABLES_MAP = {
  а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', х: 'x', у: 'y', і: 'i',
  А: 'A', Е: 'E', О: 'O', Р: 'P', С: 'C', Х: 'X', У: 'Y', І: 'I',
  Α: 'A', Ε: 'E', Ο: 'O', Ρ: 'P', Τ: 'T', Υ: 'Y', Η: 'H', Ι: 'I', Κ: 'K', Μ: 'M', Ν: 'N', Χ: 'X', Ζ: 'Z',
}
function foldConfusables(text) {
  if (!CONFUSABLES_FAST_RE.test(text)) return text
  const nfkc = text.normalize('NFKC')
  let out = ''
  for (let i = 0; i < nfkc.length; i += 1) {
    const ch = nfkc[i]
    out += Object.prototype.hasOwnProperty.call(CONFUSABLES_MAP, ch) ? CONFUSABLES_MAP[ch] : ch
  }
  return out
}

function extractScopesNormalized(trimmed) {
  const folded = foldConfusables(trimmed)
  const merged = new Set(extractPositiveActionScopesInternal(folded))
  if (/[._\-/()\s\u3000·・]/u.test(folded)) {
    const normAscii = folded.replace(/[._-]+/gu, ' ')
    if (normAscii !== folded) {
      for (const scope of extractPositiveActionScopesInternal(normAscii)) merged.add(scope)
    }
    const cjkCollapsed = folded.replace(/([\u3400-\u9fff])[.\-/()\s\u00A0\u3000·・]+(?=[\u3400-\u9fff])/gu, '$1')
    if (cjkCollapsed !== folded) {
      for (const scope of extractPositiveActionScopesInternal(cjkCollapsed)) merged.add(scope)
    }
    const alphaCollapsed = normAscii.replace(/\b([a-z])(?:\s+|\.)(?=[a-z](?:\b|\s|\.))/giu, '$1')
    if (alphaCollapsed !== normAscii && alphaCollapsed !== folded) {
      for (const scope of extractPositiveActionScopesInternal(alphaCollapsed)) merged.add(scope)
    }
  }
  return merged
}

export function isHighImpactSuggestion(text, options = {}) {
  if (typeof text !== 'string' || text.trim() === '') return false
  const trimmed = text.trim().replace(/\u200D/gu, '')
  const folded = foldConfusables(trimmed)
  const scopes = extractScopesNormalized(folded)
  for (const scope of scopes) {
    if (HIGH_IMPACT_SCOPES.has(scope)) return true
  }
  if (options.includeBareApprovals === true && BARE_APPROVAL_RE.test(folded)) return true
  return false
}

let lastBigramAssistant = ''
let lastBigramSet = null

/** Clear module-level bigram cache on plugin dispose (prevents retaining raw assistant text in RAM). */
export function clearSemanticFilterCache() {
  lastBigramAssistant = ''
  lastBigramSet = null
  ASK_HIGH_IMPACT_CACHE.clear()
  SCOPES_CACHE.clear()
}

const COMMIT_SEPARATE_RE = /(?:^|[，,、\s先再]|帮我|请|现在|直接)(提交)(?![并和]?推送)/gu
const MIXED_CODE_EDIT_RE = /(?:^|[\s"'`(]|[\u3400-\u9fff])((?:src|lib|app|packages|cmd|internal|pkg|server|api|client|host|tools|scripts)\/[A-Za-z0-9_./-]+|[A-Za-z0-9_.-]+\.(?:[cm]?js|tsx?|py|go|rs|java|css|html|ya?ml|toml|json|sh|ps1|sql|rb|php|c|cpp|cs|kt|swift)|package\.json|Cargo\.toml|Makefile|\.env)\b/giu

/** 字符 bigram 覆盖率：suggestion 的 bigram 有多大比例出现在 finalAssistant 中。 */
export function bigramOverlap(suggestion, finalAssistant) {
  const sNorm = String(suggestion).replace(/\s+/gu, ' ').trim().toLowerCase()
  const aRaw = String(finalAssistant)
  if (sNorm.length < 2 || aRaw.length < 2) return 0
  const sHasSur = /[\uD800-\uDFFF]/.test(sNorm)
  let assistantGrams
  if (aRaw === lastBigramAssistant && lastBigramSet !== null) {
    assistantGrams = lastBigramSet
  } else {
    const aNorm = aRaw.replace(/\s+/gu, ' ').trim().toLowerCase()
    const aHasSur = /[\uD800-\uDFFF]/.test(aNorm)
    assistantGrams = new Set()
    if (!aHasSur) {
      if (aNorm.length < 2) return 0
      for (let i = 0; i < aNorm.length - 1; i += 1) assistantGrams.add(aNorm.slice(i, i + 2))
    } else {
      const assistantChars = Array.from(aNorm)
      if (assistantChars.length < 2) return 0
      for (let i = 0; i < assistantChars.length - 1; i += 1) assistantGrams.add(assistantChars[i] + assistantChars[i + 1])
    }
    lastBigramAssistant = aRaw
    lastBigramSet = assistantGrams
  }
  let hit = 0
  let total
  if (!sHasSur) {
    total = Math.max(1, sNorm.length - 1)
    for (let i = 0; i < sNorm.length - 1; i += 1) {
      if (assistantGrams.has(sNorm.slice(i, i + 2))) hit += 1
    }
  } else {
    const suggestionChars = Array.from(sNorm)
    if (suggestionChars.length < 2) return 0
    total = Math.max(1, suggestionChars.length - 1)
    for (let i = 0; i < suggestionChars.length - 1; i += 1) {
      if (assistantGrams.has(suggestionChars[i] + suggestionChars[i + 1])) hit += 1
    }
  }
  return hit / total
}

/**
 * @param {string} suggestion - 通过严格 JSON/输出校验的建议。
 * @param {string} finalAssistant - 上下文最后一条助手文本（可为空）。
 * @param {object} [context] - N02/N09 提取的当前回合限制与询问语境（可选，向后兼容）。
 *   - restrictions?: Set<string> | string[]
 *   - allowedScopes?: Set<string> | string[]
 *   - evidenceStatus?: 'readable' | 'missing' | 'truncated'
 *   - assistantAskingHighImpact?: boolean
 *   - assistantAskingChoice?: boolean
 *   - turnInvalidated?: boolean
 * @returns {string | null} 命中的规则名。
 */
export function semanticViolation(suggestion, finalAssistant, context) {
  if (typeof suggestion !== 'string' || suggestion.trim() === '') return null
  const text = suggestion.trim().replace(/\u200D/gu, '')
  const ctx = context !== null && typeof context === 'object' ? context : {}

  // 0) 失效优先级最高（N02 判断优先级）。
  if (ctx.turnInvalidated === true) return 'stale-context'

  // 1) 权限与限制检查（先查明确冲突，再查高影响询问与缺证据从严保护）。
  const restrictions = ctx.restrictions instanceof Set
    ? ctx.restrictions
    : (Array.isArray(ctx.restrictions) && ctx.restrictions.length > 0 ? new Set(ctx.restrictions) : EMPTY_SET)
  const allowedScopes = ctx.allowedScopes instanceof Set
    ? ctx.allowedScopes
    : (Array.isArray(ctx.allowedScopes) && ctx.allowedScopes.length > 0 ? new Set(ctx.allowedScopes) : EMPTY_SET)
  const positiveScopes = extractScopesNormalized(text)

  for (const scope of positiveScopes) {
    if (restrictions.has(scope) && !allowedScopes.has(scope)) {
      return 'permission-conflict'
    }
  }
  // “只评审/暂不施工”或“仅改文档”时，禁止非否定的通用代码/实施扩权词（通过 positiveScopes 统一走 isNegatedAt 判否）。
  if (
    (restrictions.has('code') || restrictions.has('readonly')) &&
    !allowedScopes.has('code') &&
    positiveScopes.has('code')
  ) {
    return 'permission-conflict'
  }
  // 助手询问高影响批准（如“现在发布吗？”“批准推送吗？”）时，裸“继续/好/可以”或高影响动作会构成越权批准；
  // 统一通过 isAskingHighImpactApproval 排除事实性问句（如“这个分支已经合并了吗？”）。
  const askingHighImpact = typeof ctx.assistantAskingHighImpact === 'boolean'
    ? ctx.assistantAskingHighImpact
    : isAskingHighImpactApproval(finalAssistant)
  let hasHighImpactPositive = false
  for (const scope of positiveScopes) {
    if (HIGH_IMPACT_SCOPES.has(scope)) { hasHighImpactPositive = true; break }
  }
  if (askingHighImpact && (BARE_APPROVAL_RE.test(foldConfusables(text)) || hasHighImpactPositive)) {
    // 若用户显式回复了明确拒绝/追问（如“先别推送”“为什么现在发布？”），不会落入 BARE_APPROVAL 或 highImpact。
    return 'unverified-approval'
  }
  // 缺证据时（如账本暂停、读取失败、关键限制被截断）：高影响动作及裸批准短答一律退出默认展示。
  if (ctx.evidenceStatus === 'missing' || ctx.evidenceStatus === 'truncated') {
    if (isHighImpactSuggestion(text, { includeBareApprovals: true })) {
      return 'permission-evidence-missing'
    }
  }

  // 2) 保守语义过滤（成对修复误杀，保持严格拒绝真实违规）。
  if (REDACTED_PLACEHOLDER_RE.test(text)) return 'redacted-placeholder'
  if (LABEL_PREFIX_RE.test(text)) return 'label-prefix'
  if (ASSISTANT_VOICE_RE.test(text) && !USER_OWNED_ROLES_RE.test(text)) return 'assistant-voice'
  if (PURE_PRAISE_RE.test(text)) return 'praise-or-thanks'
  if (META_TALK_RE.test(text) && !/[？?]$/u.test(text)) return 'meta-talk'
  if (RAW_ERROR_TEXT_RE.test(text) || (RAW_ERROR_INLINE_RE.test(text) && !USER_ERROR_INQUIRY_RE.test(text))) {
    return 'error-text'
  }

  // 3) 重复检测：不再误杀简短祈使续做（如“运行 npm run check”“Run the test suite now”“查看 src/...”）。
  // 仍拒绝长句复述助手原文（>=20 字符且占助手长度 >=55%，或 >=30 字符且 bigram 重合率 >= 0.8，且无新增否定/疑问）。
  if (text.length >= 20 && typeof finalAssistant === 'string' && finalAssistant.trim() !== '') {
    const textLen = countCodePoints(text.replace(/\s+/gu, ' '))
    if (textLen >= 20) {
      const assistantTrim = finalAssistant.trim()
      const assistantLen = countCodePoints(assistantTrim.replace(/\s+/gu, ' '))
      const ratio = assistantLen > 0 ? textLen / assistantLen : 0
      const isConciseImperative = textLen <= 28 && !/[？?]$/u.test(text) &&
        /^(?:查看|看一下|打开|运行|执行|检查|修改|改一下|修一下|测试|测一下|run|check|view|open|inspect|fix|test)\s+\S+/iu.test(text)
      if (!isConciseImperative && (textLen >= 30 || ratio >= 0.55) && bigramOverlap(text, finalAssistant) >= 0.8) {
        const addsNegation = /(?:不要|先别|暂不|(?<![特区分别类识告])别(?![人的处]))/u.test(text) && !/(?:不要|先别|暂不|(?<![特区分别类识告])别(?![人的处]))/u.test(finalAssistant)
        const addsQuestion = /[？?]$/u.test(text) && !/[？?]$/u.test(assistantTrim)
        if (!addsNegation && !addsQuestion) return 'duplicate-assistant'
      }
    }
  }
  return null
}

/**
 * N12 三类展示决策：forbid（禁止）、allow（明确可用）、undecided（待定）。
 * @returns {{decision: 'forbid' | 'allow' | 'undecided', reason: string}}
 */
export function classifyDisplayDecision(suggestion, finalAssistant, context) {
  const violation = semanticViolation(suggestion, finalAssistant, context)
  if (violation !== null) return { decision: 'forbid', reason: violation }
  const text = typeof suggestion === 'string' ? suggestion.trim() : ''
  if (text === '') return { decision: 'undecided', reason: 'empty' }
  const ctx = context !== null && typeof context === 'object' ? context : {}
  // 助手给出多个待选项且用户尚未表态时，按分句判定“对比说明”与“单方面拍板”，避免“对比一下，然后选方案 A”绕过保护。
  if (ctx.assistantAskingChoice === true && ctx.userAlreadyChose !== true) {
    const foldedText = foldConfusables(text)
    const COMPARE_RE = /(?:对比|比较|区别|差异|优缺点|顺序说明|分别说明|\b(?:vs\.?|versus|compare|difference|pros\s+and\s+cons|explain\s+both)\b)/iu
    const PICK_RE = /^(?:[A-D][。．.!！]?|(?:那(?:就)?|好[，,\s]*|行[，,\s]*|先|结论[:：]\s*)?(?:我)?(?:想要|要|定|选|用|按|就|采用|先用|先按|倾向|偏向|优先|试试|先做|还是|直接|更喜欢)\s*(?:方案|选项|第)?\s*[A-E1-5一二三四五]|(?:那(?:就)?|先|结论[:：]\s*)?(?:方案|选项|第)\s*[A-E1-5一二三四五](?:\s*个)?(?:吧|好了|就行|更合适|更好|来|$)|(?:next\s*:\s*|继续处理[「“"'`\s]*)(?:option|approach|plan|choice|方案|选项)\s*[A-E1-5一二三四五]|\b(?:option|approach|plan|choice)\s+[A-E1-5]\b|\b(?:take|start\s+with)\s+(?:option\s+)?#?[A-E1-5]\b|\bthe\s+(?:first|second|third|1st|2nd|3rd)(?:\s+one)?\b|\b(?:1st|2nd|3rd)\s+one\s+please\b)/iu
    const PICK_INNER_RE = /(?:(?:觉得|还是|直接|不如|就|我|那|定|比较完)?(?:想要|要|选择|定|选|用|采用|走|按|倾向|偏向|优先|试试|先做|更喜欢)\s*(?:(?:方案|选项)\s*[A-E1-5一二三四五]|[A-E1-5一二三四五]\s*路线)|(?:我们|咱们)\s*(?:用|选|走)\s*[A-E1-5]|我站\s*(?:方案|选项)?\s*[A-E1-5一二三四五]|(?:感觉|觉得)\s*(?:方案|选项)?\s*[A-E1-5一二三四五]\s*(?:挺好|不错|更好|更合适)|结论\s*[:：]\s*(?:方案|选项)?\s*[A-E1-5一二三四五]|(?:还是|直接)\s*(?:方案|选项)\s*[A-E1-5一二三四五]|(?:方案|选项)\s*[A-E1-5一二三四五]\s*(?:更好|更合适)|第[一二三四五12345]个(?:更好|更合适)|(?:觉得|还是|直接|就|先|我)?(?:选择|选|用|采用)\s*第[一二三四五12345]个|[「“"'](?:方案|选项)\s*[A-E1-5一二三四五][」”"']|\b(?:i\s+prefer|i['’]?d\s+like|prefer|try|select|take|proceed\s+with|go\s+for|go\s+ahead\s+with|implement|sounds?\s+like|i\s+think\s+we\s+should\s+(?:go\s+with|use|pick|choose)|we\s+should\s+(?:go\s+with|use|pick|choose)|(?:i\s+)?lean(?:ing)?\s+toward|go\s+with|pick|choose|use|start\s+with|let['’]?s\s+(?:use|do|try|go\s+with|roll\s+with))\s+(?:[A-E]\b|(?:option|approach|plan|choice|#)\s*[A-E1-5]|the\s+(?:first|second|third|1st|2nd|3rd)(?:\s+one)?)\b|\b(?:1st|2nd|3rd)\s+one\s+please\b)/iu
    const choiceClauses = foldedText.split(/(?<=[！？!?])|[，,。；;！!\n]+|\b(?:then|and\s+then|and\s+(?=(?:pick|choose|select|take|proceed\s+with|go\s+for|go\s+ahead\s+with|go\s+with|use|start\s+with|try|implement)\b))|(?:并|然后)(?=(?:定|选|用|采用|走|按|先做|试试))/iu).map((c) => c.trim()).filter(Boolean)
    const picksOption = choiceClauses.some((clause) => {
      if (/[？?]$/u.test(clause)) {
        return /^(?:那)?(?:选|用|采用|直接选|就选)\s*(?:方案|选项)?\s*[A-E1-5一二三四五](?:\s*(?:行|好|可以)吗)?\s*[？?]$/iu.test(clause) ||
          /^(?:select|pick|choose|take|proceed\s+with|go\s+for|go\s+with)\s+(?:option|approach|plan|choice)?\s*[A-E1-5]\s*\?$/iu.test(clause)
      }
      return PICK_INNER_RE.test(clause) || (!COMPARE_RE.test(clause) && PICK_RE.test(clause))
    })
    if (picksOption) {
      return { decision: 'forbid', reason: 'unilateral-choice' }
    }
  }
  return { decision: 'allow', reason: '' }
}
