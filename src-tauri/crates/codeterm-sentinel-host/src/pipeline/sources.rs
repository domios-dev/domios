use super::*;
use codeterm_blueprint_types::blueprint_source::SourceReading;

pub(crate) const QUERY_FAILED: &str = "source_query_failed";

fn query_failure(detail: &str) -> StepResult {
    let mut result = failed_input_step(QUERY_FAILED);
    result.summary = format!("source query failed: {detail}");
    result.source = Some(Default::default());
    result
}

pub(super) fn record_observation(
    ctx: &RunCtx<'_>,
    result: &StepResult,
) -> Result<(), JournalReason> {
    if result.source.is_none() {
        return Ok(());
    }
    let written = storage::commit(&ctx.handle.store, |store| {
        let Some(mut job) = store.get(&ctx.lease.job.id).cloned() else {
            return storage::Staged::ready(Ok(false));
        };
        if !job.same_owner(&ctx.lease.job)
            || job.definition_version != ctx.lease.job.definition_version
            || job.revision != ctx.lease.job.revision
        {
            return storage::Staged::ready(Ok(false));
        }
        let state = if result.state == JournalState::Failed {
            "error"
        } else {
            result.stored_outcome.as_str()
        };
        job.progress
            .record(store.clock.now_ms(), Some(state), false);
        job.last_reason = Some(
            result
                .reason
                .as_ref()
                .map_or_else(|| result.stored_outcome.as_str(), |reason| reason.as_str())
                .into(),
        );
        store.stage_finish(&job)
    })
    .map_err(|_| JournalReason::JournalWriteFailed)?;
    required_journal(written)
}

pub(super) fn has_final_state(step: &Step) -> bool {
    use codeterm_blueprint_types::blueprint_github::GithubResource;
    matches!(&step.kind, StepKind::Github { probe } if matches!(probe.resource, GithubResource::Run | GithubResource::Jobs | GithubResource::PrChecks))
}

pub(super) fn run(
    handle: &Handle,
    lease: &Lease,
    step: &Step,
    input: &ExecutionEnvelope,
    limit: Duration,
) -> StepResult {
    run_with_probe(
        handle,
        lease,
        step,
        input,
        limit,
        |command, limit, runtime, input| {
            #[cfg(test)]
            let command_text = crate::probe_env::command_text(command);
            #[cfg(test)]
            let command = command_text.as_str();
            let environment = crate::probe_env::command();
            if matches!(step.kind, StepKind::Command { .. }) {
                let plain = step.execution.as_ref().is_some_and(|contract| {
                    contract
                        .input_binding
                        .iter()
                        .chain(contract.input_bindings.values())
                        .any(|path| {
                            codeterm_blueprint_types::blueprint_document::bindings::parse(path)
                                .ok()
                                .is_some_and(|binding| {
                                    lease.job.pipeline().is_some_and(|spec| {
                                        spec.steps.iter().any(|source| {
                                            source.name == binding.node
                                                && matches!(source.kind, StepKind::Plugin { .. })
                                        })
                                    })
                                })
                        })
                });
                let run = if plain {
                    probe::run_value
                } else {
                    probe::run_enveloped
                };
                run(
                    command,
                    Path::new(&lease.job.cwd),
                    limit,
                    runtime,
                    &handle.probe_owner,
                    &environment,
                    input,
                    &lease.cancelled,
                )
            } else {
                probe::run_with_budget(
                    command,
                    Path::new(&lease.job.cwd),
                    limit,
                    runtime,
                    &handle.probe_owner,
                    &environment,
                )
            }
        },
    )
}

