# Validating an unfamiliar desktop build

A desktop update changes the executable and `app.asar` hashes (and `chrome.dll` for Codex). The bridge attaches only to a build whose exact hashes have a validated package, so every new build needs one. Most builds reuse the existing adapter code unchanged; what is new is the fingerprint and the list of capabilities that passed validation.

## Shared packages

Packages travel through the repository, so a build needs to be validated only once across your machines.

- **Fetch.** While the console runs it checks once a minute for an unknown build, and for each one looks in the remote branch (`origin/main`) of this checkout at most every 30 minutes. A package is used only if its hashes match the running build exactly and its adapter digest matches this checkout's own adapter files. Only the profile data comes from the remote, never code; it is imported and activated the next time every chat of that desktop is idle. If the remote has the build but for newer adapter code, the console says to `git pull` first. **从仓库获取** on an unknown build's card runs the same check at once. Fetching runs whether or not automatic validation is on.
- **Publish.** A package validated on this machine shows **仅本机** on the **适配** page. **共享到仓库** writes its profile to `compat/<app>/<id>.json` and adds it to `compat/catalog.json`; commit and push those files, and other machines pick the build up on their next check. A profile whose adapter digest differs from the repository's adapter files cannot be shared.
- **Cleanup.** Each app keeps its active package, the previous one (for rollback), any package an activation or a live worker still refers to, and anything imported in the last day. Other local packages are removed once a day and after each activation. Committed catalog profiles are never removed.

## Validation

When the repository has no package for a build, its card shows **开始验收**, which runs discovery and a live test. A passed package is imported and activated when idle. **仓库里没有时自动验收** does the same automatically, once per build pair, after the repository lookup found nothing; it is off by default. Enable the console's Windows login preference to keep these checks running after sign-in.

Both Windows desktops must be running with desktop-bridge MCP installed. The validator creates its own test chats in run-specific workspaces and records their IDs in the report.

Validation chats use the cheapest suitable models: Codex chats use `gpt-6.1-terra` with `low` reasoning effort, and Claude chats use `claude-haiku-5-5`. Native model readback must match before the fixture is accepted; validation does not fall back to the desktop's default model or borrow the model of another open chat. The report records this selection with the fixture.

The equivalent CLI commands are:

```powershell
desktop-agent-bridge compat fetch --app codex
desktop-agent-bridge compat certify --app claude
desktop-agent-bridge compat publish
desktop-agent-bridge compat prune
desktop-agent-bridge compat import <verified-package-directory>
desktop-agent-bridge compat activate --app codex --profile <id> --when-idle
```

For diagnostic runs, the CLI also accepts both `--codex-thread` and `--claude-thread`. Supply two dedicated, idle, unprotected chats with MCP available. Keep the Codex chat in recent or pinned chats and use one without a bridge-managed execution policy.

- Discovery parses the installed ASAR without executing extracted bundles. It requires one structural match per required role, copies a digest-checked existing adapter and writes a quarantined `candidate.json`. An unsupported bundle layout, ambiguous matches, an unregistered version layout or a revoked fingerprint needs review.
- Validation binds to the running PIDs, their creation times and executable, ASAR and (for Codex) Chrome hashes. Temporary native probes check the connected Codex manager and Claude session methods. An idle Claude may receive a second-instance notification to wake its native callback.
- The validation runner delivers an initial challenge to Claude, routes Claude's explicit reply to Codex and routes the Codex reply back to Claude. The chats use their installed MCP tools. Each of three legs requires the exact recipient's `bridge_ack`, a fresh completed native turn and its unique final marker. The first two also require `bridge_reply` to the original message ID with the expected text. Validation traffic has a run-scoped receipt lane and does not wake production chats through the normal queue.
- The automatically created test chats also provide the native ID and workspace evidence for the creation capability. Codex permission validation uses its new idle chat to switch next-turn settings from read-only to workspace-write and back, with on-request approval and native readback. Session archiving (`archive`) is validated as a separate write capability on both desktops (`set_thread_archived` with `list_archived_threads` readback on Codex; `LocalSessions.archive` / `unarchive` with `getSession` readback on Claude). A diagnostic run with explicit IDs creates separate fixtures for those checks and leaves caller-supplied chats untouched. Disposable test chats created and recorded by the run are automatically archived when validation finishes (whether it passes, fails or times out), provided each chat is idle, not in `protected-threads.json`, and the running build has a validated `archive` capability; when `archive` is unvalidated or archiving fails, cleanup is skipped without failing validation and recorded under `cleanup` in the report (and surfaced in the console) for manual cleanup. Reports and `runtime/router/canary/<runId>` records are retained for inspection. Claude has no managed Codex sandbox-policy endpoint.
- Codex MCP reload is global. Every loaded chat must be idle and, by default, there must be no protected chats. With `"allowIdleProtectedMaintenance": true` in `~/.desktop-session-bridge/settings.json`, protected chats are observed instead: the reload still requires every loaded chat, protected ones included, to be idle with no pending approval, and is deferred otherwise. The runner checks the tool catalog and calls `bridge_self` from the designated chat after reload. Claude reconnects desktop-bridge only in its designated idle chat and reads the native server status. A queued request or a server requiring user connection cannot earn the capability.
- A Codex build selected without `mcp` (its check was deferred) is followed up by the console's automatic validation: once a global reload is allowed (no protected chats, or the opt-in above), it re-certifies that build at most three times, 30 minutes apart, imports the package that earned `mcp` and switches to it when idle, retrying a busy switch every 5 minutes.
- Each package declares only its passed capabilities under `runtime/candidates`. The report records individual failures and deferrals. Codex read-only and workspace-write use on-request approval and no extra writable roots. Full access (`danger-full-access` with approval `never`) is allowed when the build certified `fullAccess` through its own native creation and settings readback, or when a local operator sets `allowFullAccess: true` in the Bridge execution policy settings on a build with certified permissions. Either way, every full-access request requires native next-turn permission readback before work is sent. Older known profiles keep their original policies. Import requires a bridge that understands core API v2.
- Inspect `runtime/router/canary/<runId>/report.json` for the failed step or linked message and native turn IDs. Automatic validation records each fingerprint pair before dispatch and attempts it only once, including across console restarts. On timeout, concurrent input or a crash, inspect the report and dedicated chat before manually starting another run. A desktop update during the test invalidates the result.
- Reports and evidence stay local. Only `compat publish` writes a profile into the repository, and nothing is committed or pushed automatically.
