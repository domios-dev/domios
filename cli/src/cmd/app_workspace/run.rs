use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};

use serde_json::{json, Value};

use crate::args::app::AppAction;
use crate::cmd::error_contract::ErrorCode;
use crate::cmd::print::CliError;
use crate::local_api::LocalApiClient;

use super::{dispatch, format_http_error, str_field, AppRequest, Outcome};

/// Distinct exit code for Domios daemon/transport/spawn failures before the app CLI executes.
pub(crate) const APP_RUN_INFRA_EXIT_CODE: i32 = 125;
/// Distinct exit code when the resolved runtime executable cannot be found (ENOENT).
pub(crate) const APP_RUN_NOT_FOUND_EXIT_CODE: i32 = 127;

pub(crate) fn prefix_infra_error(mut error: CliError) -> CliError {
    if !error.message.starts_with("domios app run:") {
        error.message = format!("domios app run: {}", error.message);
    }
    error
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SpawnSpec {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: BTreeMap<String, String>,
    pub unset_env: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SpawnError {
    pub exit_code: i32,
    pub message: String,
}

pub(crate) fn classify_spawn_error(program: &str, entry: &str, err: &std::io::Error) -> SpawnError {
    let exit_code = if err.kind() == std::io::ErrorKind::NotFound {
        APP_RUN_NOT_FOUND_EXIT_CODE
    } else {
        APP_RUN_INFRA_EXIT_CODE
    };
    SpawnError {
        exit_code,
        message: format!("failed to start app CLI '{program}' ({entry}): {err}"),
    }
}

pub(crate) trait ProcessRunner {
    fn run(&self, spec: &SpawnSpec) -> Result<i32, SpawnError>;
}

struct StdProcessRunner;

impl ProcessRunner for StdProcessRunner {
    fn run(&self, spec: &SpawnSpec) -> Result<i32, SpawnError> {
        let mut command = Command::new(&spec.program);
        command
            .args(&spec.args)
            .current_dir(&spec.cwd)
            .stdin(Stdio::inherit())
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit());
        for key in &spec.unset_env {
            command.env_remove(key);
        }
        for (key, value) in &spec.env {
            command.env(key, value);
        }
        let status = command.status().map_err(|err| {
            let entry = spec.args.first().map(String::as_str).unwrap_or("");
            classify_spawn_error(&spec.program, entry, &err)
        })?;
        Ok(exit_code_from_status(status))
    }
}

fn exit_code_from_status(status: ExitStatus) -> i32 {
    if let Some(code) = status.code() {
        return code;
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = status.signal() {
            return 128 + signal;
        }
    }
    1
}

pub(crate) fn build_resolve_request(
    slug: &str,
    instance: Option<&str>,
) -> Result<AppRequest, CliError> {
    let trimmed_slug = slug.trim();
    if trimmed_slug.is_empty() {
        return Err(CliError::typed(
            ErrorCode::InvalidArgument,
            "app slug must not be blank",
        ));
    }
    let mut body = json!({ "slug": trimmed_slug });
    if let Some(raw_inst) = instance {
        let trimmed_inst = raw_inst.trim();
        if trimmed_inst.is_empty() {
            return Err(CliError::typed(
                ErrorCode::InvalidArgument,
                "--instance must not be blank",
            ));
        }
        body["instance"] = json!(trimmed_inst);
    }
    Ok(AppRequest {
        method: "POST",
        path: "/api/apps/resolve-cli".to_string(),
        body: Some(body),
    })
}

pub(crate) fn build_spawn_spec(
    plan: &Value,
    user_args: &[String],
    cwd: &Path,
) -> Result<SpawnSpec, CliError> {
    let program = str_field(plan, "program")
        .ok_or_else(|| CliError::new("daemon returned app CLI plan without program"))?
        .to_string();
    let entry_path = str_field(plan, "entry_path")
        .ok_or_else(|| CliError::new("daemon returned app CLI plan without entry_path"))?
        .to_string();
    let prefix_args: Vec<String> = plan
        .get("prefix_args")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let mut args = Vec::with_capacity(prefix_args.len() + 1 + user_args.len());
    args.extend(prefix_args);
    args.push(entry_path);
    args.extend(user_args.iter().cloned());

    let mut env = BTreeMap::new();
    if let Some(map) = plan.get("env").and_then(Value::as_object) {
        for (key, value) in map {
            if let Some(text) = value.as_str() {
                env.insert(key.clone(), text.to_string());
            }
        }
    }
    let unset_env: Vec<String> = plan
        .get("unset_env")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();

    Ok(SpawnSpec {
        program,
        args,
        cwd: cwd.to_path_buf(),
        env,
        unset_env,
    })
}

pub(crate) fn execute_plan(
    plan: &Value,
    user_args: &[String],
    cwd: &Path,
    runner: &dyn ProcessRunner,
) -> Result<i32, (i32, CliError)> {
    let spec = build_spawn_spec(plan, user_args, cwd).map_err(|e| (APP_RUN_INFRA_EXIT_CODE, e))?;
    runner
        .run(&spec)
        .map_err(|err| (err.exit_code, CliError::new(err.message)))
}

pub(super) fn handle(
    http: &LocalApiClient,
    action: &AppAction,
    slug: &str,
    instance: Option<&str>,
    user_args: &[String],
    cwd: &Path,
) {
    let request = match build_resolve_request(slug, instance) {
        Ok(req) => req,
        Err(error) => crate::cmd::print::fail_with(2, &prefix_infra_error(error)),
    };
    match dispatch(http, &request) {
        Outcome::Ok(plan) => match execute_plan(&plan, user_args, cwd, &StdProcessRunner) {
            Ok(code) => std::process::exit(code),
            Err((exit_code, error)) => {
                crate::cmd::print::fail_with(exit_code, &prefix_infra_error(error))
            }
        },
        Outcome::Refused { status, body } => {
            let error = prefix_infra_error(format_http_error(action, status, &body));
            crate::cmd::print::fail_with(APP_RUN_INFRA_EXIT_CODE, &error);
        }
        Outcome::Failed(message) => crate::cmd::print::fail(
            APP_RUN_INFRA_EXIT_CODE,
            format!("domios app run: {message}"),
        ),
    }
}
