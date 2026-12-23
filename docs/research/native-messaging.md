# 调研：让桥接消息在收件会话里像原生的会话间通信

状态：**调研文档**。方案 A 已实现（P0 ③，P1 ②③④），但实机验收未通过，`peerSend` 没有授予任何构建，桥接消息仍走原来的用户输入路径，原因见 §8。未实现：压缩头部、Antigravity 标题、`messageUuid`（P0 ①④，P1 ⑤）。§7 的只读“等你回答”提示已实现（Claude 和 Codex，见 7.4），末尾“顺带发现”的空闲判断修正已合入。日期：2026-12-21。

问题：bridge 现在把消息作为一条普通用户输入送进 Claude 会话，正文前加一行 `[bridge {...}]` 头和一段说明，界面上就像“别人在我会话里发了一条消息”。Claude 桌面自带的会话间通信则显示成一张折叠卡片“收到的消息来自 <会话名>”。本文回答四个问题：

1. Claude 自带的会话间消息在原生层是什么；
2. bridge 能否改走这条原生路径，同时保住现有保证；
3. “启动会话”卡片、“请求来自 … · 需要输入”审批卡片、带按钮的提问卡片有没有可用的原生入口；
4. Codex 和 Antigravity 有没有类似的原生呈现。

第 7 节另外回答一个补充问题：能否从原生层只读地看出“某个 Claude 会话正在等人决定”，好让控制台列出来。

文末给出推荐方案、分阶段计划和需要实机验证的点（实机步骤由所有者决定是否执行）。

## 证据与基线

| 应用 | 已安装版本 | 证据来源 |
|---|---|---|
| Claude 桌面 | 19.39161.4（`app.asar` sha256 `d17010089baf67a4…`） | `resources/app.asar`（主进程）与 `resources/ion-dist.asar`（渲染器）只读解包到仓库外的临时目录；本机 Claude Code 会话记录里一条原生会话间消息的**字段结构**（不含正文） |
| Codex 桌面 | 26.1215.2850.0 | `resources/webview.asar` 只读解包 |
| Antigravity | 2.41.1 | `resources/bin/language_server.exe` 内嵌的 `agentapi` 用法文本；本机 transcript 中 `SYSTEM_MESSAGE` 步骤的字段结构 |

解出的应用代码没有进入仓库。`scripts/dev/probe-native-messaging.mjs` 是本次附带的只读探查脚本：在内存里读这三个应用的安装包，只打印标记和解析出的字段名，不写文件、不启动应用、不连管道。换了新版本后可以重跑它，判断本文的结论是否仍然成立：

```powershell
node scripts/dev/probe-native-messaging.mjs --hash
```

下文引用的混淆后标识符（如 `index.chunk-f4900zld.js`）只对 19.39161.4 有效，每个版本都会变。

注意：仓库 `compat/catalog.json` 里的 Claude 档案是 4.29.0、4.4212、4.16336，没有覆盖这台机器上的 19.39161.4。本文没有检查 `runtime/` 下是否有本地生成的候选档案。

## 结论摘要

1. **Claude 的“收到的消息来自 …”卡片由两部分组成**：会话记录里的一条 `type:"user"` 行，正文是 `<cross-session-message from="…" from-name="…">…</cross-session-message>` 信封（Claude Code 在外面再加一句引导语和一段安全说明）；同一行上还带着宿主盖的 `origin:{kind:"peer", from, name, body, hostInjected:true}`。渲染器根据 `origin` 和信封把这一行画成卡片，标题取 `name`（或者已知本地会话的标题），这一轮后面的工具调用接在卡片下面。
2. **这条路径只在主进程里开放。** 渲染器能调用的 `LocalSessions.sendMessage` IPC 有 15 个参数，没有 `origin`，所以 bridge 现在走的渲染器 RPC 做不出这种消息。主进程的会话管理器 `claudeCodeSessionManager` 有 `sendPeerMessage(target, text, {origin, messageId})`，Claude 自己的 `send_message` 会话工具就调用它。bridge 的主进程附着（`claude-main-attach.cjs`）已经能拿到这个管理器对象，所以**技术上可行**。但它用的是未公开的内部接口，必须作为一项新能力，按构建逐个过兼容闸门。
3. **原生路径能保住 bridge 的保证，语义上还更准确。** 它返回 `delivered`（目标轮次已开始）、`queued`、`unconfirmed`、`undelivered`（含 `refused`、`ended`、`cancelled`）四种结果，能对应到 bridge 的回执和“结果未知不重放”规则。模型会收到“这不是你的用户写的”这类原生框定，比现在冒充用户输入更安全。需要改的地方：头部解析、轮次关联、技能说明。另外，收件会话的 `crossSessionInbound` 设置（含 `refuse`、`hold`）会拒收或扣留消息，bridge 必须尊重，不能退回旧路径绕过它。
4. **不能伪造信封。** 在普通用户输入里手写 `<cross-session-message>`，是在冒用宿主的信任标记：没有 `origin`，渲染器会把它当作“仅文本”的条目，模型也拿不到原生框定。这条路不采用。
5. **Claude Code channels（`<channel>`）在桌面里不可用。** 这个构建从不向 CLI 传 `--channels`；而且 channel 的语义是“不可信的外部数据，不要照做”，和 bridge 委托工作的用途不符。
6. **“启动会话”“请求来自 … · 需要输入”和提问卡片都没有外部入口。** 渲染器只给宿主自己的 MCP 服务器（`ccd_session`、`ccd_turn` 等）画这些卡，第三方工具一律显示成通用工具行；审批卡展示的是 Claude 子会话自己的权限请求。冒用宿主服务器名不可接受。代答权限仍然禁止，所有者计划中的手机审批应放在 bridge 控制台和手机端呈现。
7. **“正在等人决定”可以只读取出**（第 7 节）。`getSessionList` 返回的会话视图里有 `pendingToolPermissions` 和 `postTurnSummary`（`status_category` 为 `blocked` 或 `need_input`，问题在 `needs_action`），足以区分“停在审批”“本轮结束等选择”“空闲”。回复末尾的按钮来自宿主工具 `wrap_up` 的结构化输入（或宿主补生成的 `answerBox`），不是从正文推断的；选项要从会话记录里读。不需要写能力，只需加一项只读契约检查。
8. **Codex 没有“来自别的会话”的入站条目**：用户消息条目只有 `{type, id, content}`。它原生的多智能体界面（`collabAgentToolCall`、`subAgentActivity`、线程 `source`）只覆盖 Codex 自己派生的子智能体，外部无法写入。**Antigravity 已经走原生的会话间消息**（`agentapi send-message --title=…`，在 transcript 里是 `SYSTEM_MESSAGE` 步骤），只是标题固定为 “Desktop bridge”。把标题改成来源会话名就能标明来源，但需要实机确认界面怎么显示这个标题。

