# Console

The console is a Windows app that shows what the bridge does and lets the owner step in. Its interface comes in English and Chinese: it follows the language of Windows, or the choice under Settings → Appearance → Language, which notifications and the tray panel use too.

```powershell
npm run build:console                        # once: Rust (stable-msvc) and the Visual Studio C++ build tools
node bin/desktop-agent-bridge.mjs console
```

The build produces a small Tauri host in `runtime/windows/console-shell/`. Without it the command falls back to Electron, which needs the optional npm dependencies. Design notes (Chinese): [console design](console-design.md).

## Workbench

Open **Workbench** in the title bar. Select **Memory**, **Chats** or **Usage**. Each tab loads on selection. Refresh repeats the current view’s request. Closing the panel clears its rows and returning starts with local memory. The main board keeps its usual status checks.

The Windows Tauri shell has shortcuts for Codex, Claude, Antigravity, DeepSeek Harness and Gemini. A click brings forward a uniquely identified window on the current desktop. When an app has multiple windows, runs only in the tray or cannot be identified, use the taskbar. Each client still owns its UI, renderer and login. [Shared Electron experiments](research/shared-runtime.md) run separately with synthetic pages.

### Memory

The host uses Windows PowerShell and local CIM performance counters for the current Windows session. Concurrent requests share one sample, reused for up to five seconds. Compare the private working set (resident RAM) with private commit (which can include nonresident pages). Bars show the share of the identified processes' resident total. These figures exclude shared pages and dedicated video memory.

The groups use process identity, startup time and parentage. In-process tools count toward their client. An externally managed server, unrecognized launcher or process that exits during collection may be missing. A zero count means no matching processes were observed. The page receives only aggregate totals and the timestamp.

### Chats

The initial query asks the local adapters for recent Codex, Claude Code, DeepSeek Harness and Antigravity chats. Search across titles, project names and IDs or filter by app and state. Use **Open in app** for a verified local Codex chat or a Claude chat with a server link. Protected rows hide titles and disable actions. Gemini jobs remain on the board.

Select **Connected Codex hosts** to query remote control, SSH and WSL hosts known to this Codex desktop. Individual discovered hosts then appear in the selector. Host-scoped listing requires the updated Codex bridge service and a desktop with per-host history support. A missing capability leaves that source unavailable. Selecting an online Bridge node requests its shared list under that node's existing exposure rules.

Each app contributes up to 50 recent chats per selection. The combined Codex remote view requests up to 50 hosts and shows the latest 50 chats across those hosts. A shared account alone does not grant access to other machines or all account history. Remote rows are read-only. A chat available over two routes stays associated with its selected source.

### Usage

Opening **Usage** reads a bounded sample from the default local Codex sessions and Claude Code projects directories. The panel shows seven local calendar days, including today. Only aggregated counts, coverage indicators and available Codex quota snapshots reach the window. These observations can span accounts on this OS profile. Check the observation and reset times before interpreting historical percentages.

The reader examines up to 96 recent files per client, up to 4 MiB from the end of each and 24 MiB per client, with additional time and directory limits. It skips known protected IDs, symbolic links and multiply linked files. Older resumed chats, archives, subagents, custom paths and remote usage may be absent. Codex input excludes reported cache reads from the uncached column. Claude cache reads and writes are reported separately. A dash indicates missing data. The totals are local samples and cannot establish the provider invoice or current account balance.

## The board

The visible console polls the local message queue every three seconds. It sends the last queue ETag if the machine names and legacy review notes have stayed the same. A matching queue returns HTTP 304, so the window keeps its current rows. A new window or a refresh after an error requests the full list. Older routers still return the full list on each poll.

Each machine is a cluster of cells, one per open app. Lines are messages on their way or needing a check; a dot shows the stage a message has reached. Select a cell, line or chat to see its recent messages. The lamps in the title bar summarise the router, services, adapters, MCP setup and the relay, and open the page for each.

Where [Gemini jobs](gemini-jobs.md) are switched on, Gemini Desktop has a cell on this machine too while it is open. It is a tool the chats call, so it has no lines or chats: its cell shows whether a job is in progress and lists the latest job of each conversation. A version the bridge does not support stays on the board and says so. The state is read once a minute. Other machines show their own Gemini only on their own console.

Chats are named by their titles, on this machine and on the others of the mesh. A title once seen is kept in `runtime/console/titles.json`, so it stays when the app is closed or the machine is offline.

## Chats waiting for you

等你决定 lists the chats that stopped at a question or a permission prompt, on this machine and, for machines that give this one `watch` or `owner`, on the others. Unfold a card to see the whole question or command and answer there.

- A click submits. An approval is allow once or deny.
- Anyone who can use the console of a machine in the mesh can approve for its unprotected chats.
- Requests in a form the bridge has not verified say so and are answered in the app.
- Agents have no tool for answering. [Rules](multi-node-relay.md) (Chinese, §11.7).

## Machines

The 多机 page shows the relay connection, the other machines and recent cross-machine messages. Machines in the mesh share all their chats with each other except protected ones; the page can restrict that to a list (`runtime/relay/exposure.json`). Private keys and router tokens are never displayed.

## Tray and appearance

Closing the window sends the console to the notification area. Left-click the icon to reopen it; right-click for the state and to quit. It follows the system light or dark theme; the title bar switches it by hand.

The app icons come from the apps installed on this machine. To use other pictures, put them at `runtime/console/icons/<app>.png` (or `<app>-dark.png` and `<app>-light.png`), where `<app>` is `claude`, `codex`, `deepseek`, `antigravity` or `gemini`, and reopen the console. That folder stays out of Git: each app's icon is its owner's trademark.
