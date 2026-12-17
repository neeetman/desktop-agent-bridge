// Prototype: the desktop-agent-bridge console in a Tauri 2 shell.
//
// The Rust process draws the tray and the window and does the few things the
// operating system has to do (dialogs, clipboard, theme). Everything else is the
// existing console code in src/console/main.cjs, run by src/console/tauri-host.cjs
// in a plain Node process and reached over stdin/stdout, one JSON object per line.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, Theme, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

struct Host {
    stdin: Mutex<ChildStdin>,
    child: Mutex<Child>,
    pending: Mutex<HashMap<u64, mpsc::Sender<Value>>>,
    next: AtomicU64,
}

impl Host {
    fn write(&self, msg: &Value) -> Result<(), String> {
        let mut stdin = self.stdin.lock().unwrap();
        writeln!(stdin, "{}", msg).and_then(|_| stdin.flush()).map_err(|e| format!("控制台后台进程不可用：{e}"))
    }
}

/// The bridge checkout: DAB_ROOT, else the first folder at or above the
/// executable that holds src/console/main.cjs, else the current folder.
fn bridge_root() -> PathBuf {
    if let Some(root) = std::env::var_os("DAB_ROOT") {
        return PathBuf::from(root);
    }
    let is_root = |dir: &Path| dir.join("src/console/main.cjs").is_file();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(found) = exe.ancestors().skip(1).find(|dir| is_root(dir)) {
            return found.to_path_buf();
        }
    }
    let cwd = std::env::current_dir().unwrap_or_default();
    cwd.ancestors().find(|dir| is_root(dir)).map(Path::to_path_buf).unwrap_or(cwd)
}

/// Same order as main.cjs: DESKTOP_BRIDGE_NODE, the supervisor's node, then PATH.
fn node_path(root: &Path) -> String {
    if let Ok(node) = std::env::var("DESKTOP_BRIDGE_NODE") {
        return node;
    }
    fs::read_to_string(root.join("runtime/supervisor/config.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|config| config.get("node").and_then(Value::as_str).map(str::to_owned))
        .unwrap_or_else(|| "node".into())
}

fn start_host(app: &AppHandle) -> Result<Arc<Host>, String> {
    let root = bridge_root();
    let log_dir = root.join("runtime/console");
    let _ = fs::create_dir_all(&log_dir);
    let stderr = OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_dir.join("tauri-host.log"))
        .map(Stdio::from)
        .unwrap_or_else(|_| Stdio::null());
    let mut command = Command::new(node_path(&root));
    command
        .arg(root.join("src/console/tauri-host.cjs"))
        .current_dir(&root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(stderr);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("无法启动 Node（{}）：{e}", root.display()))?;
    let stdin = child.stdin.take().ok_or("no host stdin")?;
    let stdout = child.stdout.take().ok_or("no host stdout")?;
    let host = Arc::new(Host { stdin: Mutex::new(stdin), child: Mutex::new(child), pending: Mutex::new(HashMap::new()), next: AtomicU64::new(1) });

    let reader_host = host.clone();
    let app = app.clone();
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
            if let Some(id) = msg.get("id").and_then(Value::as_u64) {
                if let Some(reply) = reader_host.pending.lock().unwrap().remove(&id) {
                    let _ = reply.send(msg);
                }
            } else if msg.get("ask").is_some() {
                let (app, host) = (app.clone(), reader_host.clone());
                thread::spawn(move || answer(&app, &host, msg));
            } else if let Some(event) = msg.get("event").and_then(Value::as_str) {
                notice(&app, event, &msg);
            }
        }
        // The host is gone: fail every call still waiting instead of hanging the page.
        for (_, reply) in reader_host.pending.lock().unwrap().drain() {
            let _ = reply.send(json!({ "ok": false, "error": "控制台后台进程已退出" }));
        }
    });
    Ok(host)
}

/// Requests from main.cjs that need the operating system: they block a worker
/// thread, never the event loop.
fn answer(app: &AppHandle, host: &Host, msg: Value) {
    let text = |key: &str| msg.get(key).and_then(Value::as_str).unwrap_or("").to_owned();
    let value = match msg.get("ask").and_then(Value::as_str) {
        Some("confirm") => {
            let mut dialog = app
                .dialog()
                .message(text("detail"))
                .title(text("title"))
                .buttons(MessageDialogButtons::OkCancelCustom("确认".into(), "取消".into()));
            if let Some(window) = app.get_webview_window("main") {
                dialog = dialog.parent(&window);
            }
            json!(dialog.blocking_show())
        }
        Some("pickFolder") => {
            let picked = app.dialog().file().set_title(text("title")).blocking_pick_folder();
            picked.and_then(|p| p.into_path().ok()).map(|p| json!(p.to_string_lossy())).unwrap_or(Value::Null)
        }
        _ => Value::Null,
    };
    let _ = host.write(&json!({ "rid": msg["rid"], "value": value }));
}

