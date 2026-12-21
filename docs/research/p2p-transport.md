# 调研：让多机通信少依赖公网中继（P2P 传输层）

状态：**调研文档**，不对应任何已实现的代码，也不改变 `docs/multi-node-relay.md`（以下简称“中继协议”）的约定。日期：2026-12-21。

本文回答：现在的公网中继承担了哪些职责；换成 P2P 时每一项由谁承担；主流 P2P 方案的取舍；成本；iOS 手机控制端（PWA）在各方案下怎么连；以及一个**只换传输层、不改信任模型**的推荐方案和迁移路径。文中的主机名、地址均为示例（`relay.example.net`）。

## 结论摘要

1. **不能完全去掉公网可达的东西。** 手机 PWA 不能常驻、不能监听，桌面机常在运营商级 NAT 后面，所以至少需要一个双方都能主动连上的**会合点**（交换地址和信令）、打洞失败时的**转发兜底**，以及 PWA 所在的 **HTTPS 域名**。能去掉的是“自己维护的 VPS”：会合点可以放到免费无服务器平台，或交给 Tailscale 这样的第三方。
2. **钱花在固定月租，不在流量。** 按现在的协议估算，整个 mesh 每月的中继流量在 1 GB 以内，小 VPS 每月约 3.5–6 美元，流量费可以忽略。所以“打洞直连 + 失败才走中继”本身几乎不省钱，价值在于延迟、大响应和中继故障时的韧性；省钱要靠把剩下的会合点搬到免费层（Cloudflare Workers + Durable Objects 免费额度足够，但国内可达性需要实测）。
3. **推荐：信封不变，多路传输。** 在 relay-link 里抽出传输层；桌面之间用 WebRTC DataChannel 直连，信令作为端到端信封经现有中继传递，通道再用名册密钥做一次签名挑战，失败自动退回中继；推送改由节点直接发送；在 P2b 之前把 PWA 域名（passkey 的 `rpId`）与中继域名拆开。信封、名册、命令校验和信任模型都不变。
4. **先实测再决定是否去掉 VPS**（第 6 节）：两台节点机器和手机所在网络的 NAT 类型、IPv6、打洞成功率，以及国内到候选会合点与推送服务的可达性。

## 1. 现有中继承担的职责

下表逐项列出 `src/relay/relay-server.mjs` 与中继协议里中继做的事，以及换成 P2P 之后谁来做、还剩什么必须公网可达。

| # | 职责 | 现在怎么做 | 换成 P2P 后由谁承担 | 还需要公网可达的东西 |
|---|---|---|---|---|
| 1 | 发现与寻址 | 所有成员只认识一个 `relayUrl`；中继维护在线表（`presence`），按 `memberId` 路由 | 节点之间要交换“我现在在哪”（候选地址）。同一局域网可以直接发现；跨网络必须经过双方都能到达的会合点（信令） | **会合点**（信令服务器、DHT 引导节点或协调服务器，至少一个） |
| 2 | NAT 穿透 | 所有成员只建立出站 WSS 连接，天然穿过任何 NAT 和防火墙 | STUN 获取映射地址 + ICE 打洞；双方都是“硬 NAT”（端点相关映射，见 2.1）时打洞失败，只能经转发 | **STUN**（可用公共服务）；**转发兜底**（TURN 或盲转发中继） |
| 3 | 离线存储转发 | SQLite 邮箱，信封最长 7 天，接收方 `take` 后删除 | 发送方自己保留队列，对方上线再发。router 已经把未送达的项保存在 `queued`、链路恢复后用同一 `eid` 重发（中继协议 9.2），语义不变，只是要求**双方同时在线**。也可以让名册里一台常在线的节点代存密文 | 双方很少同时在线时，需要一个常在线的代存者（可以是自己的常开机器，不一定是公网服务器） |
| 4 | 状态槽（协议 2） | 可覆盖信封，`take` 后仍保留；手机任何时候打开都能立刻看到每个节点最后一份状态 | 手机自己在 IndexedDB 缓存最后见到的状态；在线节点可以代存其他节点的槽信封（密文、带签名，代存者读不到也改不了） | 所有节点都离线时，手机只能看到本地缓存（这时本来也没有新状态） |
| 5 | 提醒与推送（协议 2） | 中继持有 VAPID 私钥和订阅；见到带 `notify` 的信封、控制端不在线时推送 `{"pending": n}` | **节点直接调用推送服务**：Web Push 只是向苹果/谷歌推送服务发一个 HTTPS 请求，不要求自有服务器。需要把 VAPID 密钥和订阅分发给节点（见 4.3） | 苹果/谷歌推送服务本身（第三方、免费） |
| 6 | 名册链存储与分发 | 中继保存整条链，给落后的成员补链、广播新版本，启动时重新验证 | 节点之间互相补链（每个节点都有整条链并能逐版验证）；控制端也持有整条链 | 无 |
| 7 | 控制端恢复（`recover.begin`） | 中继按 `credentialId` 在所有名册里查找控制端并校验 passkey 断言 | 任何一个节点都能做同样的校验并返回链（它有名册和 COSE 公钥） | 手机需要能到达某个节点，又回到第 1 项 |
| 8 | 入网会合（`enroll.wait` / `enroll.offer`） | 新节点在中继上等待，手机经中继送来签名的名册 | 扫码时手机和节点通常在同一局域网，可以局域网直连；不在同一网络时经会合点 | 会合点（仅跨网络入网时） |
| 9 | 准入与限额 | 只有名册成员能登录和 `put`；邮箱限额；未登录帧按来源 IP 限频；建新 mesh 要运维令牌 | 每个节点自己只接受名册成员的连接；直连时节点暴露了一个新的入站面（见 5.6 风险） | 无 |
| 10 | PWA 托管与 WebAuthn 源 | PWA 由中继服务器作为静态文件提供；passkey 的 `rpId`/`origins` 写进名册；登录签名绑定 `relayOrigin` | PWA 可以由任何 HTTPS 静态托管提供；`relayOrigin` 只是“某个传输端点”的标识 | **一个 HTTPS 域名**（静态托管即可）。passkey 绑定 `rpId`，域名以后不能随意换 |
| 11 | 协议与能力协商 | `challenge`/`ready`/`presence` 帧带 `protocols`/`features` | 直连握手里带同样的字段 | 无 |

