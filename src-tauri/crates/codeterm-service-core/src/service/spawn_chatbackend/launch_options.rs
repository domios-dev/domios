use crate::service::{permission_policy, ServiceContext, SpawnAgentParams};

pub(super) fn apply_model(
    svc: &ServiceContext,
    provider: &str,
    config: &mut serde_json::Value,
    resume: Option<&str>,
    personal_chat: bool,
) -> Result<(), String> {
    let requested = config
        .get("model")
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned);
    let resolution = crate::service::spawn::resolve_launch_model_with_notice(
        personal_chat,
        &svc.configuration(),
        &svc.agent_registry,
        provider,
        requested,
        resume,
    );
    if let Some(model) = resolution.model {
        config
            .as_object_mut()
            .ok_or("Runtime spawn config must be an object")?
            .insert("model".into(), serde_json::json!(model));
    }
    Ok(())
}

fn permission_request(requested: Option<bool>, authorized: bool) -> bool {
    requested.unwrap_or(authorized) && authorized
}

/// Whether this is a fresh chat nobody gave an access mode, opened on this machine.
pub(super) fn opens_own_access(
    svc: &ServiceContext,
    provider: &str,
    spec: &crate::service::spawn::SpawnTabSpec,
) -> bool {
    let unchosen = spec.chatbackend_launch.as_ref().map_or(true, |launch| {
        let params = &launch.params;
        launch.agent.resume_session_id.is_none()
            && launch.runtime_fork.is_none()
            && launch.owner_linkage.is_none()
            && params.existing_tab_id.is_none()
            && params.skip_permissions.is_none()
            && params.sandbox.is_none()
            && params.execution_intent.is_none()
            && params.neighbor_authority.is_none()
            && params.remote_origin_peer_id.is_none()
    });
    unchosen && crate::service::agent_runtime::own_access::offered(svc, provider)
}

pub(super) fn runtime_launch_mode(full_access: bool, own_access: bool) -> &'static str {
    if own_access {
        codeterm_plugin::agent_runtime::OWN_SETTINGS_MODE
    } else if full_access {
        "full-access"
    } else {
        "auto-accept-edits"
    }
}

pub(super) fn authorize(
    svc: &ServiceContext,
    provider: &str,
    params: Option<&SpawnAgentParams>,
) -> Result<SpawnAgentParams, String> {
    let mut params = params.cloned().unwrap_or_default();
    let carried = params
        .permission_bypass_authorization
        .take()
        .filter(|authorization| authorization.authorizes(provider));
    let authorization = if params.skip_permissions == Some(false) || carried.is_some() {
        carried
    } else {
        permission_policy::spawn_permission_bypass_for_params(
            svc,
            provider,
            params.role.as_deref() == Some("Worker"),
            &params,
        )?
    };
    params.skip_permissions = Some(permission_request(
        params.skip_permissions,
        authorization.is_some(),
    ));
    params.permission_bypass_authorization = authorization;
    Ok(params)
}

pub(super) fn apply_prepared(
    mut config: serde_json::Value,
    provider: &str,
    nonce: Option<&str>,
    options: Option<&crate::multiplexer::types::RestorableRuntimeLaunchOptions>,
) -> Result<serde_json::Value, String> {
    let Some(options) = options else {
        return Ok(config);
    };
    if options.provider_id != provider || nonce != Some(options.binding_nonce.as_str()) {
        return Err("Runtime launch options binding changed".into());
    }
    if config.is_null() {
        config = serde_json::json!({});
    }
    let object = config
        .as_object_mut()
        .ok_or("Runtime spawn config must be an object")?;
    object.insert("mode".into(), serde_json::json!(options.mode));
    object.insert(
        "additionalDirectories".into(),
        serde_json::json!(options.additional_directories),
    );
    if let Some(access) = options.network_access {
        object.insert("networkAccess".into(), serde_json::json!(access));
    } else {
        object.remove("networkAccess");
    }
    if let Some(mode) = &options.full_access_mode {
        object.insert("fullAccessMode".into(), serde_json::json!(mode));
    } else {
        object.remove("fullAccessMode");
    }
    Ok(config)
}

pub(super) fn apply_service_tier_default(
    config: &mut serde_json::Value,
    supported: bool,
    default: Option<codeterm_plugin::agent_runtime::RuntimeServiceTierSelection>,
) {
    if supported && config.get("serviceTier").is_none() {
        config["serviceTier"] = serde_json::json!(default.unwrap_or_default());
    }
}

#[cfg(test)]
#[path = "launch_options/tests.rs"]
mod tests;
