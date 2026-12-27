// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, Url};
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
    EnumWindows, GW_OWNER, GetWindow, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId,
    IsIconic, IsWindowVisible, SW_MINIMIZE, SW_RESTORE, SWP_NOACTIVATE, SWP_NOZORDER,
    SetForegroundWindow, SetWindowPos, ShowWindow,
};

const EDA_WINDOW_EVENT: &str = "eda-window-link";
const WINDOW_POLL_INTERVAL: Duration = Duration::from_millis(20);
const DISCOVERY_INTERVAL: Duration = Duration::from_millis(400);
const STARTUP_TIMEOUT: Duration = Duration::from_secs(60);
const REBIND_GRACE: Duration = Duration::from_millis(800);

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
    process_id: u32,
    title: String,
}

struct PairState {
    eda: NativeWindow,
    previous_boardx_minimized: bool,
    previous_eda_minimized: bool,
    previous_boardx_rect: RECT,
}

#[derive(Clone, Copy, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
enum Mode {
    #[default]
    Checking,
    NeedsLaunch,
    Starting,
    ChooseWindow,
    Linked,
    Paused,
    Offline,
}

#[derive(Clone, PartialEq, serde::Serialize)]
struct WindowChoice {
    id: String,
    title: String,
}

#[derive(Clone, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkStatus {
    revision: u32,
    mode: Mode,
    windows: Vec<WindowChoice>,
    bound_id: Option<String>,
    closed: bool,
    error: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum LinkAction {
    Connect,
    Launch,
    Pause,
    Offline,
    Refresh,
    Select { id: String },
    OpenProject { title: String },
}

pub struct WindowLink {
    actions: mpsc::Sender<LinkAction>,
    status: Arc<Mutex<LinkStatus>>,
}

impl WindowLink {
    pub fn status(&self) -> LinkStatus {
        self.status.lock().unwrap().clone()
    }

    pub fn send(&self, action: LinkAction) -> Result<(), String> {
        self.actions
            .send(action)
            .map_err(|_| "嘉立创 EDA 窗口联动不可用。".into())
    }
}

