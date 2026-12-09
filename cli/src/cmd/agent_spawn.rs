use codeterm_types::team::staffing as team_codes;

use crate::args::agent::{AgentAction, RoleName, SpawnLocation};
use crate::client::SocketClient;
use codeterm_types::agent::role_kind::builtins;

/// The flag combination an `agent spawn` was invoked with, as the validator
/// needs to see it. A bag of bare booleans stopped being readable once the
/// task-less verification Worker gave `--execution-intent` a meaning of its own.
#[derive(Default)]
pub(super) struct SpawnContext<'a> {
    pub role: Option<RoleName>,
    pub has_workspace: bool,
    pub has_team: bool,
    pub has_parent: bool,
    pub has_plan: bool,
    pub has_bound_task: bool,
    pub has_plan_task: bool,
    pub unplanned: bool,
    pub execution_intent: Option<&'a str>,
    pub has_authorized_gates: bool,
}

impl SpawnContext<'_> {
    /// A name that may be a worker: the Team decides, and only the reserved manager names and
    /// the watcher never are.
    fn is_worker(&self) -> bool {
        self.role.as_ref().is_some_and(may_be_worker)
    }

    fn is(&self, kind_id: &str) -> bool {
        self.role
            .as_ref()
            .is_some_and(|role| role.as_str() == kind_id)
    }

    /// A worker type other than the plain `worker`.
    fn worker_type(&self) -> Option<&str> {
        self.role
            .as_ref()
            .filter(|role| may_be_worker(role) && role.as_str() != builtins::WORKER)
            .map(RoleName::as_str)
    }

    fn task_bound(&self) -> bool {
        self.has_bound_task || self.has_plan_task
    }

    fn read_only(&self) -> bool {
        self.execution_intent == Some(READ_ONLY)
    }

    /// A Worker that owns no task and declares read-only intent: the shape an
    /// Orchestrator staffs post-merge QA with. It runs the commands it declared
    /// and, holding no binding, can transition nothing.
    pub(super) fn is_verification_worker(&self) -> bool {
        self.is_worker() && !self.task_bound() && self.read_only()
    }
}

/// Built-in manager names and the watcher are never workers; any other name is the Team's to
/// resolve, so the daemon makes the final call.
fn may_be_worker(role: &RoleName) -> bool {
    !role.is_manager_name()
}

const READ_ONLY: &str = "read_only";
const MUTATING: &str = "mutating";

/// Supported Worker shapes named in refusals so callers pick the right Team
/// role instead of dropping `--role`.
const WORKER_SHAPES: &str = concat!(
    "a Worker that changes source owns a task (--plan-task <task>, or --plan <id> ",
    "--task-id <task>); a task-less read-only helper (review, council, research) uses ",
    "--role reviewer --parent-tab <your tab> or --role worker --execution-intent read_only ",
    "(optionally with repeated --authorized-gate <command>)"
);

pub(super) fn validate_spawn_context(ctx: &SpawnContext<'_>) -> Result<(), String> {
    // A Team names the workspace its recovery Orchestrator lands in.
    if ctx.is(builtins::ORCHESTRATOR) && !ctx.has_workspace && !ctx.has_parent && !ctx.has_team {
        return Err("--workspace is required when spawning --role orchestrator".into());
    }
    if ctx.is(builtins::PLANNER) && !ctx.has_plan && !ctx.has_parent {
        return Err(
            "--plan <id> is required when spawning --role planner (or pass --parent-tab)".into(),
        );
    }
    if ctx.has_authorized_gates {
        if !ctx.is_worker() {
            return Err("--authorized-gate is only valid with a worker --role".into());
        }
        if ctx.task_bound() {
            return Err(concat!(
                "--authorized-gate is not carried by a task-bound spawn; declare the gates ",
                "where they are also enforced: domios plan task dispatch <plan> <task> ",
                "--authorized-gate <command>"
            )
            .into());
        }
    }
    // Read-only intent is the exit both refusals below name, so it has to be
    // the exit both of them honour.
    if ctx.is_worker()
        && !ctx.task_bound()
        && !ctx.read_only()
        && !ctx.unplanned
        && ctx.worker_type().is_none()
    {
        if ctx.execution_intent == Some(MUTATING) {
            return Err(format!(
                "--execution-intent mutating requires a task binding: {WORKER_SHAPES}"
            ));
        }
        if ctx.has_plan {
            return Err(format!(
                "--role worker with --plan requires a task binding or read-only intent: \
                 {WORKER_SHAPES}. Do not drop --role into a roleless spawn for a read-only helper; \
                 solo roleless agents are only for independent non-Team work."
            ));
        }
    }
    Ok(())
}

