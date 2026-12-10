use futures::StreamExt;
use serde::{Deserialize, Serialize};
use std::time::Duration;
use temporalio_macros::{activities, workflow, workflow_methods};
use temporalio_sdk::{
    ActivityOptions, SyncWorkflowContext, WorkflowContext, WorkflowContextView, WorkflowResult,
    activities::{ActivityContext, ActivityError},
};

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct DesignResult {
    pub text: String,
    pub stages: DesignStages,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct DesignStages {
    pub requirements: String,
    pub components: String,
    pub schematic: String,
    pub simulation: String,
    pub pcb: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DesignInput {
    pub prompt: String,
    pub workspace_path: String,
    pub agent_runtime_url: String,
    pub event_callback_url: String,
    pub workflow_id: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct DesignStatus {
    pub status: String,
    pub result: Option<DesignResult>,
}

#[workflow]
#[derive(Default)]
pub struct DesignWorkflow {
    status: String,
    result: Option<DesignResult>,
    approved: bool,
}

#[workflow_methods]
impl DesignWorkflow {
    #[run]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: DesignInput,
    ) -> WorkflowResult<DesignResult> {
        ctx.state_mut(|state| state.status = "running".into());
        let result = ctx
            .execute_activity(
                DesignActivities::run_design_graph,
                input,
                ActivityOptions::with_start_to_close_timeout(Duration::from_secs(6 * 60 * 60))
                    .heartbeat_timeout(Duration::from_secs(60))
                    .build(),
            )
            .await?;
        ctx.state_mut(|state| {
            state.status = "awaiting_approval".into();
            state.result = Some(result.clone());
        });
        ctx.wait_condition(|state| state.approved).await?;
        ctx.state_mut(|state| state.status = "completed".into());
        Ok(result)
    }

    #[signal]
    pub fn approve(&mut self, _ctx: &mut SyncWorkflowContext<Self>, _input: ()) {
        self.approved = true;
    }

    #[query]
    pub fn status(&self, _ctx: &WorkflowContextView) -> DesignStatus {
        DesignStatus {
            status: self.status.clone(),
            result: self.result.clone(),
        }
    }
}

pub struct DesignActivities;

#[activities]
impl DesignActivities {
    #[activity]
    pub async fn run_design_graph(
        ctx: ActivityContext,
        input: DesignInput,
    ) -> Result<DesignResult, ActivityError> {
        let request = async {
            let client = reqwest::Client::new();
            let response = client
                .post(format!(
                    "{}/api/designs/stream",
                    input.agent_runtime_url.trim_end_matches('/')
                ))
                .json(&serde_json::json!({ "prompt": input.prompt, "workspacePath": input.workspace_path }))
                .send()
                .await
                .map_err(|error| std::io::Error::other(error.to_string()))?
                .error_for_status()
                .map_err(|error| std::io::Error::other(error.to_string()))?;
            let mut body_stream = response.bytes_stream();
            let mut buffered = String::new();
            let mut result = None;
            let callback_url = format!(
                "{}/workflows/{}/events",
                input.event_callback_url.trim_end_matches('/'),
                input.workflow_id
            );

            while let Some(chunk) = body_stream.next().await {
                let chunk = chunk.map_err(|error| std::io::Error::other(error.to_string()))?;
                buffered.push_str(&String::from_utf8_lossy(&chunk));
                let lines = buffered.split('\n').map(str::to_owned).collect::<Vec<_>>();
                buffered = lines.last().cloned().unwrap_or_default();
                let mut events_to_forward = Vec::new();
                for line in lines.iter().take(lines.len().saturating_sub(1)) {
                    if line.trim().is_empty() {
                        continue;
                    }
                    let event: serde_json::Value = serde_json::from_str(line)
                        .map_err(|error| std::io::Error::other(error.to_string()))?;
                    match event.get("type").and_then(serde_json::Value::as_str) {
                        Some("done") => {
                            result = Some(
                                serde_json::from_value::<DesignResult>(event.clone())
                                    .map_err(|error| std::io::Error::other(error.to_string()))?,
                            );
                        }
                        Some("error") => {
                            let message = event
                                .get("error")
                                .and_then(serde_json::Value::as_str)
                                .unwrap_or("Pi design stream failed.");
                            return Err(std::io::Error::other(message.to_owned()));
                        }
                        _ => {}
                    }
                    events_to_forward.push(event);
                }
                if !events_to_forward.is_empty() {
                    let _ = client
                        .post(&callback_url)
                        .json(&serde_json::json!({ "events": events_to_forward }))
                        .send()
                        .await;
                }
            }
            if !buffered.trim().is_empty() {
                let event: serde_json::Value = serde_json::from_str(&buffered)
                    .map_err(|error| std::io::Error::other(error.to_string()))?;
                let _ = client
                    .post(&callback_url)
                    .json(&serde_json::json!({ "events": [event.clone()] }))
                    .send()
                    .await;
                if event.get("type").and_then(serde_json::Value::as_str) == Some("done") {
                    result = Some(
                        serde_json::from_value::<DesignResult>(event.clone())
                            .map_err(|error| std::io::Error::other(error.to_string()))?,
                    );
                }
            }
            result.ok_or_else(|| {
                std::io::Error::other("Pi design stream ended before returning a result.")
            })
        };
        tokio::pin!(request);
        let mut heartbeat = tokio::time::interval(Duration::from_secs(15));
        loop {
            tokio::select! {
                result = &mut request => return result.map_err(ActivityError::from),
                _ = heartbeat.tick() => {
                    if ctx.is_cancelled() { return Err(ActivityError::cancelled()); }
                    ctx.record_heartbeat("langgraph_design_running").await?;
                }
            }
        }
    }
}