### 1.1 关键观察

1. **公网可达的东西去不掉，但可以变小、变便宜、变成别人的。** 只要有一方在运营商级 NAT（CGNAT）后面、而且两端不在同一局域网，就必须有一个双方都能主动连上的会合点来交换地址；打洞失败时还要有转发。P2P 改变的是“中继转发全部流量”变成“会合点只交换几 KB 的信令，大部分流量直连”。
2. **控制端要看的东西是节点产生的。** 节点离线时不会产生新状态或新提醒；手机打开时只要能连上节点，就可以直接 `state.get`。所以手机侧真正离不开“存储”的只有两件事：手机离线期间产生、而手机上线时产生它的节点恰好又离线了的提醒；以及推送触发。前者可以由在线的其他节点代存，后者由节点直接发 Web Push。
3. **节点之间的“存储转发”已经大半在 router 里。** router 持久化外发项、崩溃后重发同一 `eid`，接收方按 `eid` 和幂等键去重（中继协议 9.2）。去掉中继存储后，代价是“需要同时在线”，不是“丢消息”。对两台通常同时开机工作的桌面机，这个代价可以接受。
4. **信任模型不需要动。** 中继本来就不被信任：信封外层签名、内层端到端加密、名册由 passkey 签发。把传输从 “WSS 到中继” 换成 “直连通道”，接收方仍按同样规则验签、解密、去重，传输层只是一根不可信的管子。
5. **流量很小，成本几乎全是固定的服务器月租**（第 3 节）。所以“混合方案能省多少”的答案主要取决于能不能把剩下的会合点放到免费层，而不是能省多少流量。

## 2. P2P 的主流做法与取舍

### 2.1 原理与成功率

- **NAT 行为。** RFC 4787 按映射行为把 NAT 分为端点无关映射（同一内网端口发往任何目的地都映射成同一个公网端口）和地址/端点相关映射（每个目的地一个新映射）[R3]。前者俗称“简单 NAT”（锥形，国内常说 NAT1–3），后者是“硬 NAT”（对称型，NAT4）。RFC 5780 定义了用 STUN 探测映射和过滤行为的方法 [R4]。
- **ICE / STUN / TURN。** ICE（RFC 8445）收集本机地址（host）、STUN 看到的映射地址（srflx）和 TURN 转发地址（relay），双方交换候选后逐对连通性检查，选出最好的一对 [R1]。TURN（RFC 8656）是标准的转发兜底 [R2]。STUN 只回答“你从外面看是什么地址”，几乎没有流量，可以用公共服务；TURN 要转发全部数据，必须有人运营。
- **硬 NAT 怎么办。** Tailscale 的分析：一侧硬 NAT、另一侧简单 NAT 时，可以用“生日悖论”式端口探测——硬 NAT 一侧开 256 个端口，简单一侧随机探测，探测 1024 次成功率约 98%；**两侧都是硬 NAT 时，20 秒内成功概率约 0.01%，要达到 99.9% 需要每侧约 17 万次探测、约 28 分钟，所以只能走转发（DERP）** [N1]。Tailscale 的内部数据是“十个连接里九个以上最终直连”，但运营商级 NAT 常是对称型且超时很短，两部在不同蜂窝网络上的手机很可能落到 DERP [N2]。
- **实测成功率。** libp2p 的大规模测量（约 443 万次有效结果，167 个国家的对端）中，DCUtR 打洞阶段成功率约 70%±7.1%，TCP 和 QUIC 相近；97.6% 的成功出现在第一次尝试，重试帮助不大；约 29% 的数据点在更早的阶段（中继预约、发现公网地址）就失败而被排除，所以 70% 是“前提满足时”的成功率，不是端到端成功率 [N3]。ProbeLab 对 IPFS 网络的分类统计：端口受限锥形 NAT 后的节点成功率 82.9%，对称型 NAT 后的只有 39.7%（作者也提示对称型的样本可能有误判）[N4]。

**国内网络的情况**：

- **CGNAT 普遍。** 全球测量显示超过 90% 的蜂窝网络自治域使用运营商级 NAT，其中约 40% 是对称型；亚太地区的固网 CGNAT 渗透率是其他地区的两倍以上 [N5]。国内家宽拿到 `100.64.0.0/10` 地址的情况很常见，但具体 NAT 类型因省份和设备模板而异，没有找到按运营商统计的可靠数据，只有论坛经验 [N6]。**“国内移动网络多为 NAT4”在本文里视为未经证实，需要实测。**
- **IPv6 是重要的出路。** 截至 2025 年底，国内 IPv6 活跃用户约 8.69 亿，移动网络 IPv6 流量占比约 70.85%，固网约 32.38% [N7]。IPv6 下没有 NAT，打洞变成“双方防火墙都放行出站后的回包”，成功率预计高得多（推断，需实测）；但不少光猫和路由器默认拦截入站 IPv6，部分型号要超级管理员权限才能改 [N8]。ICE 会同时尝试 IPv6 候选，不需要特别处理。
- **公共 STUN。** `stun.l.google.com:19302` 曾有在国内被封锁的报告 [N9]，当前可达性未核实；有文章列出 `stun.miwifi.com:3478` 等在国内可用 [N10]。STUN 服务器列表应做成可配置，并在第 6 节实测。

**对本项目的含义**：两台桌面机都在国内家宽时，只要有一台是简单 NAT、或双方都有可用的 IPv6，直连大概率能成功；两台都在对称型 CGNAT 后且没有 IPv6 时，只能转发。手机在蜂窝网络上更可能需要转发，而且它本来就不能常驻。

### 2.2 各方案对比

版本与许可证核对于 2026-12-21（npm registry、GitHub API、官方文档）。

