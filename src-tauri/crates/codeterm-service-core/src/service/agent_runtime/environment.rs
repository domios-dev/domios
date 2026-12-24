use crate::service::ServiceContext;
use parking_lot::Mutex;
use std::{collections::HashMap, sync::LazyLock};

#[cfg(windows)]
mod windows_powershell;

#[derive(Clone)]
struct LaunchEnvironment {
    provider: String,
    nonce: String,
    extra: HashMap<String, String>,
}
static ENVIRONMENTS: LazyLock<Mutex<HashMap<String, LaunchEnvironment>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(super) fn revoke(tab: &str) {
    ENVIRONMENTS.lock().remove(tab);
}

pub(super) fn compose(
    svc: &ServiceContext,
    tab: &str,
    provider: &str,
    nonce: &str,
) -> Result<HashMap<String, String>, String> {
    let extra = ENVIRONMENTS
        .lock()
        .get(tab)
        .filter(|env| env.provider == provider && env.nonce == nonce)
        .map(|env| env.extra.clone())
        .unwrap_or_default();
    let mut owned = svc.tab_env(tab)?;
    owned.insert(
        codeterm_util::tab_launch::FILE_ENV.into(),
        svc.runtime_credential_file(tab, nonce)?,
    );
    let mut environment = compose_owned_environment(extra, owned);
    let invocation = match super::engine::for_tab(tab) {
        Some(session) => session.invocation.lock().clone(),
        None => codeterm_plugin::provider_account::current(),
    };
    if let Some(invocation) = invocation {
        invocation.apply_environment(&mut environment);
    }
    Ok(environment)
}

pub(super) fn compose_for_account_restart(
    svc: &ServiceContext,
    tab: &str,
    provider: &str,
    nonce: &str,
    invocation: Option<&codeterm_plugin::provider_account::InvocationContext>,
) -> Result<HashMap<String, String>, String> {
    let mut environment = compose(svc, tab, provider, nonce)?;
    if let Some(old) =
        super::engine::for_tab(tab).and_then(|session| session.invocation.lock().clone())
    {
        for (key, _) in old.environment_entries() {
            environment.retain(|existing, _| {
                existing != key && !(cfg!(windows) && existing.eq_ignore_ascii_case(key))
            });
        }
    }
    if let Some(invocation) = invocation {
        invocation.apply_environment(&mut environment);
    }
    Ok(environment)
}

pub(super) fn prepare_spawn(
    svc: &ServiceContext,
    tab: &str,
    launch: &super::launch_profile::ResolvedLaunch,
    env: &mut HashMap<String, String>,
    restricted_cli: bool,
) -> Result<(), String> {
    launch.apply_environment(
        env,
        crate::service::execution_sandbox::environment(svc, tab),
    );
    #[cfg(windows)]
    if launch.capability.restricted_cli.is_some() {
        windows_powershell::configure(svc, tab, env)?;
    }
    let scope = super::cli_exception::SCOPE_ENV;
    env.remove(scope);
    mark_runtime_agent(
        env,
        launch.capability.holds_busy_submits() && !launch.capability.mid_turn_input,
    );
    if restricted_cli {
        env.insert(scope.into(), super::cli_exception::SCOPE.into());
    }
    Ok(())
}

/// Applied last, so neither owner settings nor an inherited value can claim it.
pub(super) fn mark_runtime_agent(env: &mut HashMap<String, String>, turn_scoped: bool) {
    env.remove(codeterm_util::tab_launch::RUNTIME_AGENT_ENV);
    if turn_scoped {
        env.insert(
            codeterm_util::tab_launch::RUNTIME_AGENT_ENV.into(),
            "1".into(),
        );
    }
}

fn compose_owned_environment(
    mut extra: HashMap<String, String>,
    owned: HashMap<String, String>,
) -> HashMap<String, String> {
    for key in [
        "CODETERM_TAB_ID",
        "CODETERM_PLAN_ID",
        "CODETERM_TASK_ID",
        "CODETERM_ATTEMPT_ID",
        "CODETERM_ROLE",
        "CODETERM_TEAM_ID",
        "CODETERM_PARENT_TAB_ID",
        "CODETERM_WORKER_ID",
        "CODETERM_SESSION_BINDING_NONCE",
        "CODETERM_SHELL_NONCE",
        "CODETERM_API_URL",
        "CODETERM_API_PORT",
        "CODETERM_API_TOKEN",
        "CODETERM_LAUNCH_FILE",
        "CODETERM_SOCKET_PATH",
        "CODETERM_PAD_DIR",
        "CODETERM_LANE_BASE",
    ] {
        extra.remove(key);
    }
    extra.extend(owned);
    extra
}

impl ServiceContext {
    pub fn prepare_agent_runtime_launch_env(
        &self,
        tab: &str,
        extra_env: &HashMap<String, String>,
    ) -> Result<(), String> {
        if extra_env.len() > 256
            || extra_env
                .iter()
                .any(|(key, value)| key.contains(['=', '\0']) || value.contains('\0'))
            || extra_env
                .iter()
                .map(|(key, value)| key.len() + value.len())
                .sum::<usize>()
                > 4 * 1024 * 1024
        {
            return Err("Runtime launch environment exceeds host bounds".into());
        }
        let (provider, nonce) = self
            .mux
            .read()
            .get_tab(tab)
            .map(|target| {
                (
                    target.agent_type.clone(),
                    target.session_binding_nonce.clone(),
                )
            })
            .ok_or("Runtime tab unavailable")?;
        let provider = provider.ok_or("Runtime provider unavailable")?;
        let nonce = nonce.ok_or("Runtime binding nonce unavailable")?;
        if !super::engine::requested(self, &provider) {
            return Err("Runtime capability unavailable".into());
        }
        let mux = self.mux.read();
        let current = mux.get_tab(tab).ok_or("Runtime tab unavailable")?;
        if current.agent_type.as_deref() != Some(provider.as_str())
            || current.session_binding_nonce.as_deref() != Some(nonce.as_str())
            || crate::service::messenger::switch_handoff::launch_authority(self, tab)
                .is_some_and(|authority| !authority.matches(current))
        {
            return Err("Runtime launch environment authority changed".into());
        }
        ENVIRONMENTS.lock().insert(
            tab.into(),
            LaunchEnvironment {
                provider,
                nonce,
                extra: extra_env.clone(),
            },
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests;
