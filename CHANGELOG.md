# Changelog

## Unreleased

- Keep reading and sending while a verified adapter package waits for a busy desktop. Switches after a validation, a GitHub fetch, a button in the console and the Codex MCP follow-up waited for every chat to be idle and held back all native work of the app meanwhile, which could last hours. They are now withdrawn at once and tried again by the console, like the switches after an interface check.
- Read long Claude chats again. A transcript can hold the same row twice, which was taken for a broken read, and pages never grew because their size was not measured, so a long chat ran out of calls. Repeats are now skipped, pages grow with their real size, and a chat too long for one read returns what was read and says there is more instead of failing.
- Check the target Claude chat by itself when a delivery to it got no answer, as was already done for Codex chats. If the message is in the chat, it is marked delivered; if not, it stays 结果未知 for the owner to check. Nothing is sent again.
- Say why a delivery has an unknown result. The console always showed "could not be confirmed after restart", also when no restart was involved; it now names the error that interrupted the delivery, or the router restart when that was the cause.
- Let Codex, Claude and Antigravity chats ask Gemini Desktop for images, short music and text answers (`gemini_*` tools). Off by default; see [Gemini jobs](docs/gemini-jobs.md).
- Show Gemini Desktop on the board of its machine where Gemini jobs are switched on: its icon, whether a job is in progress, and the latest jobs.
- Take a message from another machine even while the recipient's app does not answer. The machine used to wait for the app to look the chat up before it took the message, so on a busy machine the message was tried again without a word until it expired, held up the others behind it, and the sender only saw 已过期. It is now taken at once, checked before it is delivered, and an expired message says what held it back. A slow router no longer drops the relay connection either.
- Show the coloured bar of each row in 动态 at full height again.
- Let a decision between chats end without one of its options. The chat that is asked can decline them all with a reason (`bridge_answer_decision` with `decline: true`), and the chat that asked can withdraw it (`bridge_withdraw_decision`). Before, such a decision stayed pending for good and the console kept reporting it as unanswered for long. Router and MCP workers must be refreshed to offer this.
- Show the console in English or Chinese: pages, tray panel, notifications, confirmation dialogs and what maintenance reports. It follows the language of Windows (English for any but Chinese) unless one is chosen in Settings. Chat titles and messages are never translated.
- Draw the README pictures in the language of the README, and show screenshots of chats in the four apps that work together (arranged by `scripts/dev/readme-wall.py`).

## 0.9.0 — 2026-12-23

