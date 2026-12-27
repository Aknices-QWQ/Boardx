// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

use futures::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;
use temporalio_macros::{activities, workflow, workflow_methods};
use temporalio_sdk::{
    ActivityOptions, SyncWorkflowContext, WorkflowContext, WorkflowContextView, WorkflowResult,
    activities::{ActivityContext, ActivityError},
};
use temporalio_workflow::RetryPolicy;

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesignResult {
    pub text: String,
    pub plan: String,
    pub stages: DesignStages,
    pub checkpoints: Vec<DesignStageCheckpoint>,
    pub metrics: Vec<Value>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesignStages {
    pub requirements: String,
    pub components: String,
    pub schematic: String,
    pub simulation: String,
    pub pcb: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesignInput {
    pub prompt: String,
    pub workspace_path: String,
    pub eda_project_uuid: Option<String>,
    pub agent_runtime_url: String,
    pub event_callback_url: String,
    pub workflow_id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesignStageInput {
    pub prompt: String,
    pub workspace_path: String,
    pub eda_project_uuid: Option<String>,
    pub agent_runtime_url: String,
    pub event_callback_url: String,
    pub workflow_id: String,
    pub stage: String,
    pub artifacts: DesignStages,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesignStageCheckpoint {
    pub stage: String,
    pub artifact: String,
    pub passed: bool,
    pub retry_count: u32,
    pub verification: Value,
    pub metrics: Vec<Value>,
    pub tool_receipts: Vec<Value>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesignStatus {
    pub status: String,
    pub current_stage: Option<String>,
    pub plan: String,
    pub stages: DesignStages,
    pub checkpoints: Vec<DesignStageCheckpoint>,
    pub metrics: Vec<Value>,
    pub question: Option<Value>,
    pub paused: bool,
    pub result: Option<DesignResult>,
}

#[workflow]
#[derive(Default)]
pub struct DesignWorkflow {
    status: String,
    current_stage: Option<String>,
    plan: String,
    stages: DesignStages,
    checkpoints: Vec<DesignStageCheckpoint>,
    metrics: Vec<Value>,
    question: Option<Value>,
    pause_requested: bool,
    approved: bool,
    result: Option<DesignResult>,
}

#[workflow_methods]
impl DesignWorkflow {
    #[run]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        input: DesignInput,
    ) -> WorkflowResult<DesignResult> {
        ctx.state_mut(|state| state.status = "running".into());
        let mut plan = String::new();
        let mut stages = DesignStages::default();
        let mut checkpoints = Vec::new();
        let mut metrics = Vec::new();

        let planning = DesignStageInput {
            prompt: input.prompt.clone(),
            workspace_path: input.workspace_path.clone(),
            eda_project_uuid: input.eda_project_uuid.clone(),
            agent_runtime_url: input.agent_runtime_url.clone(),
            event_callback_url: input.event_callback_url.clone(),
            workflow_id: input.workflow_id.clone(),
            stage: "planning".into(),
            artifacts: stages.clone(),
        };
        ctx.state_mut(|state| state.current_stage = Some("planning".into()));
        let plan_result = match execute_design_stage(ctx, planning).await {
            Ok(result) => result,
            Err(error) => {
                return Ok(failed_result(
                    ctx,
                    "planning",
                    error,
                    plan,
                    stages,
                    checkpoints,
                    metrics,
                ));
            }
        };
        plan = plan_result.artifact.clone();
        metrics.extend(plan_result.metrics.clone());
        checkpoints.push(plan_result.clone());
        ctx.state_mut(|state| {
            state.plan = plan.clone();
            state.metrics = metrics.clone();
            state.checkpoints = checkpoints.clone();
        });
        if !plan_result.passed {
            return Ok(blocked_result(
                ctx,
                "planning",
                plan_result,
                plan,
                stages,
                checkpoints,
                metrics,
            ));
        }

        for stage in [
            "requirements",
            "components",
            "schematic",
            "simulation",
            "pcb",
            "review",
        ] {
            ctx.state_mut(|state| {
                if state.pause_requested {
                    state.status = "paused".into();
                }
            });
            ctx.wait_condition(|state| !state.pause_requested).await?;
            ctx.state_mut(|state| {
                state.status = "running".into();
                state.current_stage = Some(stage.into());
            });

            let stage_input = DesignStageInput {
                prompt: input.prompt.clone(),
                workspace_path: input.workspace_path.clone(),
                eda_project_uuid: input.eda_project_uuid.clone(),
                agent_runtime_url: input.agent_runtime_url.clone(),
                event_callback_url: input.event_callback_url.clone(),
                workflow_id: input.workflow_id.clone(),
                stage: stage.into(),
                artifacts: stages.clone(),
            };
            let checkpoint = match execute_design_stage(ctx, stage_input).await {
                Ok(result) => result,
                Err(error) => {
                    return Ok(failed_result(
                        ctx,
                        stage,
                        error,
                        plan,
                        stages,
                        checkpoints,
                        metrics,
                    ));
                }
            };
            metrics.extend(checkpoint.metrics.clone());
            checkpoints.push(checkpoint.clone());
            match stage {
                "requirements" => stages.requirements = checkpoint.artifact.clone(),
                "components" => stages.components = checkpoint.artifact.clone(),
                "schematic" => stages.schematic = checkpoint.artifact.clone(),
                "simulation" => stages.simulation = checkpoint.artifact.clone(),
                "pcb" => stages.pcb = checkpoint.artifact.clone(),
                _ => {}
            }
            ctx.state_mut(|state| {
                state.stages = stages.clone();
                state.checkpoints = checkpoints.clone();
                state.metrics = metrics.clone();
                state.question = None;
            });
            if !checkpoint.passed {
                return Ok(blocked_result(
                    ctx,
                    stage,
                    checkpoint,
                    plan,
                    stages,
                    checkpoints,
                    metrics,
                ));
            }
        }

        let review = checkpoints
            .iter()
            .find(|checkpoint| checkpoint.stage == "review")
            .map(|checkpoint| checkpoint.artifact.clone())
            .unwrap_or_default();
        ctx.state_mut(|state| {
            if state.pause_requested {
                state.status = "paused".into();
            }
        });
        ctx.wait_condition(|state| !state.pause_requested).await?;
        let result = DesignResult {
            text: review,
            plan,
            stages,
            checkpoints,
            metrics,
        };
        ctx.state_mut(|state| {
            state.status = "awaiting_approval".into();
            state.current_stage = None;
            state.question = None;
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

    #[signal]
    pub fn pause(&mut self, _ctx: &mut SyncWorkflowContext<Self>, _input: ()) {
        self.pause_requested = true;
        if self.current_stage.is_none() {
            self.status = "paused".into();
        } else {
            self.status = "pausing".into();
        }
    }

    #[signal]
    pub fn resume(&mut self, _ctx: &mut SyncWorkflowContext<Self>, _input: ()) {
        self.pause_requested = false;
        if self.status == "paused" || self.status == "pausing" {
            self.status = "running".into();
        }
    }

    #[signal]
    pub fn question_opened(&mut self, _ctx: &mut SyncWorkflowContext<Self>, question: Value) {
        self.question = Some(question);
        self.status = "awaiting_user".into();
    }

    #[signal]
    pub fn question_closed(&mut self, _ctx: &mut SyncWorkflowContext<Self>, _input: Value) {
        self.question = None;
        if self.status == "awaiting_user" {
            self.status = "running".into();
        }
    }

    #[query]
    pub fn status(&self, _ctx: &WorkflowContextView) -> DesignStatus {
        DesignStatus {
            status: self.status.clone(),
            current_stage: self.current_stage.clone(),
            plan: self.plan.clone(),
            stages: self.stages.clone(),
            checkpoints: self.checkpoints.clone(),
            metrics: self.metrics.clone(),
            question: self.question.clone(),
            paused: self.pause_requested,
            result: self.result.clone(),
        }
    }
}

fn failed_result(
    ctx: &mut WorkflowContext<DesignWorkflow>,
    stage: &str,
    error: String,
    plan: String,
    stages: DesignStages,
    checkpoints: Vec<DesignStageCheckpoint>,
    metrics: Vec<Value>,
) -> DesignResult {
    let result = DesignResult {
        text: format!("阶段 {stage} 执行失败：{error}"),
        plan,
        stages,
        checkpoints,
        metrics,
    };
    ctx.state_mut(|state| {
        state.status = "failed".into();
        state.current_stage = Some(stage.into());
        state.result = Some(result.clone());
    });
    result
}

fn blocked_result(
    ctx: &mut WorkflowContext<DesignWorkflow>,
    stage: &str,
    checkpoint: DesignStageCheckpoint,
    plan: String,
    stages: DesignStages,
    checkpoints: Vec<DesignStageCheckpoint>,
    metrics: Vec<Value>,
) -> DesignResult {
    let result = DesignResult {
        text: format!("阶段 {stage} 未通过质量门，工作流已停在该检查点。"),
        plan,
        stages,
        checkpoints,
        metrics,
    };
    ctx.state_mut(|state| {
        state.status = "stage_blocked".into();
        state.current_stage = Some(checkpoint.stage.clone());
        state.checkpoints = result.checkpoints.clone();
        state.metrics = result.metrics.clone();
        state.stages = result.stages.clone();
        state.result = Some(result.clone());
    });
    result
}

async fn execute_design_stage(
    ctx: &mut WorkflowContext<DesignWorkflow>,
    input: DesignStageInput,
) -> Result<DesignStageCheckpoint, String> {
    ctx.execute_activity(
        DesignActivities::run_design_stage,
        input,
        ActivityOptions::with_start_to_close_timeout(Duration::from_secs(6 * 60 * 60))
            .heartbeat_timeout(Duration::from_secs(60))
            .retry_policy(RetryPolicy::builder().maximum_attempts(2).build())
            .build(),
    )
    .await
    .map_err(|error| format!("{error:?}"))
}

pub struct DesignActivities;

#[activities]
impl DesignActivities {
    #[activity]
    pub async fn run_design_stage(
        ctx: ActivityContext,
        input: DesignStageInput,
    ) -> Result<DesignStageCheckpoint, ActivityError> {
        let request = async {
            let client = reqwest::Client::new();
            let response = client
                .post(format!(
                    "{}/api/designs/stages/stream",
                    input.agent_runtime_url.trim_end_matches('/')
                ))
                .json(&serde_json::json!({
                    "workflowId": input.workflow_id,
                    "stage": input.stage,
                    "prompt": input.prompt,
                    "workspacePath": input.workspace_path,
                    "edaProjectUuid": input.eda_project_uuid,
                    "artifacts": input.artifacts,
                }))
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
                    let event: Value = serde_json::from_str(line)
                        .map_err(|error| std::io::Error::other(error.to_string()))?;
                    capture_stage_result(&event, &mut result)?;
                    events_to_forward.push(event);
                }
                forward_events(&client, &callback_url, events_to_forward).await;
            }
            if !buffered.trim().is_empty() {
                let event: Value = serde_json::from_str(&buffered)
                    .map_err(|error| std::io::Error::other(error.to_string()))?;
                capture_stage_result(&event, &mut result)?;
                forward_events(&client, &callback_url, vec![event]).await;
            }
            result.ok_or_else(|| {
                std::io::Error::other("Pi design stage ended before returning a checkpoint.")
            })
        };
        tokio::pin!(request);
        let mut heartbeat = tokio::time::interval(Duration::from_secs(15));
        loop {
            tokio::select! {
                result = &mut request => return result.map_err(ActivityError::from),
                _ = heartbeat.tick() => {
                    if ctx.is_cancelled() { return Err(ActivityError::cancelled()); }
                    ctx.record_heartbeat(format!("design_stage:{}", input.stage)).await?;
                }
            }
        }
    }
}

fn capture_stage_result(
    event: &Value,
    result: &mut Option<DesignStageCheckpoint>,
) -> Result<(), std::io::Error> {
    match event.get("type").and_then(Value::as_str) {
        Some("stage_done") => {
            *result = Some(
                serde_json::from_value(event.clone())
                    .map_err(|error| std::io::Error::other(error.to_string()))?,
            );
        }
        Some("error") => {
            let message = event
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("Pi design stage failed.");
            return Err(std::io::Error::other(message.to_owned()));
        }
        _ => {}
    }
    Ok(())
}

async fn forward_events(client: &reqwest::Client, callback_url: &str, events: Vec<Value>) {
    if events.is_empty() {
        return;
    }
    let _ = client
        .post(callback_url)
        .json(&serde_json::json!({ "events": events }))
        .send()
        .await;
}

#[cfg(test)]
mod tests {
    use super::{DesignStageCheckpoint, capture_stage_result};
    use serde_json::json;

    #[test]
    fn stage_done_events_restore_checkpoint_and_metrics() {
        let event = json!({
            "type": "stage_done",
            "stage": "components",
            "artifact": "U1 and C1 selection",
            "passed": true,
            "retryCount": 1,
            "verification": { "status": "passed", "method": "quality_model_gate" },
            "metrics": [{ "role": "fast", "modelId": "deepseek-v4-flash", "durationMs": 1200 }],
            "toolReceipts": [{ "toolName": "lcsc_catalog", "isError": false }],
        });
        let mut checkpoint: Option<DesignStageCheckpoint> = None;

        capture_stage_result(&event, &mut checkpoint).expect("stage event should deserialize");
        let checkpoint = checkpoint.expect("stage_done should create a checkpoint");
        assert_eq!(checkpoint.stage, "components");
        assert_eq!(checkpoint.artifact, "U1 and C1 selection");
        assert_eq!(checkpoint.retry_count, 1);
        assert!(checkpoint.passed);
        assert_eq!(checkpoint.metrics.len(), 1);
        assert_eq!(checkpoint.tool_receipts.len(), 1);
    }

    #[test]
    fn stage_error_events_fail_the_activity_parser() {
        let event = json!({ "type": "error", "error": "model pool unavailable" });
        let error = capture_stage_result(&event, &mut None)
            .expect_err("error events must stop this activity");
        assert!(error.to_string().contains("model pool unavailable"));
    }
}
