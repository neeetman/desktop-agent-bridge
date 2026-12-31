<div align="center">

**English** | [简体中文](README.zh-CN.md)

# Desktop Agent Bridge

**Let the agents in your desktop apps talk to each other.**

Codex, Claude Code, DeepSeek Harness and Antigravity on Windows: their chats work together as a team. They message each other directly at any time: to hand out subtasks, report progress, pass on findings, review changes, test on another machine or ask for a decision. An agent can write to a chat you already have or, when you allow it, start a new one in another app. The agents always run in the vendors' own apps. They can also use the Gemini desktop app to make images and music.

<p>
<a href="https://github.com/neeetman/desktop-agent-bridge/releases"><img src="https://img.shields.io/github/v/release/neeetman/desktop-agent-bridge?style=flat-square" alt="Release"></a>
<a href="https://www.npmjs.com/package/@neeetman/desktop-agent-bridge"><img src="https://img.shields.io/npm/v/%40neeetman%2Fdesktop-agent-bridge?style=flat-square" alt="npm"></a>
<img src="https://img.shields.io/badge/Windows-x64-0078D4?style=flat-square" alt="Windows x64">
<img src="https://img.shields.io/badge/Node.js-24%2B-5FA04E?style=flat-square" alt="Node.js 24+">
<a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="MIT"></a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/console-hero-dark.webp">
  <img src="docs/assets/console-hero-light.webp" alt="The console: four apps on three machines, messages between them, and two chats waiting for an answer" width="900">
</picture>

<sub>The console with example data. Its interface comes in English and Chinese.</sub>

</div>

## What it does

<div align="center">

### Chats that work together

One chat hands out the parts of a job: a review to Codex, the docs to Antigravity, test data to DeepSeek Harness.<br>
They work at the same time, message each other along the way and report back, and the first chat puts it together.<br>
Every message has a receipt, survives a restart, and is never sent twice on a guess.

<img src="docs/assets/chats.webp" alt="Screenshots of four apps: Codex, Antigravity and DeepSeek Harness each finish a task from Claude and reply, and Claude sums up" width="900">

<sub>Screenshots of the four apps working on a small example project. The apps' own labels are in Chinese here.</sub>

### One place for everything that waits for you

Questions and permission prompts from every app and machine, with all their options. Answer them from the console.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/console-answer-dark.webp">
  <img src="docs/assets/console-answer-light.webp" alt="Two cards: a command to allow once or deny, and a question with three options" width="560">
</picture>

### Several machines, one board

Connect your computers through a relay you host. Messages are end-to-end encrypted, and each machine keeps its own protected chats to itself.

### Images and music from Gemini

