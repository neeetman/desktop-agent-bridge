<div align="center">

[English](README.md) | **简体中文**

# Desktop Agent Bridge

**让各个桌面应用里的智能体互相说话。**

让 Windows 上的 Codex、Claude Code、DeepSeek Harness 和 Antigravity 协同工作：它们的会话随时可以直接互发消息，用来派发子任务、同步进展、交接资料、互相审查、到另一台机器上测试，或者请对方做决定。可以发给已有的会话，也可以经你允许在另一个应用里新建会话；智能体始终运行在各家自己的客户端里。它们还可以调用 Gemini 桌面端生成图片和音乐。

<p>
<a href="https://github.com/neeetman/desktop-agent-bridge/releases"><img src="https://img.shields.io/github/v/release/neeetman/desktop-agent-bridge?style=flat-square" alt="Release"></a>
<a href="https://www.npmjs.com/package/@neeetman/desktop-agent-bridge"><img src="https://img.shields.io/npm/v/%40neeetman%2Fdesktop-agent-bridge?style=flat-square" alt="npm"></a>
<img src="https://img.shields.io/badge/Windows-x64-0078D4?style=flat-square" alt="Windows x64">
<img src="https://img.shields.io/badge/Node.js-24%2B-5FA04E?style=flat-square" alt="Node.js 24+">
<a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="MIT"></a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/console-hero-dark.zh-CN.webp">
  <img src="docs/assets/console-hero-light.zh-CN.webp" alt="控制台：三台机器上的四种应用、它们之间的消息，以及两个在等回答的会话" width="900">
</picture>

<sub>控制台，图中是示例数据</sub>

</div>

## 能做什么

<div align="center">

### 会话之间协作

一个会话把活分出去：审查给 Codex，文档给 Antigravity，测试数据给 DeepSeek Harness。<br>
几边同时干，中途随时互发消息，做完回报，由最初的会话汇总。<br>
每条消息都有回执，重启不丢，结果不明时不会擅自重发。

<img src="docs/assets/chats.zh-CN.webp" alt="四个客户端的截图：Codex、Antigravity 和 DeepSeek Harness 各自完成 Claude 派来的任务并回信，Claude 汇总" width="900">

<sub>四个原版客户端的实际截图，几个会话在一起做一个小示例项目</sub>

### 等你决定的事都在一处

各个应用、各台机器上的提问和权限审批，连同全部选项列在一起，在控制台直接作答。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/console-answer-dark.zh-CN.webp">
  <img src="docs/assets/console-answer-light.zh-CN.webp" alt="两张卡片：一条命令可以允许一次或拒绝，一个问题有三个选项" width="560">
</picture>

### 多台机器，一张图

通过你自己架设的中继把几台电脑连起来。消息端到端加密，受保护的会话只留在本机。

### 用 Gemini 生成图片和音乐