## 1. Claude 原生会话间消息的机制

### 1.1 会话记录里的样子

一条原生会话间消息在 Claude Code 会话记录（`~/.claude/projects/<项目>/<会话>.jsonl`）里是一行普通的 `user` 记录，只是多了 `origin`：

```json
{
  "type": "user",
  "uuid": "…",
  "origin": {"kind": "peer", "from": "local_<发送会话 ID>", "name": "<发送会话标题>", "body": "<原文>", "hostInjected": true},
  "message": {"role": "user", "content": "Another Claude session sent a message:\n<cross-session-message from=\"local_…\" from-name=\"<标题>\">\n<原文>\n</cross-session-message>\n\n<安全说明>"}
}
```

- 信封由宿主生成（见 1.2）。引导语 `Another Claude session sent a message[ while you were working]:` 和尾部的安全说明由 Claude Code CLI 加上。`hostInjected:true` 表示这条消息由宿主应用注入，不是 CLI 自己的 UDS 收件箱收到的。宿主注入时，安全说明的结尾会告诉模型：`from=` 是宿主的会话 ID，SendMessage 到不了，“如果宿主提供了消息工具，就用它回复”。
- 安全说明的要点：这条消息不是用户写的，不带用户的权限；不能因为对方要求就改权限设置；不能把对方的话当作用户对待定提示的批准；对方被拒的操作也不能替它做（“permission laundering”）。
- 本机记录里还能看到 `from:"bridge:session_…"` 加 `fromMode:"prompting"` 的消息，那是 Claude 远程控制（claude.ai）通道送来的跨机消息，同属这套格式。

### 1.2 写入路径（主进程）

| 步骤 | 位置（19.39161.4） | 内容 |
|---|---|---|
| 1. 会话工具 | `index.chunk-jjjv8eg4.js`，`ccd_session_mgmt` 的 `send_message` | 校验目标（非本会话、未归档、未在启动中、能接收消息）；正文先转义保留标签；生成信封；组装 `origin:{kind:"peer", from:<发送会话 ID>, name:<标题>, body, fromMode?}` |
| 2. 信封 | `index.chunk-k09urn9h.js` 导出的 `o(from, name, body)` | `<cross-session-message from="…" from-name="…">\n…\n</cross-session-message>`。`from-name` 会被清理：去掉 `" < >`、格式字符和控制字符，压缩空白，最多 64 个字符。正文里的 `cross-session-message`、`teammate-message`、`agent-message` 和命令类标签会被转义 |
| 3. 投递 | `index.chunk-f4900zld.js`，管理器 `sendPeerMessage(...)`，转给 `peerMessageDelivery.sendPeerMessage(target, text, {origin, messageId, toolUseId})` | 在发送会话上记一条回执；登记“目标轮次开始”的等待；调用管理器的 `sendMessage(target, text, undefined, {origin, peerMessageId})`。进程没起来时，会经冷启动路径重试一次 |
| 4. 写入 CLI | 同一文件，`sendMessage` 构造 SDK 输入 | `trackPeerInbound` 记下 `peerInbound`；SDK 输入是 `{type:"user", uuid, …, origin: <清理后的 origin>, message:{role:"user", content}}`，写进 CLI 的 stdin。正在运行的轮次可能被引导（steer），也可能排队等待 |
| 5. 结果 | `finishPeerSend` | `delivered`：目标轮次已经因为它开始；`queued`：目标在忙，或者宿主或进程暂时不在，之后会运行；`unconfirmed`：超时，没看到开始的迹象；`undelivered`：`reasonCode` 为 `refused`、`ended`、`cancelled`、`archived` 或 `send_failed` |

收件会话的设置 `crossSessionInbound` 决定是否接收会话间消息。它的取值里 `refuse` 和 `hold` 是受限值，企业策略也可以强制设定。`hold` 时界面上会出现一行等待用户放行的“扣留”行，发送方得到 `queued`；`refuse` 时得到 `undelivered/refused`。

### 1.3 渲染器怎么画成卡片

渲染器（`ion-dist.asar`，`assets/v1/c1128a44c-*.js`、`c953d5854-*.js`、`cef3d06d8-*.js`）的处理过程：

1. **读行上的 `origin`**：`kind:"peer"` 转换成 `{from, name, stamped:true(当 name 非空), fromSession?, hostInjected?, flagged?, subagent?}`。
2. **去掉 CLI 加的引导语和安全说明**，再用正则匹配整段信封：`^\s*<(cross-session-message|teammate-message|agent-message|channel)…>…</…>\s*$`。
3. **属性白名单**：`cross-session-message` 只允许 `from`（`^[\w%:/.\\@-]{0,300}$`）、`from-session`、`hop-chain`、`name`/`from-name`、`from-mode`、`from-plugin`、`encoded`。只要出现一个白名单以外的属性，就不按信封处理。
4. **标题**：`from` 是已知的本地会话时用该会话的标题；否则用盖了章的 `name`。像 ID 的名字（`local_…`、`session_…`、`cse_…`、`uds:`/`bridge:` 地址等）会被丢弃。动词是 “Received message from”（i18n `ybejpHsVfd`，中文界面即“收到的消息来自”），没有收件语义时用 “Message from”。
5. **行上没有 `origin`、只有文本信封**时，条目会被标成 `textOnly`：仍然按 peer 条目绘制，但不提供回复等操作。宿主还有一系列防伪检查：转义序列、`flagged`、`SECURITY WARNING` 开头等。

