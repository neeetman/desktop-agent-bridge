# Router and Claude relay memory checks

Use this developer experiment on Windows x64 with the repository's Node version, Python 3.11 or newer, and psutil. The Windows process counters come from the same helper as the [shared runtime benchmark](shared-runtime.md). The comparison uses source files from a trusted local snapshot. It never needs a desktop, a running installation, or a copy of the installation's runtime directory.

## Reproduction

Point `$old` at a trusted checkout of the baseline revision. Use a separate, empty directory to hold the four original files. A previous uncommitted change in any of these files should be present on both sides of the comparison.

```powershell
$before = Join-Path $PWD ('runtime/memory-lab/before-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $before | Out-Null
foreach ($relative in @(
  'src/mcp/peer-router.mjs',
  'src/mcp/router-state-store.mjs',
  'src/adapters/claude/claude-lifecycle.mjs',
  'src/adapters/claude/claude-file-relay.mjs'
)) {
  Copy-Item -LiteralPath (Join-Path $old $relative) -Destination $before
}
python scripts/dev/memory-compare.py $before --rounds 4
```

Each trial runs in a new Node process with a disposable working directory. The driver alternates order across rounds. Node's module loader selects the old or new source without replacing files in the working tree. The baseline directory contains executable code. Keep both snapshots and measurements outside Git.

### Measuring incremental persistence

For this comparison, use the last full-snapshot writer as the baseline, including any prior memory optimizations. Only its `peer-router.mjs` and `router-state-store.mjs` files are required. The persistence workload runs separately from the relay experiments.

```powershell
python -B scripts/dev/memory-compare.py $before --only persistence --rounds 4
```

The input is a synthetic 13.6 MB legacy snapshot with 2,628 messages, as many jobs, 3,278 idempotency keys and about 219 kB of other state including health, relay and decision data. Each trial starts a loopback Router, disables recurring polls and uses 32 separately awaited saves. Eight cursor changes, eight receipts (including four thawed messages), eight new messages, then deletion of those eight messages with their idempotency markers retained. Deleting rows from the original base costs a full checkpoint. That case has a separate regression test.

For incremental storage the trial forces one additional checkpoint after the 32 saves. The full writer already has a complete snapshot at each step. Both versions then close normally. The parent copies two quiescent images into temporary directories. Outside the measured interval, each worker reopens those copies and the final state, checking content and insertion order. The driver compares the resulting digests across both variants and all trials.

Windows process write counters are sampled at each boundary. The driver cross-checks daily, checkpoint and shutdown writes against the summed lengths of the files actually published. Startup also includes the temporary service's connection metadata. These are logical bytes written by the process. Filesystem caches, metadata, physical SSD writes and the parent process's verification copies are outside that measurement.

`dailyMedian` and `dailyPeak` cover the 32 saves. `peak` includes startup and the extra checkpoint. `throughClosePeak` extends sampling through shutdown. `dailyMs` excludes pauses between phases for counter collection and copies. All per-variant results use medians across trials, including the reported peaks.

## Workloads

- The router uses synthetic messages, jobs and idempotency records with mixed-language text. It starts a real router on an ephemeral loopback port with native backends disabled. After startup it runs 16 save cycles and 17 queue queries. One receipt changes midway. Every run checks the last cursor and all 15 expected HTTP 304 replies. The verifier compares the final state file and response hashes across runs.
- The Claude relay runs the HTTP handler and native queue on a temporary loopback port. A test provider supplies the lifecycle decoder with deterministic 64 KiB reads, using 20 one-MiB and 10 four-MiB replies in separate processes. The HTTP client checks the returned bytes incrementally. The desktop, real pipe, compatibility selection and its leases are outside this benchmark. Real traffic can have different request rates, sizes, script costs and concurrency.
- The HTTP client is in the measured process on both sides. All fixtures are local. Neither benchmark sends a chat message or loads real history.

## Reading the results

Each run writes `samples.json` and, after verification, `summary.json` to an ignored subdirectory of `runtime/memory-lab`. Each sample contains elapsed milliseconds, private working set bytes, and private committed bytes. The second and third counters measure different things and should not be added together.

The summary reports the median of per-run measurements in MiB. `median` covers the active workload including initialization. `peak` is the maximum sampled during that period. Sampling approximately every 10 ms can miss brief spikes. `afterBurst` uses the interval 600–1400 ms after requests stop, with the service still running. It does not measure long-term idle memory. The test never forces garbage collection.