| 方案 | 需要的基础设施 | 硬 NAT 下 | Windows 常驻 | Node.js 生态 | iOS PWA 能否直接用 | 许可证 |
|---|---|---|---|---|---|---|
| **WebRTC DataChannel**（自己做信令） | 信令通道（自己的）；STUN（公共）；TURN（自己的或付费） | 标准 ICE；双硬 NAT 需 TURN | 可以，作为 Node 进程里的库 | `node-datachannel` 0.33.7（libdatachannel 绑定，有 win32-x64/arm64 预编译包，支持 Node 24）[S1]；`werift` 0.29.4（纯 TypeScript，无原生依赖，尚未 1.0）[S2]；`@roamhq/wrtc` 0.10.0 [S3]；原 `wrtc` 2021 年后停更 | **能**，Safari 原生支持 [S4] | MPL-2.0 / MIT / BSD-2-Clause |
| **Tailscale** | Tailscale 运营的协调服务器与 DERP；可自建 DERP | 自动端口探测；双硬 NAT 走 DERP；2025 年起支持节点当转发（Peer Relays）[N11] | 有 Windows 服务，需“无人值守模式”才能在注销后保持 [S5] | 无 JS 绑定；`tsnet`/`libtailscale` 只有 Go/C [S6] | 不能直接用；需要装 iOS App（VPN 配置），PWA 再经 tailnet 地址连节点 | 客户端 BSD-3-Clause；协调服务器闭源 [S7]；个人免费计划 6 用户、设备不限、仅非商业 [S8] |
| **Headscale** | 自建协调服务器（公网） | 同 Tailscale | 同 Tailscale | 同上 | iOS 客户端可指定自定义协调服务器 [S9] | BSD-3-Clause |
| **ZeroTier** | ZeroTier 的根服务器与控制器；可自建控制器 | 自动打洞，失败经根服务器转发 | 有 Windows 服务 | 无 | 需要 iOS App | 核心 MPL-2.0，控制器为非商业的源码可见许可 [S10]；免费计划 10 台设备 [S11] |
| **WireGuard 自建网状网** | 至少一个公网可达的端点；没有打洞和转发 | 不处理 NAT | 有 Windows 隧道服务 [S12] | 无 | 需要 iOS App | MIT |
| **NetBird** | 管理、信令、转发服务器（云或自建） | ICE + 自有转发 | 有客户端 | 无 | 需要 iOS App | 客户端 BSD-3-Clause，服务端 AGPL-3.0 [S13] |
| **js-libp2p** | 自己的中继/信令节点（公共引导节点只是尽力而为，官方说明不应放在关键路径上）[S14] | DCUtR 在 JS 里**只支持 TCP** [S15]；浏览器靠 WebRTC 传输经 Circuit Relay 交换 SDP 后直连 [S16] | 可以 | 活跃（libp2p 3.6.0，2026-12）；WebRTC 传输在 Node 下也依赖 `node-datachannel` | 浏览器可以拨号，不能监听；Circuit Relay 服务端不能在浏览器里运行 [S17] | Apache-2.0 OR MIT |
| **Iroh** | 中继服务器：n0 的公共中继免费但限速、不保证可用，官方建议生产用付费或自建 [S18] | QUIC 打洞，失败走中继 | Rust 原生；`@number0/iroh` 1.2.0 有 Windows 预编译包，但落后于 Rust 1.7 [S19] | 绑定较新、成熟度不明 | 浏览器（WASM）只能经中继，不打洞，且无官方 npm 包 [S20] | Apache-2.0 OR MIT |
| **Syncthing 模式**（全局发现 + 社区中继池） | 发现服务器；志愿者运营的中继池（当前约 100 个）[S21] | 中继是盲 TCP 管道，两端在里面自己做 TLS [S22] | Go 程序 | 无可复用的 JS 实现，只能借鉴协议 | 不能 | MPL-2.0 |
| **Hyperswarm / HyperDHT** | 公共引导节点（运营方未公开）或自建 DHT | 一侧随机化 NAT 时开 256 个“生日”套接字探测；**两侧都是随机化 NAT 时直接放弃**（`HOLEPUNCH_DOUBLE_RANDOMIZED_NATS`），要自己配转发节点 [S23] | 有 Windows 预编译包（udx-native） | 成熟、活跃 | 不能；浏览器中继项目已归档且标明勿用于生产 [S24] | MIT / Apache-2.0 |

### 2.3 取舍

- **手机是决定因素。** iOS PWA 里唯一的点对点通道是 WebRTC；其余能用的都是“连某个服务器”（WebSocket、WebTransport）。Tailscale、ZeroTier、WireGuard、NetBird 都要在手机上装原生 App 并占用唯一的 VPN 配置；libp2p、Iroh、Hyperswarm 在浏览器里要么只能经中继、要么根本不能用。所以**无论桌面之间用什么，手机都需要一个会合点**。
- **桌面之间：WebRTC DataChannel 最贴合现有设计。** 它只是一条加密的数据管道，信令可以直接走现有的端到端信封（5.2），不引入新的身份体系，和手机端用的是同一种技术；需要的只有一个 Node 库。libp2p 带来自己的 PeerId、多路复用和 DHT，等于再造一套身份和发现，而本项目的身份与发现已经由名册解决。
- **库的选择。** `node-datachannel` 底层成熟（libp2p 也用它），但它是原生扩展，要跟 Node 大版本和 `npm run check` 的本地依赖校验配合；`werift` 无原生依赖、安装最省事，但尚未 1.0。建议在 T1 实测中两者都试，与 Safari 互通且在 Windows 服务进程里稳定的那个胜出。
- **覆盖网络（Tailscale 等）最省事但改变了依赖关系。** 它不破坏本项目的信任模型（信封仍然端到端加密、签名，Tailscale 的协调服务器即使被攻破也只是又一个不可信的管子），但每台设备都要装客户端，iOS 上与其他 VPN 类应用冲突，国内访问其协调服务器和 DERP 的延迟也需要实测。适合作为“我自己的机器已经在用 Tailscale”时的可选传输，不适合作为默认。
- **借鉴 dsh-Go 的做法。** 公开项目 dsh-Go（AGPL-3.0）[D1] 的设计与本文推荐的方向一致，只借思路、不复用代码：
  - 中继只做“介绍 + 盲转发”：每台主机按公钥哈希寻址，中继不持有身份密钥，端到端的 Noise_IK 握手和全部流量都在 WebSocket 二进制帧里；中继可选地下发 STUN/TURN 配置，TURN 凭据按会话临时签发，密钥不下发给客户端 [D2]。
  - 中继有两个实现：零依赖的 Node 服务器，以及跑在 Cloudflare 免费计划上的 Workers + SQLite Durable Object 版本 [D2]。
  - 直连在已有的加密中继会话里协商：双方都声明 `p2p` 能力时，经中继会话交换 WebRTC offer/answer/ICE，建立 DataChannel 后在其上**重新做一次完整握手**，再原子地切换会话；任何失败都静默退回中继；局域网优先 [D3]。这与 5.2 的“信令走现有信封、通道再做一次签名挑战、失败退回中继”相同。
  - 它的 agent-hive 设计让多台主机经手机节点互相转发，手机决定哪些内容可以过境 [D4]。本项目的手机不能常驻，这种做法只能作为“手机在前台时”的补充路径，不能代替会合点；而且它让手机成为转发者，与本项目“控制端只是视图和命令发起方”的定位不同，不建议采用。

