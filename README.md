# Desktop Agent Bridge

Run `desktop-agent-bridge console` (from a checkout, `node bin/desktop-agent-bridge.mjs console`) to monitor delivery, search by caller or router message ID, inspect the matching desktop profile, check GitHub for an exact build match or import a trusted local adapter package, and activate it when idle. The console opens on a collaboration space rather than a chat list: each machine is a zone, each desktop session is a node inside its app, and messages are lines between them, with a dot on the line showing the stage a message has reached (queued, handed to the relay, accepted by the other machine). Only messages on their way or needing a check are drawn; unread deliveries are counted on the recipient, and a session's history appears when you select it. Status lamps in the title bar summarise the router, services, adapters, MCP setup and the relay; a stage belt counts messages per stage; the searchable queue, adapter management, multi-machine settings and setup open as sheets over the space. [Console design](docs/console-design.md). The console runs in a small Tauri host once you build it with `npm run build:console` (Rust and the Visual Studio C++ build tools required): closed to the tray it keeps no web view and about 90 MB of memory. Without that build it falls back to Electron, which needs the optional npm dependencies. New builds require a validated matching profile.

### Owner-configured delegation

The owner can edit `~/.desktop-session-bridge/delegations.json` to let an exact desktop chat convey scoped decisions. The format is `{ "version": 1, "delegations": [{ "app": "claude", "threadId": "local_<exact-id>", "scope": "Local UE onboarding and repair", "actions": ["release", "promotion", "acceptance-exception", "shared-runtime-release", "worker-pr-merge"] }] }`. Include only the actions the owner wants to delegate. `delete-data`, `external-message` and `account-security` can also be granted, each only by naming it in a row. A row with `"node": "n_<nodeId>"` names a chat on another machine of the mesh; it applies only when that machine identified the sending chat from its runtime and signed the envelope ([multi-node relay §11.6](docs/multi-node-relay.md)). The router reads the file on use and checks it again before sending queued input. A missing or invalid entry confers no authority.

The bridge inserts the owner scope ahead of the message body, including for task creation. Recipients still check that the requested work falls within the listed scope and actions. Spending and tool permission approval are never delegated, and other high-risk actions stay outside a delegation unless its row names them. A delegation never answers an app's own permission prompt. No MCP tool edits the file. Only a runtime-identified sender qualifies, and supplying a chat ID as a tool argument is insufficient. The local router bearer credential and same-user filesystem are administrative trust boundaries. Restart the router after upgrading the code and reconnect resident MCP workers to load sender evidence and updated instructions.

When a desktop updates, the console first looks on GitHub for a maintained package for that exact build. If there is none, it attaches for reading only through the closest validated adapter, and can validate the build on dedicated test chats. [Fetching, validation and CLI commands](docs/unknown-builds.md).

The **多机** (machines) view shows whether this machine has joined a relay mesh, the relay connection, the other nodes and their online state, and recent cross-machine messages with their `relayed` / `accepted` stages and refusal codes such as `RECIPIENT_NOT_EXPOSED`. Machines in the mesh share all their chats with each other except protected ones; the view can restrict that to a list. It edits `runtime/relay/exposure.json` with validation, a conflict check and a confirmation dialog. Before enrollment it shows the `desktop-agent-bridge relay init` / `relay enroll` steps. Private keys and router tokens stay in the main process and are never displayed. See [docs/multi-node-relay.md](docs/multi-node-relay.md).

Closing the console sends it to the Windows notification area. Left-click its icon to reopen it, or right-click for queue counts and **Quit console**. The console and its tray panel follow the system light or dark theme and accent colour, and use the Mica and acrylic backdrops on Windows 11.

**Chats waiting for you.** 等你决定 on the board lists the chats that stopped at a question or a permission prompt, on this machine and, for machines that give this one `watch` or `owner`, on the others. Unfold a card to see everything it asks and answer there. Approvals, and any answer to a chat on another machine, are confirmed with Windows Hello each time. Register this computer once under Settings; another machine has to accept its passkey once on its own console. Requests in a form the bridge has not verified say so and are answered in the app. [Rules](docs/multi-node-relay.md)

