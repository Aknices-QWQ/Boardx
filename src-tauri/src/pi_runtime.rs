// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

const RUNTIME_ADDRESS: &str = "127.0.0.1:4180";
const STARTUP_TIMEOUT: Duration = Duration::from_secs(30);
const HEALTH_CHECK_INTERVAL: Duration = Duration::from_secs(3);
const RESTART_BACKOFF_MAX_SECONDS: u64 = 30;

pub fn start(app: AppHandle) {
    thread::spawn(move || {
        supervise_pi_runtime(app);
    });
}

fn supervise_pi_runtime(app: AppHandle) {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let package = root.join("../apps/pi-runtime");
    let cli = package.join("node_modules/tsx/dist/cli.mjs");
    let ngspice = ngspice_resource_path(&app, &root);
    let python_runtime = python_resource_dir(&app, &root);
    let pdfium = pdfium_resource_path(&app, &root);
    let node = find_node_executable();
    let mut child: Option<Child> = None;
    let mut startup_deadline: Option<Instant> = None;
    let mut next_spawn = Instant::now();
    let mut restart_attempt = 0_u32;
    let mut last_status: Option<bool> = None;

    loop {
        if is_pi_runtime_ready() {
            restart_attempt = 0;
            startup_deadline = None;
            if last_status != Some(true) {
                emit_status(&app, true, String::new());
                last_status = Some(true);
            }
            thread::sleep(HEALTH_CHECK_INTERVAL);
            continue;
        }

        if last_status == Some(true) && child.is_some() {
            startup_deadline = Some(Instant::now() + HEALTH_CHECK_INTERVAL * 3);
        }
        if last_status != Some(false) {
            emit_status(&app, false, "Pi Runtime 不可达，正在尝试恢复。".to_string());
            last_status = Some(false);
        }

        if let Some(process) = child.as_mut() {
            match process.try_wait() {
                Ok(Some(_)) => {
                    child = None;
                    startup_deadline = None;
                    restart_attempt = restart_attempt.saturating_add(1);
                    next_spawn = Instant::now() + restart_backoff(restart_attempt);
                }
                Ok(None) if startup_deadline.is_some_and(|deadline| Instant::now() >= deadline) => {
                    let _ = process.kill();
                    let _ = process.wait();
                    child = None;
                    startup_deadline = None;
                    restart_attempt = restart_attempt.saturating_add(1);
                    next_spawn = Instant::now() + restart_backoff(restart_attempt);
                    emit_status(&app, false, "Pi Runtime 启动超时，将稍后重试。".to_string());
                }
                Ok(None) => {}
                Err(error) => {
                    let _ = process.kill();
                    let _ = process.wait();
                    child = None;
                    startup_deadline = None;
                    restart_attempt = restart_attempt.saturating_add(1);
                    next_spawn = Instant::now() + restart_backoff(restart_attempt);
                    emit_status(
                        &app,
                        false,
                        format!("无法检查 Pi Runtime 进程状态：{error}"),
                    );
                }
            }
        }

        if child.is_none() && Instant::now() >= next_spawn {
            match (&node, cli.is_file()) {
                (Some(node), true) => {
                    match spawn_pi_runtime(node, &cli, &package, &ngspice, &python_runtime, &pdfium)
                    {
                        Ok(process) => {
                            child = Some(process);
                            startup_deadline = Some(Instant::now() + STARTUP_TIMEOUT);
                        }
                        Err(error) => {
                            restart_attempt = restart_attempt.saturating_add(1);
                            next_spawn = Instant::now() + restart_backoff(restart_attempt);
                            emit_status(
                                &app,
                                false,
                                format!("无法启动 Pi Runtime，将稍后重试：{error}"),
                            );
                        }
                    }
                }
                (None, _) => {
                    restart_attempt = restart_attempt.saturating_add(1);
                    next_spawn = Instant::now() + restart_backoff(restart_attempt);
                    emit_status(
                        &app,
                        false,
                        "未找到 Node.js，无法启动 Pi Runtime。".to_string(),
                    );
                }
                (_, false) => {
                    restart_attempt = restart_attempt.saturating_add(1);
                    next_spawn = Instant::now() + restart_backoff(restart_attempt);
                    emit_status(
                        &app,
                        false,
                        "Pi Runtime 文件不存在。请安装 apps/pi-runtime 依赖。".to_string(),
                    );
                }
            }
        }

        thread::sleep(HEALTH_CHECK_INTERVAL);
    }
}