## 3. 成本对比

### 3.1 现在：一台小 VPS

**流量估算**（按中继协议的限额和发布策略，取偏大的日常用量）：

| 来源 | 估算 | 每月 |
|---|---|---|
| 节点间消息与回执 | 每天 500 条消息，每条信封约 4 KB，另有约 5 个 1 KB 的回执 | 约 0.1 GB |
| 跨机读取 `thread.read` | 每天 100 次，每次最多约 100 KB（中继协议第 10 节的 96 KiB 上限） | 约 0.3 GB |
| 状态槽与提醒 | 每个节点给每个控制端每天几百份，每份几 KB（上限 64 KiB） | 约 0.1–0.3 GB |
| 心跳与 TLS/WebSocket 开销 | 每个连接 30 秒一次 | 约 0.05 GB |
| **合计（中继双向）** | | **约 1 GB 以内** |

最便宜的 VPS 套餐一般含每月 1 TB 以上的流量（例如 AWS Lightsail 5 美元档含 1 TB，Hetzner 的入门机型含 20 TB）[C1][C2]，所以中继**按量算几乎不花钱，成本就是固定月租**：海外小 VPS 大约每月 3.5–6 美元/欧元 [C1][C2]；面向国内访问、线路较好的香港或日本 VPS 通常更贵。中继进程本身只占几十 MB 内存。如果这台 VPS 本来就为了别的用途在付费，中继的边际成本接近零，去掉中继也省不下钱。

### 3.2 免费层能不能承担会合、信令和离线消息

**Cloudflare Workers + Durable Objects（免费计划）** [C3][C4][C5]：

- 免费计划只能用 SQLite 后端的 Durable Object；每天 10 万次请求、13,000 GB·秒的持续时间、500 万行读、10 万行写，总存储 5 GB，超出后操作失败（不是计费）。
- WebSocket：建立连接算一次请求；收到的消息按 20:1 折算请求数；发出的消息和协议层 ping 不计费，`setWebSocketAutoResponse()` 自动回复的心跳也不计费且不唤醒对象；使用 Hibernation API 时，空闲期间不计持续时间。定时器（`setTimeout`/`setInterval`）会阻止休眠，要改用 alarm。
- WebCrypto 支持 Ed25519、X25519、ECDSA P-256、ECDH、HKDF、AES-GCM [C6]，覆盖信封校验、VAPID 签名和 RFC 8291 推送加密；外发 `fetch` 每次调用最多 50 个子请求 [C3]，足够发推送。
- 按 3.1 的用量：2 台节点 + 1–2 个控制端，每天几千个信封，折算后每天几百到几千次请求、几千行写入，**离免费额度有一到两个数量级的余量**。公开项目 dsh-Go 已经有一个跑在免费计划上的 Workers + SQLite Durable Object 中继实现（每台主机一个对象、Hibernation、单个 alarm 处理全部超时、纯 WebCrypto）[D1]，可作为可行性旁证。
- **最大的不确定性是国内可达性。** Cloudflare 的中国网络只对企业客户开放，并要求备案；从境外节点访问的国内用户可能遇到更高的延迟和丢包 [C7][C8]。有用户反映 `workers.dev` 在国内被 SNI 阻断、建议绑定自己的域名 [C9]（未见官方确认）；免费计划自定义域名在各运营商下的表现没有找到可靠的测量数据。必须按第 6 节实测。

**Cloudflare Realtime TURN** [C10]：按 Cloudflare 发往客户端的流量计费，每 GB 0.05 美元；与其 SFU 一起使用时免费。官方页面上没有找到单独的免费额度（常被引用的“每月 1000 GB 免费”未能在官方页面核实）。按 3.1 的用量，即使全部走 TURN，每月也只有几美分。

**Tailscale 免费计划**：见 2.2；协调服务器和 DERP 转发都由 Tailscale 运营，个人使用不收费，但所有设备都要装客户端。

**其他**：Fly.io 新账户只有少量试用额度，绑卡后每月 5 美元额度 [C11]；Deno Deploy 免费档每月 100 万次请求，但官方已宣布 2027 年 4 月下线 [C12]，不宜作为长期依赖。

### 3.3 混合方案省多少

| 方案 | 自有服务器 | 每月成本（估） | 依赖 |
|---|---|---|---|
| 现状：全部经中继 | 1 台小 VPS | 约 3.5–6 美元（若 VPS 另有用途则约为 0） | 自己的 VPS |
| 混合（R1）：信令 + 直连 + 失败走中继 | 1 台小 VPS | 同上；流量减少，但流量本来就不花钱 | 自己的 VPS |
| 混合（R2）：会合点放 Workers + DO，直连，失败走 TURN 或 DO 转发 | 无（需要一个域名） | 0 美元 + 域名费用（每年约 10 美元级）；TURN 几美分 | Cloudflare 免费层与其国内可达性 |
| Tailscale（R3） | 无 | 0 美元 | Tailscale 协调服务器、DERP；每台设备装客户端 |

