use codeterm_orchestration::TeamExt;
use serde_json::Value;

use codeterm_service_core::multiplexer::commands::MuxState;
use codeterm_service_core::service::{ServiceState, TeamPlanError};

use super::plan::plan_rpc_err;
use super::{get_string_param, opt_string_param, JsonRpcError};

pub(super) fn team_plan_rpc_err(error: TeamPlanError) -> JsonRpcError {
    match error {
        TeamPlanError::Team(message) => JsonRpcError {
            code: -32602,
            message,
            data: None,
        },
        TeamPlanError::Plan(error) => plan_rpc_err(error),
    }
}

fn close_team_rpc_error(message: String) -> JsonRpcError {
    let data = codeterm_service_core::service::close_inventory_error_data(&message);
    JsonRpcError {
        code: if data.is_some() { -32000 } else { -32602 },
        message: data
            .as_ref()
            .and_then(|data| data.get("message"))
            .and_then(Value::as_str)
            .unwrap_or(&message)
            .to_string(),
        data,
    }
}

pub(super) fn dispatch(
    method: &str,
    params: &Option<Value>,
    mux: &MuxState,
    svc: &ServiceState,
) -> Result<Value, JsonRpcError> {
    match method {
        "team.list" => {
            let team_ids: Vec<String> = mux
                .read()
                .list_teams()
                .into_iter()
                .map(|team| team.id)
                .collect();
            let plans = active_team_plans(svc, team_ids)?;
            let mux = mux.read();
            let teams = mux
                .list_teams()
                .into_iter()
                .map(|mut team| {
                    team.lifecycle = lifecycle_for_team(&team, &plans);
                    team
                })
                .collect::<Vec<_>>();
            Ok(serde_json::json!({ "teams": teams }))
        }
        "team.show" => {
            let team_id = get_string_param(params, "team_id")?;
            let plans = active_team_plans(svc, vec![team_id.clone()])?;
            let mux = mux.read();
            let mut team = mux.get_team(&team_id).cloned().ok_or(JsonRpcError {
                code: -32602,
                message: format!("Team {team_id} not found"),
                data: None,
            })?;
            team.lifecycle = lifecycle_for_team(&team, &plans);
            drop(mux);
            if let Err(error) = codeterm_service_core::async_runtime::block_on(
                svc.refresh_remote_team_members(&team_id),
            ) {
                log::debug!("remote Team {team_id} not refreshed before show: {error}");
            }
            let mut inventory = svc
                .team_member_inventory(&team_id)
                .map_err(super::remote_team_rpc::error)?;
            let projection = codeterm_service_core::service::team_roles::TeamRoleStore::global()
                .specialization_projection(&team_id);
            inventory["team"] = serde_json::json!(team);
            inventory["managed_by"] = serde_json::json!(projection.managed_by);
            inventory["specializations"] = serde_json::json!(projection.roles);
            Ok(inventory)
        }
        "team.rename" => {
            let team_id = get_string_param(params, "team_id")?;
            let name = get_string_param(params, "name")?;
            let caller_tab_id = opt_string_param(params, "caller_tab_id");
            let team = svc
                .rename_team(
                    &team_id,
                    name,
                    codeterm_service_core::service::TeamMutationCaller::from_tab(
                        caller_tab_id.as_deref(),
                    ),
                )
                .map_err(|message| JsonRpcError {
                    code: -32602,
                    message,
                    data: None,
                })?;
            Ok(serde_json::json!({ "team": team }))
        }
        "team.move" => {
            let team_id = get_string_param(params, "team_id")?;
            let workspace_id = opt_string_param(params, "workspace_id")
                .or_else(|| opt_string_param(params, "to_workspace_id"))
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| JsonRpcError {
                    code: -32602,
                    message: "workspace_id is required".into(),
                    data: None,
                })?;
            let caller_tab_id = opt_string_param(params, "caller_tab_id");
            let result = svc
                .move_team(
                    &team_id,
                    &workspace_id,
                    codeterm_service_core::service::TeamMutationCaller::from_tab(
                        caller_tab_id.as_deref(),
                    ),
                )
                .map_err(|message| JsonRpcError {
                    code: -32602,
                    message,
                    data: None,
                })?;
            serde_json::to_value(result).map_err(|error| JsonRpcError {
                code: -32603,
                message: error.to_string(),
                data: None,
            })
        }
        "team.close" => {
            let team_id = get_string_param(params, "team_id")?;
            let caller_tab_id = opt_string_param(params, "caller_tab_id");
            let caller = caller_tab_id
                .filter(|tab_id| !tab_id.trim().is_empty())
                .map(codeterm_service_core::service::TeamMutationCaller::AgentTab)
                .unwrap_or_else(|| {
                    let confirmed = params
                        .as_ref()
                        .and_then(|params| params.get("force"))
                        .and_then(Value::as_bool)
                        .unwrap_or(false)
                        && params
                            .as_ref()
                            .and_then(|params| params.get("confirm"))
                            .and_then(Value::as_str)
                            == Some(team_id.as_str());
                    if confirmed {
                        codeterm_service_core::service::TeamMutationCaller::HumanConfirmedHeaderless
                    } else {
                        codeterm_service_core::service::TeamMutationCaller::Unattributed
                    }
                });
            let force_busy = params
                .as_ref()
                .and_then(|params| params.get("force_busy"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let result = codeterm_service_core::async_runtime::block_on(
                svc.close_team(&team_id, caller, force_busy),
            )
            .map_err(close_team_rpc_error)?;
            Ok(serde_json::to_value(&result).unwrap_or_default())
        }
        "team.adopt_plan" => {
            let team_id = get_string_param(params, "team_id")?;
            let plan_id = get_string_param(params, "plan_id")?;
            let caller_tab_id = adopt_plan_caller(params)?;
            let plan = codeterm_orchestration::adopt_plan_for_team(
                svc,
                &team_id,
                &plan_id,
                codeterm_service_core::service::TeamMutationCaller::AgentTab(caller_tab_id),
                super::plan_time::epoch_ms(),
            )
            .map_err(team_plan_rpc_err)?;
            Ok(serde_json::json!({ "team_id": team_id, "plan": plan }))
        }
        "team.add_member" => {
            let team_id = get_string_param(params, "team_id")?;
            let provider = get_string_param(params, "provider")?;
            let role = get_string_param(params, "role")?;
            let model = opt_string_param(params, "model");
            codeterm_service_core::service::spawn::validate_agent_model(
                &svc.agent_registry,
                &provider,
                model.as_deref(),
            )
            .map_err(super::model_errors::invalid_model_rpc_error)?;
            // A Team whose Orchestrator is gone has no membership left to spend,
            // so this verb accepts an absent caller and lets staffing judge it.
            let caller_tab_id = opt_string_param(params, "caller_tab_id")
                .filter(|tab_id| !tab_id.trim().is_empty());
            let svc_ref = &**svc;
            let result = codeterm_service_core::async_runtime::block_on(
                codeterm_orchestration::team::add_team_member_checked(
                    svc_ref,
                    &team_id,
                    caller_tab_id.as_deref(),
                    codeterm_orchestration::AddTeamMemberParams {
                        provider,
                        role,
                        title: opt_string_param(params, "title"),
                        task: codeterm_orchestration::team_member_brief(
                            opt_string_param(params, "task"),
                            opt_string_param(params, "brief"),
                        )
                        .map_err(|message| JsonRpcError {
                            code: -32602,
                            message,
                            data: None,
                        })?,
                        model,
                    },
                ),
            )
            .map_err(|error| {
                let mut error = super::model_errors::spawn_target_rpc_error(error);
                if error.data.is_none() {
                    error.code = -32602;
                }
                error
            })?;
            serde_json::to_value(result).map_err(|error| JsonRpcError {
                code: -32603,
                message: error.to_string(),
                data: None,
            })
        }
        "team.release_member" => {
            let team_id = get_string_param(params, "team_id")?;
            let member = get_string_param(params, "member")?;
            codeterm_service_core::async_runtime::block_on(svc.release_remote_team_member(
                super::remote_team_rpc::caller(params),
                &team_id,
                &member,
            ))
            .map_err(super::remote_team_rpc::error)
        }
        "team.adopt_agent" => {
            let team_id = get_string_param(params, "team_id")?;
            let tab_id = get_string_param(params, "tab_id")?;
            if let Some(peer) = opt_string_param(params, "peer") {
                return codeterm_service_core::async_runtime::block_on(
                    svc.adopt_remote_team_member(
                        super::remote_team_rpc::caller(params),
                        &team_id,
                        &tab_id,
                        &peer,
                    ),
                )
                .map_err(super::remote_team_rpc::error);
            }
            let caller_tab_id = required_caller_tab(params, "Team agent adoption")?;
            let team = codeterm_orchestration::adopt_agent_for_team(
                svc,
                &team_id,
                &tab_id,
                &caller_tab_id,
            )
            .map_err(|message| JsonRpcError {
                code: -32602,
                message,
                data: None,
            })?;
            Ok(serde_json::json!({ "team_id": team_id, "tab_id": tab_id, "team": team }))
        }
        "team.specialization.show" => {
            let team_id = get_string_param(params, "team_id")?;
            if let Some(role) = opt_string_param(params, "role") {
                let detail =
                    codeterm_orchestration::inspect_team_role_specialization(svc, &team_id, &role)
                        .map_err(|message| JsonRpcError {
                            code: -32602,
                            message,
                            data: None,
                        })?;
                Ok(serde_json::json!({
                    "team_id": team_id,
                    "role": role,
                    "specialization": detail.map(|item| item.specialization),
                }))
            } else {
                let projection = codeterm_orchestration::inspect_team_specializations(
                    svc, &team_id,
                )
                .map_err(|message| JsonRpcError {
                    code: -32602,
                    message,
                    data: None,
                })?;
                Ok(serde_json::json!({
                    "team_id": team_id,
                    "managed_by": projection.managed_by,
                    "specializations": projection.roles,
                }))
            }
        }
        "team.specialization.revise" => {
            let team_id = get_string_param(params, "team_id")?;
            let role = get_string_param(params, "role")?;
            let caller_tab_id = opt_string_param(params, "caller_tab_id");
            let mut body = params.clone().unwrap_or_else(|| serde_json::json!({}));
            if let Some(object) = body.as_object_mut() {
                object.remove("team_id");
                object.remove("role");
                object.remove("caller_tab_id");
                object.remove("session_binding_nonce");
                object.remove("caller_binding_nonce");
            }
            let request: codeterm_service_core::service::team_roles::SpecializationRevisionRequest =
                serde_json::from_value(body).map_err(|error| JsonRpcError {
                    code: -32602,
                    message: format!("invalid specialization revision request: {error}"),
                    data: None,
                })?;
            let result = codeterm_orchestration::revise_team_role_specialization(
                svc,
                &team_id,
                &role,
                request,
                &codeterm_service_core::service::TeamMutationCaller::from_tab(
                    caller_tab_id.as_deref(),
                ),
            )
            .map_err(|message| JsonRpcError {
                code: -32602,
                message,
                data: None,
            })?;
            serde_json::to_value(result).map_err(|error| JsonRpcError {
                code: -32603,
                message: error.to_string(),
                data: None,
            })
        }
        _ => Err(JsonRpcError {
            code: -32601,
            message: "Method not found".into(),
            data: None,
        }),
    }
}

fn active_team_plans(
    svc: &ServiceState,
    team_ids: Vec<String>,
) -> Result<Vec<codeterm_service_core::service::plan::TeamExecutionRead>, JsonRpcError> {
    svc.plan_store
        .team_execution_projection(&team_ids)
        .map_err(|error| JsonRpcError {
            code: -32603,
            message: error.to_string(),
            data: None,
        })
}

fn lifecycle_for_team(
    team: &codeterm_types::team::Team,
    plans: &[codeterm_service_core::service::plan::TeamExecutionRead],
) -> codeterm_types::team::TeamLifecycle {
    use codeterm_types::team::TeamLifecycle;
    if team.lifecycle == TeamLifecycle::Closing {
        return TeamLifecycle::Closing;
    }
    let has_execution = plans.iter().any(|plan| {
        plan.team_id == team.id
            && (matches!(
                plan.mode,
                codeterm_service_core::plan::PlanMode::Approved
                    | codeterm_service_core::plan::PlanMode::Execution
            ) || plan.has_running_tasks)
    });
    if has_execution {
        TeamLifecycle::Active
    } else {
        team.lifecycle
    }
}

#[cfg(test)]
fn team_members(
    mux: &codeterm_service_core::multiplexer::state::MultiplexerState,
    team_id: &str,
) -> Value {
    Value::Array(
        codeterm_service_core::service::remote_team::inventory::local_team_member_rows(
            mux, team_id,
        ),
    )
}
fn adopt_plan_caller(params: &Option<Value>) -> Result<String, JsonRpcError> {
    required_caller_tab(params, "Team plan adoption")
}

/// A Team mutation that authorizes against membership needs the caller's own
/// tab; an absent caller is a refusal, never an implicit direct-user path.
fn required_caller_tab(params: &Option<Value>, action: &str) -> Result<String, JsonRpcError> {
    params
        .as_ref()
        .and_then(|value| value.get("caller_tab_id"))
        .and_then(Value::as_str)
        .filter(|tab_id| !tab_id.trim().is_empty())
        .map(str::to_string)
        .ok_or_else(|| JsonRpcError {
            code: -32602,
            message: format!("caller_tab_id is required for {action}"),
            data: None,
        })
}

#[cfg(test)]
mod tests;
