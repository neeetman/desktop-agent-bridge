# 多机会话通信：中继与控制端协议

状态：**P0、P1 与 P2a（协议 2：版本协商、状态槽、提醒、统一请求与响应、命令执行结果、推送、控制端换密钥与恢复，以及手机控制端的协议和密钥核心）已实现并已部署**。手机控制端 PWA 界面与跨机决策（P2b）尚未实现。本文定义多台机器之间的会话通信、公网中继和手机控制端的协议与信任边界。实现时以本文为准；与本文冲突的改动应先修订本文。

本文中的主机名、地址均为示例（`relay.example.net`）。具体部署的服务器地址属于运维配置，不写入仓库。

## 1. 目标与非目标

目标：

- 不同机器上的 Claude、Codex、DeepSeek、Antigravity 会话之间可以发送消息、回复、请求和回答决策，语义与本机桥接一致。
- 机器之间不需要入站端口、公网 IP 或同一局域网；对方离线时消息暂存，上线后投递。
- 手机等控制端可以跨机器查看队列与投递时间线，并以“人”的身份回答决策、批准任务和管理消息。
- 中继服务器不被信任：它被攻破时只能丢弃或延迟消息，不能读取、篡改、伪造或重放。

非目标：

- 同一台机器上的同应用通信（Claude↔Claude、Codex↔Codex）继续使用各自 harness 的原生会话功能，不经过本协议。
- 不自动批准任何工具权限。节点、会话、委托和决策答案都不能批准；只有机器的主人看过那一条请求，并用通行密钥为它单独签名，才能从别处作答（第 11.7 节）。
- 不自动重放结果未知的原生派发。
- 不传输文件附件（以后可以扩展，见第 14 节）。

## 2. 角色与信任模型

```text
 机器 A                          relay.example.net                         机器 B
 会话 ─MCP─ peer-router ─ relay-link ══WSS══▶ 中继（密文邮箱、在线表、推送）◀══WSS══ relay-link ─ peer-router ─MCP─ 会话
                                                  ▲
                                                  ║ WSS + Web Push
                                              控制端（手机 PWA）
```

| 角色 | 实体 | 信任 | 持有的密钥 |
|---|---|---|---|
| 节点（node） | 每台桌面机的 router + relay-link | 名册内的节点互相信任其“作为 peer”的身份，不信任其人工授权 | Ed25519 签名密钥、X25519 加密密钥 |
| 控制端（controller） | 手机 PWA；建议另登记一个备用控制端 | 是名册的签发者，也是人工授权的唯一远程来源；但它在每台机器上能做什么，由那台机器在本地授予（第 11.5 节），默认只等同于一个普通 peer | passkey（WebAuthn，ES256）、设备签名密钥（ECDSA P-256）、设备加密密钥（X25519） |
| 中继（relay） | 公网服务器 | 不信任；只看到路由元数据 | TLS 证书；不持有任何会话密钥 |

一组由同一份名册联系起来的节点和控制端称为一个 **mesh**，以首版名册的哈希作为 `meshId`。

基本原则：

1. **权威状态在节点。** 每台机器的 router 仍是自己消息、任务、决策的唯一权威；中继只存未取走的密文，控制端只是视图和命令发起方。
2. **peer 内容不能产生人工授权。** 来自其他节点的消息一律标记来源节点。它和本机会话一样，可以协调任务、做决定和评审；超出这些的权限只来自收件机器上主人写的委托文件（第 11.6 节），消息内容不能携带或扩展委托。
3. **人工授权逐次签名。** 控制端的每次敏感操作都是一次用户验证（生物识别）后的 WebAuthn 签名，绑定到具体动作，不能挪用或重放。
4. **主人权限由每台机器在本地授予。** 进入名册只说明控制端是这个 mesh 的成员，不代表它能读这台机器的全部会话或执行命令。节点无法从签名看出 passkey 是硬件、iCloud 钥匙串还是软件实现，所以只有在这台机器上运行本地命令，才能把某个控制端提升为主人级别；名册、中继和任何远程内容都不能做到这一点。

## 3. 编码约定

- 所有签名和哈希的输入都是 canonical JSON：对象键按字典序排列，省略 `undefined`，与 `src/core/contracts.mjs` 的 `canonicalJson` 一致；数值只使用整数，时间使用毫秒整数或 ISO 8601 字符串。
- 二进制字段使用无填充 base64url，字段名以 `B64` 结尾以示区分时可省略后缀。
- `sha256(x)` 指对 canonical JSON 的 UTF-8 字节做 SHA-256。
- 允许的时钟偏差为 ±5 分钟；超出时节点拒绝带过期时间的命令并报告 `CLOCK_SKEW`。

## 4. 身份与名册

### 4.1 节点身份

节点首次启用多机功能时生成：

```json
{
  "nodeId": "n_<base32(sha256(signPub))[0:26]>",
  "name": "desk",
  "signPub": "<Ed25519 公钥>",
  "boxPub": "<X25519 公钥>"
}
```

私钥存放在 `runtime/relay/identity.json`，文件只允许当前 Windows 用户访问，并用 DPAPI（当前用户范围）加密私钥字段。私钥不进 Git，不上传中继，不在日志或控制台中打印。

### 4.2 控制端身份

控制端在 PWA 中生成：

- **passkey**：WebAuthn 凭证（ES256），用于人工授权和签发名册。每次使用都要求用户验证（UV）。
- **设备签名密钥**：WebCrypto 生成的 ECDSA P-256 密钥，`extractable:false`，存于 IndexedDB。用于中继登录和只读查询，不需要每次生物识别。
- **设备加密密钥**：X25519，`extractable:false`，用于接收节点发来的事件和查询结果。

```json
{
  "controllerId": "c_<base32(sha256(devicePub))[0:26]>",
  "name": "phone",
  "devicePub": "<P-256 SPKI>",
  "boxPub": "<X25519 公钥>",
  "passkey": { "credentialId": "<...>", "publicKeyCose": "<...>", "rpId": "relay.example.net", "origins": ["https://relay.example.net"] }
}
```

### 4.3 名册（roster）

名册是 mesh 成员的唯一来源，节点和中继都只认名册里的身份。

```json
{
  "type": "dab.roster/1",
  "meshId": "<首版名册哈希；首版本身此字段为 null>",
  "version": 7,
  "prev": "<上一版的 sha256>",
  "issuedAt": "2026-12-16T08:00:00Z",
  "nodes": [ { "nodeId": "...", "name": "desk", "signPub": "...", "boxPub": "...", "addedAt": "..." } ],
  "controllers": [ { "controllerId": "...", "name": "phone", "devicePub": "...", "boxPub": "...", "passkey": { } } ],
  "revoked": [ { "id": "c_...", "at": "...", "reason": "lost" } ],
  "policy": { "approvalTtlMs": 600000, "envelopeTtlMs": 604800000 }
}
```

签名单独存放：`{ "roster": <上面的对象>, "sig": { "controllerId": "...", "webauthn": <断言，见 9.2，challenge = sha256(roster)> } }`。

节点接受新名册的条件：

1. `version` 等于当前版本 + 1，且 `prev` 等于当前名册的哈希（不允许跳版本或分叉；缺版本时向中继索取整条链）。
2. 签名者是**当前**名册中未被吊销的控制端，WebAuthn 断言校验通过（见 9.3）。
3. 新名册仍至少包含一个控制端。

名册链保存在 `runtime/relay/roster/`，每版一个文件。中继也保存一份链，用于登录鉴权和给新成员补链；中继无法伪造新版本，因为它没有控制端的 passkey。

## 5. 入网与吊销

### 5.1 建立 mesh（第一台节点 + 第一个控制端）

1. 节点 A 的控制台显示二维码：`{relayUrl, nodeId, signPub, boxPub, enrollCode}`。`enrollCode` 为 128 位随机数，10 分钟有效，只出现在屏幕上。
2. 手机打开 `relayUrl` 上的 PWA，扫码，生成 passkey 和设备密钥，构造首版名册（含节点 A 和手机），用 passkey 签名。
3. 手机经中继把 `{名册, 签名, mac}` 发给节点 A，其中 `mac = HMAC-SHA256(enrollCode, sha256(名册))`。
4. 节点 A 校验 `mac` 和签名，并核对名册里自己的公钥与二维码一致，然后接受首版名册。中继此时第一次看到该 mesh，记录 `meshId`。