结论：**“信令最小化 + 打洞直连 + 失败才走中继”本身几乎不省钱**，因为钱花在固定月租而不是流量上。它的价值在于：降低延迟、大响应（`thread.read`）不绕路、中继不可用时同一局域网或可直连的机器仍能通信。真正省钱的是把剩下的会合点搬到免费层（R2）或交给第三方（R3）。

## 4. iOS 手机控制端（PWA）的约束

### 4.1 基本约束

- **不能常驻后台。** PWA 切到后台或锁屏后，页面很快被挂起，WebSocket 和 WebRTC 连接都会断开；不能靠手机保持在线来收消息或当转发节点 [N-IOS]。所以手机永远是“偶尔上线”的成员：它上线时要能立刻拿到状态，离线时要靠推送叫醒用户。
- **推送只能用 Web Push。** iOS 16.4 起，添加到主屏幕的 Web App 支持 Web Push，订阅必须由用户点按触发 [N-PUSH]；中继协议 12.3 已按此设计。推送不能用来在后台运行代码同步数据，只能显示通知，用户点开后 PWA 再联网取数据。
- **前台可以用 WebRTC DataChannel。** Safari 支持 `RTCPeerConnection` 和 DataChannel [N-RTC]，所以手机在前台时可以与节点直连；但发起直连前仍需要信令通道。
- **页面必须来自 HTTPS 源，passkey 绑定 `rpId`。** PWA 只能连 `wss://`（混合内容规则），WebAuthn 的 `rpId` 必须是页面所在域名或其上级域名。现在 PWA 计划由中继提供，`rpId` 就是中继域名。**一旦手机登记了 passkey，换域名就要重新登记所有控制端。** 因此无论选哪条路线，都应在 P2b 之前把“PWA 所在域名”与“传输端点”拆开（5.4 的 T3）。
- **iOS 同时只能启用一个 VPN 配置。** Tailscale、ZeroTier 等在 iOS 上以 VPN 形式工作；手机如果已经在用别的 VPN 类应用，两者不能同时开启。

### 4.2 各方案下手机怎么连

| 方案 | 手机前台时 | 手机离线/后台时 |
|---|---|---|
| 现状（中继） | WSS 连中继，取邮箱、状态槽，发请求与命令 | 中继存信封，按 `notify` 发 Web Push |
| R1 混合 + 自有 VPS | 同现状；大响应可选 WebRTC 直连节点，信令经中继 | 同现状 |
| R2 免费会合点 | WSS 连 Workers 上的会合点（邮箱、状态槽同现状）；可选 WebRTC 直连 | Durable Object 存信封；推送由节点或会合点发 |
| R3 Tailscale | 手机开 Tailscale 后，PWA（仍由一个静态 HTTPS 域名提供）用 `wss://<节点>.<tailnet>.ts.net` 直接连节点，证书由 Tailscale 提供的 HTTPS 功能签发 [T-CERT] | 节点直接发 Web Push；手机上没有任何东西能代存，节点离线期间手机只能看本地缓存 |
| 纯 P2P、没有任何会合点 | 只有在同一局域网，或节点有公网 IPv6 且对外开放端口、带有效域名证书时才能连 | 无法收到任何节点上的新事件，只剩节点直接发的推送 |

### 4.3 推送改由节点发送

Web Push 的发送方只需要：订阅信息（`endpoint`、`p256dh`、`auth`）和订阅时登记的 VAPID 私钥。一个 PWA 的 Service Worker 注册只有一个订阅，订阅绑定一个 VAPID 公钥，所以**所有要发推送的节点必须共用同一对 VAPID 密钥**。建议：

1. 控制端生成 mesh 级的 VAPID 密钥对，用它订阅推送。
2. 控制端把 `{vapid 私钥, subscription}` 作为新内层 `kind:"push.config"` 分别封装给每个 `owner` 级别的节点（端到端加密，中继或会合点看不到）。
3. 节点在要发 `notify` 提醒且控制端不在线（会合点的在线表）时，自己按 RFC 8291/8292 发推送，内容仍只有 `{"pending": n}`；各节点各自限频。
4. 名册吊销节点后，控制端换 VAPID 密钥并重新订阅、重新分发。

风险：持有 VAPID 私钥的节点被入侵后可以向手机发伪造的“有 n 件事”通知。通知本身不含内容，打开后 PWA 以签名过的状态为准，所以影响限于打扰。此外，节点所在网络要能访问苹果推送服务，需要实测（第 6 节）。

## 5. 推荐方案与分阶段迁移

### 5.1 原则

- **信封是唯一的数据单位，传输层可替换。** 中继协议第 7 节的信封（外层签名、内层 X25519+HKDF+AES-GCM）、第 4 节的名册链、第 11 节的命令校验全部不变。任何传输送来的信封，接收方都按现在的 `openEnvelope` / `verifyOuter` / `eid` 去重处理。
- **直连通道只是又一个不可信的管子。** 通道握手要绑定名册身份（防止把信封送给冒充者，也防止陌生人消耗资源），但即使握手被攻破，对方也只能做“被攻破的中继”能做的事：丢弃、延迟、看元数据。
- **不新开本机固定端口。** WebRTC/ICE 使用临时 UDP 端口、由出站流量打开映射，符合中继协议第 13 节“不占用新的本机固定端口”和 AGENTS.md 里固定端口只归一个安装所有的规则。不推荐在节点上开一个固定的公网监听端口。
- **中继降级为“会合点 + 兜底”，不立即删除。** 现有中继继续提供：登录、在线表、信令转发、打洞失败时的密文转发、手机邮箱与状态槽。每一步都能退回现状。

### 5.2 推荐架构：“信封不变，多路传输”

```text
 节点 A                                                            节点 B
 router ─ relay-link ─┬─ DirectTransport ══ WebRTC DataChannel（DTLS，直连）══ DirectTransport ─┬─ relay-link ─ router
                      │                    ▲ 信令 = kind:"signal" 的端到端信封                    │
                      └─ RelayTransport ═══╩══ 会合点 / 兜底中继（现有 relay-server）═════ RelayTransport ┘
                                                     ▲
                                                     ║ WSS（手机前台时可再升级为 WebRTC 直连）
                                                 控制端 PWA ←── Web Push（由节点直接发给推送服务）
```

