// Tauri host for the console. It owns what only a shell can do: the window, the tray,
// dialogs, notifications, the clipboard and the login item. All bridge data comes from the
// Node sidecar (src/console/host.cjs) over stdin/stdout, so this process opens no port and
// never reads a token.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(windows)]
mod clients;

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::window::{Color, Effect, EffectsBuilder};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, RunEvent, State, Theme, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_notification::NotificationExt;
use tokio::sync::oneshot;

const MAIN: &str = "main";
const TRAY: &str = "tray";
const LOGIN_ITEM: &str = "DesktopAgentBridgeConsole";
/// The longest console operation is a capability certification (about 17 minutes).
const CALL_TIMEOUT: Duration = Duration::from_secs(20 * 60);

type Reply = oneshot::Sender<Result<Value, String>>;

#[derive(Default)]
struct Sidecar {
    child: Mutex<Option<Child>>,
    stdin: Mutex<Option<ChildStdin>>,
    pending: Mutex<HashMap<u64, Reply>>,
    next: AtomicU64,
}

#[derive(Default)]
struct Shell {
    theme: Mutex<String>,
    quitting: AtomicBool,
    tray_request: AtomicU64,
}

/// Where the sidecar script and Node live: environment first, then console-shell.json
/// beside the executable (written by the pack script), then the source tree this
/// executable was built from.
fn sidecar_command() -> Result<(String, PathBuf), String> {
    let beside = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|dir| dir.join("console-shell.json")))
        .and_then(|file| std::fs::read_to_string(file).ok())
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .unwrap_or(Value::Null);
    let setting = |name: &str, key: &str| {
        std::env::var(name)
            .ok()
            .filter(|value| !value.is_empty())
            .or_else(|| beside.get(key).and_then(Value::as_str).map(str::to_owned))
    };
    let host = setting("DESKTOP_BRIDGE_CONSOLE_HOST", "host")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../console/host.cjs"));
    if !host.is_file() {
        return Err(format!("找不到控制台后台脚本：{}", host.display()));
    }
    Ok((setting("DESKTOP_BRIDGE_NODE", "node").unwrap_or_else(|| "node".into()), host))
}

fn write_line(sidecar: &Sidecar, message: &Value) -> Result<(), String> {
    let mut guard = sidecar.stdin.lock().unwrap();
    let stdin = guard.as_mut().ok_or("控制台后台进程没有运行")?;
    stdin
        .write_all(format!("{message}\n").as_bytes())
        .and_then(|_| stdin.flush())
        .map_err(|error| format!("无法联系控制台后台进程：{error}"))
}

fn ensure_sidecar(app: &AppHandle) -> Result<(), String> {
    let sidecar = app.state::<Sidecar>();
    let mut child_guard = sidecar.child.lock().unwrap();
    if let Some(child) = child_guard.as_mut() {
        if matches!(child.try_wait(), Ok(None)) {
            return Ok(());
        }
    }
    let (node, host) = sidecar_command()?;
    let mut command = Command::new(&node);
    command
        .arg(&host)
        .env("DESKTOP_BRIDGE_NODE", &node)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("无法启动控制台后台进程（{node}）：{error}"))?;
    let stdout = child.stdout.take().ok_or("sidecar stdout unavailable")?;
    *sidecar.stdin.lock().unwrap() = child.stdin.take();
    *child_guard = Some(child);
    let handle = app.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Ok(message) = serde_json::from_str::<Value>(&line) {
                from_sidecar(&handle, message);
            }
        }
        // The sidecar is gone: nothing still waiting will ever be answered.
        let sidecar = handle.state::<Sidecar>();
        *sidecar.stdin.lock().unwrap() = None;
        for (_, reply) in sidecar.pending.lock().unwrap().drain() {
            let _ = reply.send(Err("控制台后台进程已退出".into()));
        }
    });
    Ok(())
}

