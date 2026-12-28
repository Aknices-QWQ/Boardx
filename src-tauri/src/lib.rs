// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

use serde::Serialize;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::webview::PageLoadEvent;
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

mod lcsc_browser;
mod research_search;
mod sch_dev;
mod pi_runtime;
mod webview_profile;
#[cfg(windows)]
mod window_pair;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CommandExecutionResult {
    exit_code: Option<i32>,
    stdout: String,
    stderr: String,
    timed_out: bool,
}

const MAX_OUTPUT_BYTES: usize = 16 * 1024;

#[tauri::command]
fn prepare_project_workspace(project_name: String) -> Result<String, String> {
    validate_project_name(&project_name)?;
    let profile = std::env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .ok_or_else(|| "无法确定当前 Windows 用户目录。".to_string())?;
    let path = profile.join("Documents").join("Boardx").join(project_name);
    std::fs::create_dir_all(&path).map_err(|error| format!("无法创建 AI 工作路径：{error}"))?;
    path.canonicalize()
        .map(|path| path.to_string_lossy().into_owned())
        .map_err(|error| format!("无法读取 AI 工作路径：{error}"))
}

#[tauri::command]
fn ensure_project_workspace(path: String) -> Result<String, String> {
    let path = PathBuf::from(path);
    std::fs::create_dir_all(&path).map_err(|error| format!("无法创建 AI 工作路径：{error}"))?;
    path.canonicalize()
        .map(|path| path.to_string_lossy().into_owned())
        .map_err(|error| format!("无法读取 AI 工作路径：{error}"))
}

#[tauri::command]
fn move_project_workspace(source: String, destination: String) -> Result<String, String> {
    let source = PathBuf::from(source)
        .canonicalize()
        .map_err(|error| format!("原 AI 工作路径不可用：{error}"))?;
    let destination = PathBuf::from(destination);
    let destination = if destination.is_absolute() {
        destination
    } else {
        std::env::current_dir()
            .map_err(|error| error.to_string())?
            .join(destination)
    };
    let mut normalized_destination = PathBuf::new();
    for component in destination.components() {
        match component {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                normalized_destination.pop();
            }
            _ => normalized_destination.push(component),
        }
    }
    let destination = normalized_destination;
    if source
        == destination
            .canonicalize()
            .unwrap_or_else(|_| destination.clone())
    {
        return Ok(source.to_string_lossy().into_owned());
    }
    if destination.starts_with(&source) || source.starts_with(&destination) {
        return Err(
            "目标路径不能位于当前项目路径中，也不能覆盖当前项目路径的上级目录。".to_string(),
        );
    }
    if let Some(parent) = destination.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("无法创建目标路径的上级目录：{error}"))?;
    }
    if destination.exists() {
        let is_empty = destination.is_dir()
            && std::fs::read_dir(&destination)
                .map_err(|error| format!("无法检查目标路径：{error}"))?
                .next()
                .is_none();
        if !is_empty {
            return Err("目标路径已存在内容，请选择一个空文件夹或新路径。".to_string());
        }
        std::fs::remove_dir(&destination).map_err(|error| format!("无法准备目标路径：{error}"))?;
    }
    if std::fs::rename(&source, &destination).is_err() {
        copy_directory(&source, &destination).map_err(|error| {
            let _ = std::fs::remove_dir_all(&destination);
            format!("无法移动项目文件：{error}")
        })?;
        std::fs::remove_dir_all(&source)
            .map_err(|error| format!("文件已复制到新路径，但无法清理原路径：{error}"))?;
    }
    destination
        .canonicalize()
        .map(|path| path.to_string_lossy().into_owned())
        .map_err(|error| error.to_string())
}

fn validate_project_name(name: &str) -> Result<(), String> {
    let reserved_name = name
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    if name.trim().is_empty()
        || name.trim() != name
        || name.len() > 120
        || name.chars().any(|character| {
            matches!(
                character,
                '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'
            )
        })
        || name.ends_with('.')
        || matches!(
            reserved_name.as_str(),
            "CON"
                | "PRN"
                | "AUX"
                | "NUL"
                | "COM1"
                | "COM2"
                | "COM3"
                | "COM4"
                | "COM5"
                | "COM6"
                | "COM7"
                | "COM8"
                | "COM9"
                | "LPT1"
                | "LPT2"
                | "LPT3"
                | "LPT4"
                | "LPT5"
                | "LPT6"
                | "LPT7"
                | "LPT8"
                | "LPT9"
        )
    {
        return Err(
            "项目名称不能用于 Windows 文件夹名称，请移除路径或特殊字符后重试。".to_string(),
        );
    }
    Ok(())
}