pub fn start(app: AppHandle) {
    let Some(boardx) = app
        .get_webview_window("main")
        .and_then(|window| window.hwnd().ok())
    else {
        log::error!("无法识别 Boardx 主窗口，嘉立创 EDA 窗口联动不可用。");
        return;
    };
    let boardx = boardx.0 as isize;
    let (actions, receiver) = mpsc::channel();
    let status = Arc::new(Mutex::new(LinkStatus::default()));
    app.manage(WindowLink {
        actions,
        status: status.clone(),
    });
    thread::spawn(move || {
        let mut link = LinkWorker {
            app,
            boardx,
            status,
            current: LinkStatus::default(),
            pair: None,
            launch_until: None,
            recover_until: None,
            next_discovery: Instant::now(),
        };
        link.connect(find_eda_windows());
        loop {
            let interval = if link.pair.is_some() {
                WINDOW_POLL_INTERVAL
            } else {
                DISCOVERY_INTERVAL
            };
            let request = receiver.recv_timeout(interval);
            if window_process_id(boardx) != std::process::id() {
                break;
            }
            match request {
                Ok(action) => link.handle_action(action),
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
            link.tick();
        }
    });
}

struct LinkWorker {
    app: AppHandle,
    boardx: isize,
    status: Arc<Mutex<LinkStatus>>,
    current: LinkStatus,
    pair: Option<PairState>,
    launch_until: Option<Instant>,
    recover_until: Option<Instant>,
    next_discovery: Instant,
}

impl LinkWorker {
    fn publish(
        &mut self,
        mode: Mode,
        windows: &[NativeWindow],
        closed: bool,
        error: Option<String>,
    ) {
        let mut next = LinkStatus {
            revision: self.current.revision,
            mode,
            windows: windows
                .iter()
                .map(|window| WindowChoice {
                    id: window.id(),
                    title: window.title.clone(),
                })
                .collect(),
            bound_id: self.pair.as_ref().map(|pair| pair.eda.id()),
            closed,
            error,
        };
        if next == self.current {
            return;
        }
        next.revision += 1;
        *self.status.lock().unwrap() = next.clone();
        self.current = next;
        let _ = self.app.emit(EDA_WINDOW_EVENT, &self.current);
    }

    fn connect(&mut self, windows: Vec<NativeWindow>) {
        let closed = self.current.closed;
        match windows.as_slice() {
            [] => self.publish(Mode::NeedsLaunch, &[], closed, None),
            [window] => self.bind(window.clone(), &windows),
            _ => self.publish(Mode::ChooseWindow, &windows, closed, None),
        }
    }

    fn bind(&mut self, eda: NativeWindow, windows: &[NativeWindow]) {
        self.recover_until = None;
        place_pair(self.boardx, eda.handle);
        self.pair = Some(PairState {
            previous_boardx_minimized: is_minimized(self.boardx),
            previous_eda_minimized: is_minimized(eda.handle),
            previous_boardx_rect: window_rect(self.boardx).unwrap_or_default(),
            eda,
        });
        self.publish(Mode::Linked, windows, false, None);
    }

    fn handle_action(&mut self, action: LinkAction) {
        match action {
            LinkAction::Connect if self.pair.is_none() && self.current.mode != Mode::Starting => {
                self.connect(find_eda_windows());
            }
            LinkAction::Launch if self.current.mode == Mode::NeedsLaunch => {
                let windows = find_eda_windows();
                if !windows.is_empty() {
                    self.connect(windows);
                    return;
                }
                // If the user left during a pending launch, reuse that attempt on reconnect.
                if self
                    .launch_until
                    .is_none_or(|deadline| Instant::now() >= deadline)
                {
                    let result = find_eda_executable()
                        .ok_or_else(|| "找不到已安装的嘉立创 EDA。".to_string())
                        .and_then(|executable| {
                            Command::new(executable)
                                .spawn()
                                .map_err(|error| format!("无法启动嘉立创 EDA：{error}"))
                        });
                    if let Err(error) = result {
                        self.publish(Mode::NeedsLaunch, &[], self.current.closed, Some(error));
                        return;
                    }
                    self.launch_until = Some(Instant::now() + STARTUP_TIMEOUT);
                }
                self.next_discovery = Instant::now();
                self.publish(Mode::Starting, &[], self.current.closed, None);
            }
            LinkAction::Pause | LinkAction::Offline => {
                self.pair = None;
                self.recover_until = None;
                let mode = if matches!(action, LinkAction::Pause) {
                    Mode::Paused
                } else {
                    Mode::Offline
                };
                self.publish(mode, &[], false, None);
            }
            LinkAction::OpenProject { title }
                if matches!(self.current.mode, Mode::Linked | Mode::Paused) =>
            {
                let windows = find_eda_windows();
                let mut matching = windows.iter().filter(|window| window.title == title);
                if let Some(window) = matching.next().filter(|_| matching.next().is_none()) {
                    if self.current.mode != Mode::Paused
                        && self
                            .pair
                            .as_ref()
                            .is_none_or(|pair| pair.eda.id() != window.id())
                    {
                        self.bind(window.clone(), &windows);
                    }
                    unsafe {
                        if IsIconic(to_hwnd(window.handle)) != 0 {
                            ShowWindow(to_hwnd(window.handle), SW_RESTORE);
                        }
                        SetForegroundWindow(to_hwnd(window.handle));
                    }
                }
            }
            LinkAction::Refresh | LinkAction::Select { .. }
                if matches!(self.current.mode, Mode::Linked | Mode::ChooseWindow) =>
            {
                let windows = find_eda_windows();
                if let LinkAction::Select { id } = action {
                    if let Some(window) = windows.iter().find(|window| window.id() == id) {
                        if self.pair.as_ref().is_none_or(|pair| pair.eda.id() != id) {
                            self.bind(window.clone(), &windows);
                        }
                    } else {
                        self.publish(
                            self.current.mode,
                            &windows,
                            self.current.closed,
                            Some("该嘉立创 EDA 窗口已关闭，请重新选择。".into()),
                        );
                    }
                } else {
                    self.publish(self.current.mode, &windows, self.current.closed, None);
                }
            }
            _ => {}
        }
    }

    fn tick(&mut self) {
        let now = Instant::now();
        if let Some(pair) = &mut self.pair {
            if window_process_id(pair.eda.handle) == pair.eda.process_id
                && unsafe { IsWindowVisible(to_hwnd(pair.eda.handle)) != 0 }
            {
                self.recover_until = None;
                sync_pair(self.boardx, pair);
            } else if now >= *self.recover_until.get_or_insert(now + REBIND_GRACE) {
                let windows = find_eda_windows();
                if let Some(window) = replacement_window(&pair.eda, &windows, &self.current.windows)
                {
                    self.bind(window.clone(), &windows);
                } else {
                    self.pair = None;
                    self.recover_until = None;
                    let mode = if windows.is_empty() {
                        Mode::NeedsLaunch
                    } else {
                        Mode::ChooseWindow
                    };
                    self.publish(mode, &windows, true, None);
                }
                return;
            } else {
                return;
            }
        }
        if now < self.next_discovery
            || !matches!(
                self.current.mode,
                Mode::Starting | Mode::ChooseWindow | Mode::Linked
            )
        {
            return;
        }
        self.next_discovery = now + DISCOVERY_INTERVAL;
        let windows = find_eda_windows();
        match self.current.mode {
            Mode::Starting if !windows.is_empty() => {
                self.launch_until = None;
                self.connect(windows);
            }
            Mode::Starting if self.launch_until.is_some_and(|deadline| now >= deadline) => {
                self.launch_until = None;
                self.publish(
                    Mode::NeedsLaunch,
                    &[],
                    self.current.closed,
                    Some("等待嘉立创 EDA 窗口超时。".into()),
                );
            }
            Mode::ChooseWindow if windows.is_empty() => {
                self.publish(Mode::NeedsLaunch, &[], true, None)
            }
            Mode::ChooseWindow => self.publish(
                Mode::ChooseWindow,
                &windows,
                self.current.closed,
                self.current.error.clone(),
            ),
            Mode::Linked => {
                if let Some(pair) = &mut self.pair {
                    if let Some(window) = windows.iter().find(|window| {
                        window.handle == pair.eda.handle && window.process_id == pair.eda.process_id
                    }) {
                        pair.eda.title.clone_from(&window.title);
                    }
                }
                self.publish(Mode::Linked, &windows, false, self.current.error.clone());
            }
            _ => {}
        }
    }
}

impl NativeWindow {
    fn id(&self) -> String {
        format!("{}:{}", self.process_id, self.handle)
    }
}

fn replacement_window<'a>(
    previous: &NativeWindow,
    windows: &'a [NativeWindow],
    known: &[WindowChoice],
) -> Option<&'a NativeWindow> {
    let mut matching = windows.iter().filter(|window| {
        window.process_id == previous.process_id && window.title == previous.title
    });
    let candidate = matching.next()?;
    let id = candidate.id();
    (matching.next().is_none() && !known.iter().any(|window| window.id == id)).then_some(candidate)
}

