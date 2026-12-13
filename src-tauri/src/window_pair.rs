use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Url};
use windows_sys::Win32::Foundation::{CloseHandle, GlobalFree, HGLOBAL, HWND, LPARAM, RECT};
use windows_sys::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MONITOR_DEFAULTTONEAREST, MONITORINFO, MonitorFromWindow,
};
use windows_sys::Win32::Networking::WinHttp::{
    WINHTTP_ACCESS_TYPE_NO_PROXY, WINHTTP_AUTO_DETECT_TYPE_DHCP, WINHTTP_AUTO_DETECT_TYPE_DNS_A,
    WINHTTP_AUTOPROXY_AUTO_DETECT, WINHTTP_AUTOPROXY_CONFIG_URL, WINHTTP_AUTOPROXY_OPTIONS,
    WINHTTP_CURRENT_USER_IE_PROXY_CONFIG, WINHTTP_PROXY_INFO, WinHttpCloseHandle,
    WinHttpGetIEProxyConfigForCurrentUser, WinHttpGetProxyForUrl, WinHttpOpen,
};
use windows_sys::Win32::System::Threading::{
    OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetForegroundWindow, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId,
    IsIconic, IsWindow, IsWindowVisible, SW_MINIMIZE, SW_RESTORE, SW_SHOW, SWP_NOACTIVATE,
    SWP_NOZORDER, SetWindowPos, ShowWindow,
};

const EDA_WINDOW_EVENT: &str = "eda-window-link";
const WINDOW_POLL_INTERVAL: Duration = Duration::from_millis(20);
const STARTUP_TIMEOUT: Duration = Duration::from_secs(60);
static LINKED: AtomicBool = AtomicBool::new(false);
static LINK_REQUESTED: AtomicBool = AtomicBool::new(false);
static WORKER_RUNNING: AtomicBool = AtomicBool::new(false);

pub fn is_linked() -> bool {
    LINKED.load(Ordering::Relaxed)
}

pub fn research_proxy_state() -> Result<serde_json::Value, String> {
    use std::hash::{DefaultHasher, Hash, Hasher};

    let mut config = WINHTTP_CURRENT_USER_IE_PROXY_CONFIG::default();
    if unsafe { WinHttpGetIEProxyConfigForCurrentUser(&mut config) } == 0 {
        return Err("无法读取 Windows 系统代理设置。".into());
    }
    let proxy = unsafe { wide_pointer_to_string(config.lpszProxy) };
    let pac = unsafe { wide_pointer_to_string(config.lpszAutoConfigUrl) };
    let bypass = unsafe { wide_pointer_to_string(config.lpszProxyBypass) };
    let auto_detect = config.fAutoDetect != 0;
    unsafe {
        free_global(config.lpszProxy);
        free_global(config.lpszAutoConfigUrl);
        free_global(config.lpszProxyBypass);
    }
    let enabled = proxy.is_some() || pac.is_some() || auto_detect;
    let mut hash = DefaultHasher::new();
    (proxy, pac, bypass, auto_detect).hash(&mut hash);
    Ok(serde_json::json!({"revision": format!("{:x}", hash.finish()), "enabled": enabled}))
}

pub fn resolve_system_proxy_for_url(value: &str) -> Result<Option<String>, String> {
    let url = Url::parse(value).map_err(|_| "请输入有效的模型服务 URL。".to_string())?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err("系统代理查询只支持 HTTP 或 HTTPS 地址。".to_string());
    }

    let mut config = WINHTTP_CURRENT_USER_IE_PROXY_CONFIG::default();
    if unsafe { WinHttpGetIEProxyConfigForCurrentUser(&mut config) } == 0 {
        return Err("无法读取 Windows 当前用户的系统代理设置。".to_string());
    }

    let static_proxy = unsafe { wide_pointer_to_string(config.lpszProxy) };
    let auto_config_url = unsafe { wide_pointer_to_string(config.lpszAutoConfigUrl) };
    let auto_detect = config.fAutoDetect != 0;
    let has_automatic_proxy = auto_config_url.is_some() || auto_detect;
    let resolved = if !has_automatic_proxy {
        static_proxy
            .as_deref()
            .and_then(|proxy| proxy_for_scheme(proxy, url.scheme()))
    } else {
        match resolve_automatic_proxy(&url, &auto_config_url, auto_detect) {
            Some(resolved) => resolved,
            None => static_proxy
                .as_deref()
                .and_then(|proxy| proxy_for_scheme(proxy, url.scheme())),
        }
    };

    unsafe {
        free_global(config.lpszAutoConfigUrl);
        free_global(config.lpszProxy);
        free_global(config.lpszProxyBypass);
    }
    Ok(resolved)
}