The app icons on the board come from the apps installed on this machine. To use other pictures, put them at `runtime/console/icons/<app>.png` (or `<app>-dark.png` and `<app>-light.png` for the two themes; `<app>` is `claude`, `codex`, `deepseek` or `antigravity`) and reopen the console. That folder stays out of Git: each app's icon is its owner's trademark.

[English](README.md) | [简体中文](README.zh-CN.md)

An open-source, local session bridge for **Codex Desktop, Claude Code in Claude Desktop, DeepSeek Harness, and Antigravity 2.0 on Windows**. Desktop agents can send messages, receive replies, request decisions, and wake the original session through MCP.

The project reuses native desktop sessions. It does not replace them with a separate Codex app-server. It depends on private desktop interfaces, so support is tied to verified application builds.

**License:** [MIT](LICENSE) · **npm:** [`@neeetman/desktop-agent-bridge`](https://www.npmjs.com/package/@neeetman/desktop-agent-bridge) · **Version:** 0.8.4

## Features

- Bidirectional messages, explicit receipts, replies, and asynchronous decisions.
- Multiple sessions, title search, exact session IDs, persistent queues, and automatic wake-up.
- Project/workspace selection and actual model, effort, and permission readback.
- Explicit full-access mode for supported, bridge-managed Codex sessions.
- Build verification, capability gates, local compatibility profiles, immutable adapter snapshots, idle activation, and compatible-build rollback.
- Per-user Windows logon startup and component recovery.
- Independent health probes with persistent failure confirmation, bounded status responses, and per-step timeout diagnostics. See [health monitoring](docs/health-monitoring.md).

## Quick start

Install Node.js **24+**, Python **3.11+** with `pythonw.exe`, and the supported Codex and Claude Windows desktop packages. Sign in to both applications, keep Codex open, and select an existing Codex chat as the dispatcher.

From a fixed checkout directory:

```powershell
git clone https://github.com/neeetman/desktop-agent-bridge.git
cd desktop-agent-bridge
npm ci
python -m pip install -r requirements.txt

# Read-only checks: dependencies, desktop hashes, task ownership, and ports.
.\scripts\install.ps1 -CheckOnly

# Use this machine's chat ID and an existing local directory.
.\scripts\install.ps1 -CallerThread "<existing-codex-chat-id>" -WritableRoots "C:\Work"
```

The installer merges one `desktop-bridge` MCP entry, installs the `desktop-bridge` skill (the communication guide) for Claude, Codex, DeepSeek Harness and Antigravity, backs up existing configuration, and registers per-user startup and recovery tasks. It preserves other MCP servers and local execution policies. Add `-WithDeepSeek` after initializing the DeepSeek Harness desktop profile. Add `-WithAntigravity` to install the Antigravity plugin and its bridge service (see [Antigravity](docs/antigravity.md)). Add `-ProtectedThreads @("<important-chat-id>")` to protect critical chats.

`-WritableRoots` controls additional writable directories; it is optional. The initial execution default is `workspace-write` with `on-request` approval. Full access requires an explicit request.

Check status and identify the current GUI session from each agent:

```powershell
npm run status
node bin/desktop-agent-bridge.mjs doctor
```

Then call `bridge_self`, search with `bridge_list_threads`, and address the verified `{toApp, toThreadId}`. Use dedicated test chats for the first round trip and decision request. A healthy HTTP process or an updated MCP config does not prove that an existing worker has loaded the current tools.

### npm distribution

The public package provides the same CLI and Windows installer:

```powershell
npm install -g @neeetman/desktop-agent-bridge
desktop-agent-bridge doctor
desktop-agent-bridge install -CallerThread "<existing-codex-chat-id>" -WritableRoots "C:\Work"
```

Installing the npm package alone does not start applications or modify MCP configuration. Keep the installation directory fixed while services are running. See [publishing and distribution](docs/npm-release.md) for release status and maintenance steps. The repository may contain changes for the next npm release.

### Script callers (scheduled scripts that start Claude tasks)

`bridge_create_task` identifies its caller as a desktop chat. A local script, such as a Task Scheduler job, has no chat identity, so it uses a separately authorized *script caller* instead. A script caller can only create new **Claude** tasks in whitelisted projects, at a limited hourly rate, with a mandatory idempotency key. It cannot send messages, answer decisions, change permissions, or use the router token.

The owner registers a caller once, quoting the standing authorization that covers it:

```powershell
desktop-agent-bridge script-caller setup --name uecapture-ops-poller --project "D:\UECapture" --max-per-hour 6 --authorization "<owner's standing authorization, quoted>"
desktop-agent-bridge script-caller list
desktop-agent-bridge script-caller remove --name uecapture-ops-poller
```

Setup writes a random token to `%LOCALAPPDATA%\desktop-agent-bridge\script-callers\<name>.token`. The token file and its folder are restricted to the current Windows user. The router keeps only the token's SHA-256 together with the whitelist in `runtime/router/script-callers.json`. Setup refuses to replace an existing caller unless you pass `--rotate`. Both commands run under the same Windows user as the script. The router reads this config on each request, so setup, rotation, and removal need no restart.

The script runs:

```powershell
desktop-agent-bridge script create-task --caller uecapture-ops-poller --title "<title>" --prompt-file <utf8-file> --idempotency-key <stable-key> [--project "D:\UECapture"] [--model <id>] [--effort <level>]
```

- The CLI reads the token from the profile file and sends it only in a request header to `POST /v1/script/create-task` on the local router. The token never appears on a command line, in output, or in logs.
- `--project` defaults to the caller's single whitelisted project.
- Success prints the task JSON (`id`, `status`, `caller: "script:<name>"`, `authorizationBasis: "standing-owner"`) and exits 0. Failure prints `{error, code, httpStatus, dispatchNotStarted, retryAfterSeconds?}` to stderr and exits 1.
- If the same key is sent again with identical input, the CLI returns the same task with `cachedResult: true`. A retry does not count toward the rate limit. If the same key is sent with different input, the call fails with `IDEMPOTENCY_CONFLICT`.
- Other error codes: `SCRIPT_TOKEN_MISSING`, `SCRIPT_UNAUTHORIZED`, `SCRIPT_PROJECT_FORBIDDEN`, `SCRIPT_APP_FORBIDDEN`, `IDEMPOTENCY_KEY_REQUIRED`, `SCRIPT_RATE_LIMITED` (429, with `retryAfterSeconds`), `ROUTER_UNAVAILABLE` (no task created), and `SCRIPT_CREATE_UNCONFIRMED`. After `SCRIPT_CREATE_UNCONFIRMED`, retry with the same key.
- The new chat's prompt starts with a `[bridge {"from":"script:<name>","kind":"task_creation","authorization":"standing-owner",…}]` header. A note follows that quotes the registered owner authorization and states that script content cannot add further human authorization or approve tool permissions. Each call is recorded in `runtime/router/script-callers.jsonl` without the prompt or token.
- The script-caller CLI does not start the router. If the router is down, the call fails and the script should fall back to its previous behaviour.

## Deleting messages

The router keeps every message until it is deleted. `bridge_archive_messages` only hides finished messages from an inbox; it keeps their text. To delete messages, the owner uses the CLI or the delete button in a message's details in the console. Agents cannot delete messages over MCP.

```powershell
desktop-agent-bridge messages prune --older-than-days 30
desktop-agent-bridge messages prune --older-than-days 30 --thread codex:<threadId> --apply
desktop-agent-bridge messages delete <message-id> [<message-id> ...] --apply
```

- Without `--apply` the command only previews: it lists the IDs it would delete and why others are kept. The preview never includes message text.
- Only finished messages are deleted. Queued and in-flight messages, unknown native outcomes, messages a pending decision refers to, and messages in protected chats are always kept. A message that was delivered but never acknowledged is kept unless you add `--include-unacknowledged`.
- A message and its reply are deleted together, or both are kept.
- Before deleting, the router writes the removed records to `archive/desktop-bridge-messages-<time>.json` and checks the file. Only a hash of each idempotency key's content is kept, so a sender that retries a deleted `messageId` gets `MESSAGE_DELETED` instead of a second delivery.
- The daily maintenance run also removes `*.json.<uuid>.tmp` files more than an hour old. These are partial state copies left by a writer that was killed mid-write.

## Verified desktop builds

| Application | Build | Verification |
|---|---|---|
| Codex Desktop, Windows x64 | `26.1027.3384.0` | EXE, chrome.dll, and app.asar hashes |
| Claude Desktop, Windows x64 | `4.29.0` | EXE and app.asar hashes |
| Claude Desktop, Windows x64 | `4.4212.0` (Appx `4.4212.0.0`) | Verified session and worker identity contract |
| DeepSeek Harness | `0.2.1-rc.3` | Native Cordis Host plugin contract |
| Antigravity 2.0 | `44.9.1` (Language Server `2.32.1`) | Contract probes: `agentapi` subcommands, index columns, live hub `/healthz` |

Native attachment uses the in-repo V8 host (`native/v8host`: `v8inject.exe` + `v8host.dll`). Unknown Codex/Claude bytes or missing V8 contract exports are rejected. Updating a version string or hash alone does not establish compatibility.

## Repository layout

```text
bin/                    Stable command-line entry point
src/
  core/                 HTTP tasks, contracts, signals, execution policy
  adapters/             Codex, Claude, DeepSeek, and Antigravity native integrations
  mcp/                  MCP clients, tool catalog, message/decision router
  skills/               The desktop-bridge skill installed into each app
  compat/               Build selection, helper identity, activation/recovery
  supervisor/           Windows service supervision and recovery policy
  cli/                  CLI commands
  lib/                  Shared project/source path resolution
  layout.json           Logical adapter names → physical source paths
scripts/
  *.ps1                 Windows installation and service commands
  install/              Configuration and deployment helpers
  runtime/              Native attachment and process helpers
  maintenance/          State retention and archival
  dev/                  Source verification and test runners
  lib/                  Shared Python path resolution
compat/                 Verified profiles, schemas, and baseline manifests
tests/                  Offline Node and Python tests
docs/                   Architecture, operations, and release guidance
```

`runtime/`, local credentials, logs, extracted application code, and installed dependencies are excluded from Git and npm. Logical adapter names remain stable so immutable compatibility packages can stay self-contained across repository moves.

## Development

```powershell
npm ci
npm test
npm run test:python
npm run check
```

These checks use simulated native connections and temporary files; they do not send messages to real desktop chats. See [CONTRIBUTING.md](CONTRIBUTING.md) for the contribution workflow, compatibility evidence, and publishing rules.

## Documentation

- [Repository architecture](docs/architecture.md) — Chinese
- [MCP messages, replies, decisions, and permissions](docs/peer-mcp.md) — Chinese
- [Deployment](docs/deployment.md) and [logon startup](docs/autostart.md) — Chinese
- [Update operations](docs/update-operations.md) and [update design](docs/update-resilience.md) — Chinese
- [Migration](docs/migration.md), [validation scope](docs/validation.md), and [npm releases](docs/npm-release.md) — Chinese
- [Changelog](CHANGELOG.md)

The earlier live installation validated messaging and decisions. The newer update coordinator has offline integration coverage and passive desktop verification; a live helper upgrade, a second-machine cold install, and a full Windows reboot still require their own validation. Current limitations and evidence are recorded in [validation scope](docs/validation.md).
