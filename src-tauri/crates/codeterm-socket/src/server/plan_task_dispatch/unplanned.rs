use serde_json::{json, Value};

use codeterm_service_core::service::ServiceState;
use codeterm_types::launch_failure::{LaunchLedger, LaunchOperation};

use super::super::model_errors::launch_refusal;
use super::super::plan::{emit_plan_changed, plan_rpc_err};
use super::super::JsonRpcError;
use super::{
    dispatch_with_spawn_approval_exemption, invalid_dispatch, owned_str,
    refuse_missing_explicit_cwd, startup_wait_is_recoverable,
};

pub(crate) fn dispatch_unplanned(
    params: &Option<Value>,
    svc: &ServiceState,
    now: u64,
) -> Result<Value, JsonRpcError> {
    dispatch_unplanned_with_spawn(params, svc, now, |svc, spawn_params, ready_tx| {
        svc.spawn_agent_sync_with_ready(spawn_params, ready_tx)
    })
}

pub(super) fn dispatch_unplanned_with_spawn<S>(
    params: &Option<Value>,
    svc: &ServiceState,
    now: u64,
    spawn_agent: S,
) -> Result<Value, JsonRpcError>
where
    S: FnOnce(
        &ServiceState,
        codeterm_service_core::service::SpawnAgentParams,
        Option<tokio::sync::oneshot::Sender<Result<(), String>>>,
    ) -> Result<codeterm_service_core::service::SpawnResult, String>,
{
    let p = params.as_ref();
    let reason = owned_str(p, "reason")
        .map(|reason| reason.trim().to_string())
        .filter(|reason| !reason.is_empty())
        .ok_or_else(|| invalid_dispatch("--unplanned requires a non-empty --reason"))?;
    if p.is_some_and(|params| {
        params
            .get("placement")
            .is_some_and(|placement| !placement.is_null() && placement != "isolated_lane")
            || params.get("canonical_writer").is_some()
            || params.get("authorized_gates").is_some()
    }) {
        return Err(invalid_dispatch(
            "unplanned Worker dispatch always uses an isolated lane: placement, canonical_writer and authorized_gates are refused",
        ));
    }
    refuse_missing_explicit_cwd(owned_str(p, "cwd").as_deref())?;
    let plan_id = super::super::plan_refs::resolve_plan(&svc.plan_store, params).map_err(|_| {
        invalid_dispatch(
            "unplanned Worker dispatch requires a bound Team Plan; set the Team goal first",
        )
    })?;
    let brief = owned_str(p, "brief").unwrap_or_default();
    let task_body = if brief.trim().is_empty() {
        format!("Complete the unplanned work: {reason}")
    } else {
        brief.clone()
    };
    let acceptance = task_body.clone();
    let caller = codeterm_service_core::service::AuthenticatedPlanCaller {
        tab_id: owned_str(p, "caller_tab_id"),
        session_id: owned_str(p, "session_id"),
        binding_nonce: owned_str(p, "session_binding_nonce"),
    };
    svc.authorize_plan_orchestrator(&plan_id, &caller)
        .map_err(|error| {
            crate::server::plan_task_authority::execution_authority_error(
                error,
                Some("plan_orchestrator_authorization_required"),
            )
        })?;
    let parent_task_id = caller
        .tab_id
        .as_deref()
        .map(|tab| svc.plan_store.assigned_task_binding_projection(tab))
        .transpose()
        .map_err(super::super::plan::plan_rpc_err)?
        .flatten()
        .filter(|binding| binding.plan_id == plan_id)
        .map(|binding| binding.task_id);
    let section_id = match svc
        .plan_store
        .unplanned_task_section_projection(&plan_id, parent_task_id.as_deref())
        .map_err(|error| match error {
            codeterm_service_core::service::plan::PlanError::NotFound => JsonRpcError {
                code: -32004,
                message: "unplanned task plan disappeared before creation".into(),
                data: Some(json!({ "type": "plan_not_found" })),
            },
            error => plan_rpc_err(error),
        })? {
        Some(section_id) => section_id,
        None => svc
            .plan_store
            .add_section(
                &plan_id,
                "Unplanned work",
                "Urgent work dispatched outside the planned task list.",
                None,
                &[],
                None,
                None,
                now,
            )
            .map_err(plan_rpc_err)?,
    };
    let mut tags: Vec<String> = p
        .and_then(|params| params.get("tags"))
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(|error| invalid_dispatch(&format!("invalid --tag values: {error}")))?
        .unwrap_or_default();
    tags.push("unplanned".into());
    let work_facet = svc
        .plan_store
        .plan_work_facet_projection(&plan_id)
        .map_err(plan_rpc_err)?;
    let inferred_work = codeterm_types::plan::work_facet::infer_work_tag(
        work_facet.then_some("work"),
        &mut tags,
        &task_body,
    );
    let task_id = svc
        .plan_store
        .add_task(
            &plan_id,
            codeterm_service_core::service::plan::NewTask {
                name: reason.to_string(),
                kind: "unplanned".into(),
                body: task_body,
                executor_role: Some("Worker".into()),
                parent_task_id,
                tags,
                section_ids: vec![section_id],
                acceptance_criteria: vec![acceptance.clone()],
                correctness: Some(acceptance),
                test_plan: Some(
                    "The Orchestrator verifies the reported result against the brief.".into(),
                ),
                ..Default::default()
            },
            now,
        )
        .map_err(plan_rpc_err)?;
    let mut dispatch_params = p.cloned().unwrap_or_default();
    dispatch_params["plan_id"] = json!(plan_id.clone());
    dispatch_params["task_id"] = json!(task_id.clone());
    dispatch_params["execution_intent"] = json!("mutating");
    dispatch_params["placement"] = json!("lane");
    let mut ledger = LaunchLedger::new(LaunchOperation::dispatch_from_params(Some(
        &dispatch_params,
    )));
    let dispatched = dispatch_with_spawn_approval_exemption(
        &Some(dispatch_params),
        svc,
        now,
        Some(&task_id),
        spawn_agent,
        || {},
        &mut ledger,
    );
    // The failed dispatch takes its task with it, so rerunning `plan task dispatch` cannot work.
    ledger.recover_with(format!("domios plan get {plan_id}"));
    let dispatched = dispatched.map_err(|error| launch_refusal(error, &ledger));
    if let Err(error) = &dispatched {
        if !startup_wait_is_recoverable(error) {
            if let Err(cleanup_error) = svc.plan_store.rm_task(&plan_id, &task_id, now) {
                let refusal = JsonRpcError {
                    code: error.code,
                    message: format!(
                        "{}; unplanned task cleanup failed: {cleanup_error}",
                        error.message
                    ),
                    data: Some(json!({
                        "type": "unplanned_dispatch_rollback_failed",
                        "dispatch_error": error.data,
                        "orphan_task": { "plan_id": plan_id, "task_id": task_id },
                        "cleanup_error": cleanup_error.to_string(),
                    })),
                };
                ledger.recover_with(format!("domios plan task rm {plan_id} {task_id} --yes"));
                return Err(launch_refusal(refusal, &ledger));
            }
        }
    }
    emit_plan_changed(svc, &plan_id);
    dispatched.map(|mut result| {
        if let Some(tag) = inferred_work {
            result["warnings"] = json!([format!(
                "WARNING: inferred {tag}; pass --tag explicitly to override"
            )]);
        }
        result
    })
}