fn from_sidecar(app: &AppHandle, message: Value) {
    if let Some(id) = message.get("id").and_then(Value::as_u64) {
        if let Some(reply) = app.state::<Sidecar>().pending.lock().unwrap().remove(&id) {
            let _ = reply.send(match message.get("error").and_then(Value::as_str) {
                Some(error) => Err(error.to_owned()),
                None => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
            });
        }
        return;
    }
    let text = |key: &str| message.get(key).and_then(Value::as_str).unwrap_or("").to_owned();
    match message.get("op").and_then(Value::as_str) {
        Some("notify") => {
            let _ = app.notification().builder().title(text("title")).body(text("body")).show();
        }
        Some(op @ ("confirm" | "pickFolder")) => {
            let Some(ask) = message.get("ask").and_then(Value::as_u64) else { return };
            let (app, op, title, detail) = (app.clone(), op.to_owned(), text("title"), text("detail"));
            let (ok, cancel) = (text("ok"), text("cancel"));
            // Dialogs block: keep them off the reader thread so other replies still arrive.
            std::thread::spawn(move || {
                let parent = app.get_webview_window(MAIN);
                let value = if op == "confirm" {
                    let mut dialog = app
                        .dialog()
                        .message(detail)
                        .title(title)
                        .kind(MessageDialogKind::Info)
                        .buttons(MessageDialogButtons::OkCancelCustom(ok, cancel));
                    if let Some(window) = &parent {
                        dialog = dialog.parent(window);
                    }
                    json!(dialog.blocking_show())
                } else {
                    let mut dialog = app.dialog().file().set_title(title);
                    if let Some(window) = &parent {
                        dialog = dialog.set_parent(window);
                    }
                    dialog
                        .blocking_pick_folder()
                        .and_then(|folder| folder.into_path().ok())
                        .map(|path| json!(path.to_string_lossy()))
                        .unwrap_or(Value::Null)
                };
                let _ = write_line(&app.state::<Sidecar>(), &json!({ "answer": ask, "value": value }));
            });
        }
        _ => {}
    }
}

async fn sidecar_call(app: &AppHandle, method: &str, args: Vec<Value>) -> Result<Value, String> {
    ensure_sidecar(app)?;
    let sidecar = app.state::<Sidecar>();
    let id = sidecar.next.fetch_add(1, Ordering::Relaxed) + 1;
    let (reply, answer) = oneshot::channel();
    sidecar.pending.lock().unwrap().insert(id, reply);
    if let Err(error) = write_line(&sidecar, &json!({ "id": id, "method": method, "args": args })) {
        sidecar.pending.lock().unwrap().remove(&id);
        return Err(error);
    }
    match tokio::time::timeout(CALL_TIMEOUT, answer).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err("控制台后台进程已退出".into()),
        Err(_) => {
            sidecar.pending.lock().unwrap().remove(&id);
            Err("控制台后台进程没有在时限内答复".into())
        }
    }
}

fn only(window: &WebviewWindow, label: &str) -> Result<(), String> {
    if window.label() == label { Ok(()) } else { Err("Invalid console sender".into()) }
}

/// Data methods the main page may call. The sidecar checks the name again.
const METHODS: &[&str] = &[
    "queue", "delete-message", "maintenance", "desktops", "relay", "relay-exposure", "relay-rename",
    "message-detail", "update", "certify", "setup", "canary-watch", "review-message",
    "threads", "previews", "icons", "answers", "language", "resources", "usage", "sessions",
];

#[tauri::command]
async fn bridge_call(app: AppHandle, window: WebviewWindow, method: String, args: Vec<Value>) -> Result<Value, String> {
    only(&window, MAIN)?;
    if !METHODS.contains(&method.as_str()) {
        return Err("Unknown console method".into());
    }
    sidecar_call(&app, &method, args).await
}

#[tauri::command]
fn window_action(window: WebviewWindow, action: String) -> Result<Value, String> {
    only(&window, MAIN)?;
    let done = |result: tauri::Result<()>| result.map(|_| Value::Null).map_err(|error| error.to_string());
    match action.as_str() {
        "state" => window.is_maximized().map(Value::Bool).map_err(|error| error.to_string()),
        "minimize" => done(window.minimize()),
        "toggleMaximize" => done(if window.is_maximized().unwrap_or(false) { window.unmaximize() } else { window.maximize() }),
        "drag" => done(window.start_dragging()),
        "close" => done(window.close()),
        #[cfg(windows)]
        name if name.starts_with("client:") => Ok(Value::Bool(clients::focus(&name[7..]))),
        _ => Err("Invalid window action".into()),
    }
}

fn dark(window: &WebviewWindow) -> bool {
    matches!(window.theme(), Ok(Theme::Dark))
}

#[tauri::command]
fn theme(app: AppHandle, window: WebviewWindow, shell: State<Shell>, value: Option<String>) -> Result<Value, String> {
    only(&window, MAIN)?;
    if let Some(value) = value {
        let chosen = match value.as_str() {
            "system" => None,
            "light" => Some(Theme::Light),
            "dark" => Some(Theme::Dark),
            _ => return Err("Invalid theme".into()),
        };
        app.set_theme(chosen);
        *shell.theme.lock().unwrap() = value;
        apply_material(&window);
    }
    let source = shell.theme.lock().unwrap().clone();
    Ok(json!({ "source": if source.is_empty() { "system" } else { &source }, "dark": dark(&window) }))
}

#[cfg(windows)]
fn registry_number(root: winreg::HKEY, path: &str, name: &str) -> Option<u32> {
    winreg::RegKey::predef(root).open_subkey(path).ok()?.get_value::<u32, _>(name).ok()
}

