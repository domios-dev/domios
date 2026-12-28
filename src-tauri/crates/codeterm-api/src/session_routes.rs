use axum::{
    extract::{Path, State as AxumState},
    http::{HeaderMap, StatusCode},
    Json,
};
use codeterm_service_core::service::MuxEmitCause;
use serde::Deserialize;

mod account_resume;

use crate::routes::AppState;
use codeterm_service_core::api_support::OptionalJson;

#[derive(Deserialize)]
pub struct SaveSessionBody {
    pub continue_tab: Option<String>,
    pub continue_prompt: Option<String>,
    pub suppress_continue_tab: Option<String>,
    pub withdraw_continue_tab: Option<String>,
    pub withdraw_continue_prompt: Option<String>,
}

/// Wait for the current desk snapshot to commit before confirming the save.
/// Restart-persistence tests call this before restarting the daemon.
/// A `continue_tab` asks the next start to deliver one continue to that tab.
pub async fn save_session_api(
    AxumState(state): AxumState<AppState>,
    headers: crate::auth::ActorHeaders,
    OptionalJson(body): OptionalJson<SaveSessionBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let body = body.unwrap_or(SaveSessionBody {
        continue_tab: None,
        continue_prompt: None,
        suppress_continue_tab: None,
        withdraw_continue_tab: None,
        withdraw_continue_prompt: None,
    });
    let actions = body.continue_tab.is_some() as usize
        + body.suppress_continue_tab.is_some() as usize
        + body.withdraw_continue_tab.is_some() as usize;
    if actions > 1 {
        return Err((
            StatusCode::BAD_REQUEST,
            "session save accepts one continuation action".to_string(),
        ));
    }
    let (continuation, suppression, withdrawal) = tokio::task::spawn_blocking(move || {
        let caller = crate::tab_routes::caller_tab_header(&headers);
        let continuation = body.continue_tab.map(|tab_id| {
            let Some(caller_tab_id) = caller.as_deref() else {
                return serde_json::json!({
                    "tab_id": tab_id,
                    "registered": false,
                    "reason": codeterm_service_core::service::turn_resume::CALLER_TAB_REQUIRED,
                });
            };
            let prompt = body
                .continue_prompt
                .filter(|prompt| !prompt.trim().is_empty())
                .unwrap_or_else(|| {
                    codeterm_service_core::service::turn_resume::DEFAULT_CONTINUE.to_string()
                });
            match state
                .svc
                .request_turn_resume_for_caller(caller_tab_id, &tab_id, &prompt)
            {
                Ok(()) => serde_json::json!({"tab_id": tab_id, "registered": true}),
                Err(reason) => {
                    serde_json::json!({"tab_id": tab_id, "registered": false, "reason": reason})
                }
            }
        });
        let suppression = body.suppress_continue_tab.map(|tab_id| {
            let result = match caller.as_deref() {
            Some(caller_tab_id) if caller_tab_id == tab_id => state
                .svc
                .suppress_turn_resume_for_caller(caller_tab_id)
                .map(|suppressed| serde_json::json!({"tab_id": tab_id, "suppressed": suppressed})),
            Some(_) => Err(codeterm_service_core::service::turn_resume::NOT_CALLER_TAB.into()),
            None => Err(codeterm_service_core::service::turn_resume::CALLER_TAB_REQUIRED.into()),
        };
            result.unwrap_or_else(
            |reason| serde_json::json!({"tab_id": tab_id, "suppressed": false, "reason": reason}),
        )
        });
        let withdrawal =
            body.withdraw_continue_tab.map(|tab_id| {
                let prompt = body.withdraw_continue_prompt.as_deref().unwrap_or_default();
                let result = match caller.as_deref() {
            Some(caller_tab_id) => state
                .svc
                .withdraw_turn_resume_request(caller_tab_id, &tab_id, prompt)
                .map(|withdrawn| serde_json::json!({"tab_id": tab_id, "withdrawn": withdrawn})),
            None => Err(codeterm_service_core::service::turn_resume::CALLER_TAB_REQUIRED.into()),
        };
                result.unwrap_or_else(
            |reason| serde_json::json!({"tab_id": tab_id, "withdrawn": false, "reason": reason}),
        )
            });
        codeterm_commands::update::shutdown::persist_session(&state.svc)?;
        Ok::<_, String>((continuation, suppression, withdrawal))
    })
    .await
    .map_err(|error| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("session persistence task failed: {error}"),
        )
    })?
    .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error))?;
    Ok(Json(serde_json::json!({
        "ok": true,
        "continuation": continuation,
        "suppression": suppression,
        "withdrawal": withdrawal,
    })))
}