在 Codex、Claude 或 Antigravity 的会话里，直接让智能体找 Gemini 画图、做一段短音乐，或者问一个问题。<br>
请求通过你已登录的 Gemini 桌面端完成，原始文件保存到本机，会话会拿到文件位置。<br>
可以在同一个 Gemini 对话里接着改。这项功能可选，默认关闭，[启用条件见下文](#gemini可选)。

</div>

**还有这些**

- 在控制台的[工作台](docs/console.md#workbench)里，查看各客户端、桥接后台和 MCP 的内存占用，搜索本机与已连接远端的近期会话，或查看近七天本机 Codex 和 Claude Code 的用量样本。
- **搜索与精确寻址**：按标题找到会话，再发给它的精确 ID。
- **按需新建会话**：智能体可以在另一个应用里开任务，项目、模型和 effort 由你允许的范围决定。
- **应用更新**：Codex 或 Claude 出新版时，看它的接口还在不在，检查通过才附着。
- **自动恢复**：服务随登录启动，出错自动重启；应用关着时消息留在队列里。
- **脚本**：计划任务可以在你设的限额内新建 Claude 任务，见[脚本调用方](docs/script-callers.md)（英文）。
- **委托**：可以让某一个会话替你转达指定事项的决定，见[委托](docs/delegation.md)（英文）。

## 和 T3 Code、Orca 有什么不同

[T3 Code](https://github.com/pingdotgg/t3code) 和 [Orca](https://github.com/stablyai/orca) 提供一个新的统一界面，在里面运行各家的编程智能体。Desktop Agent Bridge 走的是另一条路：**你继续用各家自己的桌面客户端，桥接器只负责把它们连起来。**

| | T3 Code、Orca | Desktop Agent Bridge |
|---|---|---|
| 在哪里工作 | 它们的界面 | Codex、Claude、DeepSeek Harness、Antigravity 各自的客户端 |
| 谁在运行智能体 | 由它们启动和控制的智能体与命令行工具 | 各家的桌面客户端本身 |
| 客户端的新功能 | 等它们的界面支持后才能用 | 客户端一发布，就能在客户端里用 |
| 会话 | 在它们的界面里管理 | 在各家客户端里显示和管理，智能体互相新建的会话也一样 |

所以客户端的能力一样不少：界面、设置、插件、权限提示，都是厂商做好的原样。控制台只是多一个总览和作答的地方，不取代这些客户端。

如果你想用一个界面管理很多种智能体，要用 macOS 或 Linux，或者需要内置的 worktree、代码审查和手机应用，T3 Code 或 Orca 更合适，这些桥接器都没有。另外，桥接器依赖客户端的私有接口，客户端更新后，桥接器可能要先检查接口才能继续发送；客户端本身不受影响。

## 支持的应用

| 应用 | 接入方式 | 收发消息 | 新建会话 | 在控制台作答 |
|---|---|:-:|:-:|:-:|
| Codex 桌面端 | 运行中应用里的原生 V8 helper | ✓ | ✓ | ✓ |
| Claude 桌面端的 Claude Code | 运行中应用里的原生 V8 helper | ✓ | ✓ | ✓ |
| DeepSeek Harness | 它自己的插件机制 | ✓ | ✓ | ✓ |
| Antigravity 2.0 | 它自带的命令行工具 | ✓ | ✓ | ✓ |

某个版本具体能做什么，以控制台和 `doctor` 显示的为准。**同一个应用**的会话之间用该应用自己的会话通信，不走桥接。

### Gemini（可选）

Gemini 桌面端是供其他智能体调用的工具，不是会话伙伴：它不收发消息，也不会自己发起任务。

| 可以要什么 | 得到什么 |
|---|---|
| 图片 | PNG、JPEG 或 WebP 原图 |
| 音乐 | 短版纯音乐 MP3；配封面画面的 MP4 是实验功能 |
| 文字 | 回答直接返回到会话里 |

- **谁能用**：同一台机器上 Codex、Claude 和 Antigravity 的会话。任务逐个执行，重启后队列还在。控制台的蜂巢里会显示 Gemini 和最近的任务。
- **需要什么**：Gemini 桌面端 1.29.3，界面为简体中文，已登录并开着；连接后可以最小化。图片和音乐还需要 FFmpeg。其他版本会被拒绝。
- **限制**：会占用你的 Gemini 账号额度，不支持生成视频。结果不明的请求不会自动重发。

启用、工具和故障处理见 [Gemini 本地任务](docs/gemini-jobs.md)。

## 安装

需要 Windows x64，以及：

- 已安装并登录的 Codex 和 Claude 桌面端（两个都要有）
- [Node.js 24+](https://nodejs.org/) 和 Python 3.11+
- Visual Studio 2022（C++ 工作负载、CMake、vcpkg）；构建控制台还需要 Rust

保持 Codex 打开。在 Developer PowerShell for VS 2022 里（它会设好 `VCPKG_ROOT`），选一个以后不会移动的目录：

```powershell
git clone https://github.com/neeetman/desktop-agent-bridge.git
cd desktop-agent-bridge
npm ci

cmake -S native/v8host --preset release
cmake --build native/v8host/build/release --config Release

# 只检查，不改任何东西
.\scripts\install.ps1 -CheckOnly

# 没装的应用，去掉对应的开关
.\scripts\install.ps1 -CallerThread "<已有的 Codex 会话 ID>" -WithDeepSeek -WithAntigravity

# 构建并打开控制台
npm run build:console
node bin/desktop-agent-bridge.mjs console
```

然后重启这些应用，让智能体调用 `bridge_self`，再用 `bridge_list_threads` 找到另一个应用里的会话。第一条消息请在专门的测试会话之间发。

安装器给每个应用加一条 `desktop-bridge` MCP 配置和 `desktop-bridge` skill，改动前先备份，并为当前 Windows 用户登记登录启动任务。全部参数、卸载和验收见[部署说明](docs/deployment.md)。

<details>
<summary><b>从 npm 安装</b></summary>

npm 包里是同样的源码和命令，原生 helper 仍要在本机编译，位置在安装后的包目录里。没有 Git 仓库就不能从 GitHub 获取适配包，所以日常使用建议用上面的 clone 方式。

```powershell
npm install -g @neeetman/desktop-agent-bridge
desktop-agent-bridge doctor
```

</details>

<details>
<summary><b>应用更新了怎么办？</b></summary>

通常什么都不用做。控制台开着时，桥接器先到 GitHub 找这个版本的适配包；没有就检查运行中应用的接口：都在就照常收发，否则只读。这期间消息留在队列里。[详细说明](docs/unknown-builds.md)（英文）。

</details>

<details>
<summary><b>怎么接第二台机器？</b></summary>

两台都装好桥接器，在你自己的服务器上运行中继，再在每台机器上执行 `desktop-agent-bridge relay init` 和 `relay enroll` 入网。步骤见[多机中继](docs/multi-node-relay.md)第 13 节。项目不提供公共中继。

</details>

<details>
<summary><b>不想让某个会话参与怎么办？</b></summary>

安装时加 `-ProtectedThreads @("<会话 ID>")`。受保护的会话不会共享给其他机器，权限也不会被改动。

</details>

## 隐私与风险

- **默认只在本机。** 服务只监听 `127.0.0.1`，消息、状态和日志都在安装目录的 `runtime/` 里。没有遥测。控制台查找适配包时会访问 GitHub。
- **队列备份。** 停止 Router 后备份整个 `runtime/router/` 目录。大队列可能需要同时保留 `state.json` 和它引用的基线文件。降级前请查看[恢复步骤](docs/migration.md)。
- **批准权在你手里。** 其他智能体发来的消息不能批准工具权限。只有你能批准：在应用里，或在控制台逐条点击。
- **依赖私有接口。** 对 Codex 和 Claude（启用 Gemini 时也包括它），桥接器会把 helper 载入运行中的桌面应用，使用厂商没有公开的接口。应用更新可能让它失效，安全软件也可能拦截。请自行确认这符合你使用这些应用的条款。
- **信任当前用户。** 以你的 Windows 账号运行的任何程序，都能像你一样使用桥接器。

## 文档

[控制台设计](docs/console-design.md) · [消息、决策与权限](docs/peer-mcp.md) · [Gemini 本地任务](docs/gemini-jobs.md) · [自启动与恢复](docs/autostart.md) · [迁移](docs/migration.md) · [架构](docs/architecture.md) · [已验证的范围](docs/validation.md) · [全部文档](docs/README.md) · [更新记录](CHANGELOG.md)（英文）

## 参与贡献

欢迎提 issue 和 pull request。`npm test`、`npm run test:python`、`npm run check` 都是离线检查，不会给你的会话发消息。流程见 [CONTRIBUTING.md](CONTRIBUTING.md)（英文）。

## 许可证

[MIT](LICENSE)。本项目独立开发，与 OpenAI、Anthropic、DeepSeek、Google 没有隶属或背书关系。产品名称和图标归各自所有者。