fn copy_directory(source: &Path, destination: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(destination)?;
    for entry in std::fs::read_dir(source)? {
        let entry = entry?;
        let source_path = entry.path();
        let destination_path = destination.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_directory(&source_path, &destination_path)?;
        } else if entry.file_type()?.is_file() {
            std::fs::copy(source_path, destination_path)?;
        } else if entry.file_type()?.is_symlink() {
            return Err(std::io::Error::other(
                "项目路径中包含符号链接，跨磁盘移动已停止以保留原文件。",
            ));
        }
    }
    Ok(())
}

#[tauri::command]
#[cfg(windows)]
fn get_eda_window_link_status(app: tauri::AppHandle) -> Result<window_pair::LinkStatus, String> {
    app.try_state::<window_pair::WindowLink>()
        .map(|link| link.status())
        .ok_or_else(|| "嘉立创 EDA 窗口联动不可用。".into())
}

#[tauri::command]
#[cfg(windows)]
fn update_eda_window_link(app: tauri::AppHandle, request: window_pair::LinkAction) -> Result<(), String> {
    app.try_state::<window_pair::WindowLink>()
        .ok_or_else(|| "嘉立创 EDA 窗口联动不可用。".to_string())?
        .send(request)
}

#[tauri::command]
fn resolve_system_proxy_for_url(url: String) -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        return window_pair::resolve_system_proxy_for_url(&url);
    }
    #[cfg(not(windows))]
    {
        let _ = url;
        Err("系统代理查询目前仅支持 Windows。".to_string())
    }
}
static NEXT_RESEARCH_POPUP_ID: AtomicUsize = AtomicUsize::new(1);

fn capture_output<R: Read + Send + 'static>(
    reader: R,
    captured: Arc<Mutex<Vec<u8>>>,
) -> mpsc::Receiver<()> {
    let (finished, receiver) = mpsc::channel();
    std::thread::spawn(move || {
        let mut reader = reader;
        let mut buffer = [0_u8; 4096];
        while let Ok(read) = reader.read(&mut buffer) {
            if read == 0 {
                break;
            }
            if let Ok(mut output) = captured.lock() {
                let remaining = MAX_OUTPUT_BYTES.saturating_sub(output.len());
                output.extend_from_slice(&buffer[..read.min(remaining)]);
            }
        }
        let _ = finished.send(());
    });
    receiver
}

fn output_text(output: &Arc<Mutex<Vec<u8>>>) -> String {
    let bytes = output.lock().map(|value| value.clone()).unwrap_or_default();
    String::from_utf8_lossy(&bytes).into_owned()
}

#[tauri::command]
async fn execute_approved_command(
    program: String,
    args: Vec<String>,
    cwd: String,
    workspace_path: String,
    timeout_ms: u64,
) -> Result<CommandExecutionResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        execute_approved_command_blocking(program, args, cwd, workspace_path, timeout_ms)
    })
    .await
    .map_err(|error| format!("命令执行任务失败：{error}"))?
}