`enrollCode` 只经过屏幕和摄像头传递，中继拿不到，因此无法替换名册（防止首次使用时被中间人攻击）。

### 5.2 新增节点

与 5.1 相同：新节点显示二维码，手机扫码后签发 `version+1` 的名册，附上 `mac` 发给新节点，同时经中继广播给其余节点。新节点除了按 5.1 校验，还要从首版开始逐版验证整条名册链。

### 5.3 新增控制端

新控制端显示一个包含其公钥和一次性码的二维码，由已有控制端扫码，签发新名册。建议至少登记两个控制端（例如手机 + 某台桌面上用 Windows Hello 的浏览器），否则丢失唯一的手机就只能在每个节点本地重置 mesh。

### 5.3.1 电脑上的软件控制端

手机控制端完成之前，可以在一台电脑上创建软件控制端（`desktop-agent-bridge relay controller create`）。它的设备密钥和“passkey”都是 DPAPI 保护的文件，产生与真实 passkey 相同格式的断言，所以节点与中继的校验不变；但它没有生物识别，UV 标志只是声明，能以该 Windows 用户身份运行代码的程序都能签发名册。应把它当作过渡方案：手机控制端可用后，用手机加入名册并吊销它。

```text
desktop-agent-bridge relay controller create --name <名称>
RELAY_MESH_TOKEN=... desktop-agent-bridge relay controller mesh --link <入网链接> [--link ...]
desktop-agent-bridge relay controller add --link <入网链接>
desktop-agent-bridge relay controller join --name <名称>          # 在已入网的机器上建本机主控，打印加入码
desktop-agent-bridge relay controller add-controller --code <加入码>  # 在已有主控的机器上把它签进名册
desktop-agent-bridge relay controller sync                          # 从中继取最新名册链
desktop-agent-bridge relay controller code                          # 再次打印本机主控的加入码
desktop-agent-bridge relay controller rename --node <名称或 nodeId> --name <新名称>
desktop-agent-bridge relay controller revoke --node <名称> --yes
desktop-agent-bridge relay controller status
```

**每台机器各有一个主控。** 机器之间是对等的：每台入网的机器都可以有自己的软件控制端，名册里的任何一个控制端都能签发新版名册（加机器、加控制端、改名、吊销）。新机器的主控用 `controller join` 创建，它读本机节点配置里的中继地址和 meshId，打印只含公钥的加入码；已有主控用 `add-controller --code` 把它签进名册，之后新机器运行 `controller sync` 取回名册链。因为不止一个主控在签，主控每次签名前都在同一个中继会话里先取最新的名册链，再在它之上签下一版，不会出现两个主控各签各的版本。

主控只决定名册。读会话、发命令仍由每台机器在本地按访问级别授权（§11.5）：一台机器的主控进入名册，不等于它能读其他机器的会话。代价是：任何一台机器被入侵，都能改名册（吊销别的机器、加入新机器），所以吊销和新增在每台机器的审计日志里都有记录，手机控制端完成后可以由它吊销出问题的主控。

机器名称写在名册里，改名就是签发新版名册：nodeId 和密钥不变，所以那台机器上什么都不用改，收到新名册后自己显示新名字（`relay-link` 以名册里的名字为准，`identity.json` 保留创建时的名字）。名称规则同 §4.1（字母、数字、`.`、`_`、`-`，最多 64 个字符），不能与名册里其他成员重名。控制台设置页的“本机名称”在本机有主控时可改；本机还没有主控时提示先运行 `controller join`。

状态保存在 `runtime/relay/controller/`（`controller.json` 与名册链），签名计数每次签名后立即保存。

### 5.3.2 控制端更换设备密钥与恢复（协议 2）

iOS 可能清除 PWA 的本地数据，设备签名密钥和加密密钥会随之丢失；passkey 保存在 iCloud 钥匙串中，不受影响。签发名册只需要 passkey，不需要设备密钥，所以可以用 passkey 恢复：

1. PWA 发起一次可发现凭证的 WebAuthn 断言（不带 `allowCredentials`），challenge 为中继在 `challenge` 帧里给出的 `nonce` 对应的 `sha256({"purpose":"dab.recover/1","relayOrigin","nonce"})`。
2. 登录前发送 `recover.begin {credentialId, webauthn}`。中继在所有 mesh 的**当前**名册里查找登记了这个 `credentialId` 的控制端，用其 COSE 公钥校验断言，然后回 `recover.chains {meshes:[{meshId, chain}]}`。查不到或校验失败一律回 `RECOVER_FAILED`，不区分原因。
3. PWA 生成新的设备密钥，构造 `version+1` 的名册：删除旧的控制端条目，加入新条目（新的 `devicePub`、`boxPub`、同一个 `passkey`，因此 `controllerId` 会变），用 passkey 签名（第二次生物识别），`sig.controllerId` 写**旧**的 `controllerId`。
4. 登录前发送 `roster.submit {meshId, chain}`。中继和节点按第 4.3 节校验：签名者是当前名册里的旧条目，passkey 断言有效；新条目的 `addedAt` 为新版本号。中继接受后广播新名册，PWA 再用新设备密钥登录。

主动换密钥（例如怀疑设备被入侵）走同样的第 3、4 步。中继按 `credentialId` 查找控制端只会暴露“这个凭证属于哪个 mesh”，而 `credentialId` 只有持有 passkey 的设备知道。

### 5.4 吊销

任一有效控制端签发把目标移入 `revoked` 的新名册。节点收到后立即：断开与被吊销成员的会话密钥、拒绝其未处理的命令、在审计日志记录。中继收到新名册后拒绝被吊销成员登录，并删除发给它的未取信封。

### 5.5 本地重置

在节点本机执行 `desktop-agent-bridge relay reset` 可以退出 mesh，删除名册和身份。此操作需要本机交互确认，不能远程触发。

## 6. 中继协议

### 6.1 连接与登录

客户端经 `wss://relay.example.net/v1/link` 连接，消息为 JSON 文本帧。

```text
relay  → {"t":"challenge","nonce":"<32 字节>","relayOrigin":"https://relay.example.net"}
client → {"t":"auth","meshId":"...","id":"n_...|c_...","sig":"<签名>","ts":1765872000000}
relay  → {"t":"ready","rosterVersion":7,"pending":3}
```

签名输入为 `canonical({"purpose":"dab.relay-auth/1","relayOrigin","nonce","meshId","id","ts"})`。节点用 Ed25519 签名，控制端用设备签名密钥签名。中继按自己保存的名册校验，拒绝未知、被吊销或时间偏差过大的身份。登录只证明“谁在连接”，不代表任何授权。

#### 6.1.1 版本与能力协商（协议 2）

```text
relay  → {"t":"challenge","nonce":"...","relayOrigin":"...","protocols":[1,2],"features":["slot","notify","push","recover"]}
client → {"t":"auth", ..., "protocol":2,"features":["slot","rpc","command"]}
relay  → {"t":"ready","protocol":2,"rosterVersion":7,"pending":3,
          "online":[{"id":"n_...","protocol":2,"features":["slot","rpc","command"]}],
          "push":{"vapidPublicKey":"<P-256 公钥>"}}
```

- `auth` 不带 `protocol` 时按协议 1 处理：`ready.online` 仍是 ID 数组，中继不会给它投递 v2 信封，也不接受它提交 v2 信封。
- `protocol` 和 `features` 是签名之外的声明，只影响“对方能处理什么”，不涉及权限；中继原样转发给其他成员。`presence` 帧同样带 `protocol` 与 `features`。
- 客户端只向声明了相应能力的成员发送新类型的载荷：`rpc`（第 8.5 节的请求与响应）、`command`（执行控制端命令，第 11.4 节）、`slot`（能接收状态槽信封）。对只支持协议 1 的节点继续使用 `query`/`query.result`。
- `ready.push` 只发给控制端，且仅在中继配置了推送时出现。

### 6.2 帧

