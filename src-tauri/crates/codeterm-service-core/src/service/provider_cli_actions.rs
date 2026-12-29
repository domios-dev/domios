use super::shell_exec::{ExecCompletion, ExecWaiter};
use super::spawn::SpawnTabSpec;
use super::ServiceContext;
use crate::service::MuxEmitCause;
use codeterm_plugin::provider_cli::ProviderCliStatus;
mod update;
pub use update::{job_for_detected as update_job_for_detected, revision as update_revision};

#[derive(Debug, Clone, Copy, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CliOperation {
    Install,
    Update,
}

impl CliOperation {
    fn label(self) -> &'static str {
        match self {
            Self::Install => "install",
            Self::Update => "update",
        }
    }
}

pub(crate) fn operation_command(
    status: &ProviderCliStatus,
    operation: CliOperation,
    platform: &str,
) -> Result<String, String> {
    if !status.required {
        return Err("This provider requires no CLI".into());
    }
    if matches!(operation, CliOperation::Update) {
        if let Some(reason) = &status.update_refusal {
            return Err(reason.clone());
        }
    }
    let command = match operation {
        CliOperation::Install => &status.installer,
        CliOperation::Update => &status.updater,
    };
    let command = command.clone().ok_or_else(|| {
        format!(
            "Provider has no CLI {} command for {platform}",
            operation.label()
        )
    })?;
    if matches!(operation, CliOperation::Install) {
        check_install_prerequisites(&command, &status.installer_prerequisites, platform)?;
    }
    Ok(command)
}

fn check_install_prerequisites(
    command: &str,
    prerequisites: &[codeterm_plugin::provider_cli::CommandPrerequisite],
    platform: &str,
) -> Result<(), String> {
    // Conditional commands may provide alternatives; their probes are advisory.
    if !command.trim_start().starts_with("curl ")
        || command.contains("&&")
        || command.contains("||")
        || command.contains(';')
        || command.contains('\n')
        || command.contains("$(")
        || command.trim_start().starts_with("if ")
        || command.contains(" else ")
    {
        return Ok(());
    }
    if let Some(item) = prerequisites
        .iter()
        .find(|item| item.installed == Some(false))
    {
        let hint = if platform == "linux" && item.binary == "curl" {
            "Install curl (Ubuntu: sudo apt install curl), then retry."
        } else {
            item.hint.as_str()
        };
        return Err(format!("{} is required: {}", item.binary, hint));
    }
    Ok(())
}

#[derive(serde::Serialize)]
pub struct CliLaunch {
    pub tab_id: String,
    pub workspace_id: String,
    pub launch_state: &'static str,
    pub warnings: Vec<String>,
}

#[derive(Debug, PartialEq, Eq)]
enum CompletionRoute {
    AgentReport,
    SystemLog,
}

fn completion_route(agent_type: Option<&str>, agent_booting: bool) -> CompletionRoute {
    if agent_type.is_some() || agent_booting {
        CompletionRoute::AgentReport
    } else {
        CompletionRoute::SystemLog
    }
}

fn report_completion(svc: &ServiceContext, caller: &str, utility_tab: &str, summary: &str) {
    let route = {
        let mux = svc.mux.read();
        mux.get_tab(caller)
            .map(|tab| completion_route(tab.agent_type.as_deref(), tab.agent_booting))
            .unwrap_or(CompletionRoute::SystemLog)
    };
    match route {
        CompletionRoute::AgentReport => {
            if let Err(error) = super::messenger::Messenger::deliver(
                svc,
                caller,
                super::messenger::MessageEnvelope::report("ProviderCLI", utility_tab),
                summary,
            ) {
                log::warn!("[provider-cli] result delivery failed: {error}");
            }
        }
        CompletionRoute::SystemLog => {
            svc.log_system_notice(
                "Provider CLI result".into(),
                Some(summary.into()),
                Some("info"),
            );
        }
    }
}

pub fn launch(
    svc: &ServiceContext,
    provider: &str,
    operation: CliOperation,
    caller: Option<String>,
) -> Result<CliLaunch, String> {
    launch_with_dispatch(svc, provider, operation, caller, |svc, tab_id, command| {
        let pty = svc.resolve_pty_id(tab_id)?;
        svc.send_shell_spawn_after_ready(&pty, command)
    })
}