fn notice(app: &AppHandle, event: &str, msg: &Value) {
    match event {
        "clipboard" => {
            if let Some(text) = msg.get("text").and_then(Value::as_str) {
                let _ = app.clipboard().write_text(text.to_owned());
            }
        }
        "theme" => {
            let theme = match msg.get("value").and_then(Value::as_str) {
                Some("light") => Some(Theme::Light),
                Some("dark") => Some(Theme::Dark),
                _ => None,
            };
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_theme(theme);
            }
        }
        // The prototype only logs what the Electron console shows as a toast.
        "notify" => eprintln!("notify: {} {}", msg["title"], msg["body"]),
        _ => {}
    }
}

#[tauri::command]
async fn bridge_call(host: State<'_, Arc<Host>>, name: String, args: Vec<Value>) -> Result<Value, String> {
    let id = host.next.fetch_add(1, Ordering::Relaxed);
    let (reply, wait) = mpsc::channel();
    host.pending.lock().unwrap().insert(id, reply);
    if let Err(error) = host.write(&json!({ "id": id, "call": name, "args": args })) {
        host.pending.lock().unwrap().remove(&id);
        return Err(error);
    }
    let msg = tauri::async_runtime::spawn_blocking(move || wait.recv())
        .await
        .map_err(|e| e.to_string())?
        .map_err(|_| "控制台后台进程已退出".to_string())?;
    if msg.get("ok").and_then(Value::as_bool) == Some(true) {
        Ok(msg.get("value").cloned().unwrap_or(Value::Null))
    } else {
        Err(msg.get("error").and_then(Value::as_str).unwrap_or("调用失败").to_owned())
    }
}

#[tauri::command]
fn window_action(window: WebviewWindow, action: String) -> Result<Value, String> {
    let done = |r: tauri::Result<()>| r.map(|_| Value::Null).map_err(|e| e.to_string());
    match action.as_str() {
        "state" => window.is_maximized().map(Value::from).map_err(|e| e.to_string()),
        "minimize" => done(window.minimize()),
        "toggleMaximize" => {
            if window.is_maximized().unwrap_or(false) { done(window.unmaximize()) } else { done(window.maximize()) }
        }
        // Closing destroys the webview, so its processes stop using memory.
        "close" => done(window.close()),
        _ => Err("Invalid window action".into()),
    }
}

fn open_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }
    let builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("Desktop Agent Bridge")
        .inner_size(1320.0, 860.0)
        .min_inner_size(820.0, 600.0)
        .decorations(false)
        .initialization_script(include_str!("../bridge-shim.js"))
        .on_navigation(|url| url.scheme() == "tauri" || url.host_str() == Some("tauri.localhost"));
    // Same trade as the Electron console: static panels need no GPU process.
    #[cfg(windows)]
    let builder = builder.additional_browser_args("--disable-gpu --disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection");
    match builder.build() {
        Ok(window) => {
            let handle = window.clone();
            window.on_window_event(move |event| {
                if let WindowEvent::Resized(_) = event {
                    let _ = handle.emit("bridge:maximized", handle.is_maximized().unwrap_or(false));
                }
            });
        }
        Err(error) => eprintln!("open window: {error}"),
    }
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| open_window(app)))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .invoke_handler(tauri::generate_handler![bridge_call, window_action])
        .setup(|app| {
            let host = start_host(app.handle())?;
            app.manage(host);
            let open = MenuItem::with_id(app, "open", "打开控制台", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &quit])?;
            let mut tray = TrayIconBuilder::with_id("main")
                .tooltip("Desktop Agent Bridge")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "open" => open_window(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                        open_window(tray.app_handle());
                    }
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;
            open_window(app.handle());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build the Tauri console");

    app.run(|app, event| match event {
        // Closing the last window keeps the tray; only the tray menu quits.
        RunEvent::ExitRequested { code: None, api, .. } => api.prevent_exit(),
        RunEvent::Exit => {
            if let Some(host) = app.try_state::<Arc<Host>>() {
                let _ = host.child.lock().unwrap().kill();
            }
        }
        _ => {}
    });
}