| 帧 | 方向 | 作用 |
|---|---|---|
| `genesis {token, signed}` | 控制端 → 中继（登录前） | 用运维令牌创建 mesh；中继校验首版名册的自签名后回 `mesh {meshId}` |
| `put {env}` | 客户端 → 中继 | 存入一个信封；中继回 `stored {eid}` 或 `rejected {eid, code}` |
| `deliver {env}` | 中继 → 客户端 | 推送一个待取信封 |
| `take {eid}` | 客户端 → 中继 | 客户端已把信封持久化，中继可以删除；回 `taken {eid, removed}` |
| `presence {id, online, at}` | 中继 → 客户端 | 名册成员上下线 |
| `roster {chain}` | 双向 | 提交新名册，或中继下发缺少的版本 |
| `roster.get {fromVersion}` | 客户端 → 中继 | 索取指定版本之后的名册链 |
| `error {code, message, ref}` | 中继 → 客户端 | 非 `put` 帧的失败；`put` 失败用 `rejected` |
| `push.subscribe {subscription}` | 控制端 → 中继 | 登记 Web Push 订阅（协议 2，第 12.3 节）；回 `push.ok` |
| `push.unsubscribe {}` | 控制端 → 中继 | 删除本控制端的订阅 |
| `recover.begin {credentialId, webauthn}` | 控制端 → 中继（登录前） | 用 passkey 找回所在 mesh 与名册链（协议 2，第 5.3.2 节）；回 `recover.chains` |
| `roster.submit {meshId, chain}` | 控制端 → 中继（登录前） | 提交 passkey 签名的新名册，用于更换设备密钥（第 5.3.2 节）；回 `roster.ok` |
| `ping` / `pong` | 双向 | 30 秒心跳 |

登录前允许的帧只有 `genesis`、`auth`、`enroll.wait`、`enroll.offer`、`recover.begin`、`roster.submit` 和 `ping`。`recover.begin` 与 `roster.submit` 每个连接各限一次，每个来源 IP 每分钟最多 5 次。

### 6.3 存储与限额

- 中继按接收方建立邮箱，SQLite 持久化。只有接收方 `take` 之后，或信封过期后才删除。
- 中继对信封做的检查只有：外层签名有效、`from` 等于当前登录身份、`to` 在名册中且未被吊销、大小和过期时间在限额内。
- 默认限额：单个信封 256 KiB，单个邮箱 64 MiB 或 10,000 个信封，过期时间最长 7 天。邮箱满时 `put` 返回 `MAILBOX_FULL`，发送方的消息保持在本地队列，不丢弃。
- 中继日志只记录元数据（时间、`eid`、from、to、大小、结果），不记录密文。
- 状态槽信封（第 6.4 节）单独计数：每对 `(from, to)` 最多 16 个槽，不占邮箱的条数和字节限额。

### 6.4 状态槽（协议 2）

手机控制端大部分时间不在线。如果节点把每次变化都作为事件发给它，邮箱会在几天内被填满；如果只靠实时查询，节点离线时就什么也看不到。状态槽解决这个问题：

- 外层带 `slot`（名称）和 `seq`（整数）的信封是**可覆盖**的。中继对每个 `(meshId, from, to, slot)` 只保留 `seq` 最大的一份：新信封的 `seq` 更大时替换旧的，否则回 `rejected {code:"STALE_SLOT"}`。
- 槽信封在 `take` 之后**不删除**，只在被替换或过期时删除；`taken` 回 `removed:false, kept:true`。接收方每次登录都会再次收到每个槽的最新一份，所以换了设备或本地数据被清除后，仍能立刻看到每个节点最后发布的状态。
- 槽名匹配 `^[a-z][a-z0-9.-]{0,31}$`。协议 2 定义的槽：`state`（节点状态摘要，见第 12.1 节）。其他名称保留给以后的版本，接收方忽略不认识的槽。
- `seq` 由发送方按 `(to, slot)` 单调递增并持久化；接收方记住每个 `(from, slot)` 见过的最大 `seq`，忽略更小或相等的。
- 发送方在内容变化时发布，内容没变时至少每 12 小时重发一次，过期时间 7 天。槽信封最大 64 KiB。
- 只有队列计数和待发数量变化（本机日常收发消息）时，距上次发布不足 10 分钟就先不发；健康、待处理事项、决策、任务或链路状态的变化在下一轮检查（30 秒）就发布。

## 7. 信封

### 7.1 外层（中继可见）

```json
{
  "v": 1,
  "eid": "<16 字节随机数>",
  "meshId": "...",
  "from": "n_...",
  "to": "n_...|c_...",
  "createdAt": 1765872000000,
  "expiresAt": 1766476800000,
  "epk": "<发送方临时 X25519 公钥>",
  "iv": "<12 字节>",
  "ct": "<密文>",
  "sig": "<发送方签名>"
}
```

协议 2 的信封 `v` 为 2，在上面的字段之外可以带三个可选字段：

| 字段 | 含义 |
|---|---|
| `slot` | 状态槽名称（第 6.4 节）；出现时必须同时带 `seq` |
| `seq` | 状态槽序号，非负安全整数 |
| `notify` | `true` 表示需要人处理（第 12.2 节）；只对发给控制端的信封有效，中继据此决定是否推送 |

这三个字段和其他外层字段一样参与签名和 AAD，中继改动它们会使签名失效。它们是中继可见的元数据：中继能知道“这是一份状态”或“有一件事需要处理”，但看不到内容。没有这三个字段的信封继续使用 `v: 1`。

### 7.2 加密与签名

1. 发送方生成临时 X25519 密钥对，与接收方 `boxPub` 做 ECDH。
2. `key = HKDF-SHA256(ikm = 共享密钥, salt = eid, info = "dab.envelope/1|" + from + "|" + to)`，派生 32 字节。
3. 用 AES-256-GCM 加密内层 canonical JSON，AAD 为外层除 `ct` 和 `sig` 之外字段的 canonical JSON。选用 AES-GCM 是因为浏览器的 WebCrypto 原生支持。
4. `sig` 为发送方对外层除 `sig` 外全部字段的签名（节点用 Ed25519，控制端用设备签名密钥）。中继和接收方都校验，因此中继不能伪造或改写 `from`。

一个信封只发给一个接收方。同一事件要发给多个控制端时，分别加密成多个信封。

### 7.3 内层（只有接收方可见）

```json
{
  "kind": "message",
  "id": "<发送方生成的稳定 ID>",
  "from": { "node": "n_A", "app": "claude", "threadId": "..." },
  "to":   { "node": "n_B", "app": "codex",  "threadId": "..." },
  "body": { }
}
```

节点发出的内层使用 `from.node`，控制端发出的内层使用 `from.controller`；它必须等于外层 `from`，否则丢弃并记入审计日志。每个内层都必须有 `kind` 和 `id`。

## 8. 地址、路由与载荷类型

### 8.1 地址

本机地址仍是 `{app, threadId}`；跨机地址增加 `node`：`{node, app, threadId}`。`node` 可以写 `nodeId`，也可以写名册中唯一的 `name`，router 解析为 `nodeId` 后再存储。省略 `node` 或等于本机时按现有本机逻辑处理，现有调用不受影响。

MCP 工具的变化：

- `bridge_send`、`bridge_request_decision`、`bridge_create_task` 接受可选的 `toNode`。
- `bridge_list_threads({node})` 向对方节点发查询，只返回对方共享的会话（见第 10 节）。
- `bridge_self` 增加 `node: {nodeId, name}`。
- 新增 `bridge_nodes`：列出名册中的节点、在线状态和最近通信时间。

### 8.2 同应用规则

| 情况 | 处理 |
|---|---|
| 同节点、同应用 | 与现在一样，拒绝并返回 `SAME_APP_FORBIDDEN` |
| 跨节点、同应用，且本机原生已能到达目标（例如 Codex 会话列表中，目标显示为 `remote-control:`/`ssh:` 主机） | 拒绝，返回 `NATIVE_CHANNEL_AVAILABLE`，提示改用原生通道 |
| 跨节点、同应用，原生无法到达 | 允许经中继发送 |
| 跨节点、跨应用 | 允许经中继发送 |

### 8.3 载荷类型