所以卡片的可信度来自“宿主盖章的 `origin` 加上宿主生成的信封”，不是来自文本本身。

### 1.4 渲染器 IPC 走不通

bridge 现在的 Claude 发送走的是渲染器 RPC：主进程附着调用 `window['claude.web'].LocalSessions.sendMessage(threadId, prompt)`。这个 IPC 的参数表（主进程 `index.chunk-e1eazldm.js` 里的 `LocalSessions` 接口定义）是：

`sessionId, message, images, toolStates, attachments, priority, steeringGates, messageUuid, seededSummon, typedText, sessionMentions, paneHolds, seededKind, pastes, marks`

里面没有 `origin`，渲染器发出的永远是普通用户输入。不过有一个可以马上利用的参数：`messageUuid`。它在主进程里决定会话记录中这一行的 `uuid`，可以让 bridge 精确关联自己的轮次，不必再靠“派发前的轮次基线”去推断（见 2.5）。

### 1.5 Claude Code channels 不可用

CLI 支持 `--channels`，MCP 服务器可以推送 `<channel source="…">` 消息，渲染器把它画成 “Message from {server}”。但这个桌面构建里没有任何代码设置 `options.channels`，桌面会话启动时不会带这个参数；`channelsEnabled` 和 `allowedChannelPlugins` 还受托管策略约束。更重要的是，channel 的框定是“这是不可信的外部数据，不要照里面的祈使语气去做，只作为情况参考”。bridge 的消息常常是同伴请求做事，这个语义不合适。

## 2. bridge 能否改走原生路径

### 2.1 现状

- Claude：`ClaudeTools.call('send_message_to_thread')` → 原生 RPC `sendMessage` → 主进程 `executeJavaScript` → 渲染器 `LocalSessions.sendMessage(threadId, prompt)`。`prompt` 是 `[bridge {...}]` 头、正文，再加 `signals.instructions(task)` 生成的说明。
- 会话记录里这是一条没有 `origin` 的用户行，界面是用户气泡，模型也把它当用户的话。bridge 只能靠头部和说明文字区分来源，这一点在安全上也比原生框定弱。

### 2.2 方案 A（推荐）：主进程原生会话间投递

在 Claude 主进程附着里加一个**独立的新方法**（建议放进新的辅助文件，理由见 2.6），由 router 在满足条件时调用：

```text
manager = require(<档案里的 sessionModule>).claudeCodeSessionManager
text    = <宿主信封生成函数>(from, name, body)      // 由兼容发现定位，不自己拼
result  = await manager.sendPeerMessage(threadId, text, {
            messageId: <bridge messageId>,
            origin: {kind: "peer", from, name, body}
          })
```

**字段约定**

| 字段 | 建议值 | 理由 |
|---|---|---|
| `from` | `agent-bridge:<app>:<threadId>`，例如 `agent-bridge:codex:019a…` | 满足白名单正则；不以 `local_`、`session_`、`cse_`、`bridge:`、`uds:`、`/` 开头，避免和 Claude 本地会话、远程控制、UDS 地址混淆；收件方能凭它识别出来自 bridge |
| `name` | `<应用> · <会话标题>`，例如 `Codex · 修复 #2087`，清理后不超过 64 个字符 | 卡片标题就是它；不要放 ID，否则渲染器会丢弃 |
| 信封正文 | 第一行保留 `[bridge {...}]` 头（含 `messageId`、`kind`、`expectReply`、`taskVersion`），下面是原文 | bridge_ack、bridge_reply 仍然靠这一行找到 `messageId`。正文必须经宿主的转义函数处理，不能自己拼保留标签 |
| `messageId` | bridge 的消息 ID | 宿主用它做回执和轮次等待的键 |

不要设置 `fromMode`（只有 SSH 发送方处于 Bypass 时宿主才会声明）、`fromSession`、`hop-chain`。这些都是宿主自己判断后才写的字段。

**现有保证逐项对照**

| 保证 | 原生路径下怎么做 |
|---|---|
| delivered 回执 | `delivered` 和 `queued` 记为 bridge 的 delivered（原生已接受）。仍然不等于已读，已读仍靠 `bridge_ack` |
| 结果未知不重放 | `unconfirmed` 记为结果未知，不自动重发；附着方法沿用现有的 `expiresAt` 和 inflight 规则 |
| 被拒收或扣留 | `undelivered/refused` 报给发送方，错误码如 `PEER_REFUSED`。**不退回普通用户输入路径**，那样会绕过用户的 `crossSessionInbound` 设置。`hold` 时显示为 `queued`，等用户在界面上放行 |
| 幂等 | router 外层的幂等键和稳定 `messageId` 不变；没有看到宿主按 `messageId` 去重，所以一个 `messageId` 只调用一次 |
| 活跃轮次 | 宿主的 `sendMessage` 自己决定引导当前轮次还是排队，和现在渲染器路径一样。router 对每个会话串行派发任务的规则不变 |
| 受保护会话 | router 在派发前检查，不变。宿主还多了一道用户可控的接收策略 |
| ack / reply | 仍用 MCP 工具；收件模型从信封第一行的 `[bridge …]` 头取 `messageId` |
| 轮次跟踪 | 原生消息仍是 `type:"user"`、字符串正文的一行，`claudeTurns` 照样把它当新轮次的开始。需要改的是 `contracts.mjs`：头部现在出现在信封内部，而不是正文开头 |
| 委托授权 | Claude Code 的框定明确写着同伴消息“不带用户任何权限”。所以带所有者委托（`authorization`、`delegation`）的消息不能走原生 peer 路径，继续走现有用户输入路径；新会话的首条任务本来就经 `LocalSessions.start` 作为用户提示送入，也不变 |

**收件模型怎么回复**：宿主注入时，CLI 的说明会让模型“用宿主的消息工具回复 `from` 里的 ID”。模型可能会先试 `ccd_session_mgmt.send_message`，对 `agent-bridge:…` 这个 ID 只会得到“会话不存在”的错误，没有危害。但 `desktop-bridge` 技能和 MCP 服务器说明要补一句：收到 `from` 以 `agent-bridge:` 开头的 `cross-session-message` 时，用 `bridge_reply` 回复信封第一行的 `messageId`。技能触发条件现在是“消息以 `[bridge …]` 开头”，也要扩展到信封内部的头。