Ask in a Codex, Claude or Antigravity chat for a picture, a short piece of music or a text answer from Gemini.<br>
The request goes through the Gemini desktop app you are signed in to, and the chat gets the original file on your disk.<br>
Follow-ups continue the same Gemini conversation. Optional, and off until you [turn it on](#gemini-optional).

</div>

**Also inside**

- Open [Workbench](docs/console.md#workbench) in the console to compare memory use, find recent local and remote chats, and inspect seven days of local Codex and Claude Code usage samples.
- **Search and exact addressing**: find a chat by title, then send to its exact ID.
- **New chats on request**: an agent can start a task in another app, with the project, model and effort you allow.
- **App updates**: a new build of Codex or Claude is recognised by the interfaces it still has. The bridge attaches only after that check passes.
- **Recovery**: services start at sign-in, restart when they fail, and keep messages queued while an app is closed.
- **Scripts**: a scheduled script can start Claude tasks within limits you set ([script callers](docs/script-callers.md)).
- **Delegation**: you can let one exact chat pass on named decisions for you ([delegation](docs/delegation.md)).

## How it differs from T3 Code and Orca

[T3 Code](https://github.com/pingdotgg/t3code) and [Orca](https://github.com/stablyai/orca) give you one new interface and run the coding agents inside it. Desktop Agent Bridge goes the other way: **you stay in each vendor's own desktop app, and the bridge connects them.**

| | T3 Code, Orca | Desktop Agent Bridge |
|---|---|---|
| Where you work | In their interface | In the Codex, Claude, DeepSeek Harness and Antigravity apps |
| What runs the agent | Agents and CLIs that their app starts and controls | The vendor's desktop app itself |
| New features of an app | Usable once their interface supports them | Usable in the app the day it ships them |
| Your chats | Managed in their interface | Shown and managed in each app, including the ones agents start for each other |

So nothing of an app is lost: its interface, settings, plugins and permission prompts all work as its maker built them. The console adds an overview and a place to answer. It does not replace the apps.

Choose T3 Code or Orca if you want one interface for many agents, macOS or Linux, built-in worktrees and code review, or a phone app. The bridge has none of these. It also depends on the apps' private interfaces, so after an app update the bridge itself may need a check before it sends again; the app is not affected.

## Supported apps

| App | How the bridge connects | Messages | New chats | Answer from the console |
|---|---|:-:|:-:|:-:|
| Codex Desktop | Native V8 helper in the running app | ✓ | ✓ | ✓ |
| Claude Code in Claude Desktop | Native V8 helper in the running app | ✓ | ✓ | ✓ |
| DeepSeek Harness | Its own plugin host | ✓ | ✓ | ✓ |
| Antigravity 2.0 | The command-line tool it ships | ✓ | ✓ | ✓ |

What a given build can do is shown in the console and by `doctor`. Chats of the **same** app use that app's own messaging, not the bridge.

### Gemini (optional)

Gemini Desktop is a tool the other agents call, not a chat partner: it gets no messages and starts no work of its own.

| What you can ask for | What you get |
|---|---|
| Image | The original PNG, JPEG or WebP |
| Music | A short instrumental as MP3; MP4 with cover art is experimental |
| Text | The answer, in the chat |

- **Who can use it**: chats in Codex, Claude and Antigravity on the same machine. Jobs run one at a time, and the queue survives a restart. The console shows Gemini on the board with its latest jobs.
- **What it needs**: Gemini Desktop 1.29.3 with its interface in Simplified Chinese, signed in and open; it can be minimized once connected. Images and music also need FFmpeg. Other versions are refused.
- **Limits**: it uses your Gemini account's quota. There is no video generation. A request whose result is unknown is never sent again on its own.

Setup, tools and recovery: [Gemini jobs](docs/gemini-jobs.md) (Chinese).

## Install

You need Windows x64 and:

- the Codex and Claude desktop apps, installed and signed in (both are required)
- [Node.js 24+](https://nodejs.org/) and Python 3.11+
- Visual Studio 2022 with the C++ workload, CMake and vcpkg; Rust for the console

Keep Codex open. In a Developer PowerShell for VS 2022 (it sets `VCPKG_ROOT`), choose a folder that will stay where it is:

```powershell
git clone https://github.com/neeetman/desktop-agent-bridge.git
cd desktop-agent-bridge
npm ci

cmake -S native/v8host --preset release
cmake --build native/v8host/build/release --config Release

# Checks only, changes nothing
.\scripts\install.ps1 -CheckOnly

# Leave out the switches for apps you do not have
.\scripts\install.ps1 -CallerThread "<id-of-an-existing-codex-chat>" -WithDeepSeek -WithAntigravity

# Build and open the console
npm run build:console
node bin/desktop-agent-bridge.mjs console
```

Then restart the apps, and ask an agent to call `bridge_self` and to find a chat in another app with `bridge_list_threads`. Try the first message between chats made for testing.

The installer adds one `desktop-bridge` MCP entry and the `desktop-bridge` skill to each app, backs up what it changes, and registers a sign-in task for your Windows user. All options, uninstalling and checks: [deployment](docs/deployment.md) (Chinese).

<details>
<summary><b>Installing from npm</b></summary>

The npm package holds the same sources and command. The native helper is still built on your machine, in the installed package folder. Without a Git checkout the bridge cannot fetch adapter packages from GitHub, so a checkout is the better choice for daily use.

```powershell
npm install -g @neeetman/desktop-agent-bridge
desktop-agent-bridge doctor
```

</details>

<details>
<summary><b>An app was updated. What now?</b></summary>

Usually nothing. With the console open, the bridge first looks on GitHub for a package made for that exact build. If there is none, it checks the interfaces of the running app: when all are there it reads and sends as before, otherwise it only reads. Messages wait in the queue meanwhile. [Details](docs/unknown-builds.md).

</details>

<details>
<summary><b>How do I connect a second machine?</b></summary>

Install the bridge on both, run the relay on a server you control, and enroll each machine with `desktop-agent-bridge relay init` and `relay enroll`. The steps are in [multi-node relay](docs/multi-node-relay.md) (Chinese, §13). There is no public relay.

</details>

<details>
<summary><b>How do I keep a chat out of it?</b></summary>

Install with `-ProtectedThreads @("<chat-id>")`. A protected chat is never shared with other machines, and its permissions are never changed.

</details>

## Privacy and risks

- **Local by default.** Services listen on `127.0.0.1` only. Messages, state and logs stay in `runtime/` in the installation folder. The bridge has no telemetry. The console contacts GitHub when it looks for adapter packages.
- **Queue backups.** Back up the whole `runtime/router/` directory with the Router stopped. Large queues may need both `state.json` and the base it references. Before downgrading, follow the [recovery steps](docs/migration.md).
- **Your approval stays yours.** A message from another agent cannot approve a tool permission. Only you can, in the app or by a click in the console, one request at a time.
- **Private interfaces.** For Codex and Claude, and for Gemini if you turn it on, the bridge loads a helper into the running desktop app and uses interfaces their makers do not document. An update can break it, and security software may object. Check that this fits the terms you use those apps under.
- **Same-user trust.** Any program running as your Windows user can use the bridge as you can.

## Documentation

[Console](docs/console.md) · [Messages, decisions and permissions](docs/peer-mcp.md) (Chinese) · [Gemini jobs](docs/gemini-jobs.md) (Chinese) · [Deleting messages](docs/deleting-messages.md) · [Health monitoring](docs/health-monitoring.md) · [Architecture](docs/architecture.md) (Chinese) · [What has been validated](docs/validation.md) (Chinese) · [All documents](docs/README.md) · [Changelog](CHANGELOG.md)

## Contributing

Issues and pull requests are welcome. `npm test`, `npm run test:python` and `npm run check` run offline and send nothing to your chats. Start with [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE). An independent project, not affiliated with or endorsed by OpenAI, Anthropic, DeepSeek or Google. Product names and icons belong to their owners.
