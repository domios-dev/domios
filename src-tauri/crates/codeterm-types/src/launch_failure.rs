//! One failure contract for spawn, respawn and dispatch refusals: what was checked and found,
//! whether an attempt exists, and the command that recovers.

use serde_json::{json, Value};

/// The error-data and REST-body key carrying the contract.
pub const LAUNCH_FAILURE_KEY: &str = "launch_failure";
/// Prefix of a rollback failure that left the attempt record unrestored.
pub const TASK_RESTORE_FAILURE_PREFIX: &str = "task restore failed: ";

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum AttemptState {
    #[default]
    NotCreated,
    Created(String),
    Retired(String),
    Uncertain(String),
}

impl std::fmt::Display for AttemptState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotCreated => f.write_str("not_created"),
            Self::Created(id) => write!(f, "created {id}"),
            Self::Retired(id) => write!(f, "retired {id}"),
            Self::Uncertain(id) => write!(f, "uncertain {id}"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LaunchOperation {
    Spawn {
        provider: Option<String>,
    },
    Dispatch {
        plan: String,
        task: String,
        agent: Option<String>,
        model: Option<String>,
        /// Every other flag the refused call carried, already rendered.
        flags: Vec<String>,
    },
    Respawn {
        plan: String,
        task: String,
        source: String,
        provider: Option<String>,
        model: Option<String>,
        flags: Vec<String>,
    },
}

fn text<'a>(params: Option<&'a Value>, key: &str) -> Option<&'a str> {
    params?
        .get(key)?
        .as_str()
        .filter(|value| !value.trim().is_empty())
}

fn shell_word(value: &str) -> String {
    let plain = value
        .chars()
        .all(|c| c.is_alphanumeric() || "-_.:/\\@=[]".contains(c));
    if plain && !value.is_empty() {
        value.to_string()
    } else {
        format!("\"{}\"", value.replace('"', "\\\""))
    }
}

fn flag(flags: &mut Vec<String>, name: &str, value: Option<&str>) {
    if let Some(value) = value {
        flags.push(format!("{name} {}", shell_word(value)));
    }
}