## Runtime changes

The Router snapshots mutable records synchronously. At 512 messages or 512 idempotency keys it switches to an immutable base and a cumulative delta. It checks all rows, reuses frozen objects by identity, and compares mutable values with their saved JSON trees. The other state still gets written on each save. A checkpoint streams the base through a bounded UTF-8 buffer. A single entry larger than the buffer is encoded separately. Queue polls hash the exact redacted bytes, with cached receipts only for immutable message and job pairs. A thaw, a replacement or a mutable update must remain visible, including changes made between saves.

Keep the whole Router directory together during offline backup and recovery. In delta mode `state.json` names the exact `state.base-<id>.json` it requires. Use a compatible Router to recover a hard stop. A successful graceful close flattens the state into the legacy file. See [migration](../migration.md) before downgrading.

## Claude File Relay

For a Relay-only comparison, copy `claude-lifecycle.mjs` and `claude-file-relay.mjs` from a trusted pre-optimization checkout to the baseline directory. Run both workloads separately.

```powershell
python -B scripts/dev/memory-compare.py $before --only relay --rounds 2
python -B scripts/dev/memory-compare.py $before --only relay-large --rounds 2
```

The second command tests five oversized ASCII responses per process. The simulated sender offers 9 MiB. Both readers must reject the first 64 KiB chunk over the 8 Mi character limit and return the same HTTP 502 error. The test stops sending as soon as the reader closes the socket.

The decoder looks for the line ending only in newly received bytes. If the byte count crosses the protocol budget it counts UTF-16 units across chunks, preserving split UTF-8 characters. For read-only calls, `claude-result-frame.mjs` validates the compact single-field JSON response directly in the UTF-8 buffer. Unexpected syntax, extra fields, deep nesting and native errors use the regular JSON decoder and public field projection. Writes and decisions always use the regular decoder. Mutation priority, authentication, version checks and handling of unknown outcomes remain unchanged.

The authenticated Relay health endpoint reports the current queue depth and process-lifetime read totals. `started` counts native reads, `wireBytes` counts received pipe bytes, `compact` counts validated direct responses, and `tooLarge` counts size rejections. These counters omit request contents and session identifiers. A restart resets them. For live comparisons, record process age and load in both windows. Avoid restarting during active requests because the queue is held in memory.

The remote history limiter has a separate regression test in `tests/node/relay-read.test.mjs`. It checks serialized UTF-8 size at the envelope boundary and exercises large turns. The router benchmark above does not measure remote reads.

## Claude Bridge polling

An automatic watch used to request 200 rows even when the only tracked turn belonged to an archived chat. A response above the Relay limit prevented the watch from reaching its historical lookup. The current reader starts with 32 rows and halves the requested count at the same cursor only for the Relay's explicit size error. It discards tool output and images between pages. It keeps a short-lived size hint and can grow the page again when earlier rows are small. A recent read scans up to 200 rows. A tracked lookup scans up to 8,000 rows, with a budget of 48 calls per scan. It rejects missing or looping cursors and does not substitute a newer answer.

Claude's automatic watch backs off failed recent reads from 6 to 60 seconds. Deep lookups have a separate 30 to 300 second delay. A failure fetching an older page leaves the current page usable. Explicit watches and new dispatches clear the recent-read delay. Interactive reads and checks before sending still fetch fresh data.

For an idle, archived watch whose unfinished tasks already have exact turn IDs, the reader starts with a 12-row tail. Compaction can hide the original input from every native page. In that case a native final message can be matched to its original input through the local Claude CLI session file under `~/.claude/projects`. The reader checks the current session, the final message UUID, timestamp and text, and the parent chain across the compaction boundary. It does not treat a summary as a new user turn. The answer comes from the native tail. Missing or contradictory evidence cannot authorize completion. The reader limits the local file to 128 MiB and individual lines to 8 MiB and never exports the transcript. The native completion time is recorded separately from the time the Bridge observed it.

Compare both processes over equal windows. Record changes in `reads.started`, `reads.wireBytes` and `reads.tooLarge` from the authenticated Relay health endpoint alongside Windows private working sets. Include the initial recovery scan separately. A successful recovery retires an automatic watch, so later windows can have less work even if the session count is unchanged.
