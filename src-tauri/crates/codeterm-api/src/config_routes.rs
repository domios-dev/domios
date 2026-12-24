use axum::{
    extract::{Query, State as AxumState},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use codeterm_neighbors_service::prelude::*;
use serde::Deserialize;

use crate::routes::AppState;

#[derive(Deserialize)]
pub struct ConfigQuery {
    key: Option<String>,
}

/// The stored `api.host`/`api.port` is a request to bind, not proof of one: the
/// live socket is snapshotted at process start and no config write can move it.
fn api_bind_disclosure(
    state: &AppState,
    cfg: &codeterm_service_core::config::schema::AppConfig,
) -> Option<serde_json::Value> {
    let configured = codeterm_service_core::config::canonical_api_bind_addr(&cfg.api)
        .ok()?
        .to_string();
    let pending = state.rest_api.pending_bind(&configured)?;
    Some(serde_json::json!({
        "restart_required": true,
        "live": pending.live,
        "configured": pending.configured,
    }))
}

fn api_listener_disclosure(
    state: &AppState,
    cfg: &codeterm_service_core::config::schema::AppConfig,
) -> serde_json::Value {
    let mut value = api_listener_value(
        state.rest_api.bound_addr(),
        state.rest_api.runtime_policy(),
        cfg,
    );
    value["ready_addresses"] = serde_json::json!(state.rest_api.listeners.ready());
    value["configured_mesh_tailnet_host"] = serde_json::json!(cfg.api.mesh_tailnet_host);
    value["requested_mesh_tailnet_address"] =
        serde_json::json!(state.rest_api.listeners.remote_bind());
    value["restart_required"] = serde_json::json!(
        value["restart_required"].as_bool().unwrap_or(true)
            || cfg.api.mesh_tailnet_host.as_deref()
                != state
                    .rest_api
                    .listeners
                    .remote_bind()
                    .map(|addr| addr.ip().to_string())
                    .as_deref()
    );
    value
}

fn api_listener_value(
    active_address: Option<std::net::SocketAddr>,
    active_policy: codeterm_service_core::startup::RestApiRuntimePolicy,
    cfg: &codeterm_service_core::config::schema::AppConfig,
) -> serde_json::Value {
    let active_enabled = active_address.is_some() && active_policy.enabled;
    let configured_address = codeterm_service_core::config::canonical_api_bind_addr(&cfg.api)
        .map(|address| address.to_string())
        .unwrap_or_else(|_| format!("{}:{}", cfg.api.host, cfg.api.port));
    let configured_origins = if cfg.api.cors {
        cfg.api.cors_allow_origins.clone()
    } else {
        Vec::new()
    };
    let active_address_text = active_address.map(|address| address.to_string());
    let restart_required = active_enabled != cfg.api.enabled
        || (cfg.api.enabled
            && (active_address_text.as_deref() != Some(configured_address.as_str())
                || active_policy.cors != cfg.api.cors
                || active_policy.cors_allow_origins != configured_origins));
    serde_json::json!({
        "active": {
            "enabled": active_enabled,
            "address": active_address_text,
            "cors": active_enabled && active_policy.cors,
            "cors_allow_origins": if active_enabled && active_policy.cors {
                active_policy.cors_allow_origins
            } else {
                Vec::<String>::new()
            },
        },
        "configured": {
            "enabled": cfg.api.enabled,
            "address": configured_address,
            "cors": cfg.api.cors,
            "cors_allow_origins": configured_origins,
            "authenticated": cfg.api.token.as_ref().is_some_and(|token| !token.is_empty()),
        },
        "restart_required": restart_required,
    })
}

pub(crate) fn redact_rest_config(mut config: serde_json::Value) -> serde_json::Value {
    if let Some(config) = config.as_object_mut() {
        config.remove("appearance_proposals");
        config.remove("appearance_active");
    }
    if let Some(api) = config
        .get_mut("api")
        .and_then(serde_json::Value::as_object_mut)
    {
        api.insert("token".into(), serde_json::Value::Null);
    }
    config
}

pub async fn get_config_api(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Query(q): Query<ConfigQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    let cfg = state.config.lock().clone();
    let full = serde_json::to_value(&cfg).map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "Config serialization failed",
        )
    })?;
    let mut full = redact_rest_config(full);
    if let Some(object) = full.as_object_mut() {
        object.insert("api_listener".into(), api_listener_disclosure(&state, &cfg));
    }
    match q.key {
        Some(key) => {
            let val = dot_get(&full, &key).ok_or((StatusCode::NOT_FOUND, "Key not found"))?;
            let mut answer = serde_json::json!({ "key": &key, "value": val });
            if api_query_includes_listener(&key) {
                answer["api_listener"] = api_listener_disclosure(&state, &cfg);
            }
            if matches!(key.as_str(), "api.host" | "api.port") {
                if let Some(bind) = api_bind_disclosure(&state, &cfg) {
                    answer["api_bind"] = bind;
                }
            }
            Ok(Json(answer))
        }
        None => Ok(Json(full)),
    }
}