| `kind` | 发送方 | 作用 |
|---|---|---|
| `message` | 节点 | 对应 `bridge_send` |
| `reply` | 节点 | 对应 `bridge_reply`，引用原消息 `id` |
| `receipt` | 节点 | 回传状态变化（见第 9 节） |
| `decision.request` / `decision.answer` | 节点 | 跨机决策；答案只提供方向，不能批准工具权限 |
| `query` / `query.result` | 节点 | 协议 1 的只读查询（会话列表、读取会话）；协议 2 的成员之间改用 `request`/`response` |
| `request` / `response` | 节点、控制端 | 协议 2 的统一请求与响应（第 8.5 节），包括查询和控制端命令 |
| `state` | 节点 → 控制端 | 状态槽 `state` 的内容（第 12.1 节） |
| `alert` | 节点 → 控制端 | 需要人处理的事项及其解除（第 12.2 节），外层带 `notify` |
| `task.create` | 节点 | 跨机建任务申请；接收节点先挂起，等待人工批准 |
| `event` | 节点 → 控制端 | 协议 1 的设计，未实现；由协议 2 的 `state` 和 `alert` 取代 |
| `command` | 控制端 → 节点 | 管理命令（第 11 节）；协议 2 中作为 `request` 的 `params.command` 发送，不再单独作为内层 |

### 8.4 P1 实现范围

- MCP 的 `bridge_send` 与 `bridge_read_thread` 的 `toApp` 列出全部应用：带 `toNode` 时可以发给或读取另一台机器上的同一种应用；不带 `toNode` 的同应用调用仍以 `SAME_APP_FORBIDDEN` 拒绝。
- 跨机的 decision 与 `create_task` 返回 `REMOTE_DECISION_UNSUPPORTED` / `REMOTE_TASK_UNSUPPORTED`，留到 P2/P3。
- 接收方给远程消息加一行说明：来自哪台机器、发送方机器已由签名核实、它和本机会话一样可以协调任务、做决定和评审。有委托时，委托说明在这一行之前（第 11.6 节）。投递头带 `fromNode`/`fromNodeName`。
- 回复跨机时不携带本机的消费回执（其中的消息 ID 对对方无意义）。

### 8.5 请求与响应（协议 2）

跨机读取、列会话、控制端查询和控制端命令都使用同一种请求与响应，替代协议 1 中各自定义的格式：

```json
{ "kind": "request", "id": "<请求 ID>", "from": { "node": "n_A" }, "to": { "node": "n_B" },
  "method": "thread.read", "params": { "app": "codex", "threadId": "...", "turnLimit": 5 },
  "deadline": 1765872055000, "sentAt": 1765872025000 }

{ "kind": "response", "id": "<响应 ID>", "from": { "node": "n_B" }, "ref": "<请求 ID>",
  "outcome": "ok", "result": { }, "at": 1765872026000 }
```

- `method`：`threads.list`（每个会话给 `id`、`title`、`status`、`updatedAt`；`owner` 级控制端另外看到 `awaiting:"input"|"approval"`，表示这个会话停下来等人回答或批准，只给类别，不给问题内容）、`thread.read`（规则同第 10 节）、`state.get`（立即生成一份第 12.1 节的状态，不等下一次发布）、`command`（`params.command` 为第 11.1 节的命令对象）。不认识的方法回 `outcome:"error", error:{code:"UNKNOWN_METHOD"}`。
- `outcome`：
  - `ok`：成功，结果在 `result`。
  - `error`：没有产生任何作用，原因在 `error.code`/`error.message`。
  - `unknown`：命令已经开始执行，但原生结果无法确认（第 9.2 节），任何一方都不自动重试。
- `deadline` 为请求方愿意等待的截止时间；请求信封的过期时间不晚于它。两台机器的时钟不会完全一致，接收方按本机时钟判断时允许 60 秒误差：超过截止时间 60 秒以上才收到的请求不执行，回 `outcome:"error", error:{code:"EXPIRED"}`，`message` 写明截止时间、本机时间，以及（有 `sentAt` 时）与请求方发送时间相差多少秒，请求方据此能看出时钟差。这种应答不进缓存。响应信封的过期时间为截止时间之后 5 分钟。
- `sentAt`（可选）是请求方发出时的时钟，`at` 是应答方生成响应时的时钟。接收方只用它们报告时钟差，不用来判断过期。请求方按 NTP 的做法估算每个节点相对本机的时钟差：记下本机发出请求和收到响应的时间，把应答方的 `at` 和两者的中点相比，误差不超过来回耗时的一半。来回超过 5 秒的样本（多半在中继或某一方排过队）不用；10 分钟内只有来回更短的样本才替换已有的。结果在 `bridge_nodes` 和中继状态里显示为 `clockOffsetMs`（正数表示对方时钟偏快）和 `clockRttMs`（该样本的来回耗时），一天内没有新样本就不再显示。发出时间只记在内存里，重启前发出的请求的响应不算样本。旧版本的成员忽略这两个字段。
- 请求 `id` 是幂等键：接收方把响应缓存到截止时间之后 1 小时，重复的请求原样返回缓存的响应，不重新执行。
- 请求方等待超时只表示“没收到响应”，不代表对方没有执行；对 `command`，界面要显示“结果未知”，让用户先查看状态再决定。

## 9. 投递语义与状态

### 9.1 状态

跨机消息在发送方 router 中的状态：

```text
queued → relayed → accepted → delivered → consumed → replied
           │          │           └→ unknown（原生结果未知，不重放）
           │          └→ rejected（对方校验失败，例如目标不存在、同应用规则）
           └→ expired（过期仍未被取走）
```

- `relayed`：中继已存储（收到 `stored`）。
- `accepted`：对方 router 已把消息持久化，回传 `receipt`。
- `delivered` 及之后的状态与本机含义相同，由对方 router 回传 `receipt`。
- 跨机回复同样回传 `accepted`、`delivered`、`completed` 等回执，所以发送方保存的回复副本也会走到终态，可以归档。

### 9.2 去重与重放

- 中继到 router 之间是至少一次投递。接收方 router 以 `fromNode:fromApp:fromThreadId:messageId` 为幂等键（在现有键的前面加上节点），重复的信封只会触发再次回传当前状态的 `receipt`。
- 发送方 router 中，处于 `queued` 状态的信封在链路恢复后重发，`eid` 和内层 `id` 都不变。
- 对方原生派发结果未知时，回传 `unknown`，任何一方都不自动重发。只有控制端以人工授权发出 `message.resend`，才会以新的 `messageId` 重新发送（见第 11 节）。
- 各节点对已见过的 `eid` 保留到其 `expiresAt` 之后，防止中继重放旧信封。

## 10. 会话共享

名册里的机器属于同一个主人，默认互相共享全部本机会话：可以列出、读取和投递，新建的会话自动包含，不需要逐个放行。受保护会话除外。

需要限制时，在 `runtime/relay/exposure.json` 写 `"restrictNodes": true`（控制台「多机」页的“只共享清单里的会话”），其他机器就只能访问 `rules` 列出的范围：

```json
{
  "version": 1,
  "restrictNodes": true,
  "rules": [
    { "peers": ["n_laptop"], "app": "codex", "projects": ["D:/work/api"], "allow": ["list", "read", "message"] },
    { "peers": ["*"], "app": "claude", "threads": ["<会话 ID>"], "allow": ["message"] }
  ]
}
```