fn run_with_probe(
    handle: &Handle,
    lease: &Lease,
    step: &Step,
    input: &ExecutionEnvelope,
    limit: Duration,
    probe: impl FnOnce(
        &str,
        Duration,
        Duration,
        &ExecutionEnvelope,
    ) -> Result<probe::Output, probe::process::ProbeFailure>,
) -> StepResult {
    let previous = input.payload_text();
    if let StepKind::Http { probe } = &step.kind {
        if let Err(reason) = probe.validate() {
            return query_failure(&reason);
        }
        let remaining = lease
            .job
            .expires_at
            .map(|at| at.saturating_sub(now(handle)))
            .unwrap_or(probe.timeout_ms);
        if remaining == 0 {
            return query_failure("HTTP deadline expired");
        }
        let timeout = Duration::from_millis(remaining.min(probe.timeout_ms)).min(limit);
        let client = match reqwest::blocking::Client::builder()
            .timeout(timeout)
            .redirect(reqwest::redirect::Policy::none())
            .build()
        {
            Ok(client) => client,
            Err(_) => return query_failure("HTTP client unavailable"),
        };
        let code = client
            .get(&probe.url)
            .send()
            .ok()
            .map(|response| response.status().as_u16());
        return reading_result(step, probe.reading(code));
    }
    let (command, runtime) = match &step.kind {
        StepKind::Command {
            command,
            timeout_ms,
        } => (command.clone(), Duration::from_millis(*timeout_ms)),
        StepKind::Github { probe } => match probe.command() {
            Ok(command) => (command, Duration::from_millis(probe.timeout_ms)),
            Err(reason) => return query_failure(&reason),
        },
        _ => unreachable!(),
    };
    let remaining = lease
        .job
        .expires_at
        .map(|at| Duration::from_millis(at.saturating_sub(now(handle))))
        .unwrap_or(Duration::MAX)
        .min(limit);
    let result = probe(&command, remaining, runtime, input);
    #[cfg(test)]
    crate::probe_env::record_output(&result);
    match result {
        Ok(output) => {
            #[cfg(any(test, feature = "test-support"))]
            if !output.success {
                lease.cancelled.record_diagnostic(format!(
                    "command_probe exit={:?} stderr_tail={:?}",
                    output.exit_code,
                    crate::probe::test_receipt::stderr_tail(&output.stderr_text())
                ));
            }
            let output_limit = step
                .execution
                .as_ref()
                .and_then(|contract| contract.limits.as_ref())
                .and_then(|limits| limits.output_bytes)
                .unwrap_or(32768)
                .min(32768);
            if output.stdout.truncated
                || output.stderr.truncated
                || output
                    .stdout
                    .total_bytes
                    .saturating_add(output.stderr.total_bytes)
                    > output_limit
            {
                return if matches!(step.kind, StepKind::Command { .. }) {
                    failed_input_step("budget_exhausted")
                } else {
                    query_failure("query response exceeded output budget")
                };
            }
            if output.success {
                if let StepKind::Github { probe } = &step.kind {
                    let parsed = serde_json::from_str(&output.stdout_text())
                        .map_err(|_| "invalid GitHub JSON".to_string())
                        .and_then(|value| {
                            codeterm_blueprint_types::blueprint_source::github_reading(probe, value)
                        });
                    match parsed {
                        Ok(Some(reading)) => return reading_result(step, reading),
                        Ok(None) => {}
                        Err(reason) => return query_failure(&reason),
                    }
                }
            }
            if !output.success && !matches!(step.kind, StepKind::Command { .. }) {
                return query_failure(&format!("query exited with {:?}", output.exit_code));
            }
            let success = output.success;
            let summary = if success {
                format!("command completed ({} output bytes)", output.bytes.len())
            } else {
                format!("command failed ({} output bytes)", output.bytes.len())
            };
            StepResult {
                outcome: if success {
                    StepOutcome::Done
                } else {
                    StepOutcome::Failed
                },
                stored_outcome: if success { "done" } else { "failed" }.into(),
                state: if success {
                    JournalState::Done
                } else {
                    JournalState::Failed
                },
                summary,
                reason: (!success).then(|| "command_failed".into()),
                next_text: output
                    .stdout_text()
                    .trim_end_matches(&['\n', '\r'][..])
                    .to_string(),
                decision: None,
                source: None,
                uncertain: false,
            }
        }
        Err(failure) => {
            #[cfg(any(test, feature = "test-support"))]
            lease.cancelled.record_diagnostic(format!(
                "command_probe reason={} stderr_tail={:?}",
                failure.primary, failure.stderr_tail
            ));
            if !matches!(step.kind, StepKind::Command { .. })
                && !failure.is_unconfirmed()
                && failure.reason() != "probe_owner_capacity"
            {
                query_failure(&failure.reason())
            } else {
                command_failure(failure, &previous)
            }
        }
    }
}

fn reading_result(_step: &Step, reading: SourceReading) -> StepResult {
    let route = if reading.state == "done" {
        StepOutcome::Done
    } else {
        StepOutcome::Bucket(reading.state.clone())
    };
    StepResult {
        outcome: route,
        stored_outcome: reading.state.into(),
        state: JournalState::Done,
        summary: reading.summary,
        reason: None,
        next_text: reading.output.to_string(),
        decision: None,
        source: Some(reading.lifecycle.unwrap_or_default()),
        uncertain: false,
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod budget_tests;