fn find_eda_executable() -> Option<PathBuf> {
    let mut candidates: Vec<_> = std::env::var_os("BOARDX_JLCEDA_CLI")
        .map(PathBuf::from)
        .into_iter()
        .collect();
    if let Some(program_files) = std::env::var_os("ProgramFiles") {
        candidates.push(PathBuf::from(program_files).join("lceda-pro/lceda-pro.exe"));
    }
    if let Some(program_files_x86) = std::env::var_os("ProgramFiles(x86)") {
        candidates.push(PathBuf::from(program_files_x86).join("lceda-pro/lceda-pro.exe"));
    }
    if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
        candidates.push(PathBuf::from(local_app_data).join("Programs/lceda-pro/lceda-pro.exe"));
    }
    if let Some(path) = std::env::var_os("PATH") {
        candidates
            .extend(std::env::split_paths(&path).map(|directory| directory.join("lceda-pro.exe")));
    }
    candidates
        .into_iter()
        .find(|path| path.is_absolute() && path.is_file())
}

fn is_eda_title(title: &str) -> bool {
    let title = title.to_lowercase();
    title.contains("立创eda") || title.contains("easyeda pro")
}

fn is_eda_executable(executable: &std::path::Path) -> bool {
    executable
        .file_name()
        .is_some_and(|name| name.eq_ignore_ascii_case("lceda-pro.exe"))
}

fn find_eda_windows() -> Vec<NativeWindow> {
    let mut windows: Vec<NativeWindow> = Vec::new();
    unsafe {
        EnumWindows(
            Some(collect_window),
            &mut windows as *mut Vec<NativeWindow> as LPARAM,
        );
    }
    windows.sort_by(|left, right| {
        left.title
            .cmp(&right.title)
            .then(left.handle.cmp(&right.handle))
    });
    windows
}

unsafe extern "system" fn collect_window(hwnd: HWND, parameter: LPARAM) -> i32 {
    let windows = unsafe { &mut *(parameter as *mut Vec<NativeWindow>) };
    if unsafe { IsWindowVisible(hwnd) == 0 || !GetWindow(hwnd, GW_OWNER).is_null() } {
        return 1;
    }
    let title = window_title(hwnd);
    if !is_eda_title(&title) {
        return 1;
    }
    let process_id = window_process_id(hwnd as isize);
    if !process_path(process_id).is_some_and(|path| is_eda_executable(std::path::Path::new(&path)))
    {
        return 1;
    }
    windows.push(NativeWindow {
        handle: hwnd as isize,
        process_id,
        title,
    });
    1
}

fn window_title(hwnd: HWND) -> String {
    let mut buffer = [0u16; 1024];
    let length = unsafe { GetWindowTextW(hwnd, buffer.as_mut_ptr(), buffer.len() as i32) };
    String::from_utf16_lossy(&buffer[..length.max(0) as usize])
}

