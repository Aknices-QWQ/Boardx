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
}

#[derive(Serialize)]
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
                agent_runtime_url: state.agent_runtime_url,
                event_callback_url: state.event_callback_url,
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
    let mut workflows = state.workflow_events.lock().await;
    let events = workflows.entry(id).or_default();
    events.extend(event.events);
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