pub fn launch_with_dispatch(
    svc: &ServiceContext,
    provider: &str,
    operation: CliOperation,
    caller: Option<String>,
    dispatch: impl FnOnce(&ServiceContext, &str, &str) -> Result<(), String>,
) -> Result<CliLaunch, String> {
    let platform = crate::agent::provider::current_platform_tag();
    let self_update = svc
        .agent_registry
        .provider_arc(provider)
        .and_then(|p| p.provider_self_update_capability())
        .is_some();
    let is_update = matches!(operation, CliOperation::Update);
    let explicit_update = is_update && self_update;
    let permit = if is_update {
        Some(update::reserve(provider)?)
    } else {
        None
    };
    let status = if self_update {
        svc.provider_registry
            .compute_cli_status(provider, platform)?
    } else {
        super::provider_cli::provider_cli_status_with_refresh(
            &svc.provider_registry,
            provider,
            platform,
            true,
        )?
    };
    if is_update && status.resolved_path.is_none() {
        return Err("CLI executable cannot be resolved".into());
    }
    let mut command = operation_command(&status, operation, platform)?;
    let mut target = None;
    if is_update {
        let updater_provider = svc
            .agent_registry
            .provider_arc(provider)
            .ok_or_else(|| "CLI update provider is unavailable".to_string())?;
        let compatibility = updater_provider.cli_compatibility();
        let available = super::provider_update::newer_target(updater_provider.check_for_update());
        if let Some(available) = available {
            command = super::provider_update::compatible_command_for_target(
                &command,
                &available.latest_version,
                compatibility.as_ref(),
            )?;
            target = Some(available);
        } else if compatibility.as_ref().is_some_and(|manifest| {
            manifest.validate().is_err()
                || (!manifest.breaking.is_empty() && !command.contains("{version}"))
        }) {
            return Err("CLI update command is withheld by provider compatibility rules".into());
        } else if explicit_update || command.contains("{version}") {
            return Err("No supported CLI update target is available".into());
        }
    }
    command = update::prepare_command(command, platform)?;
    let prerequisites = match operation {
        CliOperation::Install => &status.installer_prerequisites,
        CliOperation::Update => &status.updater_prerequisites,
    };
    let prerequisite_hint = codeterm_plugin::provider_cli::missing_prerequisite_hint(prerequisites);
    if is_update {
        if let Some(previous) = update::failed_tab(provider) {
            let exists = svc.mux.read().get_tab(&previous).is_some();
            if exists {
                svc.close_tab(&previous)?;
            }
        }
    }
    let general_workspace = crate::service::general_agent::general_workspace_id(&svc.mux.read());
    let handle = svc.spawn_tab(SpawnTabSpec {
        workspace_id: general_workspace,
        shell: None,
        timeout: update_shell_timeout(svc, explicit_update, caller.as_deref()),
        purpose: crate::multiplexer::types::ShellPurpose::Deploy,
        creator_tab_id: caller.clone(),
        title: Some(
            match operation {
                CliOperation::Install => "CliInstall",
                CliOperation::Update => "CliUpdate",
            }
            .into(),
        ),
        description: Some(fit_tab_description(&format!(
            "{} CLI for {provider}{}",
            operation.label(),
            prerequisite_hint
                .as_ref()
                .map(|hint| format!("; {hint}"))
                .unwrap_or_default()
        ))),
        ..Default::default()
    })?;
    let tab_id = handle.tab_id;
    let workspace_id = handle.workspace_id;
    let dispatched = (|| {
        svc.ensure_tab_pty_for_send(&tab_id)?;
        let pty = svc.resolve_pty_id(&tab_id)?;
        if !super::pty_io::await_shell_prompt(
            &svc.screen_state,
            &pty,
            std::time::Duration::from_secs(30),
        ) {
            return Err("Provider CLI utility shell did not become ready".into());
        }
        let waiter = ExecWaiter::register(&pty);
        dispatch(svc, &tab_id, &command)?;
        Ok::<_, String>(waiter)
    })();
    let waiter = match dispatched {
        Ok(waiter) => waiter,
        Err(error) => {
            let _ = svc.close_tab_with_reason(
                &tab_id,
                crate::multiplexer::types::TabCloseReason::SpawnRollback,
            );
            return Err(error);
        }
    };
    let service = svc.clone();
    let initial_version = status.detected_version.clone();
    let initial_path = status.resolved_path.clone();
    let monitor_tab = tab_id.clone();
    let monitor_pty = svc.resolve_pty_id(&tab_id).ok();
    let provider = provider.to_owned();
    if is_update {
        update::record(
            &provider,
            codeterm_plugin::provider_cli::ProviderCliUpdateJob {
                tab_id: tab_id.clone(),
                state: "running".into(),
                summary: "Updating CLI…".into(),
            },
            initial_version.clone(),
            target.as_ref().map(|v| v.latest_version.clone()),
        );
        svc.ui.emit(
            "provider-cli-started",
            serde_json::json!({ "provider": provider, "tab_id": tab_id }),
        );
    }
    crate::async_runtime::spawn(async move {
        let completion = waiter.wait(std::time::Duration::from_secs(600)).await;
        let _ = tokio::task::spawn_blocking(move || {
            let failure_output = monitor_pty
                .as_deref()
                .and_then(|pty_id| service.screen_state.get_screen_text(pty_id))
                .and_then(|screen| extract_failure_tail(&screen));
            if completion.is_none() {
                let _ = service.close_tab_with_reason(&monitor_tab, crate::multiplexer::types::TabCloseReason::SpawnRollback);
            }
            crate::agent::model_catalog::invalidate(&provider);
            let old_version = target
                .as_ref()
                .map(|v| v.current_version.clone())
                .or(initial_version);
            let mut status = if is_update {
                service.provider_registry.compute_cli_status(&provider, platform)
            } else {
                super::provider_cli::provider_cli_status_with_refresh(
                    &service.provider_registry,
                    &provider,
                    platform,
                    true,
                )
            }
            .ok();
            let verified_path = if is_update {
                initial_path
            } else {
                status.as_ref().and_then(|s| s.resolved_path.clone())
            };
            let new_version = if is_update {
                service.provider_registry.observe_installation(&provider);
                verified_path
                    .as_deref()
                    .and_then(|path| codeterm_plugin::provider_version::refresh(path).version)
            } else {
                None
            };
            if let Some(s) = status.as_mut().filter(|_| is_update) {
                s.detected_version = new_version.clone();
                s.resolved_path = verified_path.clone();
            }
            let exit_code = completion.and_then(ExecCompletion::exit_code);
            let outcome = if is_update {
                update::evaluate_update_outcome(
                    explicit_update,
                    completion.is_some(),
                    exit_code,
                    status.as_ref().and_then(|s| s.installed),
                    old_version.as_deref(),
                    target.as_ref().map(|v| v.latest_version.as_str()),
                    new_version.as_deref(),
                )
            } else if exit_code == Some(0)
                && status.as_ref().and_then(|s| s.installed) == Some(true)
            {
                update::UpdateOutcome::Succeeded
            } else {
                update::UpdateOutcome::Failed
            };
            let success = outcome.is_success();
            let unchanged_reason = target.as_ref()
                .filter(|_| is_update && !success && exit_code == Some(0)
                    && new_version.is_some() && new_version == old_version)
                .and_then(|target| verified_path.as_deref().zip(new_version.as_deref())
                    .map(|(path, version)| codeterm_plugin::provider_self_update::unchanged_copy_reason(
                        status.as_ref().and_then(|s| s.display_name.as_deref()).unwrap_or(&provider),
                        path, version, &target.latest_version,
                    )));
            let unchanged_copy = unchanged_reason.is_some();
            if explicit_update && success {
                update::prune_releases(&service, &provider, verified_path.as_deref());
            }
            let summary = if let Some(reason) = unchanged_reason {
                reason
            } else if is_update && outcome == update::UpdateOutcome::SucceededWithWarning {
                match new_version.as_deref() {
                    Some(version) => format!(
                        "{provider} CLI updated to {version}; {}",
                        update::BACKGROUND_WARNING_NOTE
                    ),
                    None => format!(
                        "{provider} CLI updated; {}",
                        update::BACKGROUND_WARNING_NOTE
                    ),
                }
            } else if explicit_update {
                if success {
                    format!(
                        "{} CLI updated to {}",
                        provider,
                        new_version.as_deref().unwrap_or_default()
                    )
                } else {
                    format!(
                        "{}; installed version could not be verified as the requested target",
                        completion_summary(
                            &provider,
                            operation,
                            completion,
                            status.as_ref(),
                        )
                    )
                }
            } else if is_update && success {
                if let Some(version) = new_version
                    .as_deref()
                    .filter(|version| old_version.as_deref() != Some(*version))
                {
                    format!("{provider} CLI updated to {version}")
                } else {
                    completion_summary(&provider, operation, completion, status.as_ref())
                }
            } else if success {
                completion_summary(&provider, operation, completion, status.as_ref())
            } else if is_update {
                let base = completion_summary(&provider, operation, completion, status.as_ref());
                if exit_code == Some(0) && status.as_ref().and_then(|s| s.installed) == Some(true) {
                    format!("{base}; installed version did not update")
                } else {
                    base
                }
            } else {
                completion_summary_with_output(
                    &provider,
                    operation,
                    completion,
                    status.as_ref(),
                    failure_output.as_deref(),
                )
            };
            let report_summary = if unchanged_copy { summary.clone() } else if is_update && !success {
                if explicit_update {
                    format!(
                        "{}; installed version could not be verified as the requested target",
                        completion_summary_with_output(
                            &provider,
                            operation,
                            completion,
                            status.as_ref(),
                            failure_output.as_deref(),
                        )
                    )
                } else {
                    completion_summary_with_output(
                        &provider,
                        operation,
                        completion,
                        status.as_ref(),
                        failure_output.as_deref(),
                    )
                }
            } else {
                summary.clone()
            };
            if is_update {
                if unchanged_copy {
                    if let Some(target) = &target { super::provider_update::record_failed_attempt(&provider, target, &summary, Some(&monitor_tab)); }
                } else if !success {
                    if let Err(error) = super::provider_update::record_failed_update_tab(&provider, &monitor_tab) {
                        log::warn!("[provider-cli] failed update tab persistence failed: {error}");
                    }
                }
                let terminal_job = codeterm_plugin::provider_cli::ProviderCliUpdateJob {
                    tab_id: monitor_tab.clone(),
                    state: if success { "succeeded" } else { "failed" }.into(),
                    summary: summary.clone(),
                };
                let recorded_target = if success {
                    new_version
                        .clone()
                        .or_else(|| target.as_ref().map(|v| v.latest_version.clone()))
                } else {
                    target.as_ref().map(|v| v.latest_version.clone())
                };
                update::record(
                    &provider,
                    terminal_job.clone(),
                    old_version.clone(),
                    recorded_target,
                );
                if let Some(s) = status.as_mut() {
                    if success
                        && update::version_at_least(
                            new_version.as_deref(),
                            s.latest_version.as_deref(),
                        )
                    {
                        s.latest_version = None;
                    }
                    s.update_job = Some(terminal_job);
                }
                if explicit_update {
                    super::provider_update::publish_available(
                        &service,
                        &provider,
                        if success { None } else { target },
                    );
                } else if success {
                    let remaining = super::provider_update::newer_target_for_detected(
                        super::provider_update::available_version(&provider),
                        new_version.as_deref(),
                    );
                    if remaining.is_none() {
                        super::provider_update::publish_available(&service, &provider, None);
                    }
                }
            }
            let _ = service
                .mux
                .write()
                .set_tab_description(&monitor_tab, Some(fit_tab_description(&summary)));
            service.emit_state_changed(MuxEmitCause::TabLifecycle);
            if success {
                if let (Some(old), Some(new)) = (old_version.as_deref(), new_version.as_deref()) {
                    super::provider_runtime_update::completed(&service, &provider, old, new);
                }
            }
            if matches!(operation, CliOperation::Install) {
                service.ui.emit("provider-availability-changed", serde_json::json!({
                    "provider": provider, "availability": status.as_ref().map(|s| s.availability), "tab_id": monitor_tab,
                }));
            }
            drop(permit);
            service.ui.emit("provider-cli-completed", serde_json::to_value(serde_json::json!({
                "provider": provider, "operation": operation, "tab_id": monitor_tab,
                "success": success, "old_version": old_version, "new_version": new_version,
                "exit_code": exit_code, "status": status, "summary": summary,
            })).unwrap_or_default());
            if matches!(operation, CliOperation::Install) {
                refresh_catalogue(&service, &provider);
            }
            if let Some(caller) = caller.filter(|_| !explicit_update) {
                report_completion(&service, &caller, &monitor_tab, &report_summary);
            }
            if outcome == update::UpdateOutcome::Succeeded {
                let _ = service.close_tab(&monitor_tab);
            }
        }).await;
    });
    Ok(CliLaunch {
        tab_id,
        workspace_id,
        launch_state: "command_dispatched",
        warnings: prerequisite_hint.into_iter().collect(),
    })
}