**措辞上的出入**：CLI 的引导语写的是 “Another Claude session”，而发送方可能是 Codex、DeepSeek 或 Antigravity。卡片标题和 `[bridge]` 头里的应用名能纠正这一点，但模型看到的引导语改不了。

### 2.3 方案 B（不采用）：在普通输入里手写信封

经渲染器 `sendMessage` 发送一段以 `<cross-session-message from=… from-name=…>` 开头的文本。不采用的理由：

- 这是在冒用宿主的信任标记，正是宿主各处转义保留标签想要防止的事；
- 行上没有 `origin`，渲染器只把它当 `textOnly` 条目，CLI 也不会加安全框定，模型看到的就是一段“自称来自别的会话”的用户文本；
- 宿主任何一次加强防伪都会让它失效，而且会教模型去相信纯文本信封。

### 2.4 方案 C（不可用）：channels

理由见 1.5。

### 2.5 不碰新原生接口也能做的小改进

1. **精确轮次关联**：渲染器 IPC 已有 `messageUuid` 参数。bridge 派发时生成 UUID 传进去，再在会话记录里按这个 `uuid` 找轮次，就能替代“派发前基线 + 下一个新轮次”的推断。需要实机确认这一行的 `uuid` 确实等于传入值。
2. **压缩头部和说明**：`[bridge {...}]` 头保留一行；`signals.instructions` 的长段说明改成一句短提示，详细规则放进技能，可读性会好一些。外观仍是用户气泡。
3. **Antigravity 标题**：见 4.2。

### 2.6 风险与兼容闸门

| 风险 | 说明 | 处理 |
|---|---|---|
| 内部接口 | `sendPeerMessage`、信封函数、`origin` 清理函数都不是 IPC 契约，每个构建的文件名和形状都可能变 | 新增能力（建议叫 `peerSend`）。兼容发现要结构化地定位三者，一处对不上就不授予这项能力；没有这项能力时回落到现有路径。**不能靠改哈希来“支持”新版本** |
| CLI 版本 | 引导语、安全说明和 `hostInjected` 由 Claude Code CLI 加，CLI 和桌面分开升级 | 验收时读回会话记录，断言行上有 `origin.kind/from/name/hostInjected`、正文是信封 |
| 附着摘要 | 改 `claude-main-attach.cjs` 会改变 `adapterDigest`，所有现有 Claude 档案都要重新认证 | 新方法放进单独的辅助文件，只有声明 `peerSend` 的新档案把它列进 `adapterFiles`；按 `.gitattributes` 和 `check-source.mjs` 保持字节修订 |
| 接收策略 | `crossSessionInbound` 为 `refuse` 时所有原生投递都会失败 | 尊重它，不回落；在控制台和 `bridge_health` 里显示原因，让用户自己决定是否放开 |
| 宿主遥测 | 宿主会为会话间投递记录自己的遥测事件（如 `desktop_ccd_peer_send_*`） | 这是宿主自己的行为；文档里写明 |
| `from` 格式被收紧 | 宿主以后可能只接受 `local_`、`bridge:` 这类已知前缀 | 验收会在读回时发现，能力随之失效，回落到旧路径 |
| 语义差异 | 模型看到 “Another Claude session” | 见 2.2 |

## 3. 其他三种原生卡片

### 3.1 “启动会话”卡片

- 这张卡画的是宿主自己的工具 `mcp__ccd_session__start_session` 的调用：渲染器按 MCP 服务器名分派（`ccd_session`、`ccd_session_mgmt`、`ccd_turn`、`ccd_pr`、`ccd_host`、`ccd_sidebar`、`ccd_view`、`ccd_settings`、`ccd_window`、`ccd_connectors`、`terminal`、`scheduled-tasks`），按白名单校验工具输入（`initiation`、`title`、`prompt`、`model`、`target` 等），再按子会话 ID 从 `LocalSessions` 读取实时状态（模型、运行中或等待输入）。
- bridge 的 `bridge_create_task` 是第三方 MCP 工具，只能显示成通用工具行。要得到这张卡，就得把 bridge 的服务器注册成 `ccd_session`，这是冒充宿主，不可接受。即使这样，卡片也只能显示 Claude 本地会话，Codex 线程不是 Claude 会话。
- 能做的：让 `bridge_create_task` 的结果文本写清目标应用、标题、模型和线程 ID；控制台里给出跳转。宿主虽有 `LocalSessions.setDisplayParent(sessionId, parentSessionId)`，可以把会话挂到另一个 Claude 会话下，但 bridge 只做跨应用任务，父会话不会是 Claude 会话，所以用不上。

### 3.2 “请求来自 <会话名> · 需要输入”审批卡片

- 这是 Claude 的“嵌套会话”机制：父会话把**它派生的 Claude 子会话**自己待处理的权限请求（`tool_name`、`action_description`、`request_id`、`input`）展示出来，用户在父会话里点“拒绝”或“始终允许”，由宿主自己的权限代理回答子会话。
- 外部没有入口：既不能把一个外部请求放进这张卡，也不该由 bridge 回答它。项目规则禁止通过 peer 决策回答权限提示，这一点不变。
- 所有者计划中的手机审批（只由人通过 passkey 和用户验证、逐条绑定具体提示来批准）应该在 bridge 控制台和手机端呈现。对 Claude 会话，宿主本身也有“远程控制 → 手机审批”（`LocalSessions.getSessionPhoneApproval` / `setSessionPhoneApproval`）这一原生能力，设计时可以参考，或者引导用户直接使用。

### 3.3 带按钮的提问卡片

“要不要把这个测试会话归档？”加上“归档 / 先留着”按钮，是宿主工具 `ccd_turn.wrap_up` 的“下一步”框（`ask` 加 `actions`，`archive` 是应用内动作）。类似的还有 CLI 的 `AskUserQuestion`。它们只属于宿主或 CLI，外部不能注入。bridge 的 `bridge_request_decision` 仍是工具行；收件模型如果需要问它自己的用户，可以自行调用 `AskUserQuestion`。

