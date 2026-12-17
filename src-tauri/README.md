# Tauri console prototype

A measurement prototype, not a replacement yet. It shows the existing console
(`src/console/index.html` and `renderer.js`) in a Tauri 2 window, so its memory
can be compared with the Electron console.

- **Rust shell** (`src/main.rs`): tray, window, dialogs, clipboard and theme.
- **Node host** (`../src/console/tauri-host.cjs`): runs `src/console/main.cjs`
  unchanged with a stand-in `electron` module and answers the page's
  `window.bridge` calls over stdin/stdout. `bridge-shim.js` defines
  `window.bridge` in place of `preload.cjs`.

The host stays running while the window is closed, like the Electron main
process, so the background checks (unknown builds, stalled deliveries, DeepSeek
self-test, relay status) keep their behaviour.

## Run

The `Tauri console prototype` workflow builds
`desktop-agent-bridge-tauri.exe`. Put it in the bridge folder (next to
`package.json`), or set `DAB_ROOT` to that folder, and start it. Quit the
Electron console first; both read the same runtime files. Host errors go to
`runtime/console/tauri-host.log`.

To build locally: `cargo build --release` in `src-tauri/` (needs Rust; WebView2
ships with Windows 11).

## Not done in the prototype

- Login startup (the switch reports an error).
- Toast notifications (logged only).
- The tray preview window; the tray has an open and a quit item.
- The page's dark-mode flag from `theme` always reports `false`.

## Comparing memory

In Task Manager, under Details, add up:

- **Electron console:** every `electron.exe` of the console.
- **Tauri prototype:** `desktop-agent-bridge-tauri.exe`, the `node.exe` that
  runs `tauri-host.cjs`, and the `msedgewebview2.exe` processes it started
  (they disappear when the window is closed).

Compare with the window open, with it minimized, and with it closed.
