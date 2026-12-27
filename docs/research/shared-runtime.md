# Shared Electron lab

This developer experiment models the cost of hosting five **synthetic** pages in a single Windows Electron application. It has no connection to Bridge services, startup tasks, accounts or client installations. It cannot test native features, desktop compatibility, entitlement or session portability. No measurements from real clients can be inferred from this workload.

## What runs

One [BaseWindow](https://www.electronjs.org/docs/latest/api/base-window) hosts five [WebContentsView](https://www.electronjs.org/docs/latest/api/web-contents-view) instances. Each loads fixed local HTML and CSS with JavaScript and Node integration disabled. The native menu avoids an extra toolbar renderer. The pages have distinct [in-memory partitions](https://www.electronjs.org/docs/latest/api/session#sessionfrompartitionpartition-options), denied permissions and no preload or IPC. Each launch sets separate temporary user and session data directories and attempts to remove them on normal exit.

The pages share an app instance but can still have separate renderer processes. Switching hides other views. **Lab → Release hidden pages** detaches and explicitly closes their web contents. Selecting a released page recreates its static content. **Lab → Load all pages** restores the five-view baseline. Releasing a page discards its live state. The experiment has no mechanism to suspend an actual agent safely.

## Offline unit checks

```powershell
node --test tests/node/shared-runtime.test.mjs
```

The tests use mock views. They check page selection, isolation settings, release and recreation, equivalent baseline inputs and memory summation. They do not exercise Chromium or start a GUI.

## Automated Windows measurement

The developer benchmark requires Windows x64 with [PROCESS_MEMORY_COUNTERS_EX2](https://learn.microsoft.com/en-us/windows/win32/api/psapi/ns-psapi-process_memory_counters_ex2), the checkout's optional Electron dependency, and a Python environment with `psutil` (tested with 6.1.1). These commands **start synthetic Electron processes**, with no visible windows, dialogs or taskbar entries.

```powershell
python scripts/dev/shared-runtime/lab-benchmark.py --pilot
python scripts/dev/shared-runtime/lab-benchmark.py
```

The pilot checks two pages. The full experiment compares five pages and two pages in separate runs. Use `--pair` to run both rounds for two pages only. The benchmark measures independent instances first in round one and shared instances first in round two. Each shared run loads every page, releases all except A, then reloads the released pages. Every stage waits three seconds after the last load receipt, then takes five samples with 650 ms between scans. A run ID under `runtime/shared-runtime/` contains `results.json` with timestamps, per-PID counters in bytes, per-stage medians and page receipts. Check the number of trials against the requested rounds before using a partially written run.

All top-level windows stay hidden and unfocused, with default GPU settings. Each process gets its own temporary profile, a minimal environment and a time limit. The worker confirms each page's load, temporary session, title and data URL. It waits for three consecutive enabled GPU compositor readings, then checks the compositor every 100 ms during sampling. Software-only systems will time out. Older receipts without `gpuCheckedDuringSampling` record only the initial compositor state. The driver tracks all descendants of the launched root PIDs, checks that every expected page has a distinct live renderer, and cleans up its lab processes and profiles after each trial. The Python driver is outside the sample.

For each sample the driver sums `PrivateWorkingSetSize` (resident private bytes) and `PrivateUsage` (private commitment) separately. Do not add those figures together. Hidden windows substantially reduce painting and compositor work. This measures the fixed costs of these synthetic page arrangements. It cannot predict visible-window GPU costs or the memory that any particular production client would save.

Pass the full run's folder name as `RUN_ID` to the offline verifier. It checks trial order, page hashes and IDs, renderer release and recreation, process counts and byte totals. It then writes a new `summary.json` with ranges and medians over all ten readings per condition, in MiB. It refuses incomplete runs and will not overwrite a previous summary.

```powershell
python scripts/dev/shared-runtime/lab-report.py RUN_ID
```

If an interrupted run recorded exactly the four trials of round one, `lab-benchmark.py --second-round RUN_ID` can launch the complete reverse-order round. This records its restart time separately. Keep the lab version and desktop workload unchanged.

## Optional isolated client checks

The separate `client-check.py` experiment exercises actual renderer assets. Use Windows x64, Python 3.11+ with psutil, and the same optional Electron dependency as the benchmark. Keep client data and output under the ignored runtime directory or outside the checkout. These checks do not run during unit tests, packaging or startup.

| Command after `python scripts/dev/shared-runtime/client-check.py` | Workload |
|---|---|
| No arguments | Offline. Read the exact pinned archives from already running Claude and Gemini installations. Compare one hidden host with one host per vendor. |
| `--reverse` | Same offline comparison, independent hosts first. |
| `--public` | Network access. Visit the signed-out Claude and Gemini websites in a new shared host and in separate hosts. |
| `--visual` | Offline. Save frames from separate offscreen windows in one process. No memory measurement. |
| `--visual --public` | Network access. Check only the signed-out Gemini page in an offscreen window. |

The offline fixture pins are for Claude 20.3155.1 and Gemini 1.29.3. They are separate from deployment compatibility checks. The driver finds each vendor's resources directory from the running executable path and verifies archive hashes before starting the test. It does not read either desktop's profile, load its main process code or install a vendor preload. The offline views use a private scheme, no network and a fresh in-memory partition per page. Claude loads its shell and the ion front end at the desktop path `/epitaxy`. The latter serves the local SPA entry document. Gemini loads its settings, mini chat and sign-in pages. The renderer may need a native integration, network resources or a different origin to start correctly. An HTTP 200 for the local document does not establish a working client.

Web checks have separate origin restrictions, temporary profiles, denied permissions, no client certificate selection, and no account login. The probe focuses and restores a control, and tries to open and close an identified Gemini sidebar or menu on the signed-out page. It never types or submits a prompt. Verification pages stop the interaction check. A missing interaction field means the probe could not test it. Review the per-page status, errors, script counts, controls, native API flags and any differing page states before comparing memory.

Each run writes `runtime/shared-runtime/<run>/views.json`. Nonvisual trials record five process-tree samples at 700 ms intervals. Check both orders and matched states. Offscreen windows are separate visual evidence and their frames may differ from the hidden views. Keep JSON and PNG files out of Git. Treat any partial rendering, challenge or error screen as an incomplete workload. Neither the synthetic benchmark nor the isolated fixtures can establish authenticated feature parity or predict savings from replacing running clients.

## Optional manual experiment

These separate commands open GUI windows. Use a checkout with the repository's optional Electron dependency installed. Run each phase independently.

1. For the shared run, launch the following command from the project root.

   ```powershell
   .\node_modules\.bin\electron.cmd scripts/dev/shared-runtime/lab-main.cjs
   ```

2. Keep all five pages loaded. Wait for startup to settle, then use **Lab → Sample memory** or **Ctrl+M**. Each sample shows a dialog and writes one JSON summary to the terminal. Dismiss the dialog before taking another sample. Record several readings at equal intervals.
3. Separately measure the single remaining view after **Release hidden pages**, then reopen the other pages and repeat. Close the lab before the independent run.
4. For the independent baseline run this command in five separate terminals, substituting A, B, C, D and E once each. Keep the five instances running together.

   ```powershell
   .\node_modules\.bin\electron.cmd scripts/dev/shared-runtime/lab-main.cjs --single=A
   ```

5. Use the same Electron build, window size, settling time, sampling intervals and desktop workload. Sample each instance within the same short interval. Sum each round across the five processes and their children, then compare the median round to the five-view shared run. Record whether windows are occluded or minimized, as Chromium may throttle background pages. Discard a run if a page fails to load.

Electron reports [memory statistics](https://www.electronjs.org/docs/latest/api/structures/memory-info) in KiB. Use `privateBytesKiB` to compare private commitment on Windows. A missing metric is `null`. The sum of working sets can count shared pages repeatedly. To compare private resident RAM, separately sample Windows process **Working Set – Private** for each lab process tree. Keep the two metrics separate. Native window count, compositor cost and background throttling also differ between the two arrangements.
