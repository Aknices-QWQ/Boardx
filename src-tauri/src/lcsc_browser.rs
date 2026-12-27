// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

#[cfg(windows)]
use crate::webview_profile;
use serde_json::Value;
#[cfg(windows)]
use std::sync::atomic::{AtomicUsize, Ordering};
#[cfg(windows)]
use std::sync::mpsc;
#[cfg(windows)]
use std::time::{Duration, Instant};
use tauri::AppHandle;
#[cfg(windows)]
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
#[cfg(windows)]
use webview2_com::ExecuteScriptCompletedHandler;
#[cfg(windows)]
use windows::core::{HSTRING, PCWSTR};

#[cfg(windows)]
const WINDOW_LABEL: &str = "lcsc-catalog-background";
#[cfg(windows)]
const CATALOG_URL: &str = "https://www.szlcsc.com/catalog.html";
#[cfg(windows)]
static NEXT_LOGIN_POPUP_ID: AtomicUsize = AtomicUsize::new(1);

#[cfg(windows)]
async fn get_or_create_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    let (sender, mut receiver) = tauri::async_runtime::channel(1);
    let main_thread_app = app.clone();
    app.run_on_main_thread(move || {
        let result = get_or_create_window_on_main_thread(&main_thread_app);
        let _ = sender.try_send(result);
    })
    .map_err(|error| format!("无法调度立创商城 WebView2 窗口：{error}"))?;

    receiver
        .recv()
        .await
        .ok_or_else(|| "立创商城 WebView2 窗口任务意外结束。".to_string())?
}

#[cfg(windows)]
fn get_or_create_window_on_main_thread(app: &AppHandle) -> Result<WebviewWindow, String> {
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        return Ok(window);
    }

    let app_data_directory = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    let profile_directory = webview_profile::data_directory(&app_data_directory, "szlcsc.com");
    std::fs::create_dir_all(&profile_directory).map_err(|error| error.to_string())?;
    let popup_app = app.clone();

    WebviewWindowBuilder::new(
        app,
        WINDOW_LABEL,
        WebviewUrl::External(
            CATALOG_URL
                .parse()
                .map_err(|error| format!("立创商城地址无效：{error}"))?,
        ),
    )
    .title("立创商城登录 | Boardx")
    .inner_size(1100.0, 780.0)
    .data_directory(profile_directory.clone())
    .profile_identifier(webview_profile::BROWSER_PROFILE_ID)
    .visible(false)
    .additional_browser_args("--no-proxy-server")
    .on_new_window(move |url, features| {
        if !matches!(url.scheme(), "http" | "https")
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return tauri::webview::NewWindowResponse::Deny;
        }

        let popup_label = format!(
            "lcsc-login-popup-{}",
            NEXT_LOGIN_POPUP_ID.fetch_add(1, Ordering::Relaxed)
        );
        match WebviewWindowBuilder::new(&popup_app, popup_label, WebviewUrl::External(url.clone()))
            .title(format!("立创商城登录 | {}", url.host_str().unwrap_or("")))
            .window_features(features)
            .data_directory(profile_directory.clone())
            .profile_identifier(webview_profile::BROWSER_PROFILE_ID)
            .additional_browser_args("--no-proxy-server")
            .build()
        {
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
    })
    .build()
    .map_err(|error| format!("无法创建 Boardx 立创商城 WebView2：{error}"))
}

#[tauri::command]
#[cfg(windows)]
pub async fn open_lcsc_login(app: AppHandle) -> Result<(), String> {
    let window = get_or_create_window(&app).await?;
    window.show().map_err(|error| error.to_string())?;
    window.set_focus().map_err(|error| error.to_string())?;
    Ok(())
}