fn window_process_id(handle: isize) -> u32 {
    let mut process_id = 0;
    unsafe { GetWindowThreadProcessId(to_hwnd(handle), &mut process_id) };
    process_id
}

fn process_path(process_id: u32) -> Option<String> {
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
    set_window_rect(
        eda,
        area.left,
        area.top,
        eda_width,
        full_height,
        SWP_NOACTIVATE,
    );
    set_window_rect(
        boardx,
        area.left + eda_width,
        area.top,
        boardx_width,
        full_height,
        SWP_NOACTIVATE,
    );
}

fn sync_pair(boardx: isize, state: &mut PairState) {
    let eda = state.eda.handle;
    let boardx_minimized = is_minimized(boardx);
    let eda_minimized = is_minimized(eda);
    if boardx_minimized && !state.previous_boardx_minimized && !eda_minimized {
        unsafe { ShowWindow(to_hwnd(eda), SW_MINIMIZE) };
    } else if eda_minimized && !state.previous_eda_minimized && !boardx_minimized {
        unsafe { ShowWindow(to_hwnd(boardx), SW_MINIMIZE) };
    } else if !boardx_minimized && state.previous_boardx_minimized && eda_minimized {
        unsafe { ShowWindow(to_hwnd(eda), SW_RESTORE) };
    } else if !eda_minimized && state.previous_eda_minimized && boardx_minimized {
        unsafe { ShowWindow(to_hwnd(boardx), SW_RESTORE) };
    }

    if !boardx_minimized
        && let Some(rect) = window_rect(boardx)
        && !same_rect(rect, state.previous_boardx_rect)
    {
        let width = rect.right.saturating_sub(rect.left);
        let height = rect.bottom.saturating_sub(rect.top);
        if width > 0 && height > 0 {
            set_window_rect(
                eda,
                rect.left.saturating_sub(width.saturating_mul(2)),
                rect.top,
                width.saturating_mul(2),
                height,
                SWP_NOACTIVATE | SWP_NOZORDER,
            );
        }
        state.previous_boardx_rect = rect;
    }
    state.previous_boardx_minimized = is_minimized(boardx);
    state.previous_eda_minimized = is_minimized(eda);
}

fn window_rect(handle: isize) -> Option<RECT> {
    let mut rect = RECT::default();
    (unsafe { GetWindowRect(to_hwnd(handle), &mut rect) } != 0).then_some(rect)
}

fn set_window_rect(handle: isize, x: i32, y: i32, width: i32, height: i32, flags: u32) {
    unsafe {
        SetWindowPos(
            to_hwnd(handle),
            std::ptr::null_mut(),
            x,
            y,
            width,
            height,
            flags,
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

fn to_hwnd(handle: isize) -> HWND {
    handle as HWND
}

#[cfg(test)]
mod tests {
    use super::{NativeWindow, WindowChoice, is_eda_executable, is_eda_title, replacement_window};
    use std::path::Path;

    fn window(handle: isize, process_id: u32, title: &str) -> NativeWindow {
        NativeWindow {
            handle,
            process_id,
            title: title.to_string(),
        }
    }

    #[test]
    fn recovers_only_an_unambiguous_replacement_of_the_bound_window() {
        let previous = window(1, 23, "Project A | 嘉立创EDA(专业版)");
        let other_project = window(2, 23, "Project B | 嘉立创EDA(专业版)");
        let other_instance = window(3, 24, &previous.title);
        assert!(
            replacement_window(
                &previous,
                &[other_project.clone(), other_instance.clone()],
                &[]
            )
            .is_none()
        );

        let replacement = window(4, 23, &previous.title);
        let windows = [other_project, other_instance, replacement.clone()];
        assert_eq!(
            replacement_window(&previous, &windows, &[]).map(|window| window.handle),
            Some(4)
        );
        assert!(
            replacement_window(
                &previous,
                &[replacement, window(5, 23, &previous.title)],
                &[]
            )
            .is_none()
        );
        let known = WindowChoice {
            id: windows[2].id(),
            title: previous.title.clone(),
        };
        assert!(replacement_window(&previous, &windows, &[known]).is_none());
    }

    #[test]
    fn eda_window_matches_professional_titles() {
        assert!(is_eda_title("工程A | 嘉立创EDA(专业版) - V4.1.140"));
        assert!(is_eda_title("EasyEDA Pro"));
        assert!(!is_eda_title("Boardx"));
        assert!(is_eda_executable(Path::new(
            r"C:\Program Files\lceda-pro\LCEDA-PRO.exe"
        )));
        assert!(!is_eda_executable(Path::new(r"C:\Other\not-lceda-pro.exe")));
    }
}
