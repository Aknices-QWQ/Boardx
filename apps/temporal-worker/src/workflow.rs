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
    pub agent_runtime_url: String,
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
            let response = reqwest::Client::new()
                .post(format!(
                    "{}/api/designs",
                    input.agent_runtime_url.trim_end_matches('/')
                ))
                .json(&serde_json::json!({ "prompt": input.prompt }))
                .send()
                .await?
                .error_for_status()?;
            response.json::<DesignResult>().await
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