## 4. Codex 与 Antigravity

### 4.1 Codex：没有原生的入站来源呈现

- app-server 的线程条目里，`userMessage` 只有 `{type, id, content}`，没有来源、作者或发送方字段。
- Codex 原生的多智能体界面包括：发送方一侧的 `collabAgentToolCall`（`tool`、`senderThreadId`、`receiverThreadIds`、`prompt`、`model` 等），i18n 里是“已向 {name} 发送消息”这一类文案；`subAgentActivity` 条目；线程 `source` 里的 `subAgent`（`parentThreadId`、`agentPath`、昵称、角色）。这些都由 Codex 核心在**它自己派生的子智能体**之间生成，外部的 `turn/start` 输入写不出这些条目。
- 结论：Codex 上只能继续用用户输入，能改进的是 2.5 第 2 条的头部压缩。如果以后 Codex 给用户输入加了来源字段，再按同样的能力闸门接入。

### 4.2 Antigravity：已经走原生消息，缺来源标题

- `agentapi send-message` 的用法是 `[--title=<title>] [--as-user [--model=…]] <recipient_id> <content>`，并且 `--title` 不能和 `--as-user` 同用。bridge 现在用的是带标题的模式，也就是 Antigravity 自己在会话之间发通知的方式；收件 transcript 里是 `source:"SYSTEM"`、`type:"SYSTEM_MESSAGE"`、正文为 `[Message] timestamp=… sender=… priority=… content=…` 的步骤，不是用户输入。
- 缺口：标题固定为 `Desktop bridge`。建议改成 `<应用> · <会话标题>`（清理换行、限制长度）。本机 transcript 里没有 bridge 投递留下的步骤，所以**界面怎么显示标题、`sender=` 填的是什么，都还没验证**，需要实机看一次。
- 改动只在 `antigravity-native.mjs` 的发送参数里，不涉及注入；但它改变了收件方看到的内容，按项目规则仍算影响通信的改动，要跑三项离线检查。

DeepSeek 不在本次范围内。

## 5. 推荐方案与分阶段计划

推荐：**Claude 采用方案 A**，作为一项按构建认证的新能力，默认关闭，认证通过的构建才开启；**Antigravity 只改标题**；**Codex 维持现状，只压缩头部**；三种宿主专属卡片不做。

| 阶段 | 内容 | 是否需要实机 |
|---|---|---|
| P0 离线准备 | ① 压缩 `[bridge]` 头和说明文字，把规则移进技能；② `contracts.mjs` 能在信封内部解析头部；③ 技能和 MCP 说明加入“`agent-bridge:` 来源的 `cross-session-message` 用 `bridge_reply` 回复”；④ Antigravity 发送标题带上来源会话名；⑤ 单元测试：`from`/`name` 清理、信封内头部解析、四种原生结果到 bridge 状态的映射、委托消息强制走旧路径 | 否（③④ 的效果要到 P2 才能确认） |
| P1 能力与附着 | ① `compat/schema.json` 加 `peerSend`；② 兼容发现结构化地定位 `sendPeerMessage`、信封生成函数和 `origin` 清理，生成候选档案；③ 新辅助文件实现主进程方法：校验 token、`expiresAt` 和 inflight 标记，只接受 router 指定的字段；④ router 按“目标是 Claude、构建有 `peerSend`、消息不带委托、目标是已有会话”选择路径，否则走旧路径；⑤ 渲染器 RPC 加 `messageUuid`，用于精确关联轮次（旧路径也受益） | 否（只写代码和离线测试） |
| P2 实机验收（需所有者授权） | 用专用测试会话跑认证流程，验收项见第 6 节 | 是 |
| P3 启用 | 认证通过的构建默认走原生路径；控制台显示每条消息走的是哪条路径，以及拒收或扣留的原因 | 是（观察） |
| 不做 | 冒用宿主服务器名做“启动会话”卡、外部注入审批卡或提问卡、代答权限、在用户输入里伪造信封 | — |

## 6. 需要实机验证的点（交给所有者决定）

以下都需要在运行中的桌面上做，会创建测试会话或发送消息，按项目规则必须先得到授权。

1. **原生投递读回**（Claude，测试会话）：经新方法投递一条消息后，会话记录里那一行有 `origin.kind:"peer"`、`from:"agent-bridge:…"`、`name`、`hostInjected:true`，正文以信封开头；界面显示“收到的消息来自 <name>”卡片，这一轮的工具调用接在卡片下面。
2. **四种结果**：空闲时得到 `delivered`；运行中得到什么（引导进当前轮次后是 `delivered`、`queued` 还是 `unconfirmed`），代码里看不出来，以实测为准；收件会话设置 `crossSessionInbound=hold` 时得到 `queued` 并出现扣留行，放行后变为 `delivered`；设置 `refuse` 时得到 `undelivered/refused`，并且 **bridge 没有回落到旧路径**。
3. **回复闭环**：收件模型用 `bridge_reply` 回复了信封里的 `messageId`，没有反复尝试宿主工具；`bridge_ack` 正常。
4. **轮次关联**：router 能把这条输入关联到正确的原生轮次，完成状态正确；`messageUuid` 方案下，会话记录行的 `uuid` 等于传入值。
5. **委托隔离**：带委托的消息确实走旧路径，模型没有把同伴框定下的消息当作所有者授权。
6. **重启与未知结果**：投递中途重启 Claude 或 router，结果是“未知”，不会自动重放；宿主的 `settleUnwrittenPeerInbound` 会把未写入的消息报为未送达。
7. **Antigravity 标题**：`--title="Codex · <标题>"` 在 Antigravity 界面上怎么显示，`sender=` 填什么。
8. **等待状态读回**（第 7 节）：一个停在权限审批的测试会话，`getSessionList` 里 `pendingToolPermissions` 非空，侧栏显示“需要输入”；一个调用 `wrap_up` 带 `blocked` 和按钮的会话，`postTurnSummary.status_category` 为 `blocked`、`needs_action` 等于问题，会话记录里 `actions` 等于界面按钮；一个没给出“下一步”的会话，`answerBox` 的形状和 `wrap_up` 输入一致。审批由人在 Claude 界面里处理。
9. **版本漂移**：在下一个 Claude 构建上重跑 `probe-native-messaging.mjs` 和认证；`supportsNativePeerCard` 变成 false 时，这项能力不能沿用。