/// Rotated full-desk snapshots under `sessions/backups/`, newest first.
/// Disk-bound (reads + parses every backup), so it runs on the blocking pool.
pub async fn list_session_backups_api(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let svc = state.svc.clone();
    let backups = tokio::task::spawn_blocking(move || svc.list_session_backups())
        .await
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("backup list task failed: {e}"),
            )
        })?
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;
    Ok(Json(serde_json::json!({ "backups": backups })))
}

/// Additive desk recovery from one backup: recreates workspaces/tabs missing
/// from the live desk. Never replaces or closes anything that exists.
pub async fn restore_session_backup_api(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Path(name): Path<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let svc = state.svc.clone();
    let restored_name = name.clone();
    let report = tokio::task::spawn_blocking(move || svc.restore_session_backup(&name))
        .await
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("backup restore task failed: {e}"),
            )
        })?
        .map_err(|e| {
            let status = if e.contains("invalid backup name") || e.contains("read backup") {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            };
            (status, e)
        })?;
    Ok(Json(serde_json::json!({
        "restored": restored_name,
        "workspaces_added": report.workspaces_added,
        "tabs_added": report.tabs_added,
        "tabs_already_present": report.tabs_already_present,
    })))
}

#[derive(Deserialize)]
pub struct SearchSessionsQuery {
    q: String,
    #[serde(default)]
    provider: Option<String>,
    #[serde(default)]
    project: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
    #[serde(default)]
    max_snippets: Option<usize>,
}

/// Cross-provider session search: returns matches ranked by recency plus a
/// warning per provider store that could not be fully searched. Each hit
/// carries its `provider` so callers can route a resume to the right launcher.
///
/// The scan is disk-bound, so it runs on the blocking pool — on the async
/// runtime it starves every other IPC caller for the length of the corpus walk.
pub async fn search_sessions_api(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    axum::extract::Query(q): axum::extract::Query<SearchSessionsQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let terms: Vec<String> =
        q.q.split_whitespace()
            .map(|s| s.to_string())
            .filter(|s| !s.is_empty())
            .collect();
    let provider_filter = q.provider.filter(|p| p != "all" && !p.is_empty());
    let project_filter = q
        .project
        .as_deref()
        .map(codeterm_service_core::service::agent_runtime::session_list::normalize_workspace_path)
        .filter(|path| !path.is_empty());
    let limit = q.limit.unwrap_or(10);
    let opts = codeterm_service_core::agent::registry::SessionSearchOpts {
        terms: terms.clone(),
        match_mode: codeterm_service_core::agent::registry::SessionMatchMode::AllTerms,
        provider: provider_filter.clone(),
        project_path: project_filter.clone(),
        limit,
        max_snippets: q.max_snippets.unwrap_or(3),
        max_file_bytes: 0,
    };
    let registry = state.svc.agent_registry.clone();
    let mut result = tokio::task::spawn_blocking(move || registry.search_sessions(&opts))
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("{e}")))?
        .map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))?;
    let live_sessions =
        codeterm_service_core::service::agent_runtime::session_list::list_live_sessions(
            &state.svc,
            project_filter.as_deref(),
            provider_filter.as_deref(),
        )
        .await;
    let lowered_terms: Vec<String> = terms.iter().map(|t| t.to_ascii_lowercase()).collect();
    for meta in live_sessions {
        if result
            .hits
            .iter()
            .any(|hit| hit.meta.session_id == meta.session_id && hit.meta.provider == meta.provider)
        {
            continue;
        }
        let haystack = format!(
            "{} {} {}",
            meta.title.as_deref().unwrap_or_default(),
            meta.project_path.as_deref().unwrap_or_default(),
            meta.session_id
        )
        .to_ascii_lowercase();
        if !lowered_terms.iter().all(|term| haystack.contains(term)) {
            continue;
        }
        result
            .hits
            .push(codeterm_service_core::agent::registry::SessionSearchHit {
                meta,
                snippets: Vec::new(),
                match_count: lowered_terms.len().max(1),
            });
    }
    result.hits.sort_by(|a, b| {
        b.meta
            .modified_ts
            .unwrap_or(0)
            .cmp(&a.meta.modified_ts.unwrap_or(0))
    });
    if limit > 0 && result.hits.len() > limit {
        result.hits.truncate(limit);
    }
    Ok(Json(serde_json::to_value(result).unwrap_or_default()))
}