/// Backdrop materials are opt-in (DESKTOP_BRIDGE_CONSOLE_MATERIAL=mica). On Windows 11
/// build 26300 the transparent window painted no backdrop at all, with or without a native
/// frame, which left a dark page on a white window. Opaque is the dependable default.
fn material_mode() -> String {
    std::env::var("DESKTOP_BRIDGE_CONSOLE_MATERIAL").unwrap_or_default()
}

/// Materials also need Windows 11 (build 22000 or later).
fn has_materials() -> bool {
    if material_mode() != "mica" {
        return false;
    }
    #[cfg(windows)]
    {
        return winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE)
            .open_subkey("SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion")
            .and_then(|key| key.get_value::<String, _>("CurrentBuildNumber"))
            .ok()
            .and_then(|build| build.parse::<u32>().ok())
            .is_some_and(|build| build >= 22000);
    }
    #[allow(unreachable_code)]
    false
}

/// The backdrop has to be told which theme it is under: plain Mica stays light beneath a
/// page that has gone dark. Called when a window is made and whenever its theme changes.
fn apply_material(window: &WebviewWindow) {
    if !has_materials() {
        return;
    }
    let dark = dark(window);
    let effects = if window.label() == TRAY {
        let tint = if dark { Color(24, 28, 32, 150) } else { Color(250, 251, 250, 150) };
        EffectsBuilder::new().effect(Effect::Acrylic).color(tint)
    } else {
        EffectsBuilder::new().effect(if dark { Effect::MicaDark } else { Effect::MicaLight })
    };
    let _ = window.set_effects(effects.build());
}

fn look(window: &WebviewWindow) -> Value {
    #[cfg(windows)]
    let accent = registry_number(winreg::enums::HKEY_CURRENT_USER, "Software\\Microsoft\\Windows\\DWM", "AccentColor")
        .map(|abgr| format!("#{:02x}{:02x}{:02x}", abgr & 0xff, (abgr >> 8) & 0xff, (abgr >> 16) & 0xff))
        .unwrap_or_default();
    #[cfg(not(windows))]
    let accent = String::new();
    json!({ "accent": accent, "material": if has_materials() { "mica" } else { "" }, "dark": dark(window) })
}

#[tauri::command]
fn system_look(window: WebviewWindow) -> Result<Value, String> {
    only(&window, MAIN)?;
    Ok(look(&window))
}

#[tauri::command]
fn copy_text(app: AppHandle, window: WebviewWindow, value: String) -> Result<(), String> {
    only(&window, MAIN)?;
    if value.len() > 4096 {
        return Ok(());
    }
    app.clipboard().write_text(value).map_err(|error| error.to_string())
}

#[tauri::command]
fn login_startup(window: WebviewWindow, enabled: Option<bool>) -> Result<bool, String> {
    only(&window, MAIN)?;
    #[cfg(windows)]
    {
        let exe = std::env::current_exe().map_err(|error| error.to_string())?;
        let command = format!("\"{}\"", exe.display());
        let (run, _) = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER)
            .create_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Run")
            .map_err(|error| error.to_string())?;
        match enabled {
            Some(true) => run.set_value(LOGIN_ITEM, &command).map_err(|error| error.to_string())?,
            Some(false) => {
                let _ = run.delete_value(LOGIN_ITEM);
            }
            None => {}
        }
        return Ok(run.get_value::<String, _>(LOGIN_ITEM).is_ok_and(|value| value.eq_ignore_ascii_case(&command)));
    }
    #[allow(unreachable_code)]
    {
        let _ = enabled;
        Err("Windows login startup requires Windows".into())
    }
}

#[tauri::command]
fn tray_action(app: AppHandle, window: WebviewWindow, action: String) -> Result<(), String> {
    only(&window, TRAY)?;
    match action.as_str() {
        "open" => show_main(&app),
        "quit" => quit(&app),
        _ => {}
    }
    let _ = window.close();
    Ok(())
}

fn quit(app: &AppHandle) {
    app.state::<Shell>().quitting.store(true, Ordering::Relaxed);
    let sidecar = app.state::<Sidecar>();
    *sidecar.stdin.lock().unwrap() = None; // closing stdin asks the sidecar to leave
    if let Some(mut child) = sidecar.child.lock().unwrap().take() {
        let _ = child.kill();
    }
    app.exit(0);
}

