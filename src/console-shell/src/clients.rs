//! Explicitly switch from the foreground console to one existing desktop window.
//! No window title, executable path, PID or HWND is part of the renderer API.
use windows_sys::Win32::{
    Foundation::{CloseHandle, GetLastError, SetLastError, HWND, LPARAM},
    Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED},
    Storage::Packaging::Appx::GetPackageFamilyName,
    System::{
        RemoteDesktop::ProcessIdToSessionId,
        Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION},
    },
    UI::WindowsAndMessaging::{
        EnumWindows, GetForegroundWindow, GetWindow, GetWindowLongW, GetWindowThreadProcessId,
        IsIconic, IsWindowVisible, SetForegroundWindow, ShowWindowAsync, GWL_EXSTYLE, GW_OWNER,
        SW_RESTORE, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    },
};

fn matches_client(app: &str, image: &str, family: &str) -> bool {
    // The Codex desktop can run as ChatGPT.exe. Require the process's MSIX
    // identity as well as its image, also excluding the standalone Claude CLI.
    let belongs = |name: &str| {
        family
            .split_once('_')
            .is_some_and(|(id, publisher)| id.eq_ignore_ascii_case(name) && !publisher.is_empty())
    };
    let mut parts = image.rsplit('\\');
    let exe = parts.next().unwrap_or_default().to_ascii_lowercase();
    let dir = parts.next().unwrap_or_default().to_ascii_lowercase();
    match app {
        "codex" => matches!(exe.as_str(), "chatgpt.exe" | "codex.exe") && belongs("OpenAI.Codex"),
        "claude" => exe == "claude.exe" && belongs("Claude"),
        "antigravity" => exe == "antigravity.exe" && dir == "antigravity",
        "deepseek" => exe == "deepseek harness.exe" && dir == "deepseek harness",
        "gemini" => {
            exe == "gemini.exe"
                && dir.starts_with("app-")
                && parts
                    .next()
                    .is_some_and(|s| s.eq_ignore_ascii_case("Gemini"))
                && parts
                    .next()
                    .is_some_and(|s| s.eq_ignore_ascii_case("Google"))
        }
        _ => false,
    }
}

fn session(pid: u32) -> Option<u32> {
    let mut id = 0;
    (unsafe { ProcessIdToSessionId(pid, &mut id) } != 0).then_some(id)
}

fn is_client(app: &str, pid: u32) -> bool {
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if process.is_null() {
        return false;
    }
    let mut image = vec![0u16; 32768];
    let mut length = image.len() as u32;
    let mut family = [0u16; 128];
    let mut size = family.len() as u32;
    let (read_image, read_family) = unsafe {
        let ok = QueryFullProcessImageNameW(process, 0, image.as_mut_ptr(), &mut length) != 0;
        let packaged = matches!(app, "codex" | "claude")
            && GetPackageFamilyName(process, &mut size, family.as_mut_ptr()) == 0;
        CloseHandle(process);
        (ok, packaged)
    };
    if !read_image {
        return false;
    }
    // Package family length includes its terminator, image length excludes it.
    let chars = if read_family {
        size.saturating_sub(1) as usize
    } else {
        0
    };
    matches_client(
        app,
        &String::from_utf16_lossy(&image[..length as usize]),
        &String::from_utf16_lossy(&family[..chars]),
    )
}

fn window_pid(hwnd: HWND) -> Option<u32> {
    let mut pid = 0;
    if hwnd.is_null() || unsafe { GetWindowThreadProcessId(hwnd, &mut pid) } == 0 {
        return None;
    }
    Some(pid)
}