/// Exact-id lookup still reads provider stores (files, sqlite, plugin VMs), so it
/// stays on the blocking pool rather than the async runtime.
async fn find_session_off_runtime(
    state: &AppState,
    session_id: &str,
) -> Result<Option<codeterm_service_core::agent::provider::SessionMetadata>, (StatusCode, String)> {
    if let Some(live) =
        codeterm_service_core::service::agent_runtime::session_list::find_live_session(
            &state.svc, session_id, None, None,
        )
        .await
    {
        return Ok(Some(live));
    }
    let registry = state.svc.agent_registry.clone();
    let session_key = session_id.to_string();
    let store_overlay =
        codeterm_service_core::service::agent_runtime::session_store::default_overlay_for_registry(
            &state.svc,
        );
    let found = tokio::task::spawn_blocking(move || {
        codeterm_plugin::provider_account::with_store_environment(store_overlay, || {
            registry.find_session(&session_key)
        })
    })
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("{e}")))?;
    if found.is_some() {
        return Ok(found);
    }
    let live = codeterm_service_core::service::agent_runtime::session_list::list_live_sessions(
        &state.svc, None, None,
    )
    .await;
    Ok(live.into_iter().find(|meta| meta.session_id == session_id))
}

/// Resolve a session id to its metadata across all providers.
/// Returns `null` + 404 when nothing claims the id.
pub async fn get_session_api(
    AxumState(state): AxumState<AppState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let meta = find_session_off_runtime(&state, &session_id).await?;
    let closed_state = state.clone();
    let closed_key = session_id.clone();
    let closed = tokio::task::spawn_blocking(move || {
        crate::tab_chat_routes::closed::session_record(&closed_state, &closed_key, &headers)
    })
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("{e}")))?;
    let Some(value) = session_body(meta, closed) else {
        return Err((
            StatusCode::NOT_FOUND,
            format!("session {} not found", session_id),
        ));
    };
    Ok(Json(value))
}

/// Provider metadata when a provider claims the id, plus the closed tab that held
/// it. A host-kept session no provider lists is answered from the closed tab alone.
fn session_body(
    meta: Option<codeterm_service_core::agent::provider::SessionMetadata>,
    closed: Option<codeterm_service_core::multiplexer::state::ClosedTranscript>,
) -> Option<serde_json::Value> {
    let closed = closed.map(|record| {
        let read = format!("domios tab chat --tab {}", record.tab_id);
        (record, read)
    });
    match (meta, closed) {
        (Some(meta), None) => Some(serde_json::to_value(meta).unwrap_or_default()),
        (Some(meta), Some((record, read))) => {
            let mut value = serde_json::to_value(meta).unwrap_or_default();
            value["closed_tab"] = serde_json::json!(record);
            value["transcript_command"] = serde_json::json!(read);
            Some(value)
        }
        (None, Some((record, read))) => Some(serde_json::json!({
            "provider": record.provider,
            "session_id": record.session_id,
            "project_path": record.cwd,
            "closed_tab": record,
            "transcript_command": read,
        })),
        (None, None) => None,
    }
}

