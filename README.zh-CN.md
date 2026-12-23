# Desktop Agent Bridge

运行 `desktop-agent-bridge console`（源码安装使用 `node bin/desktop-agent-bridge.mjs console`）打开本机控制台。可按消息 ID、会话或状态筛选队列，检查匹配的桌面适配配置、从 GitHub 查找匹配当前构建的适配包或导入可信本地包，并在空闲时激活。控制台打开后是一个协作空间，而不是聊天列表：每台机器是一个区域，每个桌面会话是所属应用里的一个节点，消息是节点之间的线，线上的圆点停在哪里，消息就处在哪个阶段（排队、已交给中继、对方已接收）。默认只画在途和需检查的消息，已投递未读的记在接收方会话上，选中会话才显示它的历史往来。标题栏的状态灯概括路由、服务、适配、接入和中继；底部的阶段带统计各阶段的消息数；可筛选的消息台账、适配管理、多机设置和接入以侧页的形式盖在空间上。详见[控制台设计](docs/console-design.md)。用 `npm run build:console` 构建后（需要 Rust 和 Visual Studio C++ 生成工具），控制台运行在一个很小的 Tauri 宿主里：关到托盘时不保留 WebView，内存约 90 MB。没有构建时退回 Electron，这时安装需保留 npm 可选依赖。未知构建需要经过验证的匹配配置。

桌面应用更新后，控制台先从 GitHub 获取同一构建的适配包；GitHub 上没有时，先用最接近版本的适配包只开读取，并可在一次性测试会话里验收。[获取、验收与命令](docs/unknown-builds.md)。

「多机」页显示本机是否已加入中继 mesh、与中继的连接、名册里的其他节点及在线状态，以及最近的跨机消息（含 `relayed`、`accepted` 阶段和 `RECIPIENT_NOT_EXPOSED` 等拒收原因）。同一 mesh 里的机器默认互相共享全部会话（受保护的除外），也可以改为只共享清单里的会话。共享设置 `runtime/relay/exposure.json` 可在这里查看和编辑，保存前会校验格式、检查文件是否被改动并弹窗确认。尚未入网时，页面给出 `desktop-agent-bridge relay init` 和 `relay enroll` 的步骤。私钥和路由令牌只留在主进程，不会显示。协议见 [docs/multi-node-relay.md](docs/multi-node-relay.md)。

关闭控制台后会收进 Windows 系统托盘。左键图标恢复窗口，右键可预览队列或退出控制台。主窗口与托盘面板都会跟随系统的浅色 / 深色主题和强调色，在 Windows 11 上使用 Mica 与 acrylic 背景材质。

**等你决定。** 控制台首页右侧列出停在提问或权限审批上的会话，包括给了本机 `watch` 或 `owner` 的其他机器上的会话。展开卡片能看到完整的问题、选项或命令，直接作答。批准操作，以及回答另一台机器上的会话，每次都要用 Windows Hello 确认：先在设置里登记这台电脑，另一台机器要在它自己的控制台上同意一次。桥接还没有验证过格式的请求会注明，需要在应用里回答。[规则](docs/multi-node-relay.md)

蜂巢盘上的应用图标默认从本机已安装的应用里读取。想换成别的图标，可以放在 `runtime/console/icons/<应用>.png`（或分深浅主题的 `<应用>-dark.png`、`<应用>-light.png`，应用名为 `claude`、`codex`、`deepseek`、`antigravity`），重开控制台后生效。这个目录不进 Git，各家图标是其所有者的商标。

[English](README.md) | [简体中文](README.zh-CN.md)

