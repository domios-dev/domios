//! `workspace.*` JSON-RPC handlers.

use serde_json::Value;

use codeterm_service_core::multiplexer::commands::MuxState;
use codeterm_service_core::service::ServiceState;

use super::{get_string_param, opt_string_param, JsonRpcError};

fn has_confirmed_headerless_workspace_close(
    force: bool,
    confirm: Option<&str>,
    workspace_id: &str,
) -> bool {
    force && confirm == Some(workspace_id)
}

pub(super) fn dispatch(
    method: &str,
    params: &Option<Value>,
    _mux: &MuxState,
    svc: &ServiceState,
) -> Result<Value, JsonRpcError> {
    match method {
        "workspace.list" => codeterm_service_core::dispatch::dispatch(
            &codeterm_service_core::dispatch::Command::WorkspaceList,
            svc.as_ref(),
        )
        .map(|r| r.into_json())
        .map_err(|e| JsonRpcError {
            code: -32603,
            message: e,
            data: None,
        }),

        "workspace.create" => {
            let name = params
                .as_ref()
                .and_then(|p| p.get("name"))
                .and_then(|v| v.as_str())
                .unwrap_or("New Workspace")
                .to_string();
            let cwd = params
                .as_ref()
                .and_then(|p| p.get("cwd"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let activate = params
                .as_ref()
                .and_then(|p| p.get("activate"))
                .and_then(|v| v.as_bool());
            let provision = params
                .as_ref()
                .and_then(|p| p.get("provision"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false);

            codeterm_service_core::dispatch::dispatch(
                &codeterm_service_core::dispatch::Command::WorkspaceCreate {
                    name,
                    cwd,
                    activate,
                    provision,
                },
                svc.as_ref(),
            )
            .map(|r| r.into_json())
            .map_err(|e| JsonRpcError {
                code: -32603,
                message: e,
                data: None,
            })
        }

        "workspace.create_tab" => {
            let workspace_id = get_string_param(params, "workspace_id")?;
            let eager = params
                .as_ref()
                .and_then(|p| p.get("eager"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let tab_id = svc
                .create_tab_with_activate(&workspace_id, false)
                .map_err(|e| JsonRpcError {
                    code: -32602,
                    message: e,
                    data: None,
                })?;
            codeterm_service_core::startup::boot_timing::bind_request(&tab_id);
            let pty_id = if eager {
                svc.ensure_tab_pty_for_send(&tab_id)
                    .map_err(|e| JsonRpcError {
                        code: -32603,
                        message: e,
                        data: None,
                    })?;
                svc.mux
                    .write()
                    .get_tab(&tab_id)
                    .and_then(|p| p.pty_id.clone())
            } else {
                None
            };
            Ok(serde_json::json!({
                "tab_id": tab_id,
                "pty_id": pty_id
            }))
        }

        "workspace.focus" => {
            let id = get_string_param(params, "workspace_id")?;
            svc.request_workspace_focus(&id)
                .map_err(|message| JsonRpcError {
                    code: -32602,
                    message,
                    data: None,
                })?;
            Ok(serde_json::json!({"ok": true}))
        }

        "workspace.set_cwd" => {
            let workspace_id = get_string_param(params, "workspace_id")?;
            let cwd = get_string_param(params, "cwd")?;
            codeterm_service_core::dispatch::dispatch(
                &codeterm_service_core::dispatch::Command::WorkspaceSetCwd { workspace_id, cwd },
                svc.as_ref(),
            )
            .map(|result| result.into_json())
            .map_err(|message| JsonRpcError {
                code: -32602,
                message,
                data: None,
            })
        }

        "workspace.rename" => {
            let workspace_id = get_string_param(params, "workspace_id")?;
            let name = get_string_param(params, "name")?;
            codeterm_service_core::dispatch::dispatch(
                &codeterm_service_core::dispatch::Command::WorkspaceRename { workspace_id, name },
                svc.as_ref(),
            )
            .map(|r| r.into_json())
            .map_err(|e| JsonRpcError {
                code: -32602,
                message: e,
                data: None,
            })
        }

        "workspace.close" => {
            let workspace_id = get_string_param(params, "workspace_id")?;
            let caller_tab_id = opt_string_param(params, "caller_tab_id")
                .filter(|tab_id| !tab_id.trim().is_empty());
            let force = params
                .as_ref()
                .and_then(|params| params.get("force"))
                .and_then(|value| value.as_bool())
                .unwrap_or(false);
            let confirm = params
                .as_ref()
                .and_then(|params| params.get("confirm"))
                .and_then(|value| value.as_str());
            let result = codeterm_service_core::async_runtime::block_on(async {
                match caller_tab_id {
                    Some(caller_tab_id) => {
                        svc.close_workspace_guarded_async(
                            Some(&caller_tab_id),
                            &workspace_id,
                            force,
                        )
                        .await
                    }
                    None if has_confirmed_headerless_workspace_close(
                        force,
                        confirm,
                        &workspace_id,
                    ) =>
                    {
                        svc.close_workspace_as_confirmed_headerless_human(&workspace_id, force)
                            .await
                    }
                    None => {
                        svc.close_workspace_guarded_async(None, &workspace_id, force)
                            .await
                    }
                }
            });
            result
                .map(|()| serde_json::json!({ "ok": true }))
                .map_err(|e| JsonRpcError {
                    code: -32602,
                    message: e,
                    data: None,
                })
        }

        "workspace.recently_closed" => {
            let workspace_id = get_string_param(params, "workspace_id")?;
            codeterm_service_core::dispatch::dispatch(
                &codeterm_service_core::dispatch::Command::WorkspaceRecentlyClosed { workspace_id },
                svc.as_ref(),
            )
            .map(|r| r.into_json())
            .map_err(|e| JsonRpcError {
                code: -32603,
                message: e,
                data: None,
            })
        }

        "workspace.reopen_closed" => {
            let workspace_id = get_string_param(params, "workspace_id")?;
            let index = params
                .as_ref()
                .and_then(|p| p.get("index"))
                .and_then(|v| v.as_u64())
                .map(|n| n as usize);
            codeterm_service_core::dispatch::dispatch(
                &codeterm_service_core::dispatch::Command::WorkspaceReopenClosedTab {
                    workspace_id,
                    index,
                },
                svc.as_ref(),
            )
            .map(|r| r.into_json())
            .map_err(|e| JsonRpcError {
                code: -32602,
                message: e,
                data: None,
            })
        }

        "workspace.reopen_closed_group" => {
            let group_id = get_string_param(params, "group_id")?;
            codeterm_service_core::dispatch::dispatch(
                &codeterm_service_core::dispatch::Command::WorkspaceReopenClosedGroup { group_id },
                svc.as_ref(),
            )
            .map(|r| r.into_json())
            .map_err(|e| JsonRpcError {
                code: -32602,
                message: e,
                data: None,
            })
        }

        "workspace.move_tab" => {
            let tab_id = get_string_param(params, "tab_id")?;
            let from_id = get_string_param(params, "from_workspace_id")?;
            let to_id = get_string_param(params, "to_workspace_id")?;
            svc.move_tab(&tab_id, &from_id, &to_id).map_err(|message| {
                let data = message
                    .contains("domios team move ")
                    .then(|| serde_json::json!({ "code": "conflict" }));
                JsonRpcError {
                    code: if data.is_some() { -32000 } else { -32602 },
                    message,
                    data,
                }
            })?;
            Ok(serde_json::json!({"ok": true}))
        }

        _ => Err(JsonRpcError {
            code: -32601,
            message: "Method not found".to_string(),
            data: None,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::has_confirmed_headerless_workspace_close;

    #[test]
    fn headerless_workspace_close_requires_force_and_matching_target() {
        assert!(has_confirmed_headerless_workspace_close(
            true,
            Some("workspace-1"),
            "workspace-1"
        ));
        assert!(!has_confirmed_headerless_workspace_close(
            false,
            Some("workspace-1"),
            "workspace-1"
        ));
        assert!(!has_confirmed_headerless_workspace_close(
            true,
            Some("workspace-2"),
            "workspace-1"
        ));
    }
}
