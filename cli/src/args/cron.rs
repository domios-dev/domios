use clap::Subcommand;

#[derive(Subcommand)]
pub enum CronAction {
    /// List cron jobs
    List {
        /// Filter by workspace ID
        #[arg(long)]
        workspace: Option<String>,
    },
    /// Create a cron job
    Create {
        /// Short meaningful cron job name
        #[arg(value_parser = parse_cron_name)]
        name: String,
        /// Cron schedule (5-field: "*/30 * * * *") or oneshot time ("in 5m", ISO8601)
        #[arg(long)]
        schedule: String,
        /// Task prompt for the agent
        #[arg(long, allow_hyphen_values = true)]
        task: String,
        /// Command run before each timed fire: exit 0 starts the agent, a normal
        /// non-zero exit skips the run. Its output reaches the agent as data.
        #[arg(long, value_name = "COMMAND", allow_hyphen_values = true)]
        check: Option<String>,
        /// Workspace ID. Defaults to the calling tab's own workspace — pass this
        /// only to schedule the job somewhere other than where you are.
        #[arg(long)]
        workspace: Option<String>,
        /// Explicit Team membership cross-check. Jobs already inherit the
        /// calling Tab's Team.
        #[arg(long, value_name = "TEAM_ID")]
        team: Option<String>,
        /// Keep this job outside the calling tab's Team.
        #[arg(long, conflicts_with = "team")]
        no_team: bool,
        /// Agent to spawn (default: claude)
        #[arg(long, default_value = "claude")]
        agent: String,
        /// Model within the agent provider (e.g. "opus", "haiku",
        /// "gpt-5.4-mini"). Leave unset to use the provider default.
        #[arg(long)]
        model: Option<String>,
        /// Reasoning-effort level advertised by the agent provider. Leave unset to use the provider default.
        #[arg(long)]
        reasoning_effort: Option<String>,
        /// Working directory
        #[arg(long)]
        cwd: Option<String>,
        /// Mem skill slug (`domios mem skill new <slug>`) to resolve and inject
        /// into the task brief at fire time as an explicit, Read-able path.
        #[arg(long)]
        skill: Option<String>,
        /// Description
        #[arg(long, allow_hyphen_values = true)]
        description: Option<String>,
        /// Tab ID to receive reports. Omit to keep runs private to the cron.
        #[arg(long = "tab", value_name = "TAB")]
        report_tab: Option<String>,
        /// Oneshot: fire once at scheduled time, then auto-delete
        #[arg(long)]
        once: bool,
        /// Max jitter in milliseconds added to each scheduled fire. 0 = off.
        /// Omit for default (10% of interval, clamped to [1m, 30m]).
        #[arg(long)]
        jitter_max_ms: Option<u64>,
        /// IANA timezone for the schedule (e.g. "Europe/Riga"). Default: UTC.
        #[arg(long)]
        tz: Option<String>,
        /// Per-cron run timeout (seconds). Overrides global memory.worker_timeout_seconds.
        /// Set high (e.g. 1800) for long-running tasks like memory dreaming.
        #[arg(long)]
        timeout_secs: Option<u64>,
    },
    /// Edit a cron job
    Edit {
        /// Cron job name or ID
        id: String,
        #[arg(long, value_parser = parse_cron_name)]
        name: Option<String>,
        #[arg(long)]
        schedule: Option<String>,
        #[arg(long, allow_hyphen_values = true)]
        task: Option<String>,
        /// Command that must exit 0 before a timed fire starts the agent. Pass an
        /// empty string to clear.
        #[arg(long, value_name = "COMMAND", allow_hyphen_values = true)]
        check: Option<String>,
        #[arg(long)]
        cwd: Option<String>,
        /// Mem skill slug to resolve and inject into the task brief at fire
        /// time. Pass an empty string to clear.
        #[arg(long)]
        skill: Option<String>,
        #[arg(long, allow_hyphen_values = true)]
        description: Option<String>,
        /// Tab to receive reports. Omit to leave unchanged.
        #[arg(long = "tab", conflicts_with = "clear_tab")]
        report_tab: Option<String>,
        /// Clear the report target, keeping runs private to the cron.
        #[arg(long, conflicts_with = "report_tab")]
        clear_tab: bool,
        /// Agent provider override (e.g. "claude", "codex")
        #[arg(long)]
        agent: Option<String>,
        /// Model within the agent provider. Pass empty string to clear.
        #[arg(long)]
        model: Option<String>,
        /// Reasoning-effort level advertised by the agent provider. Pass empty string to clear.
        #[arg(long)]
        reasoning_effort: Option<String>,
        /// Max jitter in milliseconds added to each scheduled fire. Set
        /// 0 to disable jitter. Omit to leave unchanged.
        #[arg(long)]
        jitter_max_ms: Option<u64>,
        /// IANA timezone (e.g. "Europe/Riga"). Pass empty string to clear back to UTC.
        #[arg(long)]
        tz: Option<String>,
        /// Per-cron run timeout (seconds). 0 clears the override (back to global default).
        #[arg(long)]
        timeout_secs: Option<u64>,
    },
    /// Delete a cron job
    Delete {
        /// Cron job ID
        id: String,
    },
    /// Enable a cron job
    Enable {
        /// Cron job ID
        id: String,
    },
    /// Disable a cron job
    Disable {
        /// Cron job ID
        id: String,
    },
    /// Stop any currently-running executions of a cron job without
    /// deleting the job definition. Future scheduled fires still run.
    Cancel {
        /// Cron job ID
        id: String,
    },
    /// Manually trigger a cron job now
    Trigger {
        /// Cron job ID
        id: String,
    },
    /// Show run history
    History {
        /// Cron job ID or name
        id: String,
    },
    /// Mark a cron run as complete (called by agent at end of task)
    Complete {
        /// Run ID
        #[arg(long)]
        run_id: String,
        /// Completion status (defaults to success)
        #[arg(long, value_parser = ["success", "failed"])]
        status: Option<String>,
        /// Summary of what happened
        #[arg(long)]
        summary: Option<String>,
        /// Confirm a human completion when this caller has no tab identity
        #[arg(long)]
        yes: bool,
    },
}

