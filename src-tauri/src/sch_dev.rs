// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

use serde_json::Value;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::time::Duration;

const MAX_RESPONSE: u64 = 3 * 1024 * 1024;

#[tauri::command]
pub async fn sch_dev_request(action: String, payload: Value) -> Result<Value, String> {
    if !matches!(
        action.as_str(),
        "ticket" | "feedback" | "event" | "events" | "get" | "list" | "resolve" | "project_status" | "project_enabled"
    ) {
        return Err("未知的 SCH 诊断操作。".into());
    }
    tauri::async_runtime::spawn_blocking(move || request(&action, &payload))
        .await
        .map_err(|_| "SCH 诊断进程不可用。".to_string())?
}

fn request(action: &str, payload: &Value) -> Result<Value, String> {
    let root = std::env::var_os("BOARDX_SCH_DEV_ROOT")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("LOCALAPPDATA")
                .or_else(|| std::env::var_os("XDG_CONFIG_HOME"))
                .map(PathBuf::from)
                .or_else(|| {
                    std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config"))
                })
                .map(|directory| directory.join("Boardx").join("sch-dev"))
        })
        .ok_or("无法定位 SCH 诊断目录。")?;
    let port = std::env::var("PI_RUNTIME_PORT")
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(4180);
    let token = std::fs::read_to_string(root.join(format!("bridge-{port}.token")))
        .map_err(|_| "SCH DEV 记录未启用。")?;
    let token = token.trim();
    if token.len() != 64 || !token.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("SCH 诊断凭据不可用。".into());
    }
    let body = serde_json::to_vec(payload).map_err(|_| "无法编码 SCH 诊断请求。")?;
    let max_request = if action == "feedback" {
        1500 * 1024
    } else {
        32 * 1024
    };
    if body.len() > max_request {
        return Err("SCH 诊断请求过大。".into());
    }
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_millis(500))
        .map_err(|_| "Pi Runtime 不可用。")?;
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .map_err(|error| error.to_string())?;
    stream
        .set_write_timeout(Some(Duration::from_secs(2)))
        .map_err(|error| error.to_string())?;
    write!(stream, "POST /api/dev/sch/{action} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\nX-Boardx-Sch-Token: {token}\r\n\r\n", body.len())
        .and_then(|_| stream.write_all(&body)).map_err(|_| "无法发送 SCH 诊断请求。")?;
    let mut bytes = Vec::new();
    stream
        .take(MAX_RESPONSE + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "读取 SCH 诊断响应超时。")?;
    if bytes.len() as u64 > MAX_RESPONSE {
        return Err("SCH 诊断响应超出大小上限。".into());
    }
    let split = bytes
        .windows(4)
        .position(|slice| slice == b"\r\n\r\n")
        .ok_or("无效的 SCH 诊断响应。")?;
    let head = String::from_utf8_lossy(&bytes[..split]);
    let status = head
        .split_whitespace()
        .nth(1)
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(500);
    if let Ok(value) = serde_json::from_slice::<Value>(&bytes[split + 4..]) {
        if status < 300 {
            return Ok(value);
        }
        if let Some(error) = value.get("error").and_then(Value::as_str) {
            return Err(error.to_string());
        }
    }
    Err(if status == 404 || status == 403 {
        "SCH DEV 记录不可用。"
    } else {
        "SCH 诊断请求失败。"
    }
    .into())
}