/// Resolve the `--team` attach fields for `agent spawn`. Team membership is
/// authorized against the caller's own tab, so the caller id is mandatory; the
/// mesh route refuses `--team` before it ever reaches here.
pub(super) fn team_spawn_fields(
    team_id: &str,
    caller_tab_id: Option<&str>,
) -> Result<(String, String), String> {
    let team_id = team_id.trim();
    if team_id.is_empty() {
        return Err("--team requires a Team id".into());
    }
    let caller_tab_id = caller_tab_id
        .map(str::trim)
        .filter(|caller| !caller.is_empty())
        .ok_or_else(|| "--team requires CODETERM_TAB_ID from a live Team member".to_string())?;
    Ok((team_id.to_string(), caller_tab_id.to_string()))
}

/// `--team` accepts exactly one role: the one that anchors a Team. Anything
/// else takes its Team from its own binding and is refused by code.
pub(super) fn validate_team_spawn_role(role: Option<&RoleName>) -> Result<(), String> {
    match role {
        None => Ok(()),
        Some(role) if role.as_str() == builtins::ORCHESTRATOR => Ok(()),
        Some(other) => Err(format!(
            "{}: --team accepts --role orchestrator only, got {}. A role-bound agent takes its Team from that binding.",
            team_codes::TEAM_SPAWN_ROLE_MUST_ANCHOR,
            other
        )),
    }
}

/// The one `--team` + `--role` pair that is not a contradiction. It leaves the
/// `agent.spawn` request entirely and calls the Team staffing verb instead, so
/// the CLI and the UI add-member action reach the daemon the same way.
pub(super) fn routes_to_team_staffing(role: Option<&RoleName>, team: Option<&str>) -> bool {
    role.is_some_and(|role| role.as_str() == builtins::ORCHESTRATOR) && team.is_some()
}

