//! The command an agent restart writes into its tab, built from the launch
//! arguments the original spawn recorded so a restart relaunches what ran.

use super::{build_relaunch_command, TabRestartSnapshot};
use crate::service::restored_launch::{
    restore_permission_bypass_authorization, restored_fresh_launch_input,
};
use crate::service::ServiceContext;

pub(super) struct Relaunch {
    pub(super) command: crate::service::orchestrator::PreparedAgentCommand,
    pub(super) task: Option<String>,
}

/// Resume the tab's session when `session_present`, otherwise launch fresh.
pub(super) fn build_relaunch(
    svc: &ServiceContext,
    snap: &TabRestartSnapshot,
    session_present: bool,
) -> Result<Relaunch, String> {
    let provider = snap.target_provider.as_deref().unwrap_or(&snap.provider);
    let provider_changed = provider != snap.provider;
    let confined = svc.mux.read().get_tab(&snap.tab_id).is_some_and(|tab| {
        tab.restorable_launch.execution_sandbox.is_some() || tab.neighbor_authority.is_some()
    });
    let no_command = || format!("provider {provider} returned no launch command");
    if confined {
        if provider_changed {
            return Err(no_command());
        }
        return recorded_launch_relaunch(svc, snap, session_present, None)?.ok_or_else(no_command);
    }
    if !provider_changed {
        if let Some(relaunch) = recorded_launch_relaunch(svc, snap, session_present, None)? {
            return Ok(relaunch);
        }
    }
    let mut task = (!session_present)
        .then(|| {
            crate::service::orchestrator::provider_launch_task(
                &svc.agent_registry,
                provider,
                None,
                snap.role.as_deref(),
                snap.role_profile.as_deref(),
                svc.mux
                    .read()
                    .get_tab(&snap.tab_id)
                    .and_then(|tab| tab.team_id.clone())
                    .as_deref(),
            )
        })
        .flatten();
    if let Some(history) = snap.handoff_history.as_deref() {
        task = Some(crate::service::provider_handoff::compose_launch_task(
            task.as_deref(),
            history,
        ));
    }
    build_relaunch_command(svc, snap, provider, session_present, task.as_deref())
        .filter(|command| !command.trim().is_empty())
        .map(|command| Relaunch {
            command: command.with_stub(provider),
            task,
        })
        .ok_or_else(no_command)
}

/// The restore seam: model, effort, args and identity instructions come from
/// the tab's recorded spawn. `None` when the spawn recorded nothing or the
/// provider resumes through a structured prompt server without model config.
pub(super) fn build_account_relaunch(
    svc: &ServiceContext,
    snap: &TabRestartSnapshot,
    target: &crate::service::agent_lifecycle::AccountRestartTarget,
) -> Option<Relaunch> {
    recorded_launch_relaunch(svc, snap, true, Some(target))
        .ok()
        .flatten()
}

fn recorded_launch_relaunch(
    svc: &ServiceContext,
    snap: &TabRestartSnapshot,
    session_present: bool,
    account: Option<&crate::service::agent_lifecycle::AccountRestartTarget>,
) -> Result<Option<Relaunch>, String> {
    let structured_prompt_server = svc
        .agent_registry
        .with_provider(&snap.provider, |provider| {
            provider.needs_structured_prompt_server()
        })
        .unwrap_or(false);
    let (mut launch_parameters, resolved_model) = {
        let mux = svc.mux.read();
        let Some(tab) = mux.get_tab(&snap.tab_id) else {
            return Ok(None);
        };
        (
            tab.restorable_launch.clone(),
            tab.agent_provider_resolved_model.clone(),
        )
    };
    let model_config_capable = svc
        .agent_registry
        .with_provider(&snap.provider, |provider| {
            provider.model_provider_config().is_some()
        })
        .unwrap_or(false);
    if account.is_none()
        && ((structured_prompt_server && !model_config_capable) || !launch_parameters.captured)
    {
        return Ok(None);
    }
    let permission_bypass_authorization = match restore_permission_bypass_authorization(
        &svc,
        &svc.agent_registry,
        &snap.tab_id,
        &snap.provider,
        &launch_parameters,
    ) {
        Ok(authorization) => authorization,
        Err(error) => {
            log::error!(
                "[agent-restart] refusing policy downgrade for provider={}: {error}",
                snap.provider
            );
            return Ok(None);
        }
    };
    if let Some(account) = account {
        launch_parameters.account_id = account.account_id.clone();
        launch_parameters.account_namespace = account.account_namespace.clone();
    }
    let input = restored_fresh_launch_input(
        &svc.agent_registry,
        crate::service::SpawnAgentParams {
            agent: Some(snap.provider.clone()),
            cwd: snap.cwd.clone(),
            resume_session_id: session_present.then(|| snap.session_id.clone()).flatten(),
            skip_permissions: Some(permission_bypass_authorization.is_some()),
            permission_bypass_authorization,
            model: launch_parameters.model.clone().or(resolved_model),
            role: snap.role.clone(),
            role_profile: snap.role_profile.clone(),
            ..Default::default()
        },
        launch_parameters,
    );
    let command = match account {
        Some(account) => {
            input.prepared_command_with_invocation(svc, &snap.tab_id, account.invocation.clone())
        }
        None => input.prepared_command(svc, &snap.tab_id)?,
    };
    let Some(command) = command else {
        return Ok(None);
    };
    if command.trim().is_empty() {
        return Ok(None);
    }
    // The fresh builder already wrapped its command in the dev stub.
    let command = if input.params.resume_session_id.is_some() {
        command.with_stub(&snap.provider)
    } else {
        command
    };
    Ok(Some(Relaunch {
        command,
        task: input.launch_task,
    }))
}

#[cfg(test)]
mod tests;
