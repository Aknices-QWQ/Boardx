use serde::Serialize;
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CommandExecutionResult {
    exit_code: Option<i32>,
    stdout: String,
    stderr: String,
    timed_out: bool,
}

const MAX_OUTPUT_BYTES: usize = 16 * 1024;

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
fn execute_approved_command(
    program: String,
    args: Vec<String>,
    cwd: String,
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

    let workspace = std::env::var_os("AGENT_WORKSPACE")
        .map(std::path::PathBuf::from)
        .or_else(|| std::env::current_dir().ok())
        .ok_or_else(|| "无法确定项目工作区目录。".to_string())?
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
    if !timed_out {
        if let Some(reader) = stdout_reader {
            let _ = reader.recv_timeout(Duration::from_millis(200));
        }
        if let Some(reader) = stderr_reader {
            let _ = reader.recv_timeout(Duration::from_millis(200));
        }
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

    let direct_connection = match proxy_mode.as_str() {
        "direct"
            if parsed_url.host_str().is_some_and(|host| {
                ["taobao.com", "lcsc.com"]
                    .iter()
                    .any(|domain| host == *domain || host.ends_with(&format!(".{domain}")))
            }) =>
        {
            true
        }
        "direct" => return Err("仅淘宝和立创商城预设支持直连模式。".to_string()),
        "system" => false,
        _ => return Err("未知的浏览器连接模式。".to_string()),
    };
    let window_label = if direct_connection {
        "research-browser-direct"
    } else {
        "research-browser-system"
    };
    if let Some(window) = app.get_webview_window(window_label) {
        window
            .navigate(parsed_url)
            .map_err(|error| error.to_string())?;
        window.show().map_err(|error| error.to_string())?;
        window.set_focus().map_err(|error| error.to_string())?;
        return Ok(());
    }

    let mode_directory = if direct_connection {
        "direct"
    } else {
        "system"
    };
    let profile_directory = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("research-browser")
        .join(mode_directory);
    std::fs::create_dir_all(&profile_directory).map_err(|error| error.to_string())?;
    let event_app = app.clone();
    let mut builder =
        WebviewWindowBuilder::new(&app, window_label, WebviewUrl::External(parsed_url))
            .title("资料平台 | Hardware Design Agent")
            .inner_size(1280.0, 860.0)
            .min_inner_size(800.0, 600.0)
            .data_directory(profile_directory)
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
            });
    if direct_connection {
        builder = builder.additional_browser_args("--no-proxy-server");
    }
    builder.build().map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            open_research_browser,
            execute_approved_command
        ])
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while building tauri application");
}