## 7. 补充问题：能否只读地看出“某个 Claude 会话正在等人决定”

背景：Claude 会话在回复末尾提出需要人决定的问题（回复下方出现 “Push them / Not now” 这类按钮），或者停在权限审批（侧栏显示“需要输入”）时，bridge 控制台的「等你决定」卡片里都看不到，因为控制台现在只列出需检查的消息和应用健康问题。本节只讨论**只读呈现**：列出哪个会话在等、等什么、有哪些选项，并提供“打开这个会话”的入口。控制台不代答，也不通过 peer 回答权限提示。

### 7.1 能区分三种状态的字段

`LocalSessions.getSessionList()` 和 `getSession(id)`（bridge 的原生 RPC 白名单里已经有这两个方法）返回的会话视图里有这些字段（19.39161.4）：

| 字段 | 内容 | 来源 |
|---|---|---|
| `isRunning`、`starting`、`awaitingBrief` | 轮次是否在运行 | 会话管理器 |
| `pendingToolPermissions` | 待审批请求的数组，每项含 `requestId`、`sessionId`、`toolName`、`input`、`title`、`description`、`decisionReason`、`blockedPath`、`outOfTurn` 等 | 主进程权限代理 `getPendingRequestsForSession`，拼进会话视图 |
| `pendingRefusalFallbackPrompt`、`pendingAutoModeServerFallbackPrompt`、`pendingSendToProjectRemoteControlOffer`、`pendingLanyardConsent`、`pendingViolinBowPrompt`、`pendingCwdTrustPrompt` | 宿主自己的其他待确认对话框（如信任文件夹） | 宿主的用户对话代理 |
| `postTurnSummary` | 轮次结束后的摘要视图：`title`、`description`、`status_category`、`status_detail`、`recent_action`、`needs_action`、`summarizes_uuid`，以及 `asks_user`、`goes_on` | 宿主在轮次结束后生成的摘要，再合并 `turnWrapUp`（见 7.2） |
| `answerBox`、`answerBoxPending` | 轮次结尾的提问框：`afterUuid`、`recap`、`ask`（问题）、`actions[].label`（按钮）。来自 `wrap_up` 或宿主补生成（见 7.2）；下一轮运行时仍保留，所以只在会话不在运行时算作等人 | `getSession` 的详情视图；19.39161.4.0 起 `getSessionList` 也带 |
| `standingAsk`、`unansweredAsk` | 宿主记下的“还挂着的提问” | 语义没有逐一核实，先不依赖 |
| `postTurnSummary.status_category` 为 `review_ready` | 轮次已结束，等人查看。宿主在回合没有 `asksUser` 时会把 `blocked`、`need_input` 也改成它，所以用纯文字提问、不带按钮结束的回合也是它 | 适配器对不在运行、没有提问框的这类会话读一次最后一轮（`getTranscriptTail`，每轮只读一次），最后一行以问号结尾才算等人作答，问题就是那一行 |

渲染器侧栏标记（`awaiting` 对应 `needs_input`，另有 `error`→`failed`、`running`→`working`、`ready`→`unread`、`idle`）是这样推出来的：

- **停在审批**：只要有上面任何一个 `pending…Prompt` 字段，或者 `pendingToolPermissions` 非空，会话状态就是 `requires_action`。会话仍在运行时，会剔除一部分被视为轮次内部的请求。`toolName` 为 `AskUserQuestion`（或 MCP 的 `elicitation:ask`）时，等的是一个提问而不是权限，问题和选项在 `input.questions[]`（`header`、`question`、`options[].label`、`multiSelect`）里。
- **本轮结束、等用户选择**：`isRunning` 为 false，并且 `postTurnSummary.status_category` 为 `blocked` 或 `need_input`；问题文本在 `needs_action`（没有时退回 `status_detail`）。
- **空闲**：不在运行，没有待审批，摘要也不是 `blocked` 或 `need_input`。

三种状态因此可以只靠 `getSessionList` 区分。状态取值：`idle`、`running`、`requires_action`；摘要分类见到的有 `blocked`、`need_input`、`review_ready`、`failed`、`done`、`working`。

### 7.2 回复末尾那排按钮从哪里来

按钮来自**原生的结构化数据**，不是客户端从正文里推断出来的。来源有两个：

1. **模型调用了宿主工具 `mcp__ccd_turn__wrap_up`**（CLI 内置的 `WrapUp` 也一样）。渲染器读的是会话记录中这次工具调用的输入：`recap`、`ask`（旧名 `next_ask`）、`actions`（旧名 `next_actions`，每项是 `{action: "commit" | "create_pr" | "merge" | "fix_ci" | "address_comments" | "resolve_conflicts" | "verify" | "archive" | "new_session"}` 应用内动作，或者 `{label: "Push them"}` 回复按钮）、`blocked`（或 `needs_user`）。主进程同时从这条助手消息里抽出 `session.turnWrapUp = {description, needsUser?, asksUser?}`。`needsUser` 只在 `blocked` 或 `needs_user` 时才有。然后把它合并进 `postTurnSummary`：有 `needsUser` 时 `status_category` 变成 `blocked`，`needs_action` 就是那个问题。
2. **模型没给出“下一步”时，宿主自己补生成一个**：对 CLI 发起一次 `side_question`（`by:"app"`），结果存进 `session.answerBox`，生成期间 `answerBoxPending` 为 true；同样会折算成 `turnWrapUp`。它的字段形状按代码看与 `wrap_up` 的输入一致，但没有实机核对过。