fn refresh_catalogue(svc: &ServiceContext, provider: &str) {
    if let Some(agent) = svc.agent_registry.provider_arc(provider) {
        crate::agent::model_binary_watch::on_catalogue_input_changed(agent);
    }
}

fn completion_summary(
    provider: &str,
    operation: CliOperation,
    completion: Option<ExecCompletion>,
    status: Option<&ProviderCliStatus>,
) -> String {
    let outcome = match completion.and_then(ExecCompletion::exit_code) {
        Some(0) => "command exited 0".to_owned(),
        Some(code) => format!("command failed with exit code {code}"),
        None if completion.is_none() => {
            "installation timed out after 10 minutes; retry the operation".into()
        }
        None => "command completion observed without an exit code".into(),
    };
    let presence = match status.and_then(|s| s.installed) {
        Some(true) => "CLI installed",
        Some(false) => "CLI still missing",
        None => "CLI availability unknown",
    };
    let mut summary = format!(
        "{provider} CLI {}: {outcome}; {presence}",
        operation.label()
    );
    if let Some(status) = status {
        let prerequisites = match operation {
            CliOperation::Install => &status.installer_prerequisites,
            CliOperation::Update => &status.updater_prerequisites,
        };
        if let Some(hint) = codeterm_plugin::provider_cli::missing_prerequisite_hint(prerequisites)
        {
            summary.push_str(&format!("; {hint}"));
        }
    }
    summary
}