fn candidate(hwnd: HWND, app: &str, current_session: u32) -> Option<u32> {
    unsafe {
        if IsWindowVisible(hwnd) == 0 || !GetWindow(hwnd, GW_OWNER).is_null() {
            return None;
        }
        SetLastError(0);
        let style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        if (style == 0 && GetLastError() != 0) || style & (WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE) != 0
        {
            return None;
        }
        // Windows on other virtual desktops can still have WS_VISIBLE set.
        let mut cloaked = 0u32;
        if DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED as u32,
            (&mut cloaked as *mut u32).cast(),
            std::mem::size_of::<u32>() as u32,
        ) != 0
            || cloaked != 0
        {
            return None;
        }
    }
    let pid = window_pid(hwnd)?;
    (session(pid)? == current_session && is_client(app, pid)).then_some(pid)
}

unsafe extern "system" fn collect(hwnd: HWND, data: LPARAM) -> i32 {
    // EnumWindows invokes this synchronously while the caller owns the vector.
    unsafe { (&mut *(data as *mut Vec<HWND>)).push(hwnd) };
    1
}

fn unique<T>(mut candidates: impl Iterator<Item = T>) -> Option<T> {
    let first = candidates.next()?;
    candidates.next().is_none().then_some(first)
}

pub fn focus(app: &str) -> bool {
    if !matches!(
        app,
        "codex" | "claude" | "antigravity" | "deepseek" | "gemini"
    ) {
        return false;
    }
    let origin = unsafe { GetForegroundWindow() };
    if window_pid(origin) != Some(std::process::id()) {
        return false;
    }
    let Some(current_session) = session(std::process::id()) else {
        return false;
    };
    let mut handles = Vec::<HWND>::new();
    if unsafe { EnumWindows(Some(collect), (&mut handles as *mut Vec<HWND>) as LPARAM) } == 0 {
        return false;
    }
    let matches = handles
        .into_iter()
        .filter_map(|hwnd| candidate(hwnd, app, current_session).map(|pid| (hwnd, pid)));
    let Some((window, pid)) = unique(matches) else {
        return false;
    };
    // Re-check in case a window closed, its handle was reused, or the user
    // switched away during enumeration. Respect Windows' foreground policy.
    if candidate(window, app, current_session) != Some(pid)
        || unsafe { GetForegroundWindow() } != origin
    {
        return false;
    }
    unsafe {
        if IsIconic(window) != 0 && ShowWindowAsync(window, SW_RESTORE) == 0 {
            return false;
        }
        let foreground = GetForegroundWindow();
        foreground == window || (foreground == origin && SetForegroundWindow(window) != 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_identity_distinguishes_chatgpt_and_cli() {
        let image = r"C:\Apps\app\ChatGPT.exe";
        assert!(matches_client("codex", image, "OpenAI.Codex_publisher"));
        assert!(!matches_client("codex", image, "OpenAI.ChatGPT_publisher"));
        assert!(!matches_client("codex", image, ""));
        assert!(!matches_client(
            "codex",
            r"C:\Apps\Other.exe",
            "OpenAI.Codex_publisher"
        ));
        assert!(!matches_client("claude", r"C:\cli\claude.exe", ""));
        assert!(matches_client(
            "claude",
            r"C:\app\Claude.exe",
            "Claude_publisher"
        ));
    }

    #[test]
    fn unpackaged_clients_require_known_executables_and_directories() {
        assert!(matches_client(
            "antigravity",
            r"C:\Antigravity\antigravity.exe",
            ""
        ));
        assert!(matches_client(
            "deepseek",
            r"C:\DeepSeek Harness\DeepSeek Harness.exe",
            ""
        ));
        assert!(matches_client(
            "gemini",
            r"C:\Google\Gemini\app-1.0\Gemini.exe",
            ""
        ));
        assert!(!matches_client("gemini", r"C:\Other\Gemini.exe", ""));
        assert!(!matches_client("random", r"C:\Other\random.exe", ""));
    }

    #[test]
    fn ambiguous_windows_are_never_selected() {
        assert_eq!(unique(std::iter::empty::<u32>()), None);
        assert_eq!(unique([1, 2].into_iter()), None);
        assert_eq!(unique([3].into_iter()), Some(3));
    }
}