fn execute_approved_command_blocking(
    program: String,
    args: Vec<String>,
    cwd: String,
    workspace_path: String,
    timeout_ms: u64,
) -> Result<CommandExecutionResult, String> {
    if program.trim().is_empty()
        || program.len() > 260
        || args.len() > 64
        || args.iter().any(|arg| arg.len() > 4000)
    {
        return Err("命令参数超出允许范围。".to_string());
    }
    if timeout_ms < 1000 || timeout_ms > 120000 {
        return Err("命令超时时间必须在 1 到 120 秒之间。".to_string());
    }

    let workspace = Path::new(&workspace_path)
        .canonicalize()
        .map_err(|error| format!("无法访问项目工作区：{error}"))?;
    let working_directory = Path::new(&cwd)
        .canonicalize()
        .map_err(|error| format!("命令工作目录不可用：{error}"))?;
    if !working_directory.starts_with(&workspace) {
        return Err("命令工作目录必须位于项目工作区内。".to_string());
    }

    let stdout = Arc::new(Mutex::new(Vec::new()));
    let stderr = Arc::new(Mutex::new(Vec::new()));
    let mut command = Command::new(&program);
    command
        .args(&args)
        .current_dir(working_directory)
        .env_clear()
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for key in ["PATH", "SYSTEMROOT", "TEMP", "TMP", "HOME", "USERPROFILE"] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }

    let mut child = command
        .spawn()
        .map_err(|error| format!("无法启动已批准的命令：{error}"))?;
    let stdout_reader = child
        .stdout
        .take()
        .map(|pipe| capture_output(pipe, Arc::clone(&stdout)));
    let stderr_reader = child
        .stderr
        .take()
        .map(|pipe| capture_output(pipe, Arc::clone(&stderr)));

    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut timed_out = false;
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
            break Some(status);
        }
        if Instant::now() >= deadline {
            timed_out = true;
            child.kill().map_err(|error| error.to_string())?;
            break child.wait().ok();
        }
        std::thread::sleep(Duration::from_millis(25));
    };
    if let Some(reader) = stdout_reader {
        let _ = reader.recv_timeout(Duration::from_millis(200));
    }
    if let Some(reader) = stderr_reader {
        let _ = reader.recv_timeout(Duration::from_millis(200));
    }

    Ok(CommandExecutionResult {
        exit_code: status.and_then(|value| value.code()),
        stdout: output_text(&stdout),
        stderr: output_text(&stderr),
        timed_out,
    })
}

#[tauri::command]
async fn open_research_browser(
    app: tauri::AppHandle,
    url: String,
    proxy_mode: String,
) -> Result<(), String> {
    let parsed_url = tauri::Url::parse(&url).map_err(|_| "请输入有效的网址。".to_string())?;
    if !matches!(parsed_url.scheme(), "http" | "https")
        || parsed_url.host_str().is_none()
        || !parsed_url.username().is_empty()
        || parsed_url.password().is_some()
    {
        return Err("只支持不包含账号信息的 HTTP 或 HTTPS 网页。".to_string());
    }

    let host = parsed_url
        .host_str()
        .ok_or_else(|| "网页地址缺少主机名。".to_string())?;
    let main_domain = webview_profile::main_domain(host)?;
    let direct_connection = match (
        proxy_mode.as_str(),
        webview_profile::uses_direct_connection(&main_domain),
    ) {
        ("direct", true) => true,
        ("direct", false) => {
            return Err("仅淘宝和立创商城预设支持直连模式。".to_string());
        }
        ("system", false) => false,
        ("system", true) => {
            return Err("此平台使用直连模式，请从对应资料平台入口打开。".to_string());
        }
        _ => return Err("未知的浏览器连接模式。".to_string()),
    };

    let (sender, mut receiver) = tauri::async_runtime::channel(1);
    let window_app = app.clone();
    app.run_on_main_thread(move || {
        let result =
            open_research_browser_window(window_app, parsed_url, main_domain, direct_connection);
        let _ = sender.try_send(result);
    })
    .map_err(|error| format!("无法调度资料平台窗口：{error}"))?;

    receiver
        .recv()
        .await
        .ok_or_else(|| "资料平台窗口任务意外结束。".to_string())?
}