- 没有这个文件，或没有 `restrictNodes`，都是全部共享；此时 `rules` 只对控制端起作用，更新前写下的规则保留但不再限制其他机器。文件无法解析时按出错处理，什么都不共享。
- 控制端（`c_…`）不在默认共享之内：`peer` 和 `watch` 级别始终只能访问 `rules` 列出的会话。
- 不共享的会话，对远程节点既不可见也不可投递，返回 `RECIPIENT_NOT_EXPOSED`（不泄露该会话是否存在）。
- 被拒收的消息会在发送方的失败原因里写明是哪台机器的哪个会话没有共享，并提示不要重发：需要对方机器的主人先放行。
- 只有本机桌面服务明确答复会话不存在（404）或规则不允许时才回 `RECIPIENT_NOT_EXPOSED`。服务忙、超时、出错或拒绝查询（其他 4xx、5xx、没有答复）说明不了是否共享：消息留在中继，由 relay-link 稍后重试，直到信封过期；读取请求这时回 `APP_UNAVAILABLE`。
- `allow` 可取 `list`（出现在对方的 `bridge_list_threads` 结果里）、`read`（对方可用 `bridge_read_thread` 读取最近的轮次）、`message`（对方可投递消息）。
- 跨机读取最多返回 20 轮（默认 5 轮）；每个字符串超过 8000 字符会被截断，总大小超过 96 KiB 时从最旧的轮次开始丢弃；最新一轮本身就放不下时，保留这一轮里最新的条目，较早的条目丢弃并在该轮记 `droppedEarlierItems`。结果里用 `truncated`、`truncatedStrings`、`droppedItems` 和 `hasMore` 标明。每一轮保持原生顺序，包含这一轮的全部回复，读最新回复时看该轮 `items` 的末尾。没暴露和不存在一律返回 `THREAD_NOT_EXPOSED`。
- 受保护会话（`runtime/router/protected-threads.json`）永远不共享，无论怎么设置。
- 共享设置可以在本机控制台修改，也可以由主人级别的控制端以人工授权命令远程修改；远程命令没有写 `restrictNodes` 时，保留本机已开启的限制。
- 控制端的只读查询按它在本机的访问级别处理（第 11.5 节）：默认的 `peer` 级别只能访问 `rules` 列出的会话（规则的 `peers` 可以写控制端 ID 或名称，`"*"` 也包括控制端）；只有 `owner` 级别不受共享规则限制，但同样看不到受保护会话的正文，只能看到其状态。

## 11. 控制端命令与人工授权

### 11.1 命令格式

```json
{
  "kind": "command",
  "id": "<命令 ID>",
  "meshId": "...",
  "from": { "controller": "c_..." },
  "action": "decision.answer",
  "target": { "node": "n_B", "object": "<决策 ID>" },
  "params": { "option": "B", "note": "..." },
  "nonce": "<16 字节>",
  "issuedAt": 1765872000000,
  "expiresAt": 1765872600000,
  "rosterVersion": 7,
  "auth": { "credentialId": "...", "authenticatorData": "...", "clientDataJSON": "...", "signature": "..." }
}
```

WebAuthn 的 challenge 为：

```text
sha256({"purpose":"dab.command/1","meshId","controllerId","action","target","paramsSha256":sha256(params),"nonce","issuedAt","expiresAt","rosterVersion"})
```

控制端在调用 passkey 前，必须把动作、目标和参数的要点完整显示给用户，确认的内容就是被签名的内容。

### 11.2 动作分级

| 动作 | 授权 | 说明 |
|---|---|---|
| 查询队列、消息、时间线、健康、会话列表 | 设备签名（登录即可） | 只读 |
| `decision.answer` | passkey + UV | 只提供方向，不批准工具权限 |
| `task.approve` / `task.reject` | passkey + UV | 批准或拒绝跨机建任务申请 |
| `message.send`（以 `human` 身份） | passkey + UV | 来源标记为 `{"human": controllerId}`，不冒充任何会话 |
| `message.resend` | passkey + UV | 仅用于 `unknown`/`failed`/`expired`；生成新 `messageId`，界面必须先显示“可能重复执行”的提示 |
| `message.archive` / `message.delete` | passkey + UV | 只能删除已结束的消息，规则与本机一致 |
| `thread.protect` / `thread.unprotect` | passkey + UV | |
| `exposure.update` | passkey + UV | |
| `link.pause` / `link.resume` | passkey + UV | 暂停或恢复该节点的中继链路 |
| `roster.update` | passkey + UV | 见第 4、5 节 |
| 批准工具权限 | 不走控制端命令 | 只走第 11.7 节的逐条签名 |
| 修改 Codex 沙箱或审批策略、建立委托 | **不支持** | 只能在本机操作 |

### 11.3 节点的校验

节点按顺序检查，任一失败都拒绝执行，回传 `command.rejected {code}`，并写入审计日志：

1. `controllerId` 在当前名册中且未被吊销；`rosterVersion` 不低于该控制端被加入的版本。
2. `clientDataJSON.type == "webauthn.get"`，`challenge` 与按 11.1 重新计算的值一致，`origin` 在该控制端登记的 `origins` 中。
3. `authenticatorData` 的 `rpIdHash` 匹配，UP 与 UV 标志都已置位；签名计数非零时必须递增。
4. 用登记的 COSE 公钥验证签名。
5. `nonce` 未使用过（保留到 `expiresAt` 之后）；当前时间在 `[issuedAt − 偏差, expiresAt]` 之内；`expiresAt − issuedAt` 不超过名册的 `approvalTtlMs`。
6. 动作本身的业务规则（例如决策仍处于待回答状态、消息已结束才能删除）。

命令 `id` 也是幂等键：同一命令重复到达只返回第一次的结果。

### 11.4 命令的传输与结果（协议 2）

- 控制端把命令放进 `request`：`method:"command"`、`params.command` 为 11.1 的对象，请求的 `deadline` 不晚于命令的 `expiresAt`。只读查询（11.2 表中的第一行）用 `state.get`、`threads.list` 等方法，不需要 passkey。
- 节点按 11.3 校验，校验失败回 `outcome:"error"`，`error.code` 为对应的错误码（例如 `REPLAYED`、`EXPIRED`、`USER_NOT_VERIFIED`）。
- 签名、nonce 与签名计数由 relay-link 校验（nonce 记在 `runtime/relay/command-state.json`），通过后才交给 router，并标明“已校验”。router 先把“命令已开始”写入自己的状态并等落盘，再执行动作。执行完回 `outcome:"ok"` 与动作结果，失败回 `outcome:"error"`；只开始没结束的命令（例如执行中崩溃）按 `outcome:"unknown"` 回报，不重新执行。
- 同一条命令重发（同一 nonce，可以是新的请求 ID）时，relay-link 判定为重放，router 按命令 ID 从记录回答原结果；没有记录则回 `REPLAYED`，不执行。
- 命令只接受本机访问级别为 `owner` 的控制端，其他级别回 `CONTROLLER_NOT_AUTHORIZED`，不执行（passkey 签名有效也一样）。
- P2a 节点支持的动作：`message.archive`（只归档已结束的消息）、`message.delete`（同控制台的删除维护，先写归档文件）、`thread.protect`/`thread.unprotect`、`exposure.update`（先校验）、`link.pause`/`link.resume`。其余动作回 `UNSUPPORTED_ACTION`。
- `link.pause` 之后节点不再接收和发出节点间的消息、回复与请求，发给控制端的状态、提醒和响应照常；被拒的信封留在中继，`link.resume` 后链路重连，中继重新投递。
- 由命令产生的消息（`message.send`、`message.resend`、`decision.answer` 唤醒会话）把回执（第 9.1 节）发回发起命令的控制端，控制端用它们显示时间线。
- 每条命令和结果都写入 `runtime/relay/audit.jsonl`（动作、目标、控制端、结果，不含正文）。

### 11.5 控制端访问级别（节点本地）

每个节点在 `runtime/relay/controller-access.json` 中记录给名册里每个控制端的访问级别。文件只能在本机修改，不是任何命令动作的目标，也不随名册或中继同步：

```json
{ "version": 1, "controllers": { "c_phone": { "level": "owner", "grantedAt": "2026-12-19T15:00:00Z" } } }
```

| 级别 | 只读查询（`threads.list`、`thread.read`） | 状态槽（`state.get` 与第 12.1 节） | 提醒（第 12.2 节） | 命令（第 11.4 节） |
|---|---|---|---|---|
| `none` | 回 `CONTROLLER_NOT_AUTHORIZED` | 只有 `{node, access:"none"}` | 不发 | 拒绝 |
| `peer`（文件里没有的控制端都按此级别） | 只能访问共享规则列出的会话 | 节点名、各应用健康、队列计数、链路状态；不含消息、决策、任务和任何正文或会话 ID | 只发 `node` 类 | 拒绝 |
| `watch` | 与 `peer` 相同 | 第 12.1 节的完整内容，包括等你决定的会话 | 全部类别 | 拒绝 |
| `owner` | 不受共享规则限制，受保护会话只给状态 | 第 12.1 节的完整内容 | 全部类别 | 按第 11.3 节校验后执行 |