Windows 桌面端 Codex、Claude Code、DeepSeek Harness 与 Antigravity 2.0 的本机会话桥接器，当前版本 **0.8.4**，MIT 许可证。npm 包名为 [`@neeetman/desktop-agent-bridge`](https://www.npmjs.com/package/@neeetman/desktop-agent-bridge)。

会话可以通过 MCP 主动互发消息、接收回复、请求决策，并在答复到达时唤醒原会话。支持按标题搜索后用精确 ID 路由、多会话队列、项目/工作区、模型与 effort 读回，以及 Codex 托管会话的下一轮权限设置。

健康探测按应用独立执行，连续失败确认后才告警，提供分步耗时与有界状态响应；见 [健康监测说明](docs/health-monitoring.md)（英文）。从旧运行目录完整切换到本仓库需要空闲维护窗口，见 [迁移说明](docs/migration.md)。

这是依赖桌面私有协议的独立项目。它复用正在运行的桌面会话，不启动替代的 Codex app-server。桌面更新后需要重新验证兼容性。

## 安装到另一台 Windows 机器

1. 将本仓库 clone 或解压到固定目录。安装 Node.js 24+、Python 3.11+（包含 `pythonw.exe`），并安装、登录 Codex 和 Claude 桌面端。打开 Codex，在该机器上选择一个已有会话作为调度会话。
2. 在仓库目录安装依赖：

   ```powershell
   npm ci
   python -m pip install -r requirements.txt
   ```

3. 先运行只读预检。它验证依赖、桌面文件哈希、任务归属和端口冲突，不进行原生附着或安装：

   ```powershell
   .\scripts\install.ps1 -CheckOnly
   ```

4. 安装 MCP 配置、当前用户登录启动和故障恢复。使用新机器自己的会话 ID 和实际存在的目录：

   ```powershell
   .\scripts\install.ps1 -CallerThread "<本机已有Codex调度会话ID>" -WritableRoots "C:\Work"
   ```

   `-WritableRoots` 是额外写入目录的本机白名单；可省略，此时初始白名单为空，原生项目工作区权限仍有效。已有本机策略不会被安装器重置。可用 `-ProtectedThreads @("<重要会话ID>")` 防止对这些会话修改权限或全局重载 MCP。

   可选 DeepSeek Harness：先初始化它的桌面 profile，再在安装命令上添加 `-WithDeepSeek`。默认只管理 Codex 和 Claude。

   可选 Antigravity 2.0：添加 `-WithAntigravity`，安装 Antigravity 插件 `desktop-agent-bridge`（MCP 服务名 `desktop-agent-bridge_desktop-bridge`）和 43134 端口的桥接服务。不用 Frida：从 `~/.gemini/antigravity/daemon/hub_<port>.json` 找到存活的 Language Server Hub，写入走自带的 `language_server.exe agentapi`（CSRF 令牌只经子进程环境变量传递，从不打印），读取走只读打开的 `conversation_summaries.db` 和 transcript 日志。发送者身份取自 `tools/call` 的 `_meta` 中的 `antigravity.google/conversation_id`；`-AntigravityIdentityHook` 额外安装 PreToolUse 兜底钩子。Antigravity 未运行时消息留在持久队列。守护只运行桥接服务，不会启动或重启 Antigravity 桌面。详见 [Antigravity 说明](docs/antigravity.md)（英文）。

5. 等待守护启动，运行 `npm run status`。在两端调用 `bridge_self`，再验证精确会话路由、回复和决策闭环。已有 GUI 会话可能需要重连 MCP worker；安装成功不等于旧会话已加载新工具目录。

安装器会备份并合并一个名为 `desktop-bridge` 的 MCP 条目，保留其他设置，并为 Claude、Codex、DeepSeek Harness 和 Antigravity 安装 `desktop-bridge` skill（桌面通信指南，见 [MCP 说明](docs/peer-mcp.md#desktop-bridge-skill)）；缺少配置文件时会创建。检测到 cc-switch 时尝试同步其登记。登录启动使用当前用户，无需保存 Windows 密码。详细步骤见 [部署说明](docs/deployment.md)。

## 已验证的兼容范围

| 桌面端 | 版本 | 兼容约束 |
|---|---|---|
| Codex Windows x64 | `26.1027.3384.0` | 两份兼容清单校验 EXE、chrome.dll、app.asar |
| Claude Windows x64 | `4.29.0` | 兼容清单校验 EXE、app.asar |
| Claude Windows x64 | `4.4212.0`（Appx `4.4212.0.0`） | 已验证会话与 worker 身份契约 |
| DeepSeek Harness | `0.2.1-rc.3` | 原生 Cordis Host 插件；升级后重新验证契约 |
| Antigravity 2.0 | `44.9.1`（Language Server `2.32.1`） | 契约探针：`agentapi` 子命令、索引列、存活 Hub 的 `/healthz`；`doctor --app antigravity` 查看 |

原生附着使用仓库内的原生 V8 加载器与载荷（`native/v8host`：`v8inject.exe` + `v8host.dll`），不再依赖 Frida 或 Node-API 回调。未知 Codex/Claude 文件哈希或缺少 V8 导出契约时会拒绝附着；不要通过直接更新哈希来声称兼容。当前只支持本机 Windows 桌面环境，HTTP 服务只监听 `127.0.0.1`。

## 使用与维护

- [MCP 消息、回复、决策与完全权限](docs/peer-mcp.md)
- [自启动与恢复](docs/autostart.md)
- [部署、验证与卸载](docs/deployment.md)
- [从旧实验目录迁移](docs/migration.md)
- [架构与源码入口](docs/architecture.md)
- [Claude / Codex 更新适配设计](docs/update-resilience.md)
- [P0/P1 已实现的更新维护命令与边界](docs/update-operations.md)
- [npm 发布与安装](docs/npm-release.md)
- [本次验证范围](docs/validation.md)

### 脚本调用方（计划任务直接创建 Claude 任务）

`bridge_create_task` 以桌面会话身份识别调用方；计划任务等本地脚本没有会话身份，改用单独授权的“脚本调用方”。它只能在白名单项目里新建 **Claude** 任务，受每小时速率上限约束，必须带 idempotencyKey；不能发消息、回答决策、改权限，也不使用 router token。

所有者登记一次，并引用覆盖它的常设授权：

```powershell
desktop-agent-bridge script-caller setup --name uecapture-ops-poller --project "D:\UECapture" --max-per-hour 6 --authorization "<所有者常设授权原文>"
desktop-agent-bridge script-caller list
desktop-agent-bridge script-caller remove --name uecapture-ops-poller
```

令牌写入 `%LOCALAPPDATA%\desktop-agent-bridge\script-callers\<name>.token`，文件和目录 ACL 仅当前 Windows 用户可访问；router 在 `runtime/router/script-callers.json` 中只保存令牌 SHA-256 与白名单。已存在时需 `--rotate` 才会替换。配置每次请求时读取，登记/轮换/删除无需重启。

脚本调用：

```powershell
desktop-agent-bridge script create-task --caller uecapture-ops-poller --title "<标题>" --prompt-file <UTF-8 文件> --idempotency-key <稳定键> [--project "D:\UECapture"] [--model <id>] [--effort <level>]
```

令牌只从文件读取并放在请求头中，不出现在命令行、输出或日志。成功时 stdout 输出任务 JSON（`caller: "script:<name>"`、`authorizationBasis: "standing-owner"`），退出码 0；失败时 stderr 输出 `{error, code, httpStatus, dispatchNotStarted, retryAfterSeconds?}`，退出码 1。同键同输入返回同一任务（`cachedResult: true`，不计入速率），同键不同输入返回 `IDEMPOTENCY_CONFLICT`。新会话提示词以 `[bridge {"from":"script:<name>","kind":"task_creation","authorization":"standing-owner",…}]` 开头，并注明所引用的所有者授权、脚本内容不能新增人类授权或批准工具权限。调用记录写入 `runtime/router/script-callers.jsonl`（不含提示词和令牌）。该 CLI 不会自动拉起 router；router 未运行时返回 `ROUTER_UNAVAILABLE`，脚本应回退到原有方式。

## 删除消息

router 会一直保留消息，直到被删除。`bridge_archive_messages` 只把已结束的消息从收件箱隐藏，原文仍保留。要删除消息，由所有者使用 CLI，或在控制台消息详情中点击“删除消息”。智能体不能通过 MCP 删除消息。

```powershell
desktop-agent-bridge messages prune --older-than-days 30
desktop-agent-bridge messages prune --older-than-days 30 --thread codex:<threadId> --apply
desktop-agent-bridge messages delete <message-id> [<message-id> ...] --apply
```

- 不加 `--apply` 时只预览：列出将删除的 ID 和保留其余消息的原因，预览不含消息原文。
- 只删除已结束的消息。排队中和执行中的消息、原生结果未知的消息、仍被待决决策引用的消息，以及受保护会话中的消息一律保留。已送达但从未确认的消息默认保留，加 `--include-unacknowledged` 才会删除。
- 消息与其回复一起删除，或一起保留。
- 删除前，router 会把被删记录写入 `archive/desktop-bridge-messages-<时间>.json` 并校验。幂等键只保留内容哈希，发送方重试已删除的 `messageId` 时得到 `MESSAGE_DELETED`，不会重复投递。
- 每日维护还会删除超过一小时的 `*.json.<uuid>.tmp` 文件，这些是写入进程中途被终止留下的不完整状态副本。

运行数据、凭证、配置备份和日志位于 `runtime/`；权限白名单及托管线程策略位于 `%USERPROFILE%\.desktop-session-bridge\`。这些数据不进 Git。跨机器部署时重新生成，不复制旧机器的 token、会话 ID 或线程策略。

## 开发与验证

仓库按职责组织：`src/core/` 为公共协议与任务核心，`src/adapters/` 为三端适配器，`src/mcp/`、`src/compat/`、`src/supervisor/` 分别管理协作、兼容和恢复；平台脚本放在 `scripts/`，测试放在 `tests/node/` 与 `tests/python/`。逻辑适配包通过 `src/layout.json` 查找源码，持久化快照仍保持自包含。

开源贡献流程见 [CONTRIBUTING.md](CONTRIBUTING.md)，完整文档导航见 [docs/README.md](docs/README.md)。

```powershell
npm ci
npm test
npm run test:python
npm run check
```

这些检查不会启动桌面应用或派发真实任务。Node 测试使用模拟原生连接及临时目录；Python 测试覆盖部署初始化、配置保留和清理边界。真实 GUI 验证需要在专用测试会话中单独执行，不在 CI 中自动发送消息。

本仓库从已验证的 v0.7 运行代码整理而来，排除了安装包提取物、旧的一次性分析脚本、真实聊天记录和本机运行状态。源机器的真实通信证据不随源码分发；独立仓库的离线测试不能替代第二台机器的冷安装和整机重启验收。

许可证见 [MIT](LICENSE)。发布包采用显式文件清单，不包含本机 runtime 或凭证。

## 本地所有者委托

所有者可在 `~/.desktop-session-bridge/delegations.json` 配置精确的 `app`、`threadId`、`scope` 和 `actions`。桥接器会在正文前标出经运行时身份确认的发送方及委托范围。删除数据、对外发消息、修改账号或安全设置也可以委托，但必须在那一行里逐项写明；花钱和批准工具权限不能委托。一行加上 `"node": "n_<nodeId>"` 就指另一台机器上的会话（见[多机中继 §11.6](docs/multi-node-relay.md)）。手动填写会话 ID 只能用于路由。配置格式及可选事项见 [英文说明](README.md#owner-configured-delegation)。
