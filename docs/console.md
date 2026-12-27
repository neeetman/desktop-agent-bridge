# Console

The console is a Windows app that shows what the bridge does and lets the owner step in. Its interface comes in English and Chinese: it follows the language of Windows, or the choice under Settings → Appearance → Language, which notifications and the tray panel use too.

```powershell
npm run build:console                        # once: Rust (stable-msvc) and the Visual Studio C++ build tools
node bin/desktop-agent-bridge.mjs console
```

The build produces a small Tauri host in `runtime/windows/console-shell/`. Without it the command falls back to Electron, which needs the optional npm dependencies. Design notes (Chinese): [console design](console-design.md).

## The board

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