#[derive(Deserialize)]
pub struct ResumeSessionBody {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    workspace_id: Option<String>,
    #[serde(default)]
    workspace_name: Option<String>,
    #[serde(default)]
    model: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ResumableIdentity {
    role: String,
    role_profile: Option<String>,
    parent_tab_id: Option<String>,
    can_spawn: bool,
}

async fn persisted_resume_selection(
    state: &AppState,
    provider: &str,
    session_id: &str,
) -> Result<(Option<ResumableIdentity>, account_resume::SavedAccount), String> {
    let Some(storage) = state
        .svc
        .try_ext::<codeterm_service_core::startup::StorageAuthority>()
        .and_then(|authority| authority.storage())
        .cloned()
    else {
        return Ok((None, account_resume::SavedAccount::default()));
    };
    let adapter = codeterm_service_core::session::store::StorageDeskAdapter::from_storage(storage);
    let provider = provider.to_string();
    let session_id = session_id.to_string();
    tokio::task::spawn_blocking(move || {
        let snapshot = adapter.normalized_snapshot()?;
        let account = account_resume::from_snapshot(&snapshot, &provider, &session_id)?;
        let identity = snapshot
            .agent_session_identities
            .into_iter()
            .find(|identity| identity.provider == provider && identity.session_id == session_id)
            .map(|persisted| ResumableIdentity {
                role: persisted.role,
                role_profile: persisted.role_profile,
                parent_tab_id: persisted.parent_tab_id,
                can_spawn: persisted.can_spawn,
            });
        Ok((identity, account))
    })
    .await
    .map_err(|error| error.to_string())?
}

fn restorable_identity(
    identity: Option<ResumableIdentity>,
    parent_is_live_orchestrator: impl Fn(&str) -> bool,
) -> Option<ResumableIdentity> {
    let mut identity = identity?;
    let restored = codeterm_types::agent::restore_role(
        Some(identity.role.as_str()),
        identity.role_profile.as_deref(),
    )?;
    identity.role_profile = restored.role_profile.clone();
    // An anchor stands alone; every other kind needs its parent still live.
    if codeterm_types::agent::role_kind::anchors_team(
        Some(restored.role),
        restored.role_profile.as_deref(),
    ) {
        return identity.parent_tab_id.is_none().then_some(identity);
    }
    match identity.parent_tab_id.as_deref() {
        Some(parent) => parent_is_live_orchestrator(parent).then_some(identity),
        None => None,
    }
}

fn roleless_actions(tab_id: &str) -> serde_json::Value {
    serde_json::json!({
        "promotion": format!("domios agent set-orchestrator --tab {tab_id}"),
        "relink": format!("domios agent link --parent-tab <orchestrator-tab> --tab {tab_id}"),
    })
}

fn resumed_tab_identity(
    requested_title: Option<String>,
    session_title: Option<&str>,
) -> (
    Option<String>,
    Option<codeterm_service_core::service::SpawnIdentityProvenance>,
    Option<String>,
) {
    let title = requested_title
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let provenance = title
        .as_ref()
        .map(|_| codeterm_service_core::service::SpawnIdentityProvenance::UserSupplied);
    let description =
        session_title.and_then(codeterm_service_core::service::sanitize_auto_tab_description);
    (title, provenance, description)
}

/// Atomic "resume a past session" action:
///   1. locate the session across providers → get cwd + provider
///   2. create (or pick) a workspace whose cwd matches that project path
///   3. create a tab + PTY in that workspace
///   4. wait for shell prompt + send the provider's resume command
pub async fn resume_session_api(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Path(session_id): Path<String>,
    OptionalJson(body): OptionalJson<ResumeSessionBody>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let body = body.unwrap_or(ResumeSessionBody {
        title: None,
        workspace_id: None,
        workspace_name: None,
        model: None,
    });

    let meta = find_session_off_runtime(&state, &session_id)
        .await?
        .ok_or((
            StatusCode::NOT_FOUND,
            format!("session {} not found", session_id),
        ))?;

    let cwd = meta.project_path.clone().ok_or((
        StatusCode::BAD_REQUEST,
        format!(
            "session {} has no recorded project_path; can't decide cwd",
            session_id
        ),
    ))?;

    let permission_bypass_authorization =
        codeterm_service_core::service::permission_policy_configured_permission_bypass_for(
            &state.svc,
            &state.svc.agent_registry,
            &meta.provider,
        )
        .map_err(|error| (StatusCode::BAD_REQUEST, error))?;
    let permission_bypass = permission_bypass_authorization.is_some();
    let resume_cmd_preview = state
        .svc
        .agent_registry
        .with_provider(&meta.provider, |p| {
            p.build_resume_command(&meta.session_id, permission_bypass)
        })
        .flatten();

    let (persisted_identity, saved_account) =
        persisted_resume_selection(&state, &meta.provider, &meta.session_id)
            .await
            .map_err(|error| (StatusCode::CONFLICT, error))?;
    let owner = state.clone();
    let prepared = tokio::task::spawn_blocking(move || {
        let state = owner;
    let identity = restorable_identity(persisted_identity, |parent| {
        state
            .svc
            .mux
            .read()
            .get_tab(parent)
            .is_some_and(|tab| tab.anchors_team())
    });

    // both spawn.
    {
        let existing_tab = state.svc.existing_session_resume_tab(&session_id)
            .map_err(|message| (StatusCode::CONFLICT, message))?;
        let mux = state.svc.mux.read();
        if let Some(tab_id) = existing_tab {
            let snap = mux.snapshot();
            let ws_id = snap
                .workspaces
                .iter()
                .find_map(|w| w.tabs.contains(&tab_id).then(|| w.id.clone()))
                .unwrap_or_default();
            if let Some(requested_ws) = body
                .workspace_id
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty())
            {
                let same_workspace = !ws_id.is_empty()
                    && (ws_id.eq_ignore_ascii_case(requested_ws)
                        || ws_id.starts_with(requested_ws));
                if !same_workspace {
                    return Err((
                        StatusCode::CONFLICT,
                        format!(
                            "Session {} is already open in live Tab {} (workspace {}); cannot resume it into workspace {}. \
                             Close Tab {} first, or move it with `domios workspace move-tab {} {} {}` (or `domios team move` if it belongs to a Team).",
                            meta.session_id, tab_id, ws_id, requested_ws, tab_id, tab_id, ws_id, requested_ws
                        ),
                    ));
                }
            }
            let live_identity = mux
                .get_tab(&tab_id)
                .and_then(|tab| {
                    let binding_is_authoritative = tab.session_binding_nonce.is_some()
                        && tab.session_binding_nonce == tab.reported_session_binding_nonce;
                    let role = binding_is_authoritative.then_some(tab)?.role?;
                    Some(serde_json::json!({
                        "status": "restored",
                        "role": format!("{role:?}"),
                        "role_profile": tab.role_profile.clone(),
                        "parent_tab_id": tab.parent_tab_id.clone(),
                        "can_spawn": tab.can_spawn,
                    }))
                })
                .unwrap_or_else(|| {
                    serde_json::json!({
                        "status": "roleless",
                        "role": null,
                        "role_profile": null,
                        "parent_tab_id": null,
                        "can_spawn": false,
                        "actions": roleless_actions(&tab_id),
                    })
                });
            return Ok(Err(Json(serde_json::json!({
                "tab_id": tab_id,
                "workspace_id": ws_id,
                "provider": meta.provider,
                "session_id": meta.session_id,
                "cwd": cwd,
                "resume_command": resume_cmd_preview,
                "identity": live_identity,
            }))));
        }
    }

    let ws_id = match body.workspace_id {
        Some(id) => id,
        None => {
            // Ignore extra effect for programmatic resume; it should only create the single resumed agent tab.
            let existing_id = state
                .svc
                .mux
                .write()
                .find_workspace_info_by_cwd(&cwd)
                .map(|w| w.id);
            if let Some(id) = existing_id {
                if let Err(e) = state.svc.mux.write().set_active_workspace(&id) {
                    log::warn!("[session_resume] set_active_workspace({id}) failed: {e}; workspace may have been concurrently closed");
                }
                state.svc.emit_state_changed(MuxEmitCause::SessionRestore);
                id
            } else {
                let ws_name = body.workspace_name.unwrap_or_else(|| {
                    std::path::Path::new(&cwd)
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or(&meta.provider)
                        .to_string()
                });
                let cmd = codeterm_service_core::dispatch::Command::WorkspaceCreate {
                    name: ws_name,
                    cwd: Some(cwd.clone()),
                    activate: Some(true),
                    provision: false,
                };
                let result = codeterm_service_core::dispatch::dispatch(&cmd, state.svc.as_ref())
                    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;
                result
                    .into_json()
                    .get("id")
                    .and_then(|v| v.as_str())
                    .map(String::from)
                    .ok_or((
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "workspace create returned no id".into(),
                    ))?
            }
        }
    };

    let (title, title_provenance, description) =
        resumed_tab_identity(body.title, meta.title.as_deref());
    let spawn_params = codeterm_service_core::service::SpawnAgentParams {
        account_id: Some(saved_account.id),
        account_namespace: saved_account.namespace,
        agent: Some(meta.provider.clone()),
        remote_task_binding: None,
        execution_mode: None,
        launch_profile: None,
        context_files: None,
        neighbor_authority: None,
        neighbor_machine_access: None,
        context_skills: None,
        fork_session: false,
        agent_name: None,
        args: None,
        cwd: Some(cwd.clone()),
        provisioned_cwd: None,
        title,
        title_provenance,
        description,
        task_description_managed: false,
        role: identity.as_ref().map(|identity| identity.role.clone()),
        role_profile: identity
            .as_ref()
            .and_then(|identity| identity.role_profile.clone()),
        parent_tab_id: identity
            .as_ref()
            .and_then(|identity| identity.parent_tab_id.clone()),
        plan_id: None,
        can_spawn: identity.as_ref().map(|identity| identity.can_spawn),
        task: None,
        starter_prompt: codeterm_service_core::agent::provider::StarterPrompt::NoStarter,
        task_id: None,
        task_launch_authority: None,
        plan_skill_manifest: None,
        plan_task: None,
        authorized_gates: Vec::new(),
        execution_intent: None,
        provider_reserve_pct: None,
        workspace_id: Some(ws_id.clone()),
        force_tab: None,
        existing_tab_id: None,
        skip_orchestrator_onboarding: None,
        report_target_tab_id: None,
        explicit_report_target: None,
        report_target_mesh_peer: None,
        skip_permissions: Some(permission_bypass),
        sandbox: None,
        permission_bypass_authorization,
        spawned_by_tab_id: None,
        team_id: None,
        creator_tab_id: None,
        detach_from_team: false,
        ownership: None,
        remote_origin_peer_id: None,
        model: body.model.clone(),
        speed: None,
        planned_model: None,
        planned_reasoning_effort: None,
        reasoning_effort: None,
        system_prompt: None,
        regenerable_runtime_prompt: false,
            chatbackend_prompt_layers: None,
            chatbackend_moved_task: false,
        preset: None,
        resume_session_id: Some(meta.session_id.clone()),
        charter: None,
        tick_interval_secs: None,
        nudge_cooldown_secs: None,
        max_actions_per_tick: None,
        activate: None,
        audience: Default::default(),
        manager_bootstrap: None,
            user_created: false,
        structured_prompt_server: None,
    };
        Ok::<_, (StatusCode, String)>(Ok((spawn_params, identity, ws_id, meta, cwd, resume_cmd_preview)))
    }).await.map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "blocking task failed".to_string()))??;
    let (spawn_params, identity, ws_id, meta, cwd, resume_cmd_preview) = match prepared {
        Ok(prepared) => prepared,
        Err(response) => return Ok(response),
    };
    let spawned = state
        .svc
        .spawn_agent(spawn_params, None)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;
    tokio::task::spawn_blocking(move || {
        state.svc.set_and_lock_tab_agent_type_from(
            &spawned.tab_id,
            meta.provider.clone(),
            codeterm_service_core::session::lifecycle::AgentTypeWriteOrigin::Spawn,
            None,
        );
        state.svc.emit_state_changed(MuxEmitCause::SessionRestore);

        let identity_json = match identity {
            Some(identity) => serde_json::json!({
                "status": "restored",
                "role": identity.role,
                "role_profile": identity.role_profile,
                "parent_tab_id": identity.parent_tab_id,
                "can_spawn": identity.can_spawn,
            }),
            None => serde_json::json!({
                "status": "roleless",
                "role": null,
                "role_profile": null,
                "parent_tab_id": null,
                "can_spawn": false,
                "actions": roleless_actions(&spawned.tab_id),
            }),
        };

        Ok(Json(serde_json::json!({
            "tab_id": spawned.tab_id,
            "workspace_id": ws_id,
            "provider": meta.provider,
            "session_id": meta.session_id,
            "cwd": cwd,
            "resume_command": resume_cmd_preview,
            "identity": identity_json,
        })))
    })
    .await
    .map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "blocking task failed".to_string(),
        )
    })?
}

#[cfg(test)]
mod tests;