fn api_query_includes_listener(key: &str) -> bool {
    key == "api" || key.starts_with("api.")
}

#[derive(Deserialize)]
pub struct PatchConfigBody {
    key: Option<String>,
    value: Option<serde_json::Value>,
    #[serde(flatten)]
    partial: serde_json::Map<String, serde_json::Value>,
}

/// THE AUTHORITY RULE at the config seam. A write that names one key is the
/// shape an agent's own CLI makes, and a write that arrives from inside a tab
/// came from something running in one — either way nobody tapped anything, so
/// neither may move where notifications go. An agent offers instead, and the
/// tapped answer is what applies it.
pub(crate) fn admit_config_write(
    caller_tab: Option<&str>,
    key: Option<&str>,
    partial: &serde_json::Map<String, serde_json::Value>,
) -> Result<(), String> {
    use codeterm_service_core::notification::authority::{admit_unattended_change, SURFACE_ROOT};
    if let Some(key) = key {
        return admit_unattended_change(key);
    }
    if caller_tab.is_some() && partial.contains_key(SURFACE_ROOT) {
        return admit_unattended_change(SURFACE_ROOT);
    }
    Ok(())
}

pub async fn patch_config_api(
    AxumState(state): AxumState<AppState>,
    Extension(origin): Extension<crate::auth::AuthenticatedOrigin>,
    headers: HeaderMap,
    Json(body): Json<PatchConfigBody>,
) -> Response {
    if body.key.iter().chain(body.partial.keys()).any(|key| {
        if key == "chat_wallpaper" {
            return body.partial.get("chat_wallpaper").is_none_or(|wallpaper| {
                serde_json::to_value(&state.config.lock().chat_wallpaper)
                    .ok()
                    .as_ref()
                    != Some(wallpaper)
            });
        }
        key.starts_with("chat_wallpaper.")
    }) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": {
                    "code": "wallpaper_route_required",
                    "message": "Use PUT /api/chat-wallpaper to change the chat wallpaper.",
                    "method": "PUT",
                    "path": "/api/chat-wallpaper",
                }
            })),
        )
            .into_response();
    }
    if body.key.as_deref() == Some("apps.root") {
        return crate::workspace_app_routes::root::handle_config_apps_root_patch(
            &state,
            origin,
            headers,
            body.value.as_ref(),
        )
        .await
        .into_response();
    }
    if body.key.as_deref() == Some(crate::workspace_app_routes::origin_port::APPS_ORIGIN_PORT_KEY) {
        return crate::workspace_app_routes::origin_port::handle_config_apps_origin_port_patch(
            &state,
            origin,
            headers,
            body.value.as_ref(),
        )
        .await
        .into_response();
    }
    if body.key.iter().chain(body.partial.keys()).any(|key| {
        if key == "apps" {
            return body.partial.get("apps").is_none_or(|apps| {
                serde_json::to_value(&state.config.lock().apps)
                    .ok()
                    .as_ref()
                    != Some(apps)
            });
        }
        key.starts_with("apps.")
    }) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": {
                    "code": "apps_root_route_required",
                    "message": "App settings have their own routes: change the apps folder with POST /api/apps/root, `domios app root set <path>` or `domios config set apps.root <path>`, and the app origin port with `domios config set apps.origin_port <port|0|null>`.",
                    "method": "POST",
                    "path": "/api/apps/root",
                }
            })),
        )
            .into_response();
    }
    apply_config_patch(state, origin, headers, body)
        .await
        .into_response()
}