1. **传输抽象。** 把 `relay-link.mjs` 里直接操作 WebSocket 的部分（`put`、`deliver`、`take`、`presence`）抽成 `Transport` 接口：`send(env) → {stored|delivered|rejected}`、`onEnvelope(env, ack)`、`online(memberId)`。现有逻辑成为 `RelayTransport`。路由规则：对某个接收方，直连通道可用就走直连，否则走中继；同一个 `eid` 可能经两条路到达，接收方本来就按 `eid` 去重。
2. **信令走现有信封。** 新增内层 `kind:"signal"`（SDP offer/answer、ICE 候选），用普通 v1 信封、短过期时间（例如 60 秒）经会合点送达。好处：会合点看不到 ICE 候选（也就看不到对方的内网地址），信令天然带名册签名，不需要另一套鉴权。
3. **通道绑定名册身份。** SDP 里的 DTLS 指纹已经在签名、加密的信令信封里；通道建立后双方再交换一次签名挑战（`purpose:"dab.direct-auth/1"`，签名输入包含双方 `nodeId`、双方 DTLS 指纹和随机数，形式与 `authPayload` 相同），任何一方校验失败就关闭通道。
4. **通道内的帧。** 复用中继帧的含义：`put {env}` → 接收方 relay-link 把信封交给 router 并持久化后回 `taken {eid}`。对发送方而言，这一步合并了中继的 `stored` 和接收方的 `take`，router 中的状态可以直接从 `queued` 走到 `accepted`（`relayed` 只表示“由中继代存”）。
5. **能力协商。** 节点在 `features` 里声明 `direct`（中继协议 6.1.1 的机制）；只对声明了 `direct` 的成员发 `signal`。协议 1/2 的老节点照常只走中继。
6. **推送改由节点发送**（见 4.3）。中继上的推送保留为兜底，直到所有节点都支持。
7. **控制端。** PWA 在前台时先连会合点拿状态槽和提醒，再按需对在线节点发起 WebRTC 直连，用于 `thread.read` 这类较大的响应；连不上就继续走中继。手机端不常驻，所以手机永远需要会合点或代存者。

### 5.3 去不去掉自有 VPS：两条可选路线

完成 5.2 之后，自有 VPS 只承担“会合点 + 兜底 + 手机邮箱”。是否继续去掉它，按第 6 节的实测结果决定：

| 路线 | 做法 | 适用条件 |
|---|---|---|
| R1 保留小 VPS | 现有 relay-server 继续当会合点与兜底；直连承担大部分流量 | 这台 VPS 本来就有其他用途，或者免费层在实测中不可用 |
| R2 免费无服务器会合点 | 把 relay-server 的会合与邮箱逻辑移植到 Cloudflare Workers + Durable Objects（SQLite 后端，WebSocket Hibernation），推送由节点发；打洞失败的少数情况走 TURN 或继续经 DO 转发小消息 | 实测国内各网络能稳定访问自定义域名上的 Worker，且免费额度够用（3.2 的估算显示够用） |
| R3 借用 Tailscale 网络 | 节点和手机都装 Tailscale，节点之间的“直连 + 兜底”交给 Tailscale；PWA 用 Tailscale 提供的 HTTPS 证书连节点 | 手机不需要同时使用别的 VPN 类应用；接受依赖第三方协调服务器 |

不推荐的方向：把节点直接暴露为公网 IPv6 上的 WSS 服务（需要固定端口、域名证书和动态 DNS，还打开了入站攻击面）；以及在 Node.js 里引入完整 libp2p 或 Hyperswarm（见 2.3，手机端用不上，收益不抵复杂度）。

### 5.4 分阶段迁移

| 阶段 | 内容 | 验收（离线测试为主） |
|---|---|---|
| T0 | `Transport` 抽象，现有中继逻辑改成 `RelayTransport`，行为不变；在测试里加内存假传输 | 现有 `tests/node/relay-*.test.mjs` 全部通过；新增“同一 `eid` 经两条路到达只投递一次” |
| T1 | **实测**（第 6 节）：两台节点机器和手机所在网络的 NAT 类型、IPv6、打洞成功率、国内到候选会合点的可达性 | 得到决定 5.3 路线的数据；不改运行代码 |
| T2 | `DirectTransport`（节点之间 WebRTC DataChannel，库按 T1 结果在 `node-datachannel` 与 `werift` 之间选定），`kind:"signal"`，`direct` 能力，`dab.direct-auth/1`；默认关闭，配置项开启 | 离线测试：两个进程内的节点经假信令建立通道、互发信封、冒充者握手被拒、通道中断后自动退回中继且不重复投递 |
| T3 | **PWA 源与中继源解耦**（必须在 P2b 手机控制端正式登记 passkey 之前做）；推送改由节点发送；`web-push.mjs` 改为只用 WebCrypto（Node、浏览器、Workers 通用） | 推送加密结果可被订阅方解密（沿用现有测试向量）；名册里 `rpId` 指向静态托管域名 |
| T4 | 控制端在前台时对在线节点发起 WebRTC 直连（可选） | 直连失败时界面无感退回中继 |
| T5（可选） | 按 T1 的数据选择 R1/R2/R3。若选 R2：会合点移植到 Workers + Durable Objects，保留 relay-server 作为自托管选项 | 同一套离线测试同时跑 Node 版和 Workers 版会合点（用 Miniflare 之类的本地模拟，不连真实账号） |

### 5.5 需要改的模块