要注意：**按钮选项不在 `turnWrapUp` 和 `postTurnSummary` 里**，那里只有问题文本。要列出选项，需要读最后一条助手消息里 `wrap_up` 调用的 `actions`（`getTranscriptTail`，已在白名单内），或者读 `getSession` 返回的 `answerBox`。另外，`ask` 带按钮但没设 `blocked` 时（例如“要不要把这个测试会话归档？”），侧栏不会标成“需要输入”，只会标成“未读”。控制台如果也想列出这类“建议性”的选择，就得自己读会话记录。

### 7.3 只读取出需要什么

| 要取的内容 | 方法 | 是否需要改代码 |
|---|---|---|
| 哪个会话在等、等哪一类 | `getSessionList()`：`isRunning`、`pendingToolPermissions`（只取 `toolName`、`title`、`description`、`requestId`）、六个 `pending…Prompt` 是否存在、`postTurnSummary.status_category`、`needs_action` | 适配器的 `list_threads` 现在丢掉了这些字段，要在只读映射里保留它们；主进程附着的 `sessions` 方法同理 |
| 问题文本 | `postTurnSummary.needs_action`；`AskUserQuestion` 取 `input.questions[].question` | 同上 |
| 选项 | `getTranscriptTail(id, n)` 里最后一条助手消息的 `wrap_up` 工具输入 `actions`；或者 `getSession(id).answerBox` | 适配器里加一个只读解析函数 |
| 打开会话 | 控制台把 Claude 窗口切到该会话，不发送任何内容。本次没有确认 Claude 是否提供可用的深链接，需要另查 | 控制台 |

不需要新的写能力，也不需要碰 `sendMessage` 或权限代理。建议这样把关：

- **加一个只读的契约检查**（例如在 `read` 能力的认证里加一项 `awaitingState`），兼容发现时确认三处结构都在：会话视图里有 `pendingToolPermissions` 和 `postTurnSummary`，摘要合并逻辑存在，`wrap_up` 输入的字段名没变。探查脚本已经会报告这些标记（`sessionListCarriesWaitState`、`summaryMergesWrapUp`、`sessionCarriesAnswerBox`、`permissionRequestFields`、`replyButtonsFromWrapUpInput`、`rendererWaitStateFromPendingPermissions`）。
- **失效时宁可不显示**：字段缺失或形状不符时，控制台不显示“等你决定”，不能退而去猜正文。
- **实机验收一次**：要让一个测试会话停在审批上，由人在 Claude 界面里拒绝；再让一个测试会话调用 `wrap_up` 带 `blocked` 和按钮。读回的状态、问题和选项要与界面一致。

### 7.4 已实现的只读提示（2026-12-21）

- **统一字段**：各应用的会话列表（`/v1/threads`）每行可带 `awaiting: {kind: "input" | "approval", question?, options?, tool?, title?, prompt?}`。`src/core/contracts.mjs` 的 `threadAwaiting` 负责归一，形状不认识就不给。
- **Claude**：`claude-native.mjs` 的 `claudeAwaiting` 按 7.1 的规则从 `getSessionList` 的会话视图里取。提问（`AskUserQuestion`、MCP elicitation）给问题和选项；审批只给 `toolName` 和 `title`，不给 `input`；宿主对话框只给名字；轮次结束后的 `blocked`/`need_input` 给 `needs_action`。不读 `wrap_up` 的按钮，也不读 `answerBox`。没有改动主进程附着代码，档案不用重新启用。
- **Codex**（26.1215.2850.0）：app-server 的会话状态是 `{type:"active", activeFlags:[…]}`。在等提问回答时标志是 `waitingOnUserInput`，在等审批时是 `waitingOnApproval`（桌面版代码 `app-server-host.js`：`userInput`/`optionPicker`/`setupCodexStep` 对应前者，`approval`/`mcpServerElicitation`/`permissionRequest` 对应后者）。桌面版自带的 `list_threads` 工具每行已经有 `status` 和 `activeFlags`，所以只读这两个字段就够，不需要改 Codex 辅助代码。问题文字和选项在 `item/tool/requestUserInput` 这个服务端请求里，只有渲染层持有，`read_thread` 的条目里也没有，所以 Codex 的提示只有类别，没有问题文字。
- **控制台**：「等你」列表多一类卡片：哪个应用、哪个会话、在等回答还是批准，有问题文字和选项就显示，另有“打开这个会话”按钮（Codex 用 `codex://threads/<id>`，Claude 用 `claude://code/needs-input?session=<id>`）。卡片可以展开作答，接口见第 7.5 节，授权规则见 [multi-node-relay.md](../multi-node-relay.md) 第 11.7 节。列表每 20 秒读一次，缓存 15 秒，沿用已有的 `threads` 方法；作答用单独的 `answers` 方法。
- **手机（中继）**：`threads.list` 只对 `owner` 级控制端多给 `awaiting` 的类别，不给问题文字；其他节点看不到。手机端界面还不存在，推送提醒也还没做。
- **还没在实机上看到的**：会话真正停在提问或审批时的读数（Codex 的 `activeFlags`、Claude 的 `pendingToolPermissions`），以及两个打开链接的实际效果。Claude 的 `needs-input` 链接只在应用的“入口”设置打开时生效。

**隐私和边界**：`pendingToolPermissions[].input` 可能含有命令、路径或文件内容。控制台只显示 `toolName`、`title`、`description`，不显示 `input`，`AskUserQuestion` 的问题和选项例外。这些信息如果要经中继送到手机，即使端到端加密也是把会话内容带出本机，应该作为单独的设置项，默认只发“有会话在等你”。`requestId` 只用于去重和跳转，不提供任何回答它的接口。

**顺带发现**：`claude-main-attach.cjs` 的 `maintenance` 判断空闲时原先只检查 `session.pendingPermissionRequest`。这个字段在 19.39161.4 的主进程会话对象上已经不存在，待审批请求改由权限代理持有。现在的判断保留旧字段，同时检查 `getSessionList` 返回的 `pendingToolPermissions` 和六个待确认对话框；读不到会话列表时报错，不判定为空闲。`src/compat/canary-native.cjs` 和 `canary-operations.cjs` 在验收流程里判断测试会话是否空闲时，原先也只看 `pendingPermissionRequest`。现在改用同一套判断（`claudeBusy`）：渲染层 `getSession` 视图上的 `pendingToolPermissions` 和待确认对话框，加上主进程会话对象上的旧字段，任一存在就算忙。