fn resolve_automatic_proxy(
    url: &Url,
    auto_config_url: &Option<String>,
    auto_detect: bool,
) -> Option<Option<String>> {
    let agent_name = widestring("Boardx");
    let session = unsafe {
        WinHttpOpen(
            agent_name.as_ptr(),
            WINHTTP_ACCESS_TYPE_NO_PROXY,
            std::ptr::null(),
            std::ptr::null(),
            0,
        )
    };
    if session.is_null() {
        return None;
    }

    let config_url = auto_config_url.as_ref().map(|value| widestring(value));
    let mut options = WINHTTP_AUTOPROXY_OPTIONS::default();
    if config_url.is_some() {
        options.dwFlags |= WINHTTP_AUTOPROXY_CONFIG_URL;
        options.lpszAutoConfigUrl = config_url.as_ref().unwrap().as_ptr();
    }
    if auto_detect {
        options.dwFlags |= WINHTTP_AUTOPROXY_AUTO_DETECT;
        options.dwAutoDetectFlags = WINHTTP_AUTO_DETECT_TYPE_DHCP | WINHTTP_AUTO_DETECT_TYPE_DNS_A;
    }

    let url_wide = widestring(url.as_str());
    let mut proxy_info = WINHTTP_PROXY_INFO::default();
    let succeeded =
        unsafe { WinHttpGetProxyForUrl(session, url_wide.as_ptr(), &mut options, &mut proxy_info) }
            != 0;
    unsafe { WinHttpCloseHandle(session) };
    if !succeeded {
        unsafe {
            free_global(proxy_info.lpszProxy);
            free_global(proxy_info.lpszProxyBypass);
        }
        return None;
    }

    let proxy = if proxy_info.dwAccessType == WINHTTP_ACCESS_TYPE_NO_PROXY {
        Some(None)
    } else {
        unsafe { wide_pointer_to_string(proxy_info.lpszProxy) }
            .and_then(|value| proxy_for_scheme(&value, url.scheme()))
            .map(Some)
    };
    unsafe {
        free_global(proxy_info.lpszProxy);
        free_global(proxy_info.lpszProxyBypass);
    }
    proxy
}

fn proxy_for_scheme(proxy_list: &str, target_scheme: &str) -> Option<String> {
    let entries: Vec<_> = proxy_list
        .split(';')
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
        .collect();
    let selected = entries
        .iter()
        .find_map(|entry| {
            let (scheme, value) = entry.split_once('=')?;
            (scheme.trim().eq_ignore_ascii_case(target_scheme)).then_some(value.trim())
        })
        .or_else(|| {
            entries
                .iter()
                .find_map(|entry| entry.split_once('=').map(|(_, value)| value.trim()))
        })
        .or_else(|| entries.first().copied())?;
    if selected.eq_ignore_ascii_case("direct") {
        return None;
    }
    let selected = selected
        .strip_prefix("PROXY ")
        .or_else(|| selected.strip_prefix("proxy "))
        .unwrap_or(selected)
        .trim();
    if selected.is_empty() {
        return None;
    }
    if selected.contains("://") {
        return Some(selected.to_string());
    }
    Some(format!("http://{selected}"))
}