fn open_research_browser_window(
    app: tauri::AppHandle,
    parsed_url: tauri::Url,
    main_domain: String,
    direct_connection: bool,
) -> Result<(), String> {
    let diagnostics_enabled = std::env::var("BOARDX_RESEARCH_WEBVIEW_DIAGNOSTICS")
        .map(|value| value == "1")
        .unwrap_or(false);
    let started_at = Instant::now();
    let window_label = webview_profile::window_label(&main_domain);
    if let Some(window) = app.get_webview_window(&window_label) {
        if diagnostics_enabled {
            log::info!("research webview navigate started domain={main_domain}");
        }
        window
            .navigate(parsed_url)
            .map_err(|error| error.to_string())?;
        window.show().map_err(|error| error.to_string())?;
        window.set_focus().map_err(|error| error.to_string())?;
        if diagnostics_enabled {
            log::info!(
                "research webview navigate dispatched label={window_label} elapsed_ms={}",
                started_at.elapsed().as_millis()
            );
        }
        return Ok(());
    }

    let app_data_directory = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    let profile_directory = webview_profile::data_directory(&app_data_directory, &main_domain);
    std::fs::create_dir_all(&profile_directory).map_err(|error| error.to_string())?;
    let event_app = app.clone();
    let popup_app = app.clone();
    let mut builder =
        WebviewWindowBuilder::new(&app, &window_label, WebviewUrl::External(parsed_url))
            .title("资料平台 | Boardx")
            .inner_size(1280.0, 860.0)
            .min_inner_size(800.0, 600.0)
            .data_directory(profile_directory.clone())
            .profile_identifier(webview_profile::BROWSER_PROFILE_ID)
            .incognito(false)
            .on_navigation(move |url| {
                let path = url.path().to_lowercase();
                if [
                    "login",
                    "signin",
                    "sign-in",
                    "captcha",
                    "verify",
                    "challenge",
                    "access-denied",
                ]
                .iter()
                .any(|marker| path.contains(marker))
                {
                    let _ = event_app.emit(
                        "research-access-required",
                        serde_json::json!({ "url": url.as_str() }),
                    );
                }
                true
            })
            .on_page_load(move |_webview, payload| {
                if diagnostics_enabled {
                    let stage = match payload.event() {
                        PageLoadEvent::Started => "started",
                        PageLoadEvent::Finished => "finished",
                    };
                    log::info!(
                        "research webview page {stage} host={}",
                        payload.url().host_str().unwrap_or("unknown")
                    );
                }
            })
            .on_new_window(move |url, features| {
                if !matches!(url.scheme(), "http" | "https")
                    || url.host_str().is_none()
                    || !url.username().is_empty()
                    || url.password().is_some()
                {
                    return tauri::webview::NewWindowResponse::Deny;
                }

                let popup_label = format!(
                    "research-browser-popup-{}",
                    NEXT_RESEARCH_POPUP_ID.fetch_add(1, Ordering::Relaxed)
                );
                let mut popup_builder =
                    WebviewWindowBuilder::new(&popup_app, popup_label, WebviewUrl::External(url))
                        .title(format!("登录 | {main_domain}"))
                        .window_features(features)
                        .data_directory(profile_directory.clone())
                        .profile_identifier(webview_profile::BROWSER_PROFILE_ID);
                if direct_connection {
                    popup_builder = popup_builder.additional_browser_args("--no-proxy-server");
                }
                match popup_builder.build() {
                    Ok(window) => {
                        let _ = window.show();
                        let _ = window.set_focus();
                        tauri::webview::NewWindowResponse::Create { window }
                    }
                    Err(error) => {
                        let _ = popup_app.emit(
                            "research-popup-error",
                            serde_json::json!({ "message": error.to_string() }),
                        );
                        tauri::webview::NewWindowResponse::Deny
                    }
                }
            });
    if direct_connection {
        builder = builder.additional_browser_args("--no-proxy-server");
    }
    let window = builder.build().map_err(|error| error.to_string())?;
    window.show().map_err(|error| error.to_string())?;
    window.set_focus().map_err(|error| error.to_string())?;
    if diagnostics_enabled {
        log::info!(
            "research webview created label={window_label} elapsed_ms={}",
            started_at.elapsed().as_millis()
        );
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            sch_dev::sch_dev_request,
            prepare_project_workspace,
            ensure_project_workspace,
            move_project_workspace,
            open_research_browser,
            lcsc_browser::execute_lcsc_browser_command,
            research_search::execute_research_search,
            research_search::research_proxy_state,
            lcsc_browser::open_lcsc_login,
            lcsc_browser::hide_lcsc_login,
            execute_approved_command,
            #[cfg(windows)]
            get_eda_window_link_status,
            #[cfg(windows)]
            update_eda_window_link,
            resolve_system_proxy_for_url
        ])
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            #[cfg(windows)]
            window_pair::start(app.handle().clone());
            pi_runtime::start(app.handle().clone());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while building tauri application");
}