fn parse_cron_name(value: &str) -> Result<String, String> {
    codeterm_blueprint_types::automation_name::validate_cron_name(value)?;
    Ok(value.to_string())
}

/// Single source of truth for the `cron.create` request body, shared by the
/// local socket path (`cmd/cron.rs`) and the mesh HTTP path
/// (`mesh_cli/api_map.rs`). Both transports deserialize into the server's
/// `CronCreateParams`, so the JSON shape must match in exactly one place —
/// add a new cron field here and both paths pick it up. `workspace_id` is
/// passed already-resolved because resolution differs per transport (local
/// falls back to the active workspace; mesh requires it explicit).
#[allow(clippy::too_many_arguments)]
pub fn cron_create_body(
    name: &str,
    schedule: &str,
    task: &str,
    workspace_id: &str,
    team_id: Option<&str>,
    detach_from_team: bool,
    agent: &str,
    model: Option<&str>,
    reasoning_effort: Option<&str>,
    cwd: Option<&str>,
    description: Option<&str>,
    creator_tab: Option<&str>,
    report_tab: Option<&str>,
    once: bool,
    jitter_max_ms: Option<u64>,
    tz: Option<&str>,
    timeout_secs: Option<u64>,
    skill: Option<&str>,
    check: Option<&str>,
) -> serde_json::Value {
    let mut body = serde_json::json!({
        "name": name,
        "schedule": schedule,
        "task": task,
        "workspace_id": workspace_id,
        "agent": agent,
    });
    if let Some(m) = model {
        body["model"] = serde_json::json!(m);
    }
    if let Some(effort) = reasoning_effort {
        body["reasoning_effort"] = serde_json::json!(effort);
    }
    if let Some(c) = cwd {
        body["cwd"] = serde_json::json!(c);
    }
    if let Some(s) = skill {
        body["skill"] = serde_json::json!(s);
    }
    if let Some(check) = check {
        body["check"] = serde_json::json!(check);
    }
    if let Some(d) = description {
        body["description"] = serde_json::json!(d);
    }
    if let Some(cp) = creator_tab {
        body["creator_tab_id"] = serde_json::json!(cp);
    }
    if let Some(team) = team_id {
        body["team_id"] = serde_json::json!(team);
    }
    if detach_from_team {
        body["detach_from_team"] = serde_json::json!(true);
    }
    if let Some(target) = report_tab {
        body["report_target_tab_id"] = serde_json::json!(target);
    }
    if once {
        body["oneshot"] = serde_json::json!(true);
    }
    if let Some(j) = jitter_max_ms {
        body["jitter_max_ms"] = serde_json::json!(j);
    }
    if let Some(z) = tz {
        body["tz"] = serde_json::json!(z);
    }
    if let Some(t) = timeout_secs {
        body["timeout_seconds"] = serde_json::json!(t);
    }
    body
}

impl CronAction {
    pub fn update_request(&self) -> Option<(&str, serde_json::Value)> {
        let Self::Edit {
            id,
            name,
            schedule,
            task,
            check,
            cwd,
            skill,
            description,
            report_tab,
            clear_tab,
            agent,
            model,
            reasoning_effort,
            jitter_max_ms,
            tz,
            timeout_secs,
        } = self
        else {
            return None;
        };
        let mut body = serde_json::json!({"id": id});
        for (key, value) in [
            ("name", name),
            ("schedule", schedule),
            ("task", task),
            ("check", check),
            ("cwd", cwd),
            ("skill", skill),
            ("description", description),
            ("agent", agent),
            ("model", model),
            ("reasoning_effort", reasoning_effort),
            ("tz", tz),
        ] {
            if let Some(value) = value {
                body[key] = serde_json::json!(value);
            }
        }
        for (key, value) in [
            ("jitter_max_ms", jitter_max_ms),
            ("timeout_seconds", timeout_secs),
        ] {
            if let Some(value) = value {
                body[key] = serde_json::json!(value);
            }
        }
        if *clear_tab {
            body["report_target_tab_id"] = serde_json::json!("");
        } else if let Some(target) = report_tab {
            body["report_target_tab_id"] = serde_json::json!(target);
        }
        Some((id, body))
    }
}

#[cfg(test)]
mod tests;
