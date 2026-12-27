// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

mod workflow;

use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{HeaderValue, Method, StatusCode, header},
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, env, net::SocketAddr, sync::Arc};
use temporalio_client::{
    Client, ClientOptions, Connection, WorkflowQueryOptions, WorkflowSignalOptions,
    WorkflowStartOptions, envconfig::LoadClientConfigProfileOptions,
};
use temporalio_sdk::{Runtime, Worker, WorkerOptions};
use tokio::sync::Mutex;
use tower_http::cors::CorsLayer;
use uuid::Uuid;
use workflow::{DesignActivities, DesignInput, DesignWorkflow};

#[derive(Clone)]
struct AppState {
    client: Client,
    task_queue: String,
    agent_runtime_url: String,
    event_callback_url: String,
    workflow_events: Arc<Mutex<HashMap<String, Vec<serde_json::Value>>>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartRequest {
    prompt: String,
    #[serde(default)]
    workspace_path: String,
    #[serde(default)]
    eda_project_uuid: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StartResponse {
    workflow_id: String,
    status: &'static str,
}

#[derive(Deserialize)]
struct EventQuery {
    after: Option<usize>,
}

#[derive(Deserialize)]
struct WorkflowEvent {
    events: Vec<serde_json::Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AnswerRequest {
    question_id: String,
    answers: Vec<serde_json::Value>,
    supplement: String,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let runtime = Runtime::from_current_tokio(Default::default())?;
    let (connection_options, client_options) =
        ClientOptions::load_from_config(LoadClientConfigProfileOptions::default())?;
    let connection = Connection::connect(connection_options).await?;
    let client = Client::new(connection, client_options)?;
    let task_queue =
        env::var("TEMPORAL_TASK_QUEUE").unwrap_or_else(|_| "forge-hardware-design".into());
    let worker_options = WorkerOptions::new(task_queue.clone())
        .register_workflow::<DesignWorkflow>()?
        .register_activities(DesignActivities)
        .build();
    let mut worker = Worker::new(&runtime, client.clone(), worker_options)?;

    let state = AppState {
        client,
        task_queue,
        agent_runtime_url: env::var("AGENT_RUNTIME_URL")
            .unwrap_or_else(|_| "http://127.0.0.1:4180".into()),
        event_callback_url: env::var("TEMPORAL_EVENT_CALLBACK_URL")
            .unwrap_or_else(|_| "http://127.0.0.1:4181".into()),
        workflow_events: Arc::new(Mutex::new(HashMap::new())),
    };
    let app = Router::new()
        .route("/health", get(health))
        .route("/workflows", post(start_workflow))
        .route("/workflows/{id}", get(workflow_status))
        .route(
            "/workflows/{id}/events",
            get(workflow_events).post(record_workflow_event),
        )
        .route("/workflows/{id}/approve", post(approve_workflow))
        .route("/workflows/{id}/pause", post(pause_workflow))
        .route("/workflows/{id}/resume", post(resume_workflow))
        .route("/workflows/{id}/answer", post(answer_workflow))
        .layer(
            CorsLayer::new()
                .allow_origin([
                    HeaderValue::from_static("http://127.0.0.1:1420"),
                    HeaderValue::from_static("http://localhost:1420"),
                    HeaderValue::from_static("tauri://localhost"),
                    HeaderValue::from_static("http://tauri.localhost"),
                ])
                .allow_methods([Method::GET, Method::POST])
                .allow_headers([header::CONTENT_TYPE]),
        )
        .with_state(state);
    let address: SocketAddr = env::var("TEMPORAL_HTTP_BIND")
        .unwrap_or_else(|_| "127.0.0.1:4181".into())
        .parse()?;
    let listener = tokio::net::TcpListener::bind(address).await?;
    println!("Temporal worker listening on {address}");

    tokio::select! {
        result = worker.run() => result?,
        result = axum::serve(listener, app) => result?,
    }
    Ok(())
}

async fn health() -> Json<serde_json::Value> {
    Json(serde_json::json!({ "status": "ready", "runtime": "temporal" }))
}

async fn start_workflow(
    State(state): State<AppState>,
    Json(request): Json<StartRequest>,
) -> Result<(StatusCode, Json<StartResponse>), (StatusCode, String)> {
    let prompt = request.prompt.trim();
    if prompt.is_empty() || prompt.len() > 16000 {
        return Err((
            StatusCode::BAD_REQUEST,
            "任务描述长度必须为 1 到 16000 个字符。".into(),
        ));
    }
    let workflow_id = Uuid::new_v4().to_string();
    state
        .client
        .start_workflow(
            DesignWorkflow::default(),
            DesignInput {
                prompt: prompt.to_owned(),
                workspace_path: request.workspace_path,
                eda_project_uuid: request.eda_project_uuid,
                agent_runtime_url: state.agent_runtime_url.clone(),
                event_callback_url: state.event_callback_url.clone(),
                workflow_id: workflow_id.clone(),
            },
            WorkflowStartOptions::new(state.task_queue, workflow_id.clone()).build(),
        )
        .await
        .map_err(|error| (StatusCode::BAD_GATEWAY, error.to_string()))?;
    Ok((
        StatusCode::ACCEPTED,
        Json(StartResponse {
            workflow_id,
            status: "running",
        }),
    ))
}

async fn workflow_events(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<EventQuery>,
) -> Json<serde_json::Value> {
    let events = state.workflow_events.lock().await;
    let items = events.get(&id).map(Vec::as_slice).unwrap_or_default();
    let cursor = items.len();
    let after = query.after.unwrap_or(0).min(cursor);
    Json(serde_json::json!({
        "events": items.iter().enumerate().skip(after).map(|(index, event)| serde_json::json!({ "cursor": index + 1, "event": event })).collect::<Vec<_>>(),
        "cursor": cursor,
    }))
}

async fn record_workflow_event(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(event): Json<WorkflowEvent>,
) -> StatusCode {
    for item in &event.events {
        let handle = state
            .client
            .get_workflow_handle::<DesignWorkflow>(id.clone());
        match item.get("type").and_then(serde_json::Value::as_str) {
            Some("user_question") => {
                if let Some(question) = item.get("request") {
                    let _ = handle
                        .signal(
                            DesignWorkflow::question_opened,
                            question.clone(),
                            WorkflowSignalOptions::default(),
                        )
                        .await;
                }
            }
            Some("user_question_closed") => {
                let _ = handle
                    .signal(
                        DesignWorkflow::question_closed,
                        item.clone(),
                        WorkflowSignalOptions::default(),
                    )
                    .await;
            }
            _ => {}
        }
    }
    let mut workflows = state.workflow_events.lock().await;
    let events = workflows.entry(id).or_default();
    let remaining = 20_000usize.saturating_sub(events.len());
    events.extend(event.events.into_iter().take(remaining));
    StatusCode::ACCEPTED
}

async fn workflow_status(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<workflow::DesignStatus>, (StatusCode, String)> {
    let handle = state.client.get_workflow_handle::<DesignWorkflow>(id);
    let status = handle
        .query(DesignWorkflow::status, (), WorkflowQueryOptions::default())
        .await
        .map_err(|error| (StatusCode::NOT_FOUND, error.to_string()))?;
    Ok(Json(status))
}

async fn approve_workflow(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let handle = state.client.get_workflow_handle::<DesignWorkflow>(id);
    handle
        .signal(
            DesignWorkflow::approve,
            (),
            WorkflowSignalOptions::default(),
        )
        .await
        .map_err(|error| (StatusCode::NOT_FOUND, error.to_string()))?;
    Ok(Json(serde_json::json!({ "status": "approved" })))
}

async fn pause_workflow(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let handle = state.client.get_workflow_handle::<DesignWorkflow>(id);
    handle
        .signal(DesignWorkflow::pause, (), WorkflowSignalOptions::default())
        .await
        .map_err(|error| (StatusCode::NOT_FOUND, error.to_string()))?;
    Ok(Json(serde_json::json!({ "status": "pausing" })))
}

async fn resume_workflow(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let handle = state.client.get_workflow_handle::<DesignWorkflow>(id);
    handle
        .signal(DesignWorkflow::resume, (), WorkflowSignalOptions::default())
        .await
        .map_err(|error| (StatusCode::NOT_FOUND, error.to_string()))?;
    Ok(Json(serde_json::json!({ "status": "running" })))
}

async fn answer_workflow(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(answer): Json<AnswerRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    if Uuid::parse_str(&id).is_err()
        || Uuid::parse_str(&answer.question_id).is_err()
        || answer.supplement.len() > 2000
        || answer.answers.len() > 8
    {
        return Err((StatusCode::BAD_REQUEST, "询问答复格式无效。".into()));
    }
    let response = reqwest::Client::new()
        .post(format!(
            "{}/api/designs/tasks/{}/questions/{}/resolve",
            state.agent_runtime_url.trim_end_matches('/'),
            id,
            answer.question_id
        ))
        .json(&serde_json::json!({
            "answers": answer.answers,
            "supplement": answer.supplement,
        }))
        .send()
        .await
        .map_err(|error| (StatusCode::BAD_GATEWAY, error.to_string()))?;
    if response.status() == StatusCode::ACCEPTED {
        return Ok(Json(serde_json::json!({ "status": "answered" })));
    }
    let status = if response.status().is_client_error() {
        response.status()
    } else {
        StatusCode::BAD_GATEWAY
    };
    let message = response
        .text()
        .await
        .unwrap_or_else(|_| "Pi Runtime 未能接收询问答复。".into());
    Err((status, message))
}