/// The main window is created on demand and destroyed when closed, so a console that is
/// only sitting in the tray holds no web view.
fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }
    let materials = has_materials();
    let builder = WebviewWindowBuilder::new(app, MAIN, WebviewUrl::App("index.html".into()))
        .title("Desktop Agent Bridge")
        .inner_size(1320.0, 860.0)
        .min_inner_size(820.0, 600.0)
        .decorations(false)
        .shadow(true)
        .transparent(materials)
        .center();
    let Ok(window) = builder.build() else { return };
    apply_material(&window);
    let handle = window.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::Resized(_) => {
            let _ = handle.emit_to(MAIN, "bridge:maximized", handle.is_maximized().unwrap_or(false));
        }
        WindowEvent::ThemeChanged(_) | WindowEvent::Focused(true) => {
            apply_material(&handle);
            let _ = handle.emit_to(MAIN, "bridge:system", look(&handle));
        }
        _ => {}
    });
}

fn show_tray_panel(app: &AppHandle, cursor: PhysicalPosition<f64>) {
    if let Some(open) = app.get_webview_window(TRAY) {
        let _ = open.close();
    }
    let materials = has_materials();
    let page = if materials { "tray.html?material=acrylic" } else { "tray.html" };
    let builder = WebviewWindowBuilder::new(app, TRAY, WebviewUrl::App(page.into()))
        .title("Desktop Agent Bridge")
        .inner_size(344.0, 312.0)
        .decorations(false)
        .resizable(false)
        .skip_taskbar(true)
        .always_on_top(true)
        .shadow(true)
        .transparent(materials)
        .visible(false);
    let Ok(panel) = builder.build() else { return };
    apply_material(&panel);
    // Sit above and to the left of the pointer, inside the work area of its monitor.
    if let Ok(size) = panel.outer_size() {
        let (width, height) = (size.width as f64, size.height as f64);
        let (mut x, mut y) = (cursor.x - width, cursor.y - height);
        if let Ok(Some(monitor)) = app.monitor_from_point(cursor.x, cursor.y) {
            let area = monitor.work_area();
            let (left, top) = (area.position.x as f64, area.position.y as f64);
            x = x.clamp(left, (left + area.size.width as f64 - width).max(left));
            y = y.clamp(top, (top + area.size.height as f64 - height).max(top));
        }
        let _ = panel.set_position(PhysicalPosition::new(x, y));
    }
    let _ = panel.show();
    let _ = panel.set_focus();
    // Right after a tray click Windows hands focus back to the taskbar, and the web view
    // takes focus from its own window: both look like a click elsewhere. Focus lost in the
    // first moments is taken back; later the panel closes only if focus stays away.
    let shown = Instant::now();
    let closing = panel.clone();
    panel.on_window_event(move |event| {
        if !matches!(event, WindowEvent::Focused(false)) {
            return;
        }
        let panel = closing.clone();
        let early = shown.elapsed() < Duration::from_millis(800);
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(if early { 60 } else { 150 })).await;
            if panel.is_focused().unwrap_or(false) {
                return;
            }
            if early {
                let _ = panel.set_focus();
            } else {
                let _ = panel.close();
            }
        });
    });
    let request = app.state::<Shell>().tray_request.fetch_add(1, Ordering::Relaxed) + 1;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // The page needs a moment to attach its listener before the first status arrives.
        tokio::time::sleep(Duration::from_millis(250)).await;
        let _ = app.emit_to(TRAY, "tray:status", json!({ "label": "正在读取路由状态…" }));
        let status = sidecar_call(&app, "tray-status", vec![])
            .await
            .unwrap_or_else(|_| json!({ "label": "路由暂时不可用" }));
        if app.state::<Shell>().tray_request.load(Ordering::Relaxed) == request {
            let _ = app.emit_to(TRAY, "tray:status", status);
        }
    });
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_main(app)))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(Sidecar::default())
        .manage(Shell::default())
        .invoke_handler(tauri::generate_handler![
            bridge_call, window_action, theme, system_look, copy_text, login_startup, tray_action
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            let mut tray = TrayIconBuilder::with_id("bridge")
                .tooltip("Desktop Agent Bridge")
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| match event {
                    TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } => {
                        show_main(tray.app_handle())
                    }
                    TrayIconEvent::Click { button: MouseButton::Right, button_state: MouseButtonState::Up, position, .. } => {
                        show_tray_panel(tray.app_handle(), position)
                    }
                    _ => {}
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;
            // The sidecar also runs the background watch, so it starts with the host.
            if let Err(error) = ensure_sidecar(&handle) {
                eprintln!("{error}");
            }
            if !std::env::args().any(|arg| arg == "--hidden") {
                show_main(&handle);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("console host failed to start");
    app.run(|app, event| {
        if let RunEvent::ExitRequested { api, code, .. } = event {
            // Closing the last window leaves the tray and the sidecar running.
            if code.is_none() && !app.state::<Shell>().quitting.load(Ordering::Relaxed) {
                api.prevent_exit();
            }
        }
    });
}