async fn apply_config_patch(
    state: AppState,
    origin: crate::auth::AuthenticatedOrigin,
    headers: HeaderMap,
    body: PatchConfigBody,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    use codeterm_service_core::config::{
        browser_blueprint_origins, browser_blueprint_profiles, valid_browser_blueprint_origin,
        BROWSER_BLUEPRINT_ORIGINS_SETTING, BROWSER_BLUEPRINT_PROFILES_SETTING,
    };
    let cfg = state.config.lock().clone();
    let mut cfg_json = serde_json::to_value(&cfg)
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;

    if let (Some(key), Some(value)) = (body.key.as_deref(), &body.value) {
        if matches!(
            key,
            BROWSER_BLUEPRINT_PROFILES_SETTING | BROWSER_BLUEPRINT_ORIGINS_SETTING
        ) && !cfg.plugins.contains_key("browser")
        {
            cfg_json["plugins"]["browser"] = serde_json::json!({});
        }
        dot_set(&mut cfg_json, key, value.clone())
            .map_err(|_| (StatusCode::BAD_REQUEST, "Invalid key path".to_string()))?;
    } else if !body.partial.is_empty() {
        if let serde_json::Value::Object(ref mut map) = cfg_json {
            for (k, v) in &body.partial {
                if k == "key" || k == "value" {
                    continue;
                }
                map.insert(k.clone(), v.clone());
            }
        }
    } else {
        return Err((
            StatusCode::BAD_REQUEST,
            "Provide key+value or partial config".to_string(),
        ));
    }

    let mut new_cfg: codeterm_service_core::config::schema::AppConfig =
        serde_json::from_value(cfg_json)
            .map_err(|error| (StatusCode::BAD_REQUEST, error.to_string()))?;
    crate::workspace_app_routes::origin_port::check_api_port_against_origin_port(
        new_cfg.api.port,
        new_cfg.apps.origin_port,
    )
    .map_err(|message| (StatusCode::BAD_REQUEST, message))?;
    if new_cfg.chat_wallpaper != cfg.chat_wallpaper || new_cfg.appearance != cfg.appearance {
        return Err((
            StatusCode::BAD_REQUEST,
            "Use the Appearance Lab or domios appearance propose and apply to change machine appearance settings".into(),
        ));
    }
    if new_cfg.browser_upload_folders != cfg.browser_upload_folders
        && origin != crate::auth::AuthenticatedOrigin::Owner
    {
        return Err((
            StatusCode::FORBIDDEN,
            "Only the owner can change browser upload folders".into(),
        ));
    }
    let blueprint_profiles = browser_blueprint_profiles(&new_cfg);
    if blueprint_profiles != browser_blueprint_profiles(&cfg) {
        if origin != crate::auth::AuthenticatedOrigin::Owner {
            return Err((
                StatusCode::FORBIDDEN,
                format!("Only the owner can change {BROWSER_BLUEPRINT_PROFILES_SETTING}"),
            ));
        }
        if let Some(profiles) = blueprint_profiles {
            let profiles = profiles.as_array().ok_or((
                StatusCode::BAD_REQUEST,
                format!("{BROWSER_BLUEPRINT_PROFILES_SETTING} must be an array of profile names"),
            ))?;
            for profile in profiles {
                let profile = profile.as_str().unwrap_or_default();
                codeterm_service_core::service::browser::profile::validate_named_profile(profile)
                    .map_err(|message| (StatusCode::BAD_REQUEST, message))?;
            }
        }
    }
    let blueprint_origins = browser_blueprint_origins(&new_cfg);
    if blueprint_origins != browser_blueprint_origins(&cfg) {
        if origin != crate::auth::AuthenticatedOrigin::Owner {
            return Err((
                StatusCode::FORBIDDEN,
                format!("Only the owner can change {BROWSER_BLUEPRINT_ORIGINS_SETTING}"),
            ));
        }
        let invalid_origins = || {
            (
            StatusCode::BAD_REQUEST,
            format!("{BROWSER_BLUEPRINT_ORIGINS_SETTING} must map profile names to arrays of exact HTTP(S) origins"),
        )
        };
        if let Some(origins) = blueprint_origins {
            for (profile, sites) in origins.as_object().ok_or_else(invalid_origins)? {
                codeterm_service_core::service::browser::profile::validate_named_profile(profile)
                    .map_err(|message| (StatusCode::BAD_REQUEST, message))?;
                if !sites.as_array().is_some_and(|sites| {
                    sites
                        .iter()
                        .all(|site| site.as_str().is_some_and(valid_browser_blueprint_origin))
                }) {
                    return Err(invalid_origins());
                }
            }
        }
    }
    let headers = crate::auth::ActorHeaders::authenticate(&state, headers)?;
    if admit_config_write(
        crate::tab_routes::caller_tab_header(&headers).as_deref(),
        body.key.as_deref(),
        &body.partial,
    )
    .is_err()
    {
        return Err((
            StatusCode::FORBIDDEN,
            "Where notifications go changes only on a tapped answer".to_string(),
        ));
    }
    for (profile, folders) in &new_cfg.browser_upload_folders {
        codeterm_service_core::service::browser::profile::validate_named_profile(profile)
            .map_err(|message| (StatusCode::BAD_REQUEST, message))?;
        for folder in folders {
            let path = std::path::Path::new(folder);
            if !path.is_absolute()
                || folder.len() > 4096
                || path.components().any(|part| {
                    matches!(
                        part,
                        std::path::Component::ParentDir | std::path::Component::CurDir
                    )
                })
                || folder
                    .split(['/', '\\'])
                    .any(|part| matches!(part, "." | ".."))
            {
                return Err((
                    StatusCode::BAD_REQUEST,
                    "Browser upload folders must be absolute folders without traversal".into(),
                ));
            }
        }
    }
    codeterm_service_core::config::sanitize_plugin_settings(&mut new_cfg);
    let general_provider_changed =
        new_cfg.general_agent.agent_provider != cfg.general_agent.agent_provider;
    let general_profile_changed =
        new_cfg.general_agent.launch_profile != cfg.general_agent.launch_profile;
    if general_provider_changed || general_profile_changed {
        if general_provider_changed && !general_profile_changed {
            let declares_launch_profiles = state
                .svc
                .agent_registry
                .with_provider(&new_cfg.general_agent.agent_provider, |provider| {
                    provider
                        .agent_runtime()
                        .is_some_and(|runtime| runtime.launch_profiles.is_some())
                })
                .unwrap_or(false);
            if !declares_launch_profiles {
                new_cfg.general_agent.launch_profile = None;
            }
        }
        codeterm_service_core::service::general_agent::validate_general_agent_provider(
            &state.svc.agent_registry,
            &new_cfg.general_agent.agent_provider,
            new_cfg.general_agent.launch_profile.as_deref(),
        )
        .map_err(|message| (StatusCode::BAD_REQUEST, message))?;
    }
    codeterm_service_core::config::bounds::validate_app_config(&new_cfg)
        .map_err(|message| (StatusCode::BAD_REQUEST, message))?;
    new_cfg.api.token = cfg.api.token.clone();
    codeterm_service_core::config::validate_api_trust_boundary(&new_cfg.api)
        .map_err(|message| (StatusCode::BAD_REQUEST, message))?;

    // builtin fresh (clients send the old colors along with the new name).
    let current_theme_name = state.config.lock().theme.name.clone();
    if new_cfg.theme.name != current_theme_name {
        let requested = new_cfg.theme.name.clone();
        if let Some(mut builtin) = codeterm_service_core::config::schema::get_any_theme(&requested)
        {
            builtin.name = requested;
            new_cfg.theme = builtin;
        }
    } else {
        codeterm_service_core::config::resolve_theme(&mut new_cfg);
    }
    if new_cfg.theme != cfg.theme {
        let mut look = codeterm_service_core::config::schema::AppearanceLook::from_config(&new_cfg);
        look.wallpaper = cfg.chat_wallpaper.clone();
        super::appearance_routes::validate(&look)?;
    }

    // Detect rename so can sync mesh state + push the new name to peers. Mirror of the same logic in the Tauri update_config command.
    let prev_name = state.config.lock().mesh.instance_name.clone();
    let prev_mesh_enabled = state.config.lock().mesh.enabled;
    let prev_telegram_enabled = cfg.integrations.telegram_enabled;
    let neighbors_changed = cfg.neighbors.enabled != new_cfg.neighbors.enabled;
    let plan_reminders_changed =
        cfg.orchestration.plan_reminders != new_cfg.orchestration.plan_reminders;
    let prompt_suggestions_disabled =
        cfg.prompt_suggestions_enabled && !new_cfg.prompt_suggestions_enabled;
    let native_prompt_suggestions_disabled =
        cfg.agent.native_prompt_suggestions && !new_cfg.agent.native_prompt_suggestions;
    let agent_child_priority_changed =
        cfg.agent.lower_agent_child_priority != new_cfg.agent.lower_agent_child_priority;
    let new_name = new_cfg.mesh.instance_name.clone();
    let new_mesh_enabled = new_cfg.mesh.enabled;
    let renamed = !new_name.is_empty() && new_name != prev_name;
    let mesh_toggled = prev_mesh_enabled != new_mesh_enabled;
    let changed_catalogue_settings =
        codeterm_service_core::config::changed_provider_settings(&cfg, &new_cfg);

    let config_state = state.config.clone();
    let expected_config = cfg.clone();
    new_cfg = tokio::task::spawn_blocking(move || {
        if origin == crate::auth::AuthenticatedOrigin::Owner {
            codeterm_service_core::config::save_owner_config_and_apply(
                &config_state,
                new_cfg,
                &expected_config,
            )
            .map_err(|error| match error {
                codeterm_service_core::config::ConfigCommitError::StaleUploadFolders
                | codeterm_service_core::config::ConfigCommitError::StaleBlueprintProfiles => {
                    (StatusCode::CONFLICT, error.to_string())
                }
                codeterm_service_core::config::ConfigCommitError::Save(message) => {
                    (StatusCode::INTERNAL_SERVER_ERROR, message)
                }
            })
        } else {
            codeterm_service_core::config::save_config_and_apply(&config_state, new_cfg)
                .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error))
        }
    })
    .await
    .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))??;

    if new_cfg.theme.name != current_theme_name {
        state
            .svc
            .record_product_feature(codeterm_analytics::Feature::ThemeChanged);
    }

    if serde_json::to_value(&cfg.plugins).ok() != serde_json::to_value(&new_cfg.plugins).ok() {
        let disabled_plugins =
            codeterm_service_core::plugin::disabled_plugin_ids(&cfg.plugins, &new_cfg.plugins);
        let svc = state.svc.clone();
        let _ = tokio::task::spawn_blocking(move || {
            for id in disabled_plugins {
                codeterm_service_core::plugin::close_plugin_execs(&id);
            }
            svc.reconcile_plugin_schedules();
            svc.refresh_plugin_hints();
        })
        .await;
        if let Err(error) =
            codeterm_commands::update::discovery::plugins_changed(state.svc.ui.clone()).await
        {
            log::warn!("[plugin-update] settings availability refresh failed: {error}");
        }
    }
    codeterm_service_core::agent::model_binary_watch::refresh_after_settings_change(
        &state.svc.agent_registry,
        &state.svc.chatbackend_registry,
        changed_catalogue_settings,
    );

    // this, browser clients save the config but never see it applied.
    state.svc.ui.emit(
        "config-changed",
        serde_json::to_value(&new_cfg).unwrap_or_default(),
    );
    if neighbors_changed {
        state.svc.neighbors_config_changed();
    }
    if plan_reminders_changed {
        state.svc.request_curator_reconcile_all();
    }
    if prompt_suggestions_disabled {
        state.svc.clear_all_prompt_suggestions();
    } else if native_prompt_suggestions_disabled {
        state.svc.clear_native_prompt_suggestions();
    }
    if agent_child_priority_changed {
        let lower = new_cfg.agent.lower_agent_child_priority;
        let pty = state.svc.pty.clone();
        let _ = tokio::task::spawn_blocking(move || {
            codeterm_service_core::service::agent_runtime::apply_child_priority(lower);
            let agent_ptys = pty.lock().agent_sessions();
            for session in agent_ptys {
                session.apply_below_normal_priority(lower);
            }
        })
        .await;
    }

    if !prev_telegram_enabled && new_cfg.integrations.telegram_enabled {
        codeterm_service_core::startup::spawn_telegram_bridge(state.svc.clone());
    } else if prev_telegram_enabled && !new_cfg.integrations.telegram_enabled {
        codeterm_service_core::startup::spawn_stop_telegram_bridge(state.svc.clone());
    }

    if mesh_toggled {
        let mesh = state.mesh.clone();
        let ui = state.svc.ui.clone();
        let _ = tokio::task::spawn_blocking(move || {
            codeterm_service_core::mesh::apply_mesh_enabled_runtime(
                &mesh,
                ui.as_ref(),
                new_mesh_enabled,
            );
        })
        .await;
    }

    if renamed {
        let mesh = state.mesh.clone();
        {
            let mut m = mesh.lock();
            m.ident.instance_name = new_name.clone();
        }
        log::info!(
            "[mesh] instance renamed: {:?} -> {}, broadcasting announce",
            prev_name,
            new_name
        );
        tokio::spawn(async move {
            let report = codeterm_service_core::mesh::broadcast_announce(&mesh, None).await;
            log::info!(
                "[mesh] post-rename announce sent={} ok={} stale={} errors={}",
                report.sent,
                report.ok,
                report.stale_peers.len(),
                report.errors.len()
            );
        });
    }

    let mut applied = serde_json::json!({ "ok": true });
    applied["api_listener"] = api_listener_disclosure(&state, &new_cfg);
    if let Some(bind) = api_bind_disclosure(&state, &new_cfg) {
        log::warn!(
            "[api] config stores {} but the live listener holds {} — restart to apply",
            bind["configured"],
            bind["live"]
        );
        applied["api_bind"] = bind;
    }
    Ok(Json(applied))
}