fn completion_summary_with_output(
    provider: &str,
    operation: CliOperation,
    completion: Option<ExecCompletion>,
    status: Option<&ProviderCliStatus>,
    failure_output: Option<&str>,
) -> String {
    let mut summary = completion_summary(provider, operation, completion, status);
    if let Some(detail) = failure_output
        .map(str::trim)
        .filter(|text| !text.is_empty())
    {
        summary.push_str(&format!("\n{detail}"));
    }
    summary
}

fn extract_failure_tail(screen: &str) -> Option<String> {
    let lines: Vec<&str> = screen
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    if lines.is_empty() {
        return None;
    }
    let end = if lines.last().is_some_and(|line| is_shell_prompt_line(line)) {
        lines.len().saturating_sub(1)
    } else {
        lines.len()
    };
    let tail: Vec<&str> = lines[..end]
        .iter()
        .rev()
        .filter(|line| !line.starts_with("$env:Path =") && !is_powershell_error_decoration(line))
        .take(4)
        .copied()
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    if tail.is_empty() {
        return None;
    }
    let joined = tail.join("\n");
    let max_chars = 400;
    if joined.chars().count() <= max_chars {
        Some(joined)
    } else {
        let mut clipped: String = joined.chars().take(max_chars - 1).collect();
        clipped.push('…');
        Some(clipped)
    }
}

