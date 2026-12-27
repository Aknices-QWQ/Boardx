// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

use serde_json::{Value, json};
use tauri::AppHandle;
use tauri::Emitter;

#[cfg(windows)]
use tauri::{WebviewUrl, WebviewWindowBuilder};
#[cfg(windows)]
static NEXT_WINDOW: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(1);
#[cfg(windows)]
static SEARCH_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[tauri::command]
pub fn research_proxy_state() -> Result<Value, String> {
    #[cfg(windows)]
    return crate::window_pair::research_proxy_state();
    #[cfg(not(windows))]
    Err("系统代理状态需要 Windows。".into())
}

#[tauri::command]
pub async fn execute_research_search(
    app: AppHandle,
    command_id: String,
    service: String,
    query: String,
    probe: bool,
) -> Result<Value, String> {
    #[cfg(not(windows))]
    {
        let _ = (app, command_id, service, query, probe);
        return Err("搜索需要 Windows WebView2。".into());
    }
    #[cfg(windows)]
    {
        {
            let _search_guard = SEARCH_LOCK
                .lock()
                .map_err(|_| "搜索窗口状态不可用。".to_string())?;
        }
        let base = match service.as_str() {
            "tavily" if probe => "https://api.tavily.com/",
            "jina" if probe => "https://s.jina.ai/",
            "duckduckgo" => "https://html.duckduckgo.com/html/",
            "baidu" => "https://www.baidu.com/s",
            "bing" => "https://cn.bing.com/search",
            _ => return Err("未知搜索服务。".into()),
        };
        if query.len() > 1200 {
            return Err("检索词过长。".into());
        }
        let mut url = tauri::Url::parse(base).map_err(|e| e.to_string())?;
        let proxy_url = url.to_string();
        let proxy = tauri::async_runtime::spawn_blocking(move || {
            crate::window_pair::resolve_system_proxy_for_url(&proxy_url)
        })
        .await
        .map_err(|e| e.to_string())??;
        if matches!(service.as_str(), "tavily" | "jina") {
            return Ok(json!({"results": [], "proxy": proxy}));
        }
        url.query_pairs_mut().append_pair(
            if service == "baidu" { "wd" } else { "q" },
            if probe { "NE555 datasheet" } else { &query },
        );
        if service == "bing" {
            url.query_pairs_mut().append_pair("mkt", "zh-CN");
        }
        let (sender, receiver) = std::sync::mpsc::channel::<Result<tauri::WebviewWindow, String>>();
        let window_app = app.clone();
        let window_label = format!(
            "research-search-{}",
            NEXT_WINDOW.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        );
        app.run_on_main_thread(move || {
            let result = {
                WebviewWindowBuilder::new(&window_app, window_label, WebviewUrl::External(url))
                    .title("Boardx 资料搜索")
                    .visible(false)
                    .incognito(true)
                    .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                    .on_navigation(|destination| {
                        let host = destination.host_str().unwrap_or_default();
                        destination.scheme() == "https"
                            && ["duckduckgo.com", "baidu.com", "bing.com"]
                                .iter()
                                .any(|domain| {
                                    host == *domain || host.ends_with(&format!(".{domain}"))
                                })
                    })
                    .build()
                    .map_err(|e| e.to_string())
            };
            let _ = sender.send(result);
        })
        .map_err(|e| e.to_string())?;
        let window = tauri::async_runtime::spawn_blocking(move || {
            receiver
                .recv_timeout(std::time::Duration::from_secs(10))
                .map_err(|error| format!("搜索窗口未能启动：{error}"))?
        })
        .await
        .map_err(|error| error.to_string())??;
        let expected_host = tauri::Url::parse(base)
            .unwrap()
            .host_str()
            .unwrap()
            .to_string();
        let host_literal = serde_json::to_string(&expected_host).unwrap();
        let script = format!(
            r#"(() => {{
            if ((location.hostname !== {host_literal} && !({host_literal} === 'cn.bing.com' && location.hostname === 'www.bing.com')) || document.readyState !== 'complete') return null;
            const text = document.body?.innerText || '';
            if (/ERR_(?:PROXY|CONNECTION|NAME|TIMED|TUNNEL)|无法访问此网站|无法连接/.test(text)) return {{error:'network'}};
            if (document.querySelector('form[action*="anomaly"], iframe[src*="captcha"], input[name*="captcha"], input[id*="captcha"], [class*="captcha"]') || /请输入验证码|请完成验证|请进行人机验证|请验证您是人类|安全检查|unusual traffic|bots use DuckDuckGo|verify you are human|confirm you are not a robot|complete the security check|press and hold/i.test(text)) return {{error:'challenge'}};
            const nodes = document.querySelectorAll('.result, .result-op, .c-container, .b_algo');
            const results = [...nodes].flatMap(node => {{
                const a = node.querySelector('a.result__a, h3 a, h2 a');
                if (!a) return [];
                let url = a.href;
                try {{ const parsed = new URL(url); url = parsed.searchParams.get('uddg') || url; }} catch {{ return []; }}
                if (!/^https?:/.test(url)) return [];
                const snippet = node.querySelector('.result__snippet, .c-abstract, .b_caption p, [class*="content-right"]');
                return [{{title:a.textContent.trim(),url,snippet:(snippet?.innerText || node.innerText).slice(0,1200)}}];
            }}).slice(0,10);
            return {{results, empty: !!document.querySelector('.no-results, .b_no') || /没有找到相关结果|没有找到与|No results found/i.test(text)}};
        }})()"#
        );
        let outcome = async {
            use std::time::{Duration, Instant};
            let deadline = Instant::now() + Duration::from_secs(14);
            while let Some(remaining) = deadline.checked_duration_since(Instant::now()) {
                let (sender, receiver) = std::sync::mpsc::channel::<String>();
                let evaluation_window = window.clone();
                let evaluation_script = script.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    evaluation_window.eval_with_callback(evaluation_script, move |value| {
                        let _ = sender.send(value);
                    })
                })
                .await
                .map_err(|error| error.to_string())?
                .map_err(|error| error.to_string())?;
                let value = tauri::async_runtime::spawn_blocking(move || {
                    let value = receiver.recv_timeout(remaining).ok()?;
                    std::thread::sleep(Duration::from_millis(250));
                    serde_json::from_str::<Value>(&value).ok()
                })
                .await
                .map_err(|error| error.to_string())?
                .unwrap_or(Value::Null);
                if let Some(error) = value.get("error").and_then(Value::as_str) {
                    if error == "challenge" {
                        let show_window = window.clone();
                        let show_app = app.clone();
                        let (show_sender, show_receiver) = std::sync::mpsc::channel();
                        app.run_on_main_thread(move || {
                            let _ = show_sender.send(show_window.show());
                        }).map_err(|error| error.to_string())?;
                        tauri::async_runtime::spawn_blocking(move || show_receiver.recv_timeout(Duration::from_secs(5)))
                            .await.map_err(|error| error.to_string())?
                            .map_err(|error| error.to_string())?
                            .map_err(|error| error.to_string())?;
                        let _ = show_app.emit("research-verification-required", json!({"commandId": command_id, "service": service, "query": query}));
                        let mut challenge_detected = true;
                        let verification_deadline = Instant::now() + Duration::from_secs(60);
                        while Instant::now() < verification_deadline {
                            tauri::async_runtime::spawn_blocking(|| std::thread::sleep(Duration::from_millis(500)))
                                .await.map_err(|error| error.to_string())?;
                            let (sender, receiver) = std::sync::mpsc::channel::<String>();
                            let evaluation_window = window.clone();
                            let evaluation_script = script.clone();
                            tauri::async_runtime::spawn_blocking(move || evaluation_window.eval_with_callback(evaluation_script, move |value| { let _ = sender.send(value); }))
                                .await.map_err(|error| error.to_string())?.map_err(|error| error.to_string())?;
                            let completion = tauri::async_runtime::spawn_blocking(move || receiver.recv_timeout(Duration::from_secs(2)).ok().and_then(|value| serde_json::from_str::<Value>(&value).ok()))
                                .await.map_err(|error| error.to_string())?.unwrap_or(Value::Null);
                            if completion.get("error").and_then(Value::as_str) != Some("challenge") {
                                let results = completion.get("results").cloned().unwrap_or(json!([]));
                                if results.as_array().is_some_and(|items| !items.is_empty()) || completion.get("empty").and_then(Value::as_bool) == Some(true) {
                                    let _ = show_app.emit("research-verification-ended", json!({"commandId": command_id}));
                                    return Ok(json!({"results":results,"proxy":null}));
                                }
                                challenge_detected = false;
                                break;
                            }
                        }
                        let _ = show_app.emit("research-verification-ended", json!({"commandId": command_id}));
                        return Ok(json!({"results": [], "proxy": null, "error": if challenge_detected { "challenge_timeout" } else { "network" }}));
                    }
                    return Ok(json!({"results": [], "proxy": null, "error": error}));
                }
                let results = value.get("results").cloned().unwrap_or(json!([]));
                if value.get("empty").and_then(Value::as_bool) == Some(true)
                    || results.as_array().is_some_and(|items| !items.is_empty())
                {
                    return Ok(json!({"results": results, "proxy": null}));
                }
            }
            Ok(json!({"results": [], "proxy": null, "error": "network"}))
        }
        .await;
        if outcome
            .as_ref()
            .ok()
            .and_then(|value| value.get("error"))
            .and_then(Value::as_str)
            != Some("challenge")
        {
            let destroy_window = window.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || destroy_window.destroy()).await;
        }
        outcome
    }
}