- 设置：`desktop-agent-bridge relay access set --controller <名称或 ID> --level owner|watch|peer|none`；查看：`relay access list`。每次修改写入 `runtime/relay/audit.jsonl`。
- 名册里已没有的控制端，其条目保留但不起作用；它重新被加入（新的 `controllerId`）时从 `peer` 开始。
- 软件控制端（第 5.3.1 节）的密钥就在某台电脑上，那台电脑上任何以同一 Windows 用户运行的程序都能用它签名，所以不应在其他机器上被提升为 `owner`。要让那台电脑的控制台看到这台机器上等你决定的会话，给它 `watch`：它能看到问题、选项和会话标题，但不能发命令，也读不到共享规则之外的会话。
- 会话里的 agent 不得自行运行 `relay access set`；只有这台机器的主人明确要求时才可以。

### 11.6 跨机委托（节点本地）

委托文件 `~/.desktop-session-bridge/delegations.json` 只在收件机器上由主人编辑，格式与本机委托相同。一行带 `node` 时指另一台机器上的会话：

```json
{ "version": 1, "delegations": [
  { "node": "n_<发送方机器的 nodeId>", "app": "claude", "threadId": "local_<会话 ID>", "scope": "<范围>", "actions": ["worker-pr-merge"] } ] }
```

- `node` 必须是 nodeId，不能写机器名：改名不改 nodeId，委托不会因此失效，也不会被同名机器冒用。带 `node` 的行不匹配本机会话，不带的行不匹配远程会话。
- 只有发送方机器的 router 从运行时识别出发送会话（与本机委托同一套身份证据）时，内层信封的 `from` 才带 `verified: true`；接收方只在信封签名属于那个 nodeId 且 `verified` 为真时套用委托。被入侵的机器能冒称它自己机器上的任意会话，所以只给可信机器上的会话写委托。
- 可委托的事项：`release`、`promotion`、`acceptance-exception`、`shared-runtime-release`、`worker-pr-merge`，以及只能逐行点名的 `delete-data`（删除数据）、`external-message`（对外发消息）、`account-security`（修改账号或安全设置）。花钱和批准工具权限不能委托：工具权限提示只由本人在应用里或用通过 passkey 验证的控制端作答。
- 委托只改变收件会话对裁定的认定，不绕过任何应用自己的权限提示。

### 11.7 替等人的会话作答（逐条授权）

会话停在提问或审批时，主人可以在任意一台机器的控制台里作答。答案由会话所在的机器通过应用自己的接口提交，和在应用里点按钮走同一条路。

**读取。** `waiting.read {app, threadId}` 返回该会话此刻的请求：

```json
{ "requests": [ { "requestId": "…", "digest": "<sha256>", "kind": "input", "title": null, "detail": null,
  "questions": [ { "id": "q1", "header": "…", "question": "…", "multiSelect": false, "allowText": true,
    "options": [ { "label": "…", "description": "…" } ] } ],
  "answerable": true, "proof": false } ] }
```

- `digest` 是应用原始请求的规范化 JSON 的 SHA-256。提问和审批的全文都在里面，内容有任何变化，它都会变。
- `kind` 为 `approval` 时没有 `questions`，`detail` 是完整的命令或参数。答案只有 `allow`（只允许这一次）和 `deny`；不提供“总是允许”。
- 认不出形状的请求返回 `answerable:false` 和原因，只能在应用里处理。

**作答。** `waiting.answer {app, threadId, requestId, digest, answer, proof?}`，`answer` 为 `{"decision":"allow"|"deny"}` 或 `{"answers":[{"id","selected":[…],"text":"…"}]}`。

| 情况 | 需要的授权 |
|---|---|
| 在会话所在机器的控制台里回答提问 | 点击提交 |
| 从另一台机器回答提问 | 通行密钥逐条签名 |
| 批准或拒绝工具权限、计划、应用的授权确认（不论在哪台机器上操作） | 通行密钥逐条签名 |

`proof` 是一次 WebAuthn 断言（必须带用户验证 UV，例如 Windows Hello），challenge 为：

```text
sha256({"purpose":"dab.answer/1","app","threadId","requestId","digest","answer","nonce","issuedAt","expiresAt"})
```

- 有效期不超过 2 分钟，`nonce` 只能用一次。
- **验证的位置**：Claude 和 Codex 在应用进程内的接入代码里验证，DeepSeek Harness 在插件里，Antigravity 在适配服务里。它们自己重新读取请求、重新计算 `digest`，再验证签名；控制台、路由和中继都不能替它们说“已验证”。
- 应用里的请求已经不在时返回 `WAITING_GONE`，内容变了返回 `WAITING_CHANGED`，都不提交。
- 提交后没有得到确认时返回 `ANSWER_UNKNOWN`，不自动重发。
- 受保护会话不能从其他机器读取或作答。

**谁的签名有效。** 每台机器在 `runtime/approvals/approvers.json` 里保存自己信任的通行密钥公钥：

- 第一把在本机控制台里登记；之后每增加一把，都要用已登记的本机密钥签名确认。
- 另一台机器的控制台可以提交自己的公钥（`approver.offer`），在本机主人确认之前不起作用。
- challenge 为 `sha256({"purpose":"dab.approver/1","approver",…})`，绑定要加入的那把公钥。

**边界。** MCP 工具里没有作答功能，节点之间的消息、决策和委托也不能触发它。但能以主人的 Windows 账号任意运行代码的程序，可以改这个文件、改桥接的代码，或者直接操作桌面应用；这一层防的是会话用现成的接口给自己放行，不是防已经控制了该账号的恶意程序。

## 12. 状态、提醒与推送（协议 2）

### 12.1 状态槽 `state`

每个节点为名册里的每个控制端发布一份状态槽 `state`（第 6.4 节）。内层为：

```json
{ "kind": "state", "id": "<随机>", "from": { "node": "n_A" }, "seq": 42, "generatedAt": "2026-12-19T08:00:00Z",
  "body": {
    "node": { "name": "desk", "protocol": 2 },
    "health": { "router": "healthy", "services": { "codex": "healthy", "claude": "healthy" }, "adapters": { "claude": "attached" } },
    "queue": { "counts": { "queued": 0, "unknown": 2 }, "attention": [ { "id": "<消息 ID>", "stage": "unknown", "from": {}, "to": {}, "at": "..." } ] },
    "decisions": [ { "id": "<决策 ID>", "thread": {}, "question": "<截断到 500 字>", "options": [], "askedAt": "..." } ],
    "tasks": [ { "id": "<待批任务 ID>", "fromNode": "n_B", "summary": "<截断>", "askedAt": "..." } ],
    "waiting": [ { "app": "claude", "threadId": "local_…", "kind": "input", "title": "<截断到 120 字>", "question": "<截断到 500 字>", "options": [], "tool": null, "detail": null, "at": "..." } ],
    "relay": { "connected": true, "pendingOut": 0 }
  } }
```

- 内层的 `seq` 必须等于外层的 `seq`，否则丢弃。
- 列表最多 50 项，字符串截断后整份不超过 64 KiB；被截断时在相应位置写 `truncated: true`。
- 受保护会话只出现状态和 ID，不出现问题或消息正文；在 `waiting` 里只有 `app`、`threadId`、`kind`、`protected: true` 和 `at`。
- `waiting` 是本机各应用里在等人作答或审批的会话（`kind` 为 `input` 或 `approval`），只在 `watch` 与 `owner` 级别出现。节点最多每 20 秒重新列一次各应用的会话。
- 上面是 `owner` 和 `watch` 级别控制端看到的内容；其他级别按第 11.5 节裁剪，`body.access` 标明级别。
- `queue.attention` 只列 7 天内结果不明或失败、且这台机器的主人还没记结论的消息；记过结论的只留在计数里。
- 桌面控制台用本机的软件控制端登录中继（`src/relay/controller-watch.mjs`，只读，不落盘），把其他机器状态里的 `waiting` 并进“等你决定”，标明机器名；作答按第 11.7 节：答案送到会话所在的机器，由那台机器核对后提交。
- 会话之间的决策由被问的会话回答。“等你决定”只列问了 30 分钟到 7 天、还没有回答的决策，本机的和其他机器的用同一条规则，都只显示不作答；需检查的消息也一样，各台机器看到的范围相同。
- 控制端用外层 `createdAt` 和内层 `generatedAt` 显示“这是多久之前的状态”，节点离线时界面照样能看到最后一份。