fn restart_backoff(attempt: u32) -> Duration {
    let seconds = 1_u64
        .checked_shl(attempt.saturating_sub(1).min(5))
        .unwrap_or(RESTART_BACKOFF_MAX_SECONDS);
    Duration::from_secs(seconds.min(RESTART_BACKOFF_MAX_SECONDS))
}

fn find_node_executable() -> Option<PathBuf> {
    let executable_name = if cfg!(windows) { "node.exe" } else { "node" };
    let path = std::env::var_os("PATH")?;
    for directory in std::env::split_paths(&path) {
        let candidate = directory.join(executable_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    if cfg!(windows) {
        for variable in ["ProgramFiles", "ProgramFiles(x86)"] {
            if let Some(directory) = std::env::var_os(variable) {
                let candidate = PathBuf::from(directory)
                    .join("nodejs")
                    .join(executable_name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

fn ngspice_resource_path(app: &AppHandle, manifest_root: &PathBuf) -> PathBuf {
    app.path()
        .resolve(
            "ngspice/Spice64/bin/ngspice_con.exe",
            tauri::path::BaseDirectory::Resource,
        )
        .ok()
        .filter(|path| path.is_file())
        .unwrap_or_else(|| manifest_root.join("resources/ngspice/Spice64/bin/ngspice_con.exe"))
}

fn python_resource_dir(app: &AppHandle, manifest_root: &PathBuf) -> PathBuf {
    app.path()
        .resolve("python", tauri::path::BaseDirectory::Resource)
        .ok()
        .filter(|path| path.join("python.exe").is_file())
        .unwrap_or_else(|| manifest_root.join("resources/python"))
}

fn pdfium_resource_path(app: &AppHandle, manifest_root: &PathBuf) -> PathBuf {
    app.path()
        .resolve("pdfium/pdfium.dll", tauri::path::BaseDirectory::Resource)
        .ok()
        .filter(|path| path.is_file())
        .unwrap_or_else(|| manifest_root.join("resources/pdfium/pdfium.dll"))
}

fn spawn_pi_runtime(
    node: &PathBuf,
    cli: &PathBuf,
    package: &PathBuf,
    ngspice: &PathBuf,
    python_runtime: &PathBuf,
    pdfium: &PathBuf,
) -> Result<Child, String> {
    let mut command = Command::new(node);
    command
        .arg(cli)
        .arg("src/server.ts")
        .current_dir(package)
        .env("BOARDX_NGSPICE_PATH", ngspice)
        .env("BOARDX_PYTHON_RUNTIME_DIR", python_runtime)
        .env("BOARDX_PDFIUM_PATH", pdfium)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    command.spawn().map_err(|error| error.to_string())
}

fn is_pi_runtime_ready() -> bool {
    let address: SocketAddr = match RUNTIME_ADDRESS.parse() {
        Ok(address) => address,
        Err(_) => return false,
    };
    let mut stream = match TcpStream::connect_timeout(&address, Duration::from_millis(400)) {
        Ok(stream) => stream,
        Err(_) => return false,
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(700)));
    let request = b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n";
    if stream.write_all(request).is_err() {
        return false;
    }
    let mut response = Vec::new();
    if stream.read_to_end(&mut response).is_err() {
        return false;
    }
    String::from_utf8_lossy(&response).contains("\"runtime\":\"pi\"")
}

fn emit_status(app: &AppHandle, ready: bool, error: String) {
    let _ = app.emit(
        "pi-runtime-status",
        serde_json::json!({ "ready": ready, "error": error }),
    );
}
