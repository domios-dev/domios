use std::time::Duration;

use parking_lot::Mutex;
use serde::Serialize;

use super::registry::check_control;
use super::types::{ActiveAppInstance, AppBackendStatus, WorkspaceAppError};
use super::WorkspaceAppsRegistry;
use crate::service::spawn::SpawnTabSpec;
use crate::service::{ExecWaiter, ServiceContext};

#[derive(Clone, Serialize)]
pub struct RuntimeInstallResponse {
    pub operation_id: String,
    pub tab_id: String,
}

struct RuntimeInstallJob {
    response: RuntimeInstallResponse,
    phase: &'static str,
    error: Option<String>,
}

#[derive(Default)]
struct RuntimeInstallState {
    active: Mutex<Option<RuntimeInstallJob>>,
}

fn installer_command(platform: &str) -> Option<&'static str> {
    match platform {
        "windows" => Some(
            r#"$ErrorActionPreference = 'Stop'; $fnm = Join-Path $env:LOCALAPPDATA 'Microsoft/WinGet/Links/fnm.exe'; if (-not (Test-Path -LiteralPath $fnm)) { winget install --id Schniz.fnm --exact --scope user --accept-package-agreements --accept-source-agreements --disable-interactivity; if ($LASTEXITCODE -ne 0) { throw 'Could not install fnm' } }; $env:FNM_DIR = Join-Path $env:USERPROFILE '.domios/node-fnm'; $env:FNM_NODE_DIST_MIRROR = 'https://nodejs.org/dist'; & $fnm install 22; if ($LASTEXITCODE -ne 0) { throw 'Could not install Node.js' }"#,
        ),
        "macos" | "linux" => Some(
            r#"bash -c 'set -eo pipefail; export NVM_DIR="$HOME/.domios/node-nvm"; mkdir -p "$NVM_DIR"; tmp="$(mktemp)"; trap '\''rm -f "$tmp"'\'' EXIT; curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.41.0/install.sh -o "$tmp"; PROFILE=/dev/null bash "$tmp"; . "$NVM_DIR/nvm.sh"; nvm install 22'"#,
        ),
        _ => None,
    }
}

fn emit(
    svc: &ServiceContext,
    job: &RuntimeInstallResponse,
    phase: &'static str,
    error: Option<&str>,
) {
    {
        let mut active = svc.ext_or_init(RuntimeInstallState::default).active.lock();
        if let Some(current) = active
            .as_mut()
            .filter(|current| current.response.operation_id == job.operation_id)
        {
            current.phase = phase;
            current.error = error.map(str::to_owned);
        }
    }
    svc.ui.emit(
        "app-runtime-install",
        serde_json::json!({
            "operation_id": job.operation_id,
            "runtime": "node",
            "phase": phase,
            "tab_id": job.tab_id,
            "error": error,
        }),
    );
}

impl WorkspaceAppsRegistry {
    fn runtime_app(
        &self,
        svc: &ServiceContext,
        caller: Option<&str>,
        app_id: &str,
    ) -> Result<ActiveAppInstance, WorkspaceAppError> {
        let current = self
            .inner
            .lock()
            .active
            .get(app_id)
            .map(|entry| entry.instance.clone())
            .ok_or_else(|| WorkspaceAppError::NotFound(format!("App '{app_id}' not found")))?;
        check_control(svc, caller, &current)?;
        if !current.backend.as_ref().is_some_and(|spec| {
            super::node_runtime::is_node_core_backend(&current.source, current.core, &spec.command)
        }) {
            return Err(WorkspaceAppError::BadRequest(
                "App does not require the Node.js runtime".into(),
            ));
        }
        Ok(current)
    }

    pub fn recheck_runtime(
        &self,
        svc: &ServiceContext,
        caller: Option<&str>,
        app_id: &str,
    ) -> Result<ActiveAppInstance, WorkspaceAppError> {
        self.runtime_app(svc, caller, app_id)?;
        self.reload(svc, caller, app_id)
    }

