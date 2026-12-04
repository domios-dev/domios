//! Attempt state for `agent spawn` refusals past preflight, shared by the socket and REST entries.
//! Lookups run only on the failure path.

use codeterm_types::launch_failure::{AttemptState, LaunchLedger, LaunchOperation};

use crate::service::{ServiceContext, SpawnAgentParams};

/// The ledger of one `agent spawn` and the task it names, if any.
#[derive(Clone)]
pub struct AgentSpawnLedger {
    pub ledger: LaunchLedger,
    task: Option<(Option<String>, String)>,
}

impl AgentSpawnLedger {
    pub fn new(params: &SpawnAgentParams) -> Self {
        let task = super::spawn_plan_task::worker_spawn_plan_task_ref(params)
            .map(str::to_string)
            .or_else(|| params.task_id.clone())
            .map(|task| (params.plan_id.clone(), task));
        Self {
            ledger: LaunchLedger::new(LaunchOperation::Spawn {
                provider: params.agent.clone(),
            }),
            task,
        }
    }

    /// The spawn itself failed: a task-bound one may have left its attempt behind.
    pub fn spawn_failed(&mut self, svc: &ServiceContext) {
        self.ledger.at("agent spawn");
        let Some((plan, task)) = self.task.as_ref() else {
            return;
        };
        let owner = svc
            .plan_store
            .resolve_task_ref(plan.as_deref(), task)
            .and_then(|resolved| {
                let owner = svc
                    .plan_store
                    .dispatch_startup_owner_candidate(&resolved.plan_id, &resolved.task_id)?;
                Ok(owner.map(|owner| (resolved, owner.attempt_id)))
            });
        match owner {
            Ok(Some((resolved, attempt))) => {
                let command = format!(
                    "domios plan task attempt {} {} {attempt}",
                    resolved.plan_id, resolved.task_id
                );
                self.ledger.attempt(AttemptState::Uncertain(attempt));
                self.ledger.recover_with(command);
            }
            Ok(None) => {}
            Err(error) => {
                log::warn!("[spawn-failure] task attempt lookup failed task={task}: {error}");
                self.ledger
                    .attempt(AttemptState::Uncertain("unknown".into()));
                self.ledger.recover_with(format!("domios task show {task}"));
            }
        }
    }

    pub fn bound_attempt(svc: &ServiceContext, tab_id: &str) -> Option<String> {
        svc.mux.read().get_tab(tab_id).and_then(|tab| {
            tab.task_binding
                .as_ref()
                .and_then(|binding| binding.attempt_id.clone())
        })
    }

    /// Delivery was never confirmed and the Tab was closed again; `attempt` was bound to it.
    pub fn delivery_failed(&mut self, attempt: Option<String>) {
        self.ledger.at("task delivery acknowledgement");
        if let Some(attempt) = attempt {
            self.ledger.attempt(AttemptState::Uncertain(attempt));
            let command = match self.task.as_ref() {
                Some((_, task)) => format!("domios task show {task}"),
                None => "domios tab list".into(),
            };
            self.ledger.recover_with(command);
        }
    }

    /// The Tab exists and its launch then failed.
    pub fn launch_failed(&mut self, svc: &ServiceContext, tab_id: &str) {
        self.ledger.at("agent launch after the Tab was created");
        if let Some(attempt) = Self::bound_attempt(svc, tab_id) {
            self.ledger.attempt(AttemptState::Created(attempt));
        }
        self.ledger
            .recover_with(format!("domios tab get-text --tab {tab_id}"));
    }
}