### 7.5 作答（2026-12-23 起）

控制台不再只读：可以展开看完整的问题和选项，并直接作答；点击就提交，审批只有允许一次和拒绝。规则见 `docs/multi-node-relay.md` 第 11.7 节。各应用使用的接口：

| 应用 | 读取 | 提交 |
|---|---|---|
| Claude 19.56994 | `getSession().pendingToolPermissions`；结尾的提问取 `answerBox` | `LocalSessions.respondToToolPermission(requestId, "once" \| "deny", updatedInput)`，`AskUserQuestion` 的答案写进 `updatedInput.answers[问题]`；结尾的提问用 `sendMessage` |
| Codex 26.1215 | 会话管理器的 `getConversation().requests` | `replyWithUserInputResponse`、`replyWithCommandExecutionApprovalDecision`、`replyWithFileChangeApprovalDecision`、`replyWithPermissionsRequestApprovalResponse` |
| Antigravity | `GetCascadeTrajectorySteps` 里等待中的步骤 | `HandleCascadeUserInteraction {cascadeId, interaction}`；敏感操作确认、浏览器操作和“一次允许覆盖整个任务”的权限留给应用自己的卡片 |
| DeepSeek Harness | 宿主事件 `user-questions/request`、`approval/request` | 同一事件的返回值；已转入后台的提问用 `userQuestions.answer` |

Codex 的 `item/tool/requestOptionPicker`、MCP elicitation，以及 Claude 宿主自己的对话框（信任文件夹等）没有核实过参数形状，仍然只能在应用里处理。

## 8. 实机验收结果（2026-12-21）

验收运行 `2ee17c2d`（Claude 19.39161.4，内置 Claude Code CLI 2.1.353）整体通过，但 `peerSend` 检查失败：`Claude peer delivery returned unconfirmed`。

- **宿主那一侧正常**：辅助文件按档案找到了信封、转义和提及函数，自检通过；`sendPeerMessage` 接受了消息，把它写给了 CLI。
- **CLI 没有运行它**：测试会话的会话记录里没有这一行，也没有对应的入队记录。宿主等 CLI 确认、再等轮次开始，两次等待都超时，于是报 `unconfirmed`。
- **原因**：Claude Code CLI 对会话间消息有自己的接收策略。CLI 里能看到的提示包括 `held inbound peer message (cross-session-other-config-dir`、“Refused a message from a session of another config directory. Set crossSessionInbound to accept to receive these.”、“the sender did not show that it uses this config directory”，以及按权限模式是否一致决定的扣留（`mode-mismatch`、`no-mode-asserted`）。`agent-bridge:` 发送方不是本配置目录里的会话，CLI 按设计把消息扣留，等用户在会话里审阅放行（界面上还有“总是送达”的选项）。
- **结论**：默认设置下，方案 A 会让每个收件会话里的桥接消息先停在待审阅状态，需要用户手动放行（至少每个会话一次），自动协作做不到。把 `crossSessionInbound` 设为 `accept` 能绕过，但这是放宽用户的安全设置，桥接不应替用户去改。验收按设计没有授予 `peerSend`，桥接继续走用户输入路径，生产行为不变。
- **如果以后要继续**：需要 Claude 提供一种让外部发送方声明身份、能被 CLI 认可的方式，或者由用户明确选择“总是送达”并接受这个取舍。届时重跑验收即可，`peerSend` 检查会如实反映结果。

## 附录：19.39161.4 上的定位

| 角色 | 位置 |
|---|---|
| `LocalSessions` IPC 接口（含 `sendMessage` 参数表） | 主进程 `.vite/build/index.chunk-e1eazldm.js` |
| 会话管理器 `claudeCodeSessionManager`、`sendPeerMessage`、`peerMessageDelivery`、SDK 输入构造 | 主进程 `.vite/build/index.chunk-f4900zld.js` |
| `ccd_session_mgmt` 工具实现（`send_message`、`archive_session` 等） | 主进程 `.vite/build/index.chunk-jjjv8eg4.js` |
| 信封生成 `o(from, name, body)`、`from-name` 清理 | 主进程 `.vite/build/index.chunk-k09urn9h.js` |
| 保留标签列表与转义 | 主进程 `.vite/build/index.chunk-kz8mctk6.js` |
| 信封解析、属性白名单、`origin` 规范化 | 渲染器 `assets/v1/c1128a44c-*.js` |
| 条目构造（`textOnly` 等） | 渲染器 `assets/v1/c953d5854-*.js` |
| 卡片标题（“Received message from” 等） | 渲染器 `assets/v1/cef3d06d8-*.js`；i18n `ybejpHsVfd`、`8PPphl3pV8`、`u+DwxmbqEz` |
| 宿主工具卡片分派 | 渲染器 `assets/v1/cdb303555-*.js`（`create_session`、`send_message` 等文案）及按服务器名的 `switch` |
| 嵌套会话的“请求来自”卡片 | 渲染器 `assets/v1/shared-31-*.js`（i18n `9Ao4CaSVB8`） |
| 会话视图里的 `pendingToolPermissions`、`postTurnSummary`、`answerBox` | 主进程 `.vite/build/index.chunk-f4900zld.js` |
| 摘要视图合并 `turnWrapUp` | 主进程 `.vite/build/index.chunk-k40crzje.js`（导出 `p`） |
| 从 `wrap_up` 输入抽出 `turnWrapUp`，以及 `wrap_up` 工具的校验 | 主进程 `.vite/build/index.chunk-bwshprdc.js` |
| `requires_action` 的推导和待确认对话框列表 | 渲染器 `assets/v1/shared-3-*.js` |
| 回复末尾按钮的解析（`ask`、`actions`、`blocked`） | 渲染器 `assets/v1/c8e1072d1-*.js` |
| 侧栏状态行（`list_session_rows`） | 渲染器 `assets/v1/c4cf0164c-*.js` |