- Name chats of other machines on the board by their titles. The console asks each machine for its titles, asks for archived and older chats one by one, and keeps the titles it has seen in `runtime/console/titles.json`, so they also stay when an app is closed or a machine is offline.
- Restyle the cards in 等你决定: the app and its state first, the question or command set apart, the chosen option highlighted, and the action that submits on the right.
- Install on a machine whose Codex or Claude build has no adapter package yet. The installer refused such a build, although the console can fetch a package for it or check its interfaces; it now warns and goes on. Nothing attaches before that check passes.
- Rewrite the README around what the bridge does, with pictures drawn from the real console page (`scripts/dev/readme-shots.mjs`), and move its details to `docs/`. The install steps now include building `native/v8host`.
- Answer waiting chats from the console. A card in 等你决定 unfolds to the full question with every option, or the full command to approve, for Claude, Codex, Antigravity and DeepSeek Harness, on this machine and on other machines of the mesh. Answers go through each app's own interface. An approval is allow once or deny, submitted by a click on any machine of the mesh; the machine that owns the chat submits it only if the request still is the one that was shown. Agents have no tool for it. Claude and Codex load the new helper at their next restart, and until then show the chat without answering it.
- Recognize Codex builds by the methods the bridge calls. Codex 26.1218 dropped an unused method of its manager registry, and the interface check took that for a missing registry. The check now also opens answering waiting chats, MCP reload, archiving, creating chats and changing permissions (full access included) on a new Codex build, which used to need a full validation; a build that passed the older check is checked once more by itself. On such a build no work is sent until Codex reads back the permissions that were asked for. Switching to a new package now lets short reads finish first; the console reads so often that the switch was nearly always put off.
- Pack `answer-gate.cjs` with the Electron console (`pack:console`), which could not start without it.
- Show a background service that only waits for a closed app as 应用未打开 and leave it out of the count of normal services. The Codex MCP service was reported as an incompatible version whenever Codex was closed.
- Leave apps that are not open off the board, on this machine and on others. Their messages and chats stay in the lists. Machines now report which apps are open (`running` in `health.apps` of `state.get`); an app of a machine that does not say yet stays on the board.
- Give the board and 等你决定 the same width and height side by side, with 正在进行, 动态 and the details below, and open the board at a larger, always readable zoom.
- Let a new desktop build send without a package made for it: when the running build still has every interface the bridge calls (all Claude session methods, or matching Codex tool schemas), the console's automatic check yields an `interface-verified` package with `read` and `send`. Otherwise it stays at reads. A switch blocked by busy or protected chats is retried.
- Check a build's interfaces right after the bridge itself is updated, instead of waiting out the half-hour left by the older check, and show on the console card whether the check is pending, passed and waiting to switch, or failed.
- State in the `desktop-bridge` skill that chats of the same app use that app's own messaging first, on this machine and across machines, with the relay only as a fallback when the native channel cannot reach the target.
- **Behavior change:** machines in the relay roster now share all their chats with each other (list, read, message) except protected ones, instead of nothing by default. Existing rules in `runtime/relay/exposure.json` no longer limit other machines unless `restrictNodes` is `true` (the console's 只共享清单里的会话). Controllers below `owner` still see only what the rules list.
- Withdraw an automatic adapter switch at once when the desktop is busy (`compat activate --only-if-idle`), so a build that can already be read stays readable until the next try. Left waiting, it held back every native request of that app.
- Reconnect the MCP server of a Claude chat with the call behind the app's own Reconnect (`mcpRetryConnection`). `mcpReconnect`, used before, only serves servers signed in through Connect and always refused the local `desktop-bridge`.
- Archive Claude chats created with `archiveWhenDone: true` once their task completes. The interface check now grants `mcp` and `archive` to a Claude build that has the methods.
- Keep a running desktop on its current package when a bridge update changes the adapter files, and check its build again with the new files. Before, the package was retired at once and the build was never checked again.
- Keep a Claude or Codex message queued when the desktop is still starting and its pipe cannot be reached yet. Nothing was sent, but it was recorded as an unknown outcome and never delivered. A connection that breaks after the request was written still leaves the outcome unknown.
- Settle Codex deliveries whose native call timed out: the backend looks for the message's own ID in the chat, read-only, up to six times in a day, and marks the message delivered when it is there. It is never sent again, and the sending machine learns the settled outcome too.
- Say which machine does not share which chat when a cross-machine message is refused (`RECIPIENT_NOT_EXPOSED`), and that resending does not help.
- Keep the router responsive with a large state: saves no longer block the event loop. Writes are coalesced (one at a time, later changes go into the next), use compact JSON, and wait between refused renames (EPERM/EACCES/EBUSY) asynchronously. Native dispatch still writes its `dispatching` record first and is postponed, with nothing posted, when that record cannot be saved; HTTP writes answer once their change is on disk. Finished local messages older than a day are frozen and their JSON cached, so a save serializes only messages that can still change. The supervisor now notes in a service's stderr log, and in `service.process_exit`, when it terminated that service itself (Windows reports such exits as code 1).
- Stop polling the message queue every 3 seconds while the console window is minimized or hidden. Each poll fetched and compared the whole queue only to redraw a page nobody could see; showing the window refreshes it at once, as before.
- Add the local opt-in `allowIdleProtectedMaintenance` (`~/.desktop-session-bridge/settings.json`, off by default). When it is `true`, protected chats no longer block the Codex MCP reload check during certification or Codex helper replacement on activation by their presence alone; both still run only after the native probe confirms every loaded chat, protected ones included, is idle with no pending approval. The console's automatic validation also re-certifies a known Codex build that was selected without `mcp` once a global reload is allowed, imports the package that earned it and switches when idle. The runtime MCP refresh gate in the Codex helper is unchanged.
- Add the console 接入 (setup) page: per app, the configured `DESKTOP_BRIDGE_CLIENT_REVISION` and installed skill version against the current ones, an exact unified-diff preview of every change, one button that installs or updates everything (`scripts/install/setup-apps.py`, applied only while the previewed plan still matches, with backups) and a Codex MCP reload. `install-peer-mcp.py` now edits only the keys it owns: Codex configs with a `[mcp_servers.desktop-bridge.env]` table and per-tool `approval_mode` tables no longer fail, and existing launchers and line endings are kept. The console's installed-revision check now includes `delegations.mjs`, matching the worker revision.
- Ship the desktop communication guide as the `desktop-bridge` skill, installed for Claude Code (`~/.claude/skills`), Codex and DeepSeek Harness (`~/.agents/skills`) and the Antigravity plugin (`skills/`) by `scripts/install/install-bridge-skill.py` and `install.ps1`. Each copy records its repository revision for drift detection. Bridged messages no longer append the `桌面通信指南` line for apps whose skill copy is current; missing, outdated or edited copies keep the fallback guide file.
- Add Antigravity 2.0 as a fourth app without injection: discover the live Language Server Hub from its daemon file, send, wake and create chats through the bundled `agentapi` CLI (CSRF token passed only in the child environment), and read chats from the read-only conversation index and transcript logs. Sender identity comes from `tools/call` `_meta`, with an optional PreToolUse hook fallback. Writes are gated by contract probes, and messages stay queued while the desktop is closed. `doctor --app antigravity` reports the contract, hub and service.
- Deliver messages, replies and decision questions into active chats using the native input path; waiting for a reply no longer blocks subsequent inputs.
- Keep native acceptance, explicit consumption and exact-message replies separate, including across service restarts. Preserve current model and permission settings for peer inputs.
- Recover Codex read circuits with rate-limited, generation-bound read probes, while keeping local receipts and independently gated sends available during a read failure.
- Distinguish version, contract and connection waits in the console. Expire known-unsent inputs at their original TTL rather than dispatching stale work after recovery.
- Filter supervisor process inventory in CIM and resolve the Windows session once, avoiding recovery shutdown caused by slow enumeration on desktops with many agent workers.
- Retire completed-task polling and prioritize pending Claude inputs over background reads; expired or disconnected queued calls cannot execute later.
- Add script callers: a local scheduled script can create new Claude tasks via `desktop-agent-bridge script create-task`. It authenticates with a per-user token file and is limited to whitelisted projects, an hourly rate and mandatory idempotency keys. Each task is attributed to `script:<name>` under a recorded standing owner authorization.

## 0.8.4 — 2026-11-03

- Deliver peer notifications to idle chats paused on callback decisions without resolving the decision or completing its parent task.
- Discover desktops through Win32 instead of WMI and coalesce concurrent inventory queries; completed and failed inventories are not cached.
- Stop health notifications from waking archived chats and expire queued notices after unsubscribe.
- Forward task callbacks to their creating peer and prevent duplicate startups from overwriting live connection files.

## 0.8.3 — 2026-11-03

- Resume an explicitly linked callback decision through its durable continuation when a peer answer arrives, instead of blocking behind the paused task.
- Prioritize decision answers over unsent notifications, skip already answered queued requests, and preserve continuation identity across restarts without replaying unknown native outcomes.

## 0.8.2 — 2026-11-03

- Support the verified Claude 4.4212.0.0 Windows build and its session-manager worker PID contract.
- Pass the MCP server name when reconnecting Claude and surface native reconnect failures.
- Preserve registered builds and revocation flags when refreshing source revisions.
- Exclude Claude CLI-local command records from model turns so delayed `/model` transcript entries cannot misidentify an accepted message as interrupted.
- Rehash native files after ctime-only metadata updates and preserve the live helper binding when every byte still matches; file replacements and changed content still require restart.
- Support the verified Codex 26.1027.6604.0 Windows package, including its renamed bootstrap chunk and conversation manager.
- Normalize desktop executable basename casing across Win32 and CIM inventory so one running process retains its helper binding.

- Block automatic launches and recovery when Windows process enumeration fails or omits the supervisor itself, preventing repeated GUI activation and duplicate service starts.

- Debounce health alerts until three consecutive failures spanning at least 60 seconds; retain confirmed state across router restarts.
- Coalesce per-app probes, save healthy peer results independently, and return pending status within 2.5 seconds when a native read is slow.
- Record service/native step budgets, elapsed time, error codes, and periodic diagnostic samples without retrying native writes.
- Document source-checkout deployment and the idle maintenance window required to migrate an existing v0.7 installation.

## 0.8.1 — 2026-11-01

- Organize runtime code by subsystem under `src/`, platform helpers under `scripts/`, and tests under `tests/`.
- Preserve self-contained compatibility snapshots through a shared logical source map.
- Make English the default README, retain the Chinese translation, and add contributor documentation.
- Update installer, supervision, MCP configuration, package contents, and source checks for the new layout. The public CLI command remains `desktop-agent-bridge`.

## 0.8.0

- P0: shared compatibility selection, running/installed build separation, process generations, typed pre-dispatch failures, revision-aware attachment monitors and native capability gates.
- P1: local profile catalog/import, immutable adapter snapshots, installation/helper bindings, persistent idle activation and crash recovery, compatible-build rollback, passive doctor and observed MCP worker revisions.
- Keep queued messages/decision answers during a verified update block; retain unknown outcomes without replay. Remove unconditional page reload recovery.
- MIT license and scoped npm package/CLI configuration. npm publication requires separate authentication; the live v0.7 installation is not migrated by this release.