fn dot_get(val: &serde_json::Value, path: &str) -> Option<serde_json::Value> {
    let mut current = val;
    for key in path.split('.') {
        current = current.get(key)?;
    }
    Some(current.clone())
}

fn dot_set(val: &mut serde_json::Value, path: &str, new_val: serde_json::Value) -> Result<(), ()> {
    let parts: Vec<&str> = path.split('.').collect();
    if parts.is_empty() {
        return Err(());
    }
    let mut current = val;
    for &key in &parts[..parts.len() - 1] {
        current = current.get_mut(key).ok_or(())?;
    }
    if let serde_json::Value::Object(ref mut map) = current {
        map.insert(parts.last().unwrap().to_string(), new_val);
        Ok(())
    } else {
        Err(())
    }
}

pub async fn bridge_send_api(
    AxumState(state): AxumState<AppState>,
    _headers: HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, (StatusCode, &'static str)> {
    let text = body
        .get("text")
        .and_then(|v| v.as_str())
        .ok_or((StatusCode::BAD_REQUEST, "text required"))?;
    let chat_id = body.get("chat_id").and_then(|v| v.as_i64());

    let buttons = codeterm_service_core::bridge::manager::caller_buttons(body.get("buttons"))
        .map_err(|message| (StatusCode::BAD_REQUEST, message))?;
    let tx = state.svc.bridge_outbound.lock();
    let tx = tx
        .as_ref()
        .ok_or((StatusCode::SERVICE_UNAVAILABLE, "Bridge not active"))?;
    let append = body
        .get("append")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    tx.send(codeterm_service_core::bridge::manager::OutboundMessage {
        user_id: chat_id,
        content: codeterm_service_core::bridge::traits::OutboundContent::Text {
            text: text.to_string(),
        },
        append,
        buttons,
        edit: None,
        completion: None,
        receipt: None,
        route: codeterm_service_core::bridge::manager::OutboundRoute::Chat,
    })
    .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "Send failed"))?;

    Ok(Json(serde_json::json!({"ok": true})))
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod upload_grants_tests;