### 12.2 提醒 `alert`

需要人处理的事项单独作为提醒发给每个控制端，外层带 `notify: true`，是普通的（不可覆盖的）信封：

```json
{ "kind": "alert", "id": "<提醒 ID>", "from": { "node": "n_A" }, "alertId": "decision:<决策 ID>",
  "status": "open", "category": "decision", "title": "<截断到 120 字>", "at": "..." }
```

- `category`：`decision`（等待回答的决策）、`waiting`（等人作答或审批的会话，`alertId` 为 `waiting:<应用>:<会话 ID>`）、`task`（等待批准的跨机任务）、`unknown`（结果未知的消息）、`failed`（失败的消息）、`node`（服务连续不健康或适配不可用）。
- 同一件事用同一个 `alertId`。事情解决后（决策已回答、任务已处理、消息已删除或已确认）发 `status:"resolved"` 的提醒，外层不带 `notify`。控制端按 `alertId` 合并显示。
- 节点对同一个 `alertId` 的 `open` 提醒最多每 6 小时发一次。
- `peer` 级别的控制端只收到 `node` 类提醒，`none` 级别不收提醒（第 11.5 节）。

### 12.3 推送

- 控制端登录后用 `push.subscribe {subscription:{endpoint, keys:{p256dh, auth}}}` 登记 Web Push 订阅，每个控制端一个订阅，新的覆盖旧的。控制端被吊销时中继删除其订阅。
- 中继只向主流推送服务的 https 端点发送：`web.push.apple.com`、`fcm.googleapis.com`、`updates.push.services.mozilla.com` 和 `*.notify.windows.com`，其他端点在登记时拒绝（`PUSH_ENDPOINT_REJECTED`），防止中继被利用去访问任意地址。推送服务返回 404 或 410 时删除该订阅。
- 中继收到外层带 `notify` 的信封、接收方控制端当时不在线、且该控制端有订阅时，发送一次推送。先等 2 秒把同一批合并，同一控制端 60 秒内最多推送一次。
- 推送内容只有 `{"pending": n}`，n 为该控制端邮箱中带 `notify` 的待取信封数，按 RFC 8291（`aes128gcm`）加密到订阅的 `p256dh`/`auth`，苹果和谷歌的推送服务看不到 n。推送用 VAPID（RFC 8292，ES256）签名，`TTL` 为 1 天。
- VAPID 密钥对由中继首次启动时生成，保存在数据目录（仅服务账户可读），公钥通过 `ready.push.vapidPublicKey` 告诉控制端。
- 控制端收到推送后显示“有 n 件事需要处理”，用户打开 PWA 后再从中继取信封并在本地解密。
- iOS 只有在 PWA 被添加到主屏幕后才支持 Web Push，并且只能由用户的点按发起订阅请求。

## 13. 本地组件与文件

| 组件 | 位置 | 说明 |
|---|---|---|
| 中继服务 | `src/relay/relay-server.mjs` | 部署在服务器，Node 24 + SQLite，由 systemd 管理，前面用 Caddy 终止 TLS，只开放 443 |
| 中继链路 | `src/relay/relay-link.mjs` | 本机独立进程，由 supervisor 管理；只建立出站连接，**不占用新的本机固定端口**；通过 router 现有 HTTP 接口和 token 与 router 通信 |
| 协议模块 | `src/relay/encoding.mjs`、`keys.mjs`、`envelope.mjs`、`roster.mjs`、`webauthn.mjs`、`commands.mjs`、`rpc.mjs`、`socket.mjs`、`enroll-link.mjs` | Node 与浏览器共用的纯逻辑模块，只用 WebCrypto 和标准 WebSocket，不依赖 Node 专有 API |
| 推送 | `src/relay/web-push.mjs`（协议 2） | 只在中继服务器上运行：VAPID 签名与 RFC 8291 加密 |
| 控制端 PWA | `src/controller/` | 由中继服务器作为静态文件提供。P2a 已有协议与密钥部分：`passkey.mjs`（注册选项、注册校验、断言转换）、`store.mjs`（IndexedDB 与内存存储）、`controller.mjs`（建 mesh、入网、吊销、状态视图、请求、命令、推送订阅、恢复），可在 Node 中离线测试；界面在 P2b |
| 测试 | `tests/node/relay-*.test.mjs` | 离线测试：加解密、名册链、命令校验、去重、中继存储；`relay-fixtures.mjs` 提供软件 WebAuthn 认证器 |

新增源文件时同步更新 `src/layout.json`。

中继服务的运行参数通过环境变量传入：`RELAY_ORIGIN`（客户端登录时签名的公网 https 源，必填）、`RELAY_DB`（SQLite 文件）、`RELAY_HOST`/`RELAY_PORT`（只监听本机，由反向代理转发，默认 `127.0.0.1:8787`）、`RELAY_MESH_TOKEN`（允许创建新 mesh 的运维令牌；不设置则不接受新 mesh）、`RELAY_PUSH=1`（启用 Web Push；VAPID 密钥默认写在数据库旁的 `vapid.json`，可用 `RELAY_VAPID_FILE` 指定）。反向代理要传 `X-Real-IP`，未登录帧的频率限制按它计算。中继启动时会从数据库重新验证每条名册链，数据库被篡改也无法凭空加入成员。

运行时文件（不进 Git）：

```text
runtime/relay/identity.json    节点密钥（DPAPI 加密）
runtime/relay/roster/          名册链
runtime/relay/exposure.json    会话共享设置（第 10 节）
runtime/relay/controller-access.json  每个控制端在本机的访问级别，只能在本机修改（第 11.5 节）
runtime/relay/seen.json        已处理的 eid、nonce、命令 ID、各状态槽见过的最大 seq
runtime/relay/command-state.json  已用过的命令 nonce 与 passkey 签名计数（协议 2）
runtime/relay/slots.json       本节点给每个控制端发布状态槽的 seq、内容摘要和已发提醒（协议 2）
runtime/router/state.json      其中 relay.commands 记录控制端命令的开始与结果（幂等、崩溃后回报 unknown）
runtime/relay/link-state.json  链路状态、发件队列游标
runtime/relay/audit.jsonl      远程命令、拒绝、名册变化的审计日志（不含正文）
```

relay-link 崩溃或中继不可用时，本机桥接完全不受影响；跨机消息停留在 `queued`。

### 13.1 本机操作

```text
desktop-agent-bridge relay init --name <本机名称> --relay wss://relay.example.net/v1/link --origin https://relay.example.net
desktop-agent-bridge relay enroll     # 打印给手机打开的入网链接，等待最多 15 分钟
desktop-agent-bridge relay status     # 配置、公钥、链路状态与共享设置，不含私钥
desktop-agent-bridge relay reset --yes
desktop-agent-bridge relay access list
desktop-agent-bridge relay access set --controller <名称或 ID> --level owner|watch|peer|none
```

入网链接的形式是 `<relayOrigin>/#enroll=<base64url>`，内容为 `{v, relayUrl, nodeId, name, signPub, boxPub, code}`，不含私钥；`#` 之后的部分不会发给服务器。节点在中继上用 `enroll.wait` 帧等待（签名证明持有 `signPub` 对应的私钥），控制端用 `enroll.offer {nodeId, payload:{chain, mac}}` 发来名册链。入网成功后 `config.json` 写入 `meshId`；supervisor 每轮检查这一项，此后自动启动 relay-link（心跳文件 `runtime/relay/heartbeat.json`），不需要重启 supervisor。

relay-link 与 router 之间的本机接口（都需 router token）：`/v1/relay/status`、`/v1/relay/pending`、`/v1/relay/outbound`（`sealed`/`relayed`/`failed`；router 保存已封装的信封，崩溃后重发同一个 `eid`）、`/v1/relay/inbound`。MCP 侧另有 `/v1/relay/nodes` 与 `/v1/relay/threads`。

