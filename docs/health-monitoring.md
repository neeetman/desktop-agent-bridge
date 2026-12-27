# Health monitoring

`bridge_health({app:"all",subscribe:true})` subscribes the calling session to confirmed failure/recovery transitions. `subscribe:false` removes its subscription. Unsubscribed and protected sessions receive no health notifications.

Subscriptions persist across router restarts. Before dispatching a queued health notice, the router rechecks the subscription, protection list and the native thread's archive flag. An archived recipient is unsubscribed automatically; its unsent health notices expire with a recorded reason. Unsubscribing also expires queued health notices and works without a reachable desktop. Already dispatched or unknown outcomes remain recorded and are never replayed by this cleanup. Health notices carry the affected app so a changed app filter also applies to queued notices.

Compatibility checks discover running desktops through Win32 Toolhelp, process creation times and executable paths, without querying WMI. MSIX registrations are read from the current user's package repository; running process bytes still determine compatibility. Creation timestamps retain CIM's microsecond precision so this discovery change does not invalidate existing helper bindings. The supervisor's separate process inventory can still report a WMI failure; its recovery guard remains in force.

Each app has one probe in flight and at least 30 seconds between probe starts. Manual and background requests share it. A slow app does not delay another app's state update. The service HTTP check (`/health`) has a 10-second budget, followed by a read-only native thread query (`/v1/threads?limit=1`, for Codex with `hostId=local`) with a 75-second budget. This leaves room for native adapters' own timeout responses. Ordinary task requests keep their existing budgets; no native writes are retried.

The first or second failed sample produces `status:"degraded"`, without a notification. A failure is confirmed after at least three consecutive failed probes spanning at least 60 seconds from the first failed completion. It produces one failure notice; the next complete successful probe produces one recovery notice. A transient failure followed by success produces neither notice. Failure counts and confirmed state persist across router restarts.

## Reading a result

| Field | Meaning |
|---|---|
| `ok` | Last completed probe result, or `null` before the first result |
| `confirmedOk` | Confirmed notification state; can stay true during a transient failed sample |
| `checking` | A new probe is still running |
| `checkedAt`, `ageMs` | Completion time and age of the last sample |
| `status` | `checking`, `healthy`, `degraded`, or `unhealthy` |
| `failedStep`, `errorCode` | Failing service/native step and its error classification |
| `steps[]` | Routes, budgets, measured elapsed times, and HTTP status when available |
| `policy` | Current budgets, interval, confirmation threshold, and response wait |

The status request waits approximately 2.5 seconds for new probes. If a probe is still running, it returns the most recent sample with `checking:true`. It does not count an in-progress probe as a success. The response is bounded so an old MCP worker's outer 65-second timeout does not expire first. As with all in-process deadlines, a blocked Node event loop or a suspended machine can delay the response itself.

`runtime/router/health-probes.jsonl` records every failed probe and confirmed transition, plus one successful sample per app every five minutes. Failure notices include the failing step, elapsed time, and error code. Treat these as local operational data.

The console reads the most recent samples through the authenticated local `GET /v1/health/snapshot` endpoint. Reading this snapshot never starts a probe or changes a subscription. The original timestamps indicate the age of each result. When the router is offline or lacks this endpoint, the console reads the saved state and caches only the displayed health fields until the file changes.

## Listing Codex chats

A Codex listing asks this machine and each connected remote host for one page of recent chats and merges them by update time. This machine's answer is required; a remote host that does not answer within 8 seconds is named in `unavailableHosts`. Codex's combined list is not used, so a listing carries no pins, sidebar sections, cloud chats or ChatGPT conversations. With `hostId` only that host is asked. Codex builds without per-host pages keep the combined list.

## Diagnosis and validation

The supervisor also probes each healthy desktop by listing its newest thread. Codex answers its combined list only after every connected host has answered, with no limit per host, so a slow cloud host can hold the list back for tens of seconds while the local chats are ready in a fraction of a second. The Codex probe therefore asks about this machine only (`/v1/threads?limit=1&hostId=local`). It still allows 45 s, because older Codex builds have only the combined list; Claude and DeepSeek allow 12 s. A desktop that answered is probed every 2 minutes and a failing one every 30 seconds. `native.probe_failed` is recorded for the first three failures of a run and then every 20th, `native.probe_recovered` when a failing desktop answers again, and `native.probe_slow` at most hourly when an answer takes 10 s or more. These events are diagnostic: the supervisor does not restart a desktop because its probe failed.

A single timeout does not prove a disconnected pipe. Inspect the step, actual duration, prior successful sample, and concurrent machine load before taking action. A successful HTTP check alone does not establish native availability. Unknown builds and protocol errors still require compatibility investigation. Health monitoring itself does not restart desktops, refresh MCP workers, approve permissions, or replay tasks; process recovery remains the supervisor's separate responsibility.

Offline tests cover transient failures, persistent outages/recovery, restart persistence, per-app single-flight requests, response bounds, cancellation, and late completion. An isolated HTTP integration test exercises delayed native reads and HTTP 503 responses without contacting real desktop sessions. The original runtime hotfix also received passive three-app checks and background-cycle observation. That evidence does not establish a full v0.7-to-v0.8 deployment migration; see [migration](migration.md).