    pub fn install_runtime(
        &self,
        svc: &ServiceContext,
        caller: Option<&str>,
        app_id: &str,
        runtime: &str,
    ) -> Result<RuntimeInstallResponse, WorkspaceAppError> {
        let app = self.runtime_app(svc, caller, app_id)?;
        if runtime != "node"
            || app.backend_runtime.as_ref().map(|info| info.status)
                != Some(AppBackendStatus::NeedsRuntime)
        {
            return Err(WorkspaceAppError::BadRequest(
                "App is not waiting for Node.js".into(),
            ));
        }
        let platform = crate::agent::provider::current_platform_tag();
        let command = installer_command(platform).ok_or_else(|| {
            WorkspaceAppError::BadRequest(
                "Node.js installation is not supported on this platform".into(),
            )
        })?;
        let state = svc.ext_or_init(RuntimeInstallState::default);
        let mut active = state.active.lock();
        if let Some(job) = active.as_ref() {
            let response = job.response.clone();
            let terminal =
                matches!(job.phase, "completed" | "failed").then(|| (job.phase, job.error.clone()));
            drop(active);
            if let Some((phase, error)) = terminal {
                emit(svc, &response, phase, error.as_deref());
            }
            return Ok(response);
        }
        let handle = svc
            .spawn_tab(SpawnTabSpec {
                shell: None,
                purpose: crate::multiplexer::types::ShellPurpose::Deploy,
                title: Some("NodeInstall".into()),
                description: Some("Install Node.js for Studio apps".into()),
                ..Default::default()
            })
            .map_err(WorkspaceAppError::Internal)?;
        let tab_id = handle.tab_id;
        let dispatched = (|| {
            svc.ensure_tab_pty_for_send(&tab_id)?;
            let pty = svc.resolve_pty_id(&tab_id)?;
            if !crate::service::pty_io::await_shell_prompt(
                &svc.screen_state,
                &pty,
                Duration::from_secs(30),
            ) {
                return Err("Node.js installer shell did not become ready".to_string());
            }
            let waiter = ExecWaiter::register(&pty);
            svc.send_shell_spawn_after_ready(&pty, command)?;
            Ok::<_, String>(waiter)
        })();
        let waiter = match dispatched {
            Ok(waiter) => waiter,
            Err(error) => {
                let _ = svc.close_tab_with_reason(
                    &tab_id,
                    crate::multiplexer::types::TabCloseReason::SpawnRollback,
                );
                return Err(WorkspaceAppError::Internal(error));
            }
        };
        let job = RuntimeInstallResponse {
            operation_id: uuid::Uuid::new_v4().to_string(),
            tab_id,
        };
        *active = Some(RuntimeInstallJob {
            response: job.clone(),
            phase: "downloading",
            error: None,
        });
        drop(active);
        emit(svc, &job, "downloading", None);
        let service = svc.clone();
        let task_job = job.clone();
        crate::async_runtime::spawn(async move {
            emit(&service, &task_job, "installing", None);
            let completion = waiter.wait(Duration::from_secs(600)).await;
            let verifier_service = service.clone();
            let verifier_job = task_job.clone();
            let outcome = tokio::task::spawn_blocking(move || {
                if completion.is_none() {
                    let _ = verifier_service.close_tab_with_reason(
                        &verifier_job.tab_id,
                        crate::multiplexer::types::TabCloseReason::SpawnRollback,
                    );
                }
                emit(&verifier_service, &verifier_job, "verifying", None);
                if completion.and_then(|value| value.exit_code()) != Some(0) {
                    return Err("Node.js installer did not complete successfully".to_string());
                }
                match super::node_runtime::admission() {
                    Ok(None) => Ok(()),
                    Ok(Some(_)) => {
                        Err("Node.js 22.14 or newer was not found after installation".into())
                    }
                    Err(error) => Err(error),
                }
            })
            .await
            .unwrap_or_else(|error| Err(format!("Node.js verification failed: {error}")));
            match outcome {
                Ok(()) => {
                    emit(&service, &task_job, "completed", None);
                    let starter_service = service.clone();
                    let _ = tokio::task::spawn_blocking(move || {
                        starter_service
                            .workspace_apps()
                            .start_waiting_node_backends(&starter_service);
                    })
                    .await;
                }
                Err(error) => emit(&service, &task_job, "failed", Some(&error)),
            }
            *service
                .ext_or_init(RuntimeInstallState::default)
                .active
                .lock() = None;
        });
        Ok(job)
    }

    fn start_waiting_node_backends(&self, svc: &ServiceContext) {
        let apps: Vec<String> = self
            .inner
            .lock()
            .active
            .values()
            .filter(|entry| {
                entry
                    .instance
                    .backend_runtime
                    .as_ref()
                    .is_some_and(|info| info.status == AppBackendStatus::NeedsRuntime)
            })
            .map(|entry| entry.instance.app_id.clone())
            .collect();
        for app_id in apps {
            self.reload_waiting_node(svc, &app_id);
        }
    }
}

#[cfg(test)]
mod tests;