fn widestring(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

unsafe fn wide_pointer_to_string(pointer: windows_sys::core::PWSTR) -> Option<String> {
    if pointer.is_null() {
        return None;
    }
    let mut length = 0;
    while length < 32768 && unsafe { *pointer.add(length) } != 0 {
        length += 1;
    }
    Some(String::from_utf16_lossy(unsafe {
        std::slice::from_raw_parts(pointer, length)
    }))
}

unsafe fn free_global(pointer: windows_sys::core::PWSTR) {
    if !pointer.is_null() {
        unsafe { GlobalFree(pointer as HGLOBAL) };
    }
}

#[derive(Clone)]
struct NativeWindow {
    handle: isize,
    title: String,
    executable: String,
    visible: bool,
}

struct PairState {
    boardx: isize,
    eda: isize,
    previous_boardx_minimized: bool,
    previous_eda_minimized: bool,
    previous_boardx_rect: RECT,
}

pub fn start(app: AppHandle) {
    set_linked(app, true);
}

pub fn set_linked(app: AppHandle, enabled: bool) {
    LINK_REQUESTED.store(enabled, Ordering::Relaxed);
    if !enabled {
        LINKED.store(false, Ordering::Relaxed);
        emit_status(&app, false, String::new(), None);
        return;
    }

    if LINKED.load(Ordering::Relaxed)
        || WORKER_RUNNING
            .compare_exchange(false, true, Ordering::Relaxed, Ordering::Relaxed)
            .is_err()
    {
        return;
    }

    thread::spawn(move || {
        let eda = match ensure_eda_window(&app) {
            Some(window) => window,
            None => {
                WORKER_RUNNING.store(false, Ordering::Relaxed);
                return;
            }
        };
        let boardx = match find_boardx_window() {
            Some(window) => window,
            None => {
                emit_status(&app, false, "无法识别 Boardx 主窗口。".to_string(), None);
                WORKER_RUNNING.store(false, Ordering::Relaxed);
                return;
            }
        };

        if !LINK_REQUESTED.load(Ordering::Relaxed) {
            WORKER_RUNNING.store(false, Ordering::Relaxed);
            return;
        }

        if !is_visible(eda.handle) {
            unsafe { ShowWindow(to_hwnd(eda.handle), SW_SHOW) };
        }
        place_pair(boardx.handle, eda.handle);
        if LINK_REQUESTED.load(Ordering::Relaxed) {
            LINKED.store(true, Ordering::Relaxed);
            emit_status(&app, true, String::new(), Some(eda.title.clone()));
        }
        watch_pair(app, boardx, eda);
        WORKER_RUNNING.store(false, Ordering::Relaxed);
    });
}

fn ensure_eda_window(app: &AppHandle) -> Option<NativeWindow> {
    if let Some(window) = find_eda_window() {
        return Some(window);
    }

    let executable = match find_eda_executable() {
        Some(path) => path,
        None => {
            emit_status(app, false, "找不到嘉立创EDA可执行文件。".to_string(), None);
            return None;
        }
    };
    if let Err(error) = Command::new(&executable).spawn() {
        emit_status(app, false, format!("无法启动嘉立创EDA：{error}"), None);
        return None;
    }

    let deadline = Instant::now() + STARTUP_TIMEOUT;
    while Instant::now() < deadline {
        if !LINK_REQUESTED.load(Ordering::Relaxed) {
            return None;
        }
        if let Some(window) = find_eda_window() {
            return Some(window);
        }
        thread::sleep(Duration::from_millis(400));
    }

    emit_status(
        app,
        false,
        "嘉立创EDA已启动，但未找到可联动的工程窗口。".to_string(),
        None,
    );
    None
}

fn find_eda_executable() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(program_files) = std::env::var_os("ProgramFiles") {
        candidates.push(PathBuf::from(program_files).join("lceda-pro/lceda-pro.exe"));
    }
    if let Some(program_files_x86) = std::env::var_os("ProgramFiles(x86)") {
        candidates.push(PathBuf::from(program_files_x86).join("lceda-pro/lceda-pro.exe"));
    }
    if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
        candidates.push(PathBuf::from(local_app_data).join("Programs/lceda-pro/lceda-pro.exe"));
    }
    candidates.into_iter().find(|path| path.is_file())
}

fn find_eda_window() -> Option<NativeWindow> {
    let foreground = unsafe { GetForegroundWindow() } as isize;
    let windows = enumerate_windows();
    windows
        .iter()
        .find(|window| window.handle == foreground && is_eda_window(window))
        .or_else(|| {
            windows
                .iter()
                .find(|window| is_eda_window(window) && window.visible)
        })
        .or_else(|| windows.iter().find(|window| is_eda_window(window)))
        .cloned()
}