impl LaunchOperation {
    pub fn dispatch_from_params(params: Option<&Value>) -> Self {
        let mut flags = Vec::new();
        flag(
            &mut flags,
            "--execution-intent",
            Some(text(params, "execution_intent").unwrap_or("mutating")),
        );
        match text(params, "placement") {
            Some("canonical_writer") => flags.push("--canonical-writer".into()),
            placement => flag(&mut flags, "--placement", placement),
        }
        for (name, key) in [
            ("--role", "role"),
            ("--profile", "launch_profile"),
            ("--speed", "speed"),
            ("--reasoning-effort", "reasoning_effort"),
            ("--sandbox", "sandbox"),
            ("--cwd", "cwd"),
            ("--workspace", "workspace_id"),
            ("--mesh", "mesh_peer"),
        ] {
            flag(&mut flags, name, text(params, key));
        }
        for gate in params
            .and_then(|value| value.get("authorized_gates"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            flag(&mut flags, "--authorized-gate", gate.as_str());
        }
        Self::Dispatch {
            plan: text(params, "plan_id").unwrap_or_default().into(),
            task: text(params, "task_id").unwrap_or_default().into(),
            agent: text(params, "agent").map(Into::into),
            model: text(params, "model").map(Into::into),
            flags,
        }
    }

    pub fn respawn_from_params(params: Option<&Value>) -> Self {
        let mut flags = Vec::new();
        for (name, key) in [
            ("--role", "role"),
            ("--profile", "launch_profile"),
            ("--reasoning-effort", "reasoning_effort"),
            ("--speed", "speed"),
            ("--workspace", "workspace_id"),
            ("--title", "title"),
        ] {
            flag(&mut flags, name, text(params, key));
        }
        Self::Respawn {
            plan: text(params, "plan_id").unwrap_or_default().into(),
            task: text(params, "task_id").unwrap_or_default().into(),
            source: text(params, "attempt_id").unwrap_or_default().into(),
            provider: text(params, "provider").map(Into::into),
            model: text(params, "model").map(Into::into),
            flags,
        }
    }

    /// The refused call again, with the provider and model replaced when given.
    fn rerun(&self, provider_override: Option<&str>, model_override: Option<&str>) -> String {
        match self {
            // A spawn request carries a prompt that cannot be rebuilt into a command line.
            Self::Spawn { .. } => "domios agent spawn --help".into(),
            Self::Dispatch {
                plan,
                task,
                agent,
                model,
                flags,
            } => {
                let mut words = vec![format!("domios plan task dispatch {plan} {task}")];
                let mut tail = Vec::new();
                flag(&mut tail, "--agent", provider_override.or(agent.as_deref()));
                flag(&mut tail, "--model", model_override.or(model.as_deref()));
                words.extend(tail);
                words.extend(flags.iter().cloned());
                words.join(" ")
            }
            Self::Respawn {
                plan,
                task,
                source,
                provider,
                model,
                flags,
            } => {
                let mut words = vec![format!(
                    "domios plan task respawn {plan} {task} --attempt {source}"
                )];
                let mut tail = Vec::new();
                flag(
                    &mut tail,
                    "--provider",
                    provider_override.or(provider.as_deref()),
                );
                flag(&mut tail, "--model", model_override.or(model.as_deref()));
                words.extend(tail);
                words.extend(flags.iter().cloned());
                words.join(" ")
            }
        }
    }

    fn task_ref(&self) -> Option<(&str, &str)> {
        match self {
            Self::Spawn { .. } => None,
            Self::Dispatch { plan, task, .. } | Self::Respawn { plan, task, .. } => {
                Some((plan, task))
            }
        }
    }

    pub fn inspect_attempts(&self) -> String {
        match self.task_ref() {
            Some((plan, task)) => format!("domios plan task attempts {plan} {task}"),
            None => "domios tab list".into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchFailure {
    pub cause: String,
    pub attempt: AttemptState,
    pub recovery: String,
}

impl LaunchFailure {
    pub fn to_json(&self) -> Value {
        json!({
            "cause": self.cause,
            "attempt": self.attempt.to_string(),
            "recovery": self.recovery,
        })
    }

    /// Adds the contract to structured error data without dropping what it already carries.
    pub fn attach(&self, data: &mut Option<Value>) {
        match data {
            Some(Value::Object(fields)) => {
                fields.insert(LAUNCH_FAILURE_KEY.into(), self.to_json());
            }
            _ => *data = Some(json!({ LAUNCH_FAILURE_KEY: self.to_json() })),
        }
    }
}

/// Text form for terminals, read from RPC error data or a REST body.
pub fn render_launch_failure(data: &Value) -> Option<String> {
    let failure = data
        .get(LAUNCH_FAILURE_KEY)
        .or_else(|| data.get("error")?.get(LAUNCH_FAILURE_KEY))?;
    let field = |key: &str| failure.get(key).and_then(Value::as_str);
    Some(format!(
        "cause: {}\nattempt: {}\nrecovery: {}",
        field("cause")?,
        field("attempt")?,
        field("recovery")?
    ))
}

/// What a launch has mutated so far. Each mutation and rollback point records its own outcome.
#[derive(Debug, Clone)]
pub struct LaunchLedger {
    pub operation: LaunchOperation,
    stage: &'static str,
    attempt: AttemptState,
    recovery: Option<String>,
}

impl LaunchLedger {
    pub fn new(operation: LaunchOperation) -> Self {
        Self {
            operation,
            stage: "request validation",
            attempt: AttemptState::NotCreated,
            recovery: None,
        }
    }

    pub fn at(&mut self, stage: &'static str) {
        self.stage = stage;
    }

    /// Replaces caller-supplied references with the resolved ids.
    pub fn resolved(&mut self, plan_id: &str, task_id: &str) {
        if let LaunchOperation::Dispatch { plan, task, .. }
        | LaunchOperation::Respawn { plan, task, .. } = &mut self.operation
        {
            *plan = plan_id.into();
            *task = task_id.into();
        }
    }

    pub fn attempt(&mut self, attempt: AttemptState) {
        self.attempt = attempt;
        self.recovery = None;
    }

    pub fn recover_with(&mut self, command: impl Into<String>) {
        self.recovery = Some(command.into());
    }

    /// Records a rollback of `attempt_id`, whose Tab is `tab_id`.
    pub fn rolled_back(&mut self, attempt_id: &str, tab_id: &str, outcome: &Result<(), String>) {
        match outcome {
            Ok(()) => self.attempt(AttemptState::Retired(attempt_id.into())),
            Err(error) if error.contains(TASK_RESTORE_FAILURE_PREFIX) => {
                self.attempt(AttemptState::Uncertain(attempt_id.into()));
            }
            Err(error) => {
                self.attempt(AttemptState::Retired(attempt_id.into()));
                if error.contains("Tab close failed: ") {
                    self.recover_with(format!("domios tab close --tab {tab_id}"));
                }
            }
        }
    }

    /// Records a bare attempt restore whose error is not yet prefixed.
    pub fn restored<T, E: std::fmt::Display>(
        &mut self,
        attempt_id: &str,
        tab_id: &str,
        outcome: &Result<T, E>,
    ) {
        let outcome = outcome
            .as_ref()
            .map(|_| ())
            .map_err(|error| format!("{TASK_RESTORE_FAILURE_PREFIX}{error}"));
        self.rolled_back(attempt_id, tab_id, &outcome);
    }

    /// A remote attempt whose outcome is known to be retained or cannot be known: respawning
    /// from it makes the origin confirm the peer Worker is closed before replacing it.
    pub fn remote(&mut self, attempt: AttemptState) {
        let id = match &attempt {
            AttemptState::Created(id) | AttemptState::Uncertain(id) => Some(id.clone()),
            _ => None,
        };
        self.attempt(attempt);
        if let (Some(id), Some((plan, task))) = (id, self.operation.task_ref()) {
            let command = format!("domios plan task respawn {plan} {task} --attempt {id}");
            self.recover_with(command);
        }
    }

    /// `found` is the refusal text; `data` is its structured form, when it has one.
    pub fn failure(&self, found: &str, data: Option<&Value>) -> LaunchFailure {
        LaunchFailure {
            cause: format!("{}: {found}", self.stage),
            attempt: self.attempt.clone(),
            recovery: self
                .recovery
                .clone()
                .unwrap_or_else(|| self.default_recovery(data)),
        }
    }

    fn default_recovery(&self, data: Option<&Value>) -> String {
        match &self.attempt {
            AttemptState::Created(id) | AttemptState::Uncertain(id) => {
                match self.operation.task_ref() {
                    Some((plan, task)) => format!("domios plan task attempt {plan} {task} {id}"),
                    None => "domios tab list".into(),
                }
            }
            AttemptState::NotCreated | AttemptState::Retired(_) => self.refusal_recovery(data),
        }
    }

    fn refusal_recovery(&self, data: Option<&Value>) -> String {
        let kind = text(data, "type");
        if kind == Some("dispatch_in_flight") {
            return self.operation.inspect_attempts();
        }
        if matches!(kind, Some("invalid_model" | "ambiguous_model")) {
            let first = |key: &str| data?.get(key)?.as_array()?.first()?.as_str();
            let provider = first("ambiguous_providers").or_else(|| text(data, "provider"));
            if let Some(provider) = provider {
                return match (first("valid_model_ids"), &self.operation) {
                    (Some(model), LaunchOperation::Dispatch { .. })
                    | (Some(model), LaunchOperation::Respawn { .. }) => {
                        self.operation.rerun(Some(provider), Some(model))
                    }
                    _ => format!("domios agent models {}", shell_word(provider)),
                };
            }
        }
        self.operation.rerun(None, None)
    }
}

#[cfg(test)]
mod tests;