| 模块 | 改动 |
|---|---|
| `src/relay/relay-link.mjs` | 拆出 `Transport` 接口与 `RelayTransport`；按接收方选路；直连通道的生命周期 |
| 新增 `src/relay/direct-link.mjs` | WebRTC DataChannel 传输、信令收发、`dab.direct-auth/1` 握手；同步更新 `src/layout.json` |
| `src/relay/rpc.mjs` | `NODE_FEATURES` 增加 `direct`；内层 `signal` 的格式校验 |
| `src/relay/envelope.mjs`、`roster.mjs`、`commands.mjs`、`keys.mjs` | **不改**（这是“只换传输层”的边界） |
| `src/mcp/remote-peers.mjs` | 外发项可以不经 `relayed` 直接到 `accepted`；记录每项走的传输，供控制台显示 |
| `src/relay/web-push.mjs` | 改用 WebCrypto；节点侧新增“持有 VAPID 密钥与订阅、按提醒发推送”的逻辑 |
| `src/controller/controller.mjs`、`passkey.mjs` | 配置里把 PWA 源（`rpId`/`origins`）与传输端点（`relayUrl`/`relayOrigin`）分开；可选的 WebRTC 直连 |
| `src/relay/relay-server.mjs` | `signal` 信封不进邮箱（在线才转发，否则拒绝）；可选：更小的默认限额 |
| `package.json` | 新增 WebRTC 依赖：`werift`（纯 JS）或 `node-datachannel`（原生扩展，需要核对 Windows 预编译包与 Node 24 ABI，以及 `npm run check` 的本地依赖校验） |
| `docs/multi-node-relay.md` | 新增“传输”一节：直连、信令、选路、`direct` 能力；状态表补充直连路径 |

### 5.6 风险

| 风险 | 说明 | 缓解 |
|---|---|---|
| 国内网络打洞成功率低 | CGNAT 与对称型 NAT 常见（2.1），两端都是硬 NAT 时只能转发 | 兜底永远保留；先实测再决定；优先尝试 IPv6 候选 |
| 暴露真实 IP | 直连后名册成员能看到彼此的公网地址；STUN 服务器能看到本机公网地址。现在只有中继能看到 | 只对名册成员发信令；配置里允许关闭直连或只允许 IPv6/局域网候选 |
| WebRTC 依赖 | `node-datachannel` 是 C++ 扩展，Node 大版本升级时要等预编译包；`werift` 无原生依赖但尚未 1.0。任一种加载失败时都要能自动退回中继 | 可选依赖 + 运行时探测；失败只记日志，不影响中继路径 |
| Windows 防火墙 | 首次收 UDP 时可能弹出防火墙提示，或被组策略阻止 | 实测（第 6 节）；文档说明；失败退回中继 |
| 新的入站面 | 直连通道要处理来自外部的数据包 | 只接受信令里出现过的 DTLS 指纹；握手失败立即关闭；限额与中继一致 |
| passkey 绑定域名 | `rpId` 一旦登记，换域名就要重新登记所有控制端 | T3 在 P2b 之前完成，PWA 用一个长期不变的域名 |
| 免费层政策变化与国内可达性 | 免费额度、`workers.dev` 在国内的可达性都不受我们控制 | 只把会合点放上去，数据都是密文；保留自托管 relay-server，切换只改 `relayUrl` |
| 测试负担 | 多一条传输路径，组合更多 | 所有新逻辑先用离线假传输测试；真实网络测试只按第 6 节的授权计划执行 |

## 6. 验证计划（只列计划，执行前需要机器主人授权）

全部在一个**专用测试 mesh** 上进行，不连生产 mesh，不向真实会话发消息，不改运行中的安装。

1. **NAT 与地址普查**（两台节点机器 + 手机的 Wi-Fi 和蜂窝网络）：
   - 记录路由器 WAN 口地址与 STUN 看到的公网地址，判断是否在 CGNAT 后面（WAN 口是 `100.64.0.0/10` 或私有地址即为 CGNAT）。
   - 用支持 RFC 5780 的 STUN 客户端判断映射行为（端点无关 / 地址相关 / 端点相关）和过滤行为。
   - 是否有全局 IPv6 地址；光猫/路由器是否默认拦截入站 IPv6。
2. **打洞实验**：一个独立的测试脚本（不接 router），两端分别用 `node-datachannel` 和 `werift` 经测试会合点交换信令，每对网络组合在不同时段各试 20 次，记录：是否连通、选中的候选对类型（host / srflx / relay）、IPv4 还是 IPv6、建立耗时。手机端用一个测试页面在 Safari 里做同样的实验。
3. **可达性与延迟**：从各个网络访问候选会合点（自定义域名上的 Worker、`workers.dev`、现有中继）、公共 STUN 服务器、`web.push.apple.com`、Tailscale DERP，记录成功率和往返时间。
4. **Windows 常驻**：所选 WebRTC 库在 supervisor 管理的进程里能否加载、防火墙是否弹窗、休眠唤醒后通道能否自动重建。
5. **决策规则**（建议）：节点之间直连成功率高（例如 ≥80%）且免费会合点在所有网络稳定可达 → R2；直连成功率低或免费层不稳定 → R1，只把直连当作省带宽和降延迟的优化；手机不使用其他 VPN 类应用且主人接受第三方协调 → 可以评估 R3。

## 7. 参考资料

访问日期均为 2026-12-21。标注“未核实”的条目只见于搜索摘要或社区讨论。

标准

- [R1] RFC 8445, Interactive Connectivity Establishment (ICE). https://www.rfc-editor.org/rfc/rfc8445
- [R2] RFC 8656, Traversal Using Relays around NAT (TURN). https://www.rfc-editor.org/rfc/rfc8656
- [R3] RFC 4787, NAT Behavioral Requirements for Unicast UDP. https://www.rfc-editor.org/rfc/rfc4787
- [R4] RFC 5780, NAT Behavior Discovery Using STUN. https://www.rfc-editor.org/rfc/rfc5780

NAT 穿透与网络