fn find_boardx_window() -> Option<NativeWindow> {
    enumerate_windows().into_iter().find(|window| {
        window.title.eq_ignore_ascii_case("Boardx")
            || window.title.to_lowercase().contains("boardx")
    })
}

fn is_eda_window(window: &NativeWindow) -> bool {
    let executable = window.executable.to_lowercase();
    let title = window.title.to_lowercase();
    (executable.is_empty() || executable.ends_with("lceda-pro.exe"))
        && (title.contains("嘉立创eda") || title.contains("easyeda pro"))
}

fn enumerate_windows() -> Vec<NativeWindow> {
    let mut windows = Vec::new();
    unsafe {
        EnumWindows(
            Some(collect_window),
            &mut windows as *mut Vec<NativeWindow> as LPARAM,
        );
    }
    windows
}

unsafe extern "system" fn collect_window(hwnd: HWND, parameter: LPARAM) -> i32 {
    let windows = unsafe { &mut *(parameter as *mut Vec<NativeWindow>) };
    let title = window_title(hwnd);
    if title.trim().is_empty() {
        return 1;
    }
    let executable = process_path(hwnd).unwrap_or_default();
    windows.push(NativeWindow {
        handle: hwnd as isize,
        title,
        executable,
        visible: unsafe { IsWindowVisible(hwnd) != 0 },
    });
    1
}

fn window_title(hwnd: HWND) -> String {
    let mut buffer = [0u16; 1024];
    let length = unsafe { GetWindowTextW(hwnd, buffer.as_mut_ptr(), buffer.len() as i32) };
    String::from_utf16_lossy(&buffer[..length.max(0) as usize])
}

fn process_path(hwnd: HWND) -> Option<String> {
    let mut process_id = 0;
    unsafe { GetWindowThreadProcessId(hwnd, &mut process_id) };
    if process_id == 0 {
        return None;
    }
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, process_id) };
    if process.is_null() {
        return None;
    }
    let mut buffer = [0u16; 2048];
    let mut length = buffer.len() as u32;
    let succeeded =
        unsafe { QueryFullProcessImageNameW(process, 0, buffer.as_mut_ptr(), &mut length) };
    unsafe { CloseHandle(process) };
    (succeeded != 0).then(|| String::from_utf16_lossy(&buffer[..length as usize]))
}

fn place_pair(boardx: isize, eda: isize) {
    unsafe {
        ShowWindow(to_hwnd(boardx), SW_RESTORE);
        ShowWindow(to_hwnd(eda), SW_RESTORE);
    }
    let boardx_hwnd = to_hwnd(boardx);
    let monitor = unsafe { MonitorFromWindow(boardx_hwnd, MONITOR_DEFAULTTONEAREST) };
    if monitor.is_null() {
        return;
    }
    let mut info = MONITORINFO::default();
    info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
    if unsafe { GetMonitorInfoW(monitor, &mut info) } == 0 {
        return;
    }

    let area = info.rcWork;
    let full_width = area.right.saturating_sub(area.left);
    let full_height = area.bottom.saturating_sub(area.top);
    if full_width <= 0 || full_height <= 0 {
        return;
    }
    let eda_width = full_width.saturating_mul(2) / 3;
    let boardx_width = full_width - eda_width;
    set_window_rect(eda, area.left, area.top, eda_width, full_height);
    set_window_rect(
        boardx,
        area.left + eda_width,
        area.top,
        boardx_width,
        full_height,
    );
}