/// PowerShell prints the cause first, then position and category lines that
/// would otherwise fill the tail and hide it.
fn is_powershell_error_decoration(line: &str) -> bool {
    line.starts_with('+') || (line.starts_with("At ") && line.contains(" char:"))
}

fn is_shell_prompt_line(line: &str) -> bool {
    (line.starts_with("PS ") && line.ends_with('>'))
        || line.ends_with('$')
        || line.ends_with('%')
        || line.ends_with('#')
}

// The full guidance stays in the launch warnings and the completion report.
fn fit_tab_description(text: &str) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let limit = super::MAX_TAB_DESCRIPTION_CHARS;
    if flat.chars().count() <= limit {
        return flat;
    }
    let mut fitted: String = flat.chars().take(limit - 1).collect();
    fitted.push('…');
    fitted
}

fn update_shell_timeout(
    svc: &ServiceContext,
    explicit_update: bool,
    caller: Option<&str>,
) -> Option<String> {
    if !explicit_update {
        return None;
    }
    // Utility shell deadlines require a live owning agent tab; Settings/owner updates
    // are bounded by the 600s waiter rollback below instead.
    let has_live_agent_owner = caller.is_some_and(|id| {
        svc.mux
            .read()
            .get_tab(id)
            .is_some_and(|tab| tab.agent_type.is_some())
    });
    has_live_agent_owner.then(|| "10m".into())
}

#[cfg(test)]
mod tests;