- [N1] Tailscale, How NAT traversal works. https://tailscale.com/blog/how-nat-traversal-works
- [N2] Tailscale, NAT traversal improvements, pt. 1. https://tailscale.com/blog/nat-traversal-improvements-pt-1
- [N3] Challenging Tribal Knowledge: Large Scale Measurement Campaign on Decentralized NAT Traversal. https://arxiv.org/html/2510.27500v1
- [N4] ProbeLab, Can libp2p punch through NATs? https://probelab.io/blog/can-libp2p-punch-through-nats/
- [N5] A Multi-perspective Analysis of Carrier-Grade NAT Deployment (IMC 2016). https://ar5iv.arxiv.org/html/1605.05606
- [N6] V2EX 关于国内家宽 CGNAT 与 NAT 类型的讨论（社区经验，未核实）。https://v2ex.com/t/875105
- [N7] 新华网，《中国IPv6发展报告（2026）》相关报道。https://www.news.cn/tech/20260729/dbbaf8a077184270b62ca35bd297b31a/c.html
- [N8] V2EX 关于光猫与路由器默认拦截入站 IPv6 的讨论（社区经验）。https://v2ex.com/t/808068
- [N9] OONI probe issue #875（Google STUN 在国内被封锁的报告，2019）。https://github.com/ooni/probe/issues/875
- [N10] 国内可用 STUN 服务器列表（个人博客，2025）。https://blog.zhheo.com/p/v4jy226i.html
- [N11] Tailscale, Peer Relays (beta). https://tailscale.com/blog/peer-relays-beta

iOS

- [N-RTC] caniuse: RTCPeerConnection / RTCDataChannel. https://caniuse.com/rtcpeerconnection ，https://caniuse.com/mdn-api_rtcdatachannel
- [N-IOS] Apple Developer Forums：锁屏或切到后台时 WebRTC 被挂起（开发者反馈，非官方文档）。https://developer.apple.com/forums/thread/774239 ；挂起后底层网络停止（Apple DTS 对原生 App 的说明）。https://developer.apple.com/forums/thread/799259
- [N-PUSH] WebKit, Web Push for Web Apps on iOS and iPadOS. https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/ ；Meet Web Push（不支持静默推送）。https://webkit.org/blog/12945/meet-web-push/
- [T-CERT] Tailscale, Enabling HTTPS（tailnet 内的 HTTPS 证书）。https://tailscale.com/kb/1153/enabling-https

实现与许可证

- [S1] node-datachannel. https://github.com/murat-dogan/node-datachannel
- [S2] werift. https://github.com/shinyoshiaki/werift-webrtc
- [S3] @roamhq/wrtc（npm registry）。https://registry.npmjs.org/@roamhq/wrtc
- [S4] caniuse: rtcpeerconnection 数据。https://github.com/Fyrd/caniuse/blob/main/features-json/rtcpeerconnection.json
- [S5] Tailscale, Run unattended. https://tailscale.com/kb/1088/run-unattended
- [S6] Tailscale tsnet. https://tailscale.com/kb/1244/tsnet ；libtailscale. https://github.com/tailscale/libtailscale
- [S7] Tailscale open source. https://tailscale.com/opensource
- [S8] Tailscale pricing. https://tailscale.com/pricing
- [S9] Headscale clients. https://headscale.net/stable/about/clients/
- [S10] ZeroTierOne LICENSE. https://github.com/zerotier/ZeroTierOne/blob/dev/LICENSE.txt
- [S11] ZeroTier pricing. https://www.zerotier.com/pricing/
- [S12] wireguard-windows enterprise docs. https://github.com/WireGuard/wireguard-windows/blob/master/docs/enterprise.md
- [S13] NetBird LICENSE. https://github.com/netbirdio/netbird/blob/main/LICENSE
- [S14] IPFS public utilities. https://docs.ipfs.tech/concepts/public-utilities/
- [S15] js-libp2p DCUtR source. https://github.com/libp2p/js-libp2p/blob/main/packages/protocol-dcutr/src/dcutr.ts
- [S16] js-libp2p WebRTC transport. https://github.com/libp2p/js-libp2p/tree/main/packages/transport-webrtc
- [S17] js-libp2p circuit relay v2. https://github.com/libp2p/js-libp2p/tree/main/packages/transport-circuit-relay-v2
- [S18] Iroh relays. https://docs.iroh.computer/concepts/relays
- [S19] iroh-ffi（含 iroh-js）。https://github.com/n0-computer/iroh-ffi
- [S20] Iroh WASM/browser support. https://docs.iroh.computer/deployment/wasm-browser-support
- [S21] Syncthing relay server. https://docs.syncthing.net/users/strelaysrv.html ；中继池。https://relays.syncthing.net/endpoint
- [S22] Syncthing relay protocol v1. https://docs.syncthing.net/specs/relay-v1.html
- [S23] HyperDHT holepuncher. https://github.com/holepunchto/hyperdht/blob/main/lib/holepuncher.js
- [S24] hyperswarm-dht-relay（已归档）。https://github.com/holepunchto/hyperswarm-dht-relay

成本

- [C1] AWS Lightsail pricing. https://aws.amazon.com/lightsail/pricing/
- [C2] Hetzner Cloud cost-optimized. https://www.hetzner.com/cloud/cost-optimized/
- [C3] Cloudflare Workers limits. https://developers.cloudflare.com/workers/platform/limits/
- [C4] Durable Objects pricing. https://developers.cloudflare.com/durable-objects/platform/pricing/
- [C5] Durable Objects WebSocket best practices. https://developers.cloudflare.com/durable-objects/best-practices/websockets/
- [C6] Workers Web Crypto. https://developers.cloudflare.com/workers/runtime-apis/web-crypto/
- [C7] Cloudflare China Network. https://developers.cloudflare.com/china-network/
- [C8] Cloudflare 中国网络说明。https://www.cloudflare.com/zh/network/china/
- [C9] `workers.dev` 在国内被 SNI 阻断的用户报告（2023，未核实）。https://www.github.com/maple3142/GDIndex/issues/206
- [C10] Cloudflare Realtime TURN. https://developers.cloudflare.com/realtime/turn/
- [C11] Fly.io pricing. https://docs.fly.io/about/pricing
- [C12] Deno Deploy pricing. https://deno.com/deploy/pricing

dsh-Go（AGPL-3.0，只借鉴思路，未复用代码）

- [D1] https://github.com/ccch1mneyyy/dsh-Go
- [D2] docs/design/gateway-relay.md. https://github.com/ccch1mneyyy/dsh-Go/blob/main/docs/design/gateway-relay.md
- [D3] docs/design/desktop.md. https://github.com/ccch1mneyyy/dsh-Go/blob/main/docs/design/desktop.md
- [D4] docs/design/agent-hive.md. https://github.com/ccch1mneyyy/dsh-Go/blob/main/docs/design/agent-hive.md