fn watch_pair(app: AppHandle, boardx: NativeWindow, eda: NativeWindow) {
    let mut state = PairState {
        boardx: boardx.handle,
        eda: eda.handle,
        previous_boardx_minimized: is_minimized(boardx.handle),
        previous_eda_minimized: is_minimized(eda.handle),
        previous_boardx_rect: window_rect(boardx.handle).unwrap_or_default(),
    };
    let mut was_link_requested = true;
    loop {
        if !is_window(state.boardx) || !is_window(state.eda) {
            LINKED.store(false, Ordering::Relaxed);
            if LINK_REQUESTED.load(Ordering::Relaxed) {
                emit_status(
                    &app,
                    false,
                    "嘉立创EDA或 Boardx 窗口已关闭，窗口联动已停止。".to_string(),
                    None,
                );
            }
            break;
        }

        let link_requested = LINK_REQUESTED.load(Ordering::Relaxed);
        if !link_requested {
            was_link_requested = false;
            thread::sleep(WINDOW_POLL_INTERVAL);
            continue;
        }
        if !was_link_requested || !LINKED.load(Ordering::Relaxed) {
            place_pair(state.boardx, state.eda);
            state.previous_boardx_minimized = is_minimized(state.boardx);
            state.previous_eda_minimized = is_minimized(state.eda);
            state.previous_boardx_rect = window_rect(state.boardx).unwrap_or_default();
            LINKED.store(true, Ordering::Relaxed);
            emit_status(&app, true, String::new(), Some(eda.title.clone()));
            was_link_requested = true;
        }

        let boardx_minimized = is_minimized(state.boardx);
        let eda_minimized = is_minimized(state.eda);
        sync_minimize_state(&state, boardx_minimized, eda_minimized);

        if !boardx_minimized {
            if let Some(rect) = window_rect(state.boardx) {
                if !same_rect(rect, state.previous_boardx_rect) {
                    let width = rect.right.saturating_sub(rect.left);
                    let height = rect.bottom.saturating_sub(rect.top);
                    if width > 0 && height > 0 {
                        set_window_rect(
                            state.eda,
                            rect.left.saturating_sub(width.saturating_mul(2)),
                            rect.top,
                            width.saturating_mul(2),
                            height,
                        );
                    }
                    state.previous_boardx_rect = rect;
                }
            }
        }

        state.previous_boardx_minimized = is_minimized(state.boardx);
        state.previous_eda_minimized = is_minimized(state.eda);
        thread::sleep(WINDOW_POLL_INTERVAL);
    }
}

fn sync_minimize_state(state: &PairState, boardx_minimized: bool, eda_minimized: bool) {
    if boardx_minimized && !state.previous_boardx_minimized && !eda_minimized {
        unsafe { ShowWindow(to_hwnd(state.eda), SW_MINIMIZE) };
    } else if eda_minimized && !state.previous_eda_minimized && !boardx_minimized {
        unsafe { ShowWindow(to_hwnd(state.boardx), SW_MINIMIZE) };
    } else if !boardx_minimized && state.previous_boardx_minimized && eda_minimized {
        unsafe { ShowWindow(to_hwnd(state.eda), SW_RESTORE) };
    } else if !eda_minimized && state.previous_eda_minimized && boardx_minimized {
        unsafe { ShowWindow(to_hwnd(state.boardx), SW_RESTORE) };
    }
}

fn window_rect(handle: isize) -> Option<RECT> {
    let mut rect = RECT::default();
    (unsafe { GetWindowRect(to_hwnd(handle), &mut rect) } != 0).then_some(rect)
}

fn set_window_rect(handle: isize, x: i32, y: i32, width: i32, height: i32) {
    unsafe {
        SetWindowPos(
            to_hwnd(handle),
            std::ptr::null_mut(),
            x,
            y,
            width,
            height,
            SWP_NOZORDER | SWP_NOACTIVATE,
        );
    }
}

fn same_rect(left: RECT, right: RECT) -> bool {
    left.left == right.left
        && left.top == right.top
        && left.right == right.right
        && left.bottom == right.bottom
}

fn is_minimized(handle: isize) -> bool {
    unsafe { IsIconic(to_hwnd(handle)) != 0 }
}

fn is_window(handle: isize) -> bool {
    unsafe { IsWindow(to_hwnd(handle)) != 0 }
}

fn is_visible(handle: isize) -> bool {
    unsafe { IsWindowVisible(to_hwnd(handle)) != 0 }
}

fn to_hwnd(handle: isize) -> HWND {
    handle as HWND
}

fn emit_status(app: &AppHandle, connected: bool, error: String, title: Option<String>) {
    let _ = app.emit(
        EDA_WINDOW_EVENT,
        serde_json::json!({ "connected": connected, "error": error, "title": title }),
    );
}