/// Flags the Team staffing verb does not carry. Naming them is the refusal —
/// dropping a flag the caller set would be a silent lie about what was spawned.
pub(super) fn unsupported_team_orchestrator_flags(
    present: &[(&'static str, bool)],
) -> Vec<&'static str> {
    present
        .iter()
        .filter(|(_, set)| *set)
        .map(|(name, _)| *name)
        .collect()
}

/// A kind without an explicit intent mutates unless its registry row launches
/// read-only; an explicit `--execution-intent` is the parent's separate grant.
fn resolved_execution_intent(kind: Option<&str>, intent: Option<String>) -> Option<String> {
    intent.or_else(|| {
        kind.map(|kind| {
            let read_only = codeterm_types::agent::role_kind::builtin_kind(kind.trim())
                .is_some_and(|descriptor| descriptor.is_read_only_by_default());
            if read_only { READ_ONLY } else { MUTATING }.to_string()
        })
    })
}

fn unplanned_dispatch_params(
    agent: Option<String>,
    reason: String,
    brief: String,
    tags: Vec<String>,
    cwd: Option<&str>,
    caller_cwd: Option<&std::path::Path>,
) -> serde_json::Value {
    let mut params = serde_json::json!({
        "agent": agent,
        "role": "worker",
        "reason": reason,
        "brief": brief,
        "execution_intent": "mutating",
        "tags": tags,
        "caller_tab_id": crate::nonempty_env("CODETERM_TAB_ID"),
        "session_id": crate::nonempty_env("CODETERM_SESSION_ID"),
        "session_binding_nonce": crate::nonempty_env("CODETERM_SESSION_BINDING_NONCE"),
    });
    if let Some(cwd) = cwd {
        params["cwd"] = serde_json::json!(crate::cmd::agent::caller_resolved_spawn_cwd(
            cwd, caller_cwd
        ));
    }
    params
}

/// The `agent spawn` verb: validate the flag combination, resolve file-backed
/// inputs, and build the `agent.spawn` request.
pub(super) fn handle(
    client: &mut SocketClient,
    local_http: &crate::local_api::LocalApiClient,
    base: &str,
    json: bool,
    action: AgentAction,
) {
    let AgentAction::Spawn {
        agent,
        title,
        description,
        cwd,
        role,
        parent,
        plan,
        report_to,
        can_spawn,
        task,
        task_file,
        args,
        workspace,
        model,
        launch_profile,
        account_id,
        reasoning_effort,
        speed,
        system_prompt,
        preset,
        location,
        environment,
        charter,
        charter_file,
        interval,
        nudge_cooldown,
        max_actions,
        bound_task,
        plan_task,
        unplanned,
        tags,
        reason,
        team,
        no_team,
        execution_intent,
        sandbox,
        authorized_gates,
        provider_reserve_pct,
        non_user_facing,
        cloud,
    } = action
    else {
        unreachable!("agent_spawn::handle received a non-spawn action")
    };
    if environment.is_some() && location != Some(SpawnLocation::Cloud) {
        crate::cmd::print::fail(1, "--environment requires --location cloud");
    }
    let (agent, preset, execution_mode) = if location == Some(SpawnLocation::Cloud) {
        if role.is_some()
            || unplanned
            || bound_task.is_some()
            || plan_task.is_some()
            || model.is_some()
            || reasoning_effort.is_some()
            || speed.is_some()
            || launch_profile.is_some()
            || account_id.is_some()
            || system_prompt.is_some()
        {
            crate::cmd::print::fail(
                1,
                "Remote task tabs do not support roles, worker bindings, or local model/system controls",
            );
        }
        let requested = agent.as_deref().unwrap_or_else(|| {
            crate::cmd::print::fail(1, "Remote execution requires an explicit provider")
        });
        let descriptors: serde_json::Value = local_http
            .get(format!("{base}/api/agents/providers"))
            .send()
            .and_then(|response| response.error_for_status())
            .and_then(|response| response.json())
            .unwrap_or_else(|error| {
                crate::cmd::print::fail(1, format!("Could not read provider capabilities: {error}"))
            });
        let (provider, preset, mode) = super::agent::agent_remote::resolve_remote_spawn(
            &descriptors,
            requested,
            environment.as_deref().unwrap_or_default(),
        )
        .unwrap_or_else(|error| crate::cmd::print::fail(1, error));
        (Some(provider), Some(preset), Some(mode))
    } else {
        (agent, preset, None)
    };
    let worker_type = role
        .as_ref()
        .filter(|role| may_be_worker(role) && role.as_str() != builtins::WORKER)
        .map(|role| role.as_str().to_string());
    let execution_intent = resolved_execution_intent(worker_type.as_deref(), execution_intent);
    let context = SpawnContext {
        role: role.clone(),
        has_workspace: workspace.is_some(),
        has_team: team.is_some(),
        has_parent: parent.is_some(),
        has_plan: plan.is_some(),
        has_bound_task: bound_task.is_some(),
        has_plan_task: plan_task.is_some(),
        unplanned,
        execution_intent: execution_intent.as_deref(),
        has_authorized_gates: !authorized_gates.is_empty(),
    };
    if let Err(error) = validate_spawn_context(&context) {
        crate::cmd::print::fail(1, error.to_string());
    }
    if unplanned && account_id.is_some() {
        crate::cmd::print::fail(2, "--account is not supported for unplanned task dispatch; use the workspace account choice");
    }
    if unplanned {
        let reason = reason
            .as_deref()
            .map(str::trim)
            .filter(|reason| !reason.is_empty());
        if !role.as_ref().is_some_and(may_be_worker)
            || reason.is_none()
            || execution_intent
                .as_deref()
                .is_some_and(|intent| intent != MUTATING)
            || bound_task.is_some()
            || plan_task.is_some()
            || team.is_some()
            || !authorized_gates.is_empty()
        {
            crate::cmd::print::fail(2, "--unplanned requires a worker --role and a non-empty --reason, and cannot combine with task bindings, --team, or --authorized-gate");
        }
    } else if reason.is_some() {
        crate::cmd::print::fail(2, "--reason requires --unplanned");
    }
    let verification_worker = context.is_verification_worker();
    if team.is_some() {
        if let Err(error) = validate_team_spawn_role(role.as_ref()) {
            crate::cmd::print::fail(1, error.to_string());
        }
    }
    let team_orchestrator = team
        .as_deref()
        .filter(|team_id| routes_to_team_staffing(role.as_ref(), Some(*team_id)));
    if let Some(team_id) = team_orchestrator {
        let unsupported = unsupported_team_orchestrator_flags(&[
            ("--sandbox", sandbox.is_some()),
            ("--description", description.is_some()),
            ("--cwd", cwd.is_some()),
            ("--parent", parent.is_some()),
            ("--plan", plan.is_some()),
            ("--report-to", report_to.is_some()),
            ("--can-spawn", can_spawn),
            ("--args", args.is_some()),
            ("--workspace", workspace.is_some()),
            ("--reasoning-effort", reasoning_effort.is_some()),
            ("--speed", speed.is_some()),
            ("--profile", launch_profile.is_some()),
            ("--account", account_id.is_some()),
            ("--system", system_prompt.is_some()),
            ("--preset", preset.is_some()),
            ("--charter", charter.is_some() || charter_file.is_some()),
            ("--interval", interval.is_some()),
            ("--nudge-cooldown", nudge_cooldown.is_some()),
            ("--max-actions", max_actions.is_some()),
            ("--task-id", bound_task.is_some()),
            ("--non-user-facing", non_user_facing),
        ]);
        if !unsupported.is_empty() {
            crate::cmd::print::fail(
                1,
                format!(
                    "{}: --team --role orchestrator does not carry {}",
                    team_codes::TEAM_SPAWN_FLAG_UNSUPPORTED,
                    unsupported.join(", ")
                ),
            );
        }
        let task = match crate::cmd::agent::resolve_spawn_task(
            task,
            task_file,
            None,
            &mut std::io::stdin(),
        ) {
            Ok(t) => t,
            Err(e) => {
                crate::cmd::print::fail(1, e.to_string());
            }
        };
        add_team_orchestrator(
            client,
            json,
            agent.as_deref().unwrap_or("claude"),
            team_id,
            crate::cmd::agent::join_cli_words(title),
            task,
            model,
        );
        return;
    }
    let task = match crate::cmd::agent::resolve_spawn_task(
        task,
        task_file,
        cwd.as_deref(),
        &mut std::io::stdin(),
    ) {
        Ok(t) => t,
        Err(e) => {
            crate::cmd::print::fail(1, e.to_string());
        }
    };
    if unplanned {
        let caller_cwd = std::env::current_dir().ok();
        let mut params = unplanned_dispatch_params(
            agent,
            reason.expect("validated above"),
            task.unwrap_or_default(),
            tags,
            cwd.as_deref(),
            caller_cwd.as_deref(),
        );
        params["launch_profile"] = serde_json::json!(launch_profile);
        if let Some(sandbox) = sandbox {
            params["sandbox"] = serde_json::json!(sandbox);
        }
        if let Some(plan) = plan.or_else(|| std::env::var("CODETERM_PLAN_ID").ok()) {
            params["plan_id"] = serde_json::json!(plan);
        }
        if let Some(parent) = parent {
            params["parent_tab_id"] = serde_json::json!(parent);
        }
        if let Some(workspace) = workspace {
            params["workspace_id"] = serde_json::json!(workspace);
        }
        if let Some(model) = model {
            params["model"] = serde_json::json!(model);
        }
        match client.call_detailed("plan.task.dispatch_unplanned", Some(params)) {
            Ok(value) => {
                if json {
                    crate::cmd::print::print_json(&value);
                } else {
                    println!("Dispatched unplanned Worker task {}", value["task_id"]);
                    if let Some(warnings) = value["warnings"].as_array() {
                        for warning in warnings.iter().filter_map(serde_json::Value::as_str) {
                            eprintln!("{warning}");
                        }
                    }
                }
            }
            Err(error) => crate::cmd::model_error::exit_with_socket_error(json, error),
        }
        return;
    }
    let charter = match crate::cmd::agent::resolve_spawn_charter(
        charter,
        charter_file,
        &mut std::io::stdin(),
    ) {
        Ok(t) => t,
        Err(e) => {
            crate::cmd::print::fail(1, e.to_string());
        }
    };
    let interval = match interval
        .as_deref()
        .map(|v| crate::cmd::agent::parse_duration_secs(v, "--interval"))
        .transpose()
    {
        Ok(v) => v,
        Err(e) => {
            crate::cmd::print::fail(1, e.to_string());
        }
    };
    let nudge_cooldown = match nudge_cooldown
        .as_deref()
        .map(|v| crate::cmd::agent::parse_duration_secs(v, "--nudge-cooldown"))
        .transpose()
    {
        Ok(v) => v,
        Err(e) => {
            crate::cmd::print::fail(1, e.to_string());
        }
    };
    let has_report_target = parent.is_some() || report_to.is_some();
    let has_task = task.is_some();
    let worker_bound = crate::cmd::report_guard::worker_binding_resolved(
        plan_task.is_some(),
        plan.is_some(),
        bound_task.is_some(),
    );
    let mut body = serde_json::json!({
        "agent": agent,
    });
    if let Some(t) = crate::cmd::agent::join_cli_words(title) {
        body["title"] = serde_json::json!(t);
    }
    if let Some(d) = crate::cmd::agent::join_cli_words(description) {
        match crate::cmd::agent::normalize_tab_description(&d) {
            Ok(Some(d)) => body["description"] = serde_json::json!(d),
            Ok(None) => body["description"] = serde_json::json!(""),
            Err(e) => {
                crate::cmd::print::fail(1, e.to_string());
            }
        }
    }
    if let Some(c) = cwd {
        let caller_cwd = std::env::current_dir().ok();
        body["cwd"] = serde_json::json!(crate::cmd::agent::caller_resolved_spawn_cwd(
            &c,
            caller_cwd.as_deref()
        ));
    }
    if let Some(role) = &role {
        body["role"] = serde_json::json!(role.as_str());
    }
    if let Some(p) = parent {
        body["parent_tab_id"] = serde_json::json!(p);
    }
    if let Some(pl) = plan {
        body["plan_id"] = serde_json::json!(pl);
    }
    if let Some(rt) = report_to {
        body["report_to"] = serde_json::json!(rt);
    }
    if can_spawn {
        body["can_spawn"] = serde_json::json!(true);
    }
    if let Some(t) = task {
        body["task"] = serde_json::json!(t);
    }
    if let Some(sandbox) = sandbox {
        body["sandbox"] = serde_json::json!(sandbox);
    }
    if let Some(a) = args {
        body["args"] = serde_json::json!(a);
    }
    if let Some(w) = workspace {
        body["workspace_id"] = serde_json::json!(w);
    }
    if let Some(m) = model {
        body["model"] = serde_json::json!(m);
    }
    if let Some(account) = account_id {
        body["account_id"] = serde_json::json!(account);
    }
    if let Some(profile) = launch_profile {
        body["launch_profile"] = serde_json::json!(profile);
    }
    if let Some(speed) = speed {
        body["speed"] = serde_json::json!(speed);
    }
    if let Some(effort) = reasoning_effort {
        body["reasoning_effort"] = serde_json::json!(effort);
    }
    if let Some(system_prompt) = system_prompt {
        body["system_prompt"] = serde_json::json!(system_prompt);
    }
    if let Some(mode) = execution_mode {
        body["execution_mode"] = serde_json::json!(mode);
    }
    if let Some(preset) = preset {
        body["preset"] = serde_json::json!(preset);
    }
    if let Some(charter) = charter {
        body["charter"] = serde_json::json!(charter);
    }
    if let Some(interval) = interval {
        body["tick_interval_secs"] = serde_json::json!(interval);
    }
    if let Some(nudge_cooldown) = nudge_cooldown {
        body["nudge_cooldown_secs"] = serde_json::json!(nudge_cooldown);
    }
    if let Some(max_actions) = max_actions {
        body["max_actions_per_tick"] = serde_json::json!(max_actions);
    }
    if let Some(tid) = bound_task {
        body["task_id"] = serde_json::json!(tid);
    }
    if let Some(pt) = plan_task {
        body["plan_task"] = serde_json::json!(pt);
    }
    if let Some(team_id) = team.as_deref() {
        match team_spawn_fields(team_id, crate::nonempty_env("CODETERM_TAB_ID").as_deref()) {
            Ok((team_id, creator_tab_id)) => {
                body["team_id"] = serde_json::json!(team_id);
                body["creator_tab_id"] = serde_json::json!(creator_tab_id);
            }
            Err(error) => {
                crate::cmd::print::fail(1, error.to_string());
            }
        }
    }
    if no_team {
        body["detach_from_team"] = serde_json::json!(true);
    }
    if let Some(intent) = execution_intent {
        body["execution_intent"] = serde_json::json!(intent);
        body["provider_reserve_pct"] = serde_json::json!(provider_reserve_pct);
    }
    if !authorized_gates.is_empty() {
        body["authorized_gates"] = serde_json::json!(authorized_gates);
    }
    if non_user_facing {
        body["audience"] = serde_json::json!("automation");
    }
    // Record the spawner's tab for report-routing fallback and local Team inheritance.
    if let Some(spawner) = crate::nonempty_env("CODETERM_TAB_ID") {
        if !spawner.is_empty() {
            body["spawned_by_tab_id"] = serde_json::json!(spawner);
            if cloud.is_none() && body.get("creator_tab_id").is_none() {
                body["creator_tab_id"] = serde_json::json!(spawner);
            }
        }
    }
    if let Some(cloud_target) = cloud {
        let (peer, machine) = match crate::mesh_cli::cloud::resolve_cloud_target(&cloud_target) {
            Ok(resolved) => resolved,
            Err(error) => crate::cmd::print::fail(1, error),
        };
        let mut relayed = match crate::mesh_cli::mesh_relay_invoke_result(
            &peer,
            "POST",
            "/api/agents/spawn",
            Some(&body.to_string()),
        ) {
            Ok(val) => val,
            Err(failure) => failure.print_and_exit(json),
        };
        if let Some(obj) = relayed.as_object_mut() {
            obj.insert("cloud".into(), machine.clone());
        }
        if json {
            crate::cmd::print::print_json(&relayed);
            return;
        }
        let pid = relayed
            .get("tab_id")
            .and_then(|v| v.as_str())
            .unwrap_or("?");
        let title_str = relayed.get("title").and_then(|v| v.as_str()).unwrap_or("?");
        println!(
            "Spawned on cloud peer {peer}: {title_str} (Tab {pid})\n{}",
            crate::mesh_cli::cloud::format_receipt_human(&machine)
        );
        return;
    }
    let display_profile = body["launch_profile"].as_str().map(str::to_owned);
    match client.call_detailed("agent.spawn", Some(body)) {
        Ok(val) => {
            for hint in resolved_spawn_hints(
                &val,
                has_report_target,
                has_task,
                worker_bound,
                verification_worker,
            ) {
                eprintln!("{hint}");
            }
            if json {
                crate::cmd::print::print_json(&val);
                return;
            }
            let pid = val.get("tab_id").and_then(|v| v.as_str());
            let title_str = val.get("title").and_then(|v| v.as_str()).unwrap_or("?");
            let catalogue = display_profile
                .as_ref()
                .and_then(|_| {
                    let provider = urlencoding::encode(val["agent"].as_str()?);
                    local_http
                        .get(format!("{base}/api/agents/providers/{provider}/profiles"))
                        .send()
                        .ok()?
                        .error_for_status()
                        .ok()?
                        .json::<serde_json::Value>()
                        .ok()
                })
                .unwrap_or_default();
            let resolved = spawn_model_label(&val, &catalogue, display_profile.as_deref());
            let warning = val.get("warning").and_then(|v| v.as_str());
            if let Some(pid) = pid {
                println!("Spawned {resolved}: {title_str} (Tab {pid})");
            } else if let Some(err) = val.get("error").or_else(|| val.get("message")) {
                crate::cmd::print::fail(1, err.to_string());
            } else {
                crate::cmd::print::print_object(&val);
            }
            if let Some(warning) = warning {
                eprintln!("Warning: {}", warning);
            }
            if let Some(hint) = crate::cmd::hints::maybe_orchestration_reminder() {
                println!("{hint}");
            }
        }
        Err(e) => {
            crate::cmd::model_error::exit_with_socket_error(json, e);
        }
    }
}

fn resolved_spawn_hints(
    result: &serde_json::Value,
    has_report_target: bool,
    has_task: bool,
    bound: bool,
    verification: bool,
) -> Vec<String> {
    let is_worker = result.get("role").and_then(serde_json::Value::as_str) == Some("Worker");
    let mut hints = crate::cmd::hints::worker_spawn_hints(is_worker, has_report_target, has_task);
    hints.extend(crate::cmd::hints::unbound_worker_binding_hint(
        is_worker,
        bound,
        verification,
    ));
    hints
}

fn spawn_model_label(
    result: &serde_json::Value,
    catalogue: &serde_json::Value,
    profile: Option<&str>,
) -> String {
    let agent = result["agent"].as_str().unwrap_or("?");
    let Some(model) = result["model"]
        .as_str()
        .filter(|value| !value.trim().is_empty())
    else {
        return agent.into();
    };
    let name = catalogue
        .as_array()
        .into_iter()
        .flatten()
        .find(|row| row["id"].as_str() == profile)
        .and_then(|row| row["configOptions"].as_array())
        .into_iter()
        .flatten()
        .filter(|option| option["category"] == "model")
        .filter_map(|option| option["options"].as_array())
        .flatten()
        .find(|choice| choice["value"].as_str() == Some(model))
        .and_then(|choice| choice["name"].as_str())
        .filter(|name| !name.is_empty())
        .unwrap_or(model);
    format!("{agent}/{name}")
}

/// Hand a Team a new Orchestrator through the Team staffing verb — the same
/// daemon entry the UI add-member action uses. Deliberately caller-less: a Team
/// whose Orchestrator is gone has no membership left for a caller to spend.
fn add_team_orchestrator(
    client: &mut SocketClient,
    json: bool,
    agent: &str,
    team_id: &str,
    title: Option<String>,
    task: Option<String>,
    model: Option<String>,
) {
    let mut body = serde_json::json!({
        "team_id": team_id,
        "provider": agent,
        "role": "orchestrator",
    });
    if let Some(title) = title {
        body["title"] = serde_json::json!(title);
    }
    if let Some(task) = task {
        body["task"] = serde_json::json!(task);
    }
    if let Some(model) = model {
        body["model"] = serde_json::json!(model);
    }
    match client.call_detailed("team.add_member", Some(body)) {
        Ok(val) => {
            if json {
                crate::cmd::print::print_json(&val);
                return;
            }
            match val.get("tab_id").and_then(|v| v.as_str()) {
                Some(tab_id) => println!("Orchestrator added to Team {team_id} (Tab {tab_id})"),
                None => crate::cmd::print::print_object(&val),
            }
            let takeover = val.get("plan_takeover");
            let plan_id = takeover
                .and_then(|t| t.get("plan_id"))
                .and_then(|v| v.as_str());
            let takeover_error = takeover
                .and_then(|t| t.get("error"))
                .and_then(|v| v.as_str());
            match (plan_id, takeover_error) {
                (Some(plan_id), None) => {
                    println!("Plan {plan_id} now owned by the new Orchestrator")
                }
                (Some(plan_id), Some(error)) => {
                    eprintln!("WARNING: plan {plan_id} ownership did not move: {error}")
                }
                _ => {}
            }
            if let Some(warning) = val.get("warning").and_then(|value| value.as_str()) {
                eprintln!("Warning: {warning}");
            }
        }
        Err(e) => {
            crate::cmd::model_error::exit_with_socket_error(json, e);
        }
    }
}

#[cfg(test)]
mod tests;