#[tauri::command]
#[cfg(windows)]
pub fn hide_lcsc_login(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        window.hide().map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[tauri::command]
#[cfg(windows)]
pub async fn execute_lcsc_browser_command(
    app: AppHandle,
    method: String,
    params: Value,
) -> Result<Value, String> {
    let diagnostics_enabled = std::env::var("BOARDX_RESEARCH_WEBVIEW_DIAGNOSTICS")
        .map(|value| value == "1")
        .unwrap_or(false);
    let started_at = Instant::now();
    let window = get_or_create_window(&app).await?;
    let result = match method.as_str() {
        "Page.enable" | "Runtime.enable" => Ok(Value::Null),
        "Page.navigate" => {
            let url = params
                .get("url")
                .and_then(Value::as_str)
                .ok_or_else(|| "立创商城导航缺少网址。".to_string())?;
            let parsed = url::Url::parse(url).map_err(|error| error.to_string())?;
            let host = parsed.host_str().unwrap_or_default();
            if parsed.scheme() != "https"
                || !(host == "szlcsc.com" || host.ends_with(".szlcsc.com"))
            {
                return Err("筛选器只允许访问立创商城 HTTPS 页面。".to_string());
            }
            window.navigate(parsed).map_err(|error| error.to_string())?;
            Ok(Value::Null)
        }
        "Input.insertText" => {
            let text = params
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| "立创商城输入操作缺少文本。".to_string())?;
            let text_literal = serde_json::to_string(text).map_err(|error| error.to_string())?;
            execute_script(
                &window,
                format!(
                    "(() => {{ const input = document.activeElement; if (!(input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement)) return false; const start = input.selectionStart ?? input.value.length; const end = input.selectionEnd ?? start; const next = input.value.slice(0, start) + {text_literal} + input.value.slice(end); const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set; setter?.call(input, next); input.setSelectionRange(start + {length}, start + {length}); input.dispatchEvent(new Event('input', {{ bubbles: true }})); input.dispatchEvent(new Event('change', {{ bubbles: true }})); return true; }})()",
                    length = text.encode_utf16().count(),
                ),
            )
            .await
        }
        "Input.dispatchKeyEvent" => execute_script(
            &window,
            "(() => { const input = document.activeElement; if (!input) return false; for (const type of ['keydown', 'keyup']) input.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true })); return true; })()".to_string(),
        )
        .await,
        "Runtime.evaluate" => {
            let expression = params
                .get("expression")
                .and_then(Value::as_str)
                .ok_or_else(|| "立创商城页面脚本为空。".to_string())?;
            if expression.len() > 24_000 {
                return Err("立创商城页面脚本超过允许长度。".to_string());
            }
            execute_script(&window, expression.to_string()).await
        }
        _ => Err(format!("不支持的立创商城浏览器操作：{method}")),
    };
    if diagnostics_enabled {
        log::info!(
            "lcsc webview command completed method={method} success={} elapsed_ms={}",
            result.is_ok(),
            started_at.elapsed().as_millis()
        );
    }
    result
}

#[cfg(windows)]
async fn execute_script(window: &WebviewWindow, script: String) -> Result<Value, String> {
    let (sender, receiver) = mpsc::channel::<Result<Value, String>>();
    let callback_sender = sender.clone();
    window
        .with_webview(move |webview| {
            let controller = webview.controller();
            let core = match unsafe { controller.CoreWebView2() } {
                Ok(core) => core,
                Err(error) => {
                    let _ = sender.send(Err(error.to_string()));
                    return;
                }
            };
            let script_text = HSTRING::from(script);
            let completed = Box::new(move |status: windows::core::Result<()>, result: String| {
                let value = status.map_err(|error| error.to_string()).and_then(|()| {
                    serde_json::from_str(&result).map_err(|error| error.to_string())
                });
                let _ = callback_sender.send(value);
                Ok(())
            });
            let operation = ExecuteScriptCompletedHandler::wait_for_async_operation(
                Box::new(move |handler| unsafe {
                    core.ExecuteScript(PCWSTR(script_text.as_ptr()), &handler)
                        .map_err(webview2_com::Error::WindowsError)
                }),
                completed,
            );
            if let Err(error) = operation {
                let _ = sender.send(Err(error.to_string()));
            }
        })
        .map_err(|error| error.to_string())?;

    match tauri::async_runtime::spawn_blocking(move || {
        receiver.recv_timeout(Duration::from_secs(15))
    })
    .await
    .map_err(|error| format!("等待立创商城页面脚本时失败：{error}"))?
    {
        Ok(result) => result,
        Err(mpsc::RecvTimeoutError::Timeout) => {
            Err("Boardx WebView2 页面脚本执行超时。".to_string())
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            Err("Boardx WebView2 页面脚本回调已断开。".to_string())
        }
    }
}

#[cfg(not(windows))]
#[tauri::command]
pub async fn open_lcsc_login(_app: AppHandle) -> Result<(), String> {
    Err("Boardx 立创商城筛选目前仅支持 Windows WebView2。".to_string())
}

#[cfg(not(windows))]
#[tauri::command]
pub fn hide_lcsc_login(_app: AppHandle) -> Result<(), String> {
    Ok(())
}

#[cfg(not(windows))]
#[tauri::command]
pub async fn execute_lcsc_browser_command(
    _app: AppHandle,
    _method: String,
    _params: Value,
) -> Result<Value, String> {
    Err("Boardx 立创商城筛选目前仅支持 Windows WebView2。".to_string())
}