### 13.2 部署中继服务器

以下以 Ubuntu、域名 `relay.example.net`、对外端口 8443 为例（443 已被其他服务占用时可以这样做；WebAuthn 要求控制端使用域名，不能用 IP）：

1. 安装 Node 24 官方二进制包到 `/opt/node`，并按 `SHASUMS256.txt` 校验；Node 24 自带 `node:sqlite`。
2. 把 `src/relay/` 下的 `encoding`、`keys`、`envelope`、`roster`、`webauthn`、`relay-server` 六个模块和 `ws` 包放到 `/opt/dab-relay`（目录归 root，服务账户只读）。
3. 建系统用户 `dab-relay`，数据目录 `/var/lib/dab-relay`（700）。运维令牌写在 `/etc/dab-relay.env`（`RELAY_MESH_TOKEN=...`，600，仅 root 可读，由 systemd 读入），不要提交或打印到日志。
4. systemd 单元以 `dab-relay` 身份运行 `/opt/node/bin/node /opt/dab-relay/src/relay/relay-server.mjs`，环境变量 `RELAY_DB`、`RELAY_HOST=127.0.0.1`、`RELAY_PORT=8787`、`RELAY_ORIGIN=https://relay.example.net:8443`，并启用 `ProtectSystem=strict`、`ReadWritePaths=/var/lib/dab-relay`、`NoNewPrivileges`。
5. nginx 在 8443 终止 TLS，只转发 `/v1/link`（WebSocket，读写超时 1 小时）和 `/healthz` 到 127.0.0.1:8787，其他路径返回 404。证书若用 certbot standalone 续期，nginx 不能占用 80 端口，并加一个续期后 `systemctl reload nginx` 的 deploy hook。
6. 验证：`https://relay.example.net:8443/healthz` 返回 `{"ok":true}`；WebSocket 连接后先收到 `challenge`，其 `relayOrigin` 应等于 `RELAY_ORIGIN`。

升级时只替换 `/opt/dab-relay/src/relay/` 并 `systemctl restart dab-relay`；数据库中的名册链会在启动时重新验证。

协议 2 的中继在上面六个模块之外还需要 `rpc.mjs` 和 `web-push.mjs`，不需要新的 npm 依赖。升级到协议 2 时：先停服务并备份数据目录（启动时会给 `envelopes` 表加列），替换模块，在 `/etc/dab-relay.env` 加 `RELAY_PUSH=1`（VAPID 密钥会自动生成在数据目录的 `vapid.json`，600），在 nginx 的 `/v1/link` 里加 `proxy_set_header X-Real-IP $remote_addr;` 后 reload，再启动服务。只认协议 1 的节点会自动重连并照常收发。控制端 PWA 上线后，nginx 还要转发 PWA 的静态文件路径，并为它们设置内容安全策略（第 14 节）。

## 14. 威胁模型

| 威胁 | 后果 | 对策 |
|---|---|---|
| 中继服务器被攻破 | 能丢弃、延迟消息，能看到元数据 | 端到端加密与签名；名册由控制端签发；`eid`/nonce 去重防重放 |
| 中继下发被篡改的 PWA 脚本 | 可能在用户确认界面上做手脚 | Service Worker 锁定版本，子资源完整性校验，可在桌面控制台核对的版本指纹；长期方案是原生 App |
| 首次入网被中间人攻击 | 被替换名册 | 二维码中的 `enrollCode` 只走屏幕和摄像头，用 HMAC 绑定名册 |
| 节点被入侵 | 该节点能以 peer 身份读取其他机器上所有未受保护的会话并给它们发消息，并冒称它上面的任意会话，从而用上别处为那些会话写的委托（第 11.6 节） | 只把自己的机器加入名册；敏感会话设为受保护，或打开 `restrictNodes`；peer 无人工授权；只给可信机器上的会话写委托；控制端吊销该节点 |
| 手机丢失 | 拿到手机的人仍需通过生物识别才能使用 passkey | 用备用控制端吊销；授权有效期短 |
| 会话被提示注入，诱导发送恶意消息 | 对方收到 peer 消息 | peer 内容不能产生授权；跨机建任务需人工批准；工具权限只能由主人逐条签名批准（第 11.7 节），签名绑定那一条请求的内容 |
| 消息重复执行 | 同一任务做两次 | 幂等键带节点；`unknown` 不自动重发；人工重发需显式确认风险 |
| 中继给新设备提供旧的状态槽 | 新设备看到过时的状态 | 槽信封由节点签名且带 `seq`；已见过更大 `seq` 的设备会丢弃旧的；界面显示状态的生成时间 |
| 中继看到 `notify` 与 `slot` | 知道某节点何时有待处理事项 | 这是推送所必需的最少元数据；内容、类别和数量（推送里的 n 经加密）都不可见 |
| 通过推送订阅让中继访问内网地址 | 中继被用于 SSRF | 只接受主流推送服务的 https 端点 |
| 软件控制端或控制端设备被别的程序调用（每台机器都可有主控，任何一台被入侵都算） | 能以控制端身份签名请求和命令，并签发新版名册（吊销机器、加入机器、改名） | 主人级别只能在每台机器本地授予，默认 `peer` 与普通节点一样受共享规则限制、不能执行命令；软件控制端不应被授予 `owner` |
| 拿到 `credentialId` 的人尝试恢复 | 查询所在 mesh | `recover.begin` 需要该 passkey 对中继 nonce 的有效断言；失败不区分原因并限速 |

## 15. 实施阶段

| 阶段 | 内容 | 验收 |
|---|---|---|
| P0 | 本文；`envelope`/`roster`/`webauthn` 模块；中继服务（登录、存储转发、在线表、名册链）；节点身份；扫码入网与吊销 | 离线测试覆盖加解密、签名、名册链验证、吊销和重放拒绝；在两台测试机之间交换测试信封 |
| P1 | relay-link；跨机 `send`/`reply`/`ack`/`receipt`；`bridge_list_threads({node})` 与共享规则；`bridge_nodes`；控制端只读面板 | 两台机器上的专用测试会话互发消息，状态链完整，断网恢复后不重复投递 |
| P2a | 协议 2：版本协商、状态槽、提醒、请求与响应、推送（中继侧）；节点发布 `state` 与 `alert`、执行控制端命令（`decision.answer` 之外的管理动作）；控制端协议与密钥核心（设备密钥、passkey 注册与断言、建 mesh、入网、吊销、恢复、命令签名） | 离线测试：槽替换与 `STALE_SLOT`、协议 1 与 2 混合的 mesh 照常收发、命令幂等与崩溃后回报 `unknown`、推送加密可被订阅方解密、恢复流程换出新设备密钥 |
| P2b | 控制端 PWA 界面；跨机决策；控制端回答决策、以 `human` 身份发消息；用手机吊销软件控制端 | 手机回答决策后原会话被唤醒；推送不含正文 |
| P3 | 跨机 `task.create` 与控制端批准；`message.resend`；控制台的远程节点页 | 未经批准的建任务申请不会产生会话；重发需要二次确认 |

每个阶段遵守项目现有规则：测试使用专用会话，不在未授权时启动应用、发送真实消息或重启桌面；改动通信相关代码时运行 `npm test`、`npm run test:python` 和 `npm run check`。

## 16. 未决问题

1. Claude 是否有可供 router 判断“原生跨机可达”的信号；没有的话，跨节点的 Claude↔Claude 是否一律走中继。
2. 中继使用域名证书，还是直接用 IP 证书并在客户端固定公钥。
3. 附件和大段上下文的传输：分块信封，还是另设只存密文的对象存储。
4. 控制端最终是否需要原生 App，以消除 PWA 脚本由中继下发的风险。
5. 多个主人或团队共享 mesh 时的权限分级（本文只考虑单一主人）。
6. 状态槽是否需要按控制端区分内容（例如备用控制端只看健康），还是所有控制端收到相同内容。
7. 节点之间是否也发布状态槽（例如让桌面控制台显示其他机器的健康），还是只发给控制端。
