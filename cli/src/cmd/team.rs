use std::io::Write;

use serde_json::{json, Value};

use crate::args::team::TeamAction;
use crate::client::{RpcClient, SocketCallError};

pub mod channel;
pub mod check;
pub mod exchange;
pub mod specialization;
pub mod template_start;

pub fn handle(client: &mut dyn RpcClient, json_output: bool, action: TeamAction) {
    let action = match action {
        TeamAction::Channel { action } => {
            channel::handle(client, json_output, action);
            return;
        }
        TeamAction::Pair {
            orchestrator,
            planner,
            workspace,
            title,
            acknowledge_leaf,
            template,
        } => {
            let params = pair_params(
                &orchestrator,
                &planner,
                workspace,
                title,
                acknowledge_leaf,
                template.as_deref(),
            );
            handle_pair(client, json_output, params);
            return;
        }
        TeamAction::Template { action } => {
            template_start::handle(client, json_output, action);
            return;
        }
        TeamAction::Distill(args) => {
            exchange::distill(client, json_output, args);
            return;
        }
        TeamAction::Export(args) => {
            exchange::export(client, json_output, args);
            return;
        }
        TeamAction::Import(args) => {
            exchange::import(client, json_output, args);
            return;
        }
        TeamAction::Recall(args) => {
            exchange::recall(client, json_output, args);
            return;
        }
        TeamAction::DeleteTemplate(args) => {
            exchange::delete(client, json_output, args);
            return;
        }
        TeamAction::Specialization { action } => {
            specialization::handle(client, json_output, action);
            return;
        }
        other => other,
    };
    let caller_tab_id = (!client.is_remote())
        .then(|| crate::nonempty_env("CODETERM_TAB_ID"))
        .flatten();
    let result = match action {
        TeamAction::List => client.call_detailed("team.list", None),
        TeamAction::Show { team_id } => {
            client.call_detailed("team.show", Some(json!({ "team_id": team_id })))
        }
        TeamAction::Rename { team_id, name } => client.call_detailed(
            "team.rename",
            Some(json!({
                "team_id": team_id,
                "name": name,
                "caller_tab_id": caller_tab_id,
            })),
        ),
        TeamAction::Move {
            team_id,
            workspace_id,
        } => client.call_detailed(
            "team.move",
            Some(move_team_params(
                &team_id,
                &workspace_id,
                caller_tab_id.as_deref(),
            )),
        ),
        TeamAction::Close { team_id, force } => client.call_detailed(
            "team.close",
            Some(close_team_params(&team_id, caller_tab_id.as_deref(), force)),
        ),
        TeamAction::AdoptPlan { team_id, plan_id } => {
            adopt_plan_params(team_id, plan_id, caller_tab_id.as_deref())
                .map_err(SocketCallError::Transport)
                .and_then(|params| client.call_detailed("team.adopt_plan", Some(params)))
        }
        TeamAction::ReleaseMember { team_id, member } => super::remote_team::call(
            client,
            "team.release_member",
            json!({ "team_id": team_id, "member": member, "caller_tab_id": caller_tab_id }),
        ),
        TeamAction::AdoptAgent {
            team_id,
            tab_id,
            peer: Some(peer),
        } => super::remote_team::call(
            client,
            "team.adopt_agent",
            json!({ "team_id": team_id, "tab_id": tab_id, "peer": peer }),
        ),
        TeamAction::AdoptAgent {
            team_id,
            tab_id,
            peer: None,
        } => adopt_agent_params(team_id, tab_id, caller_tab_id.as_deref())
            .map_err(SocketCallError::Transport)
            .and_then(|params| client.call_detailed("team.adopt_agent", Some(params))),
        TeamAction::AttachCartographer {
            team_id,
            provider,
            model,
            brief_file,
        } => resolve_cartographer_brief(brief_file, &mut std::io::stdin())
            .map_err(SocketCallError::Transport)
            .and_then(|brief| {
                client.call_detailed(
                    "team.add_member",
                    Some(cartographer_params(
                        team_id,
                        provider,
                        model,
                        caller_tab_id.as_deref(),
                        brief,
                    )),
                )
            }),
        TeamAction::Channel { .. }
        | TeamAction::Pair { .. }
        | TeamAction::Template { .. }
        | TeamAction::Distill(_)
        | TeamAction::Export(_)
        | TeamAction::Import(_)
        | TeamAction::Recall(_)
        | TeamAction::DeleteTemplate(_)
        | TeamAction::Specialization { .. } => {
            unreachable!("these verbs return before the socket verbs")
        }
        TeamAction::Check { .. } => unreachable!("team check runs before socket discovery"),
    };
    match result {
        Ok(value) => {
            crate::cmd::print::exit_if_cli_refusal(json_output, &value);
            if json_output {
                println!(
                    "{}",
                    crate::cmd::output::encode(&value).unwrap_or_else(|_| "null".into())
                );
            } else {
                print_human(&value);
            }
        }
        Err(error) => {
            crate::cmd::model_error::exit_with_socket_error(json_output, error);
        }
    }
}

/// Model catalogue refusals add the catalogue refresh command; other errors
/// keep the daemon's message intact with the CLI's standard error prefix.
#[cfg(test)]
pub(crate) fn render_daemon_error(error: &SocketCallError) -> String {
    crate::cmd::model_error::render_socket_error(error)
}

/// Prints a template or exchange verb's daemon answer.
pub(crate) fn finish(json_output: bool, result: Result<Value, SocketCallError>) {
    match result {
        Ok(value) => {
            crate::cmd::print::exit_if_cli_refusal(json_output, &value);
            if json_output {
                crate::cmd::print::print_json(&value);
            } else {
                crate::cmd::print::print_human(&value);
            }
        }
        Err(error) => crate::cmd::model_error::exit_with_socket_error(json_output, error),
    }
}

fn handle_pair(client: &mut dyn RpcClient, json_output: bool, params: Value) {
    let result = client.call_detailed("orchestration.new", Some(params));
    if let Some(code) = render_pair_outcome(
        json_output,
        result,
        &mut std::io::stdout(),
        &mut std::io::stderr(),
    ) {
        std::process::exit(code);
    }
}

fn render_pair_outcome(
    json_output: bool,
    result: Result<Value, SocketCallError>,
    out: &mut impl Write,
    err: &mut impl Write,
) -> Option<i32> {
    match result {
        Ok(value) => {
            if value.is_null() {
                let error = crate::cmd::print::CliError::new(
                    "daemon returned an empty response for team pair",
                );
                crate::cmd::print::write_cli_error(json_output, &error, out, err);
                return Some(crate::cmd::print::CLI_ERROR_EXIT_CODE);
            }
            if crate::cmd::print::is_cli_refusal(&value) {
                let message =
                    crate::cmd::print::refusal_message(&value).unwrap_or("command was refused");
                if json_output {
                    if value.get("ok").and_then(Value::as_bool) == Some(false) {
                        let _ = writeln!(
                            out,
                            "{}",
                            crate::cmd::output::encode(&value).unwrap_or_else(|_| {
                                crate::cmd::plan_output::error_envelope_with_data(
                                    message, None, None,
                                )
                                .to_string()
                            })
                        );
                    } else {
                        let error = crate::cmd::print::CliError {
                            message: message.to_string(),
                            code: None,
                            data: Some(value),
                        };
                        crate::cmd::print::write_cli_error(true, &error, out, err);
                    }
                } else {
                    let _ = writeln!(err, "Error: {message}");
                }
                return Some(crate::cmd::print::CLI_ERROR_EXIT_CODE);
            }
            if json_output {
                match crate::cmd::output::encode(&value) {
                    Ok(encoded) => {
                        let _ = writeln!(out, "{encoded}");
                    }
                    Err(error) => {
                        let cli_err = crate::cmd::print::CliError::new(format!(
                            "failed to serialize team pair response: {error}"
                        ));
                        crate::cmd::print::write_cli_error(true, &cli_err, out, err);
                        return Some(crate::cmd::print::CLI_ERROR_EXIT_CODE);
                    }
                }
            } else {
                write_pair_human(&value, out, err);
            }
            None
        }
        Err(error) => {
            if json_output {
                let cli_err = crate::cmd::print::CliError::from(error);
                crate::cmd::print::write_cli_error(true, &cli_err, out, err);
            } else {
                let _ = writeln!(
                    err,
                    "{}",
                    crate::cmd::model_error::render_socket_error(&error)
                );
            }
            Some(crate::cmd::print::CLI_ERROR_EXIT_CODE)
        }
    }
}

/// Splits a `provider[:model]` spec. A trailing empty model (`"claude:"`) is
/// treated the same as no model — let the provider descriptor default apply.
pub(crate) fn split_provider_model(spec: &str) -> (String, Option<String>) {
    match spec.split_once(':') {
        Some((provider, model)) if !model.trim().is_empty() => {
            (provider.trim().to_string(), Some(model.trim().to_string()))
        }
        _ => (
            spec.split(':').next().unwrap_or(spec).trim().to_string(),
            None,
        ),
    }
}

pub(crate) fn pair_params(
    orchestrator: &str,
    planner: &str,
    workspace: Option<String>,
    title: Option<String>,
    acknowledge_leaf: bool,
    template: Option<&str>,
) -> Value {
    let (orchestrator_agent, orchestrator_model) = split_provider_model(orchestrator);
    let (planner_agent, planner_model) = split_provider_model(planner);

    let mut params = json!({
        "orchestrator_agent": orchestrator_agent,
        "planner_agent": planner_agent,
    });
    if let Some(m) = orchestrator_model {
        params["orchestrator_model"] = json!(m);
    }
    if let Some(m) = planner_model {
        params["planner_model"] = json!(m);
    }
    if let Some(w) = workspace {
        params["workspace_id"] = json!(w);
    }
    if let Some(t) = title {
        params["title"] = json!(t);
    }
    if let Some(spawner) = crate::nonempty_env("CODETERM_TAB_ID") {
        if !spawner.is_empty() {
            params["spawned_by_tab_id"] = json!(spawner);
        }
    }
    if acknowledge_leaf {
        params["leaf_creation_acknowledged"] = json!(true);
    }
    if let Some(template) = template {
        params["template"] = template_start::start_request(template);
    }
    params
}

fn write_pair_human(value: &Value, out: &mut impl Write, err: &mut impl Write) {
    let plan_id = value.get("plan_id").and_then(Value::as_str).unwrap_or("?");
    let orch_tab = value
        .get("orchestrator_tab_id")
        .and_then(Value::as_str)
        .unwrap_or("?");
    let _ = writeln!(out, "Plan: {plan_id}");
    let _ = writeln!(out, "Orchestrator: Tab {orch_tab}");
    match value.get("planner_tab_id").and_then(Value::as_str) {
        Some(planner_tab) => {
            let _ = writeln!(out, "Planner: Tab {planner_tab}");
        }
        None => {
            let _ = writeln!(
                out,
                "Planner: none (the Orchestrator drafts the plan)"
            );
        }
    }
    if let Some(warning) = value.get("warning").and_then(Value::as_str) {
        let _ = writeln!(err, "Warning: {warning}");
    }
}

fn move_team_params(team_id: &str, workspace_id: &str, caller_tab_id: Option<&str>) -> Value {
    json!({
        "team_id": team_id,
        "workspace_id": workspace_id,
        "caller_tab_id": caller_tab_id,
    })
}

fn adopt_plan_params(
    team_id: String,
    plan_id: String,
    caller_tab_id: Option<&str>,
) -> Result<Value, String> {
    let caller_tab_id = caller_tab_id
        .filter(|tab_id| !tab_id.trim().is_empty())
        .ok_or_else(|| {
            "Team plan adoption requires CODETERM_TAB_ID from the calling Team manager".to_string()
        })?;
    Ok(json!({
        "team_id": team_id,
        "plan_id": plan_id,
        "caller_tab_id": caller_tab_id,
    }))
}

fn close_team_params(team_id: &str, caller_tab_id: Option<&str>, force_busy: bool) -> Value {
    json!({
        "team_id": team_id,
        "force": true,
        "confirm": team_id,
        "caller_tab_id": caller_tab_id,
        "force_busy": force_busy,
    })
}

fn adopt_agent_params(
    team_id: String,
    tab_id: String,
    caller_tab_id: Option<&str>,
) -> Result<Value, String> {
    let caller_tab_id = caller_tab_id
        .filter(|caller| !caller.trim().is_empty())
        .ok_or_else(|| {
            "Team agent adoption requires CODETERM_TAB_ID from a live Team member".to_string()
        })?;
    Ok(json!({
        "team_id": team_id,
        "tab_id": tab_id,
        "caller_tab_id": caller_tab_id,
    }))
}

fn cartographer_params(
    team_id: String,
    provider: String,
    model: Option<String>,
    caller_tab_id: Option<&str>,
    brief: Option<String>,
) -> Value {
    let mut params = json!({
        "team_id": team_id,
        "provider": provider,
        "role": "cartographer",
    });
    if let Some(model) = model {
        params["model"] = json!(model);
    }
    if let Some(brief) = brief {
        params["brief"] = json!(brief);
    }
    if let Some(caller_tab_id) = caller_tab_id.filter(|tab_id| !tab_id.trim().is_empty()) {
        params["caller_tab_id"] = json!(caller_tab_id);
    }
    params
}

fn resolve_cartographer_brief<R: std::io::Read>(
    brief_file: Option<String>,
    stdin: &mut R,
) -> Result<Option<String>, String> {
    let Some(path) = brief_file else {
        return Ok(None);
    };
    let base = std::env::current_dir()
        .map_err(|error| format!("failed to resolve caller cwd for --brief-file: {error}"))?;
    crate::cmd::agent::read_handoff_file(&path, "--brief-file", &base, stdin).map(Some)
}

fn cartographer_attachment_summary(value: &Value) -> Option<String> {
    let tab_id = value.get("tab_id").and_then(Value::as_str)?;
    let team_id = value
        .get("team")
        .and_then(|team| team.get("id"))
        .and_then(Value::as_str)?;
    let action = if value.get("reused").and_then(Value::as_bool) == Some(true) {
        "Reused existing"
    } else {
        "Attached"
    };
    Some(format!(
        "{action} Cartographer Manager as Tab {tab_id} in Team {team_id}."
    ))
}

fn print_human(value: &Value) {
    if let Some(warning) = value.get("warning").and_then(Value::as_str) {
        eprintln!("Warning: {warning}");
    }
    if let Some(teams) = value.get("teams").and_then(Value::as_array) {
        if teams.is_empty() {
            println!("No Teams.");
            return;
        }
        for team in teams {
            print_team(team);
        }
        return;
    }
    if let (Some(team_id), Some(tab_id)) = (
        value.get("team_id").and_then(Value::as_str),
        value.get("tab_id").and_then(Value::as_str),
    ) {
        if let Some(peer) = value.get("peer").and_then(Value::as_str) {
            println!("Adopted Tab {tab_id}@{peer} into Team {team_id}.");
        } else {
            println!("Adopted Tab {tab_id} into Team {team_id}.");
        }
        return;
    }
    if let Some(summary) = cartographer_attachment_summary(value) {
        println!("{summary}");
        return;
    }
    if let Some(lines) = move_team_lines(value) {
        for line in lines {
            println!("{line}");
        }
        return;
    }
    if let Some(team) = value.get("team") {
        print_team(team);
        for line in team_specialization_lines(value) {
            println!("{line}");
        }
        if let Some(inventory) = value.get("inventory") {
            print_close_inventory(inventory);
        }
        for line in forced_close_lines(value) {
            println!("{line}");
        }
        for line in remote_lifecycle_lines(value) {
            println!("{line}");
        }
        print_members(
            value
                .get("members")
                .and_then(Value::as_array)
                .map(Vec::as_slice),
        );
        return;
    }
    let team_id = value.get("team_id").and_then(Value::as_str).unwrap_or("?");
    let plan_id = value
        .get("plan")
        .and_then(|plan| plan.get("id"))
        .and_then(Value::as_str)
        .unwrap_or("?");
    println!("Adopted plan {plan_id} into Team {team_id}.");
}

fn move_team_lines(value: &Value) -> Option<Vec<String>> {
    let from = value.get("from_workspace_id").and_then(Value::as_str)?;
    let to = value.get("to_workspace_id").and_then(Value::as_str)?;
    let team = value.get("team")?;
    let team_id = team.get("id").and_then(Value::as_str).unwrap_or("?");
    let name = team
        .get("name")
        .and_then(Value::as_str)
        .filter(|name| !name.is_empty())
        .map(|name| format!(" ({name})"))
        .unwrap_or_default();
    let moved_tabs = value
        .get("moved_tabs")
        .and_then(Value::as_array)
        .map(Vec::len)
        .unwrap_or(0);
    let updated_plans = value
        .get("updated_plans")
        .and_then(Value::as_array)
        .map(Vec::len)
        .unwrap_or(0);
    let updated_crons = value
        .get("updated_crons")
        .and_then(Value::as_array)
        .map(Vec::len)
        .unwrap_or(0);
    let mut lines = vec![format!(
        "Moved Team {team_id}{name}: {from} -> {to} (tabs={moved_tabs}, plans={updated_plans}, crons={updated_crons})."
    )];
    if let Some(warnings) = value.get("warnings").and_then(Value::as_array) {
        for warning in warnings.iter().filter_map(Value::as_str) {
            lines.push(format!("Warning: {warning}"));
        }
    }
    Some(lines)
}

fn forced_close_lines(value: &Value) -> Vec<String> {
    let text = |item: &Value, key: &str| {
        item.get(key)
            .and_then(Value::as_str)
            .unwrap_or("<none>")
            .to_string()
    };
    let items = |key: &str| {
        value
            .get(key)
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    };
    let mut lines = Vec::new();
    for worker in items("killed_workers") {
        let tasks: Vec<&str> = worker
            .get("task_ids")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        let working = worker.get("working").and_then(Value::as_bool) == Some(true);
        lines.push(format!(
            "Killed Worker {} ({}) working={working} tasks={}",
            text(&worker, "tab_id"),
            text(&worker, "title"),
            if tasks.is_empty() {
                "<none>".to_string()
            } else {
                tasks.join(",")
            }
        ));
    }
    for task in items("unfinished_tasks") {
        lines.push(format!(
            "Unfinished task {} \"{}\" plan={} tab={}",
            text(&task, "task_id"),
            text(&task, "name"),
            text(&task, "plan_id"),
            text(&task, "tab_id")
        ));
    }
    for plan in items("flagged_plans") {
        lines.push(format!(
            "Flagged plan {} (still active): {}",
            text(&plan, "plan_id"),
            text(&plan, "reason")
        ));
    }
    lines
}

fn print_close_inventory(inventory: &Value) {
    for record in inventory
        .get("removed")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        println!(
            "Removed lane path={} branch={}",
            record
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("<none>"),
            record
                .get("branch")
                .and_then(Value::as_str)
                .unwrap_or("<none>")
        );
    }
    for record in inventory
        .get("kept")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        println!(
            "Kept lane path={} branch={} reason={}",
            record
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("<none>"),
            record
                .get("branch")
                .and_then(Value::as_str)
                .unwrap_or("<none>"),
            record
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
        );
    }
    for record in inventory
        .get("not_managed")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        println!(
            "Untouched path={} branch={}: {}",
            record
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("<none>"),
            record
                .get("branch")
                .and_then(Value::as_str)
                .unwrap_or("<none>"),
            record
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("not managed")
        );
    }
    for branch in inventory
        .get("orphan_branches")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if let Some(branch) = branch.as_str() {
            println!("Orphan lane branch={branch}");
        }
    }
}

fn print_members(members: Option<&[Value]>) {
    let Some(members) = members else { return };
    if members.is_empty() {
        println!("  (no member tabs)");
        return;
    }
    for member in members {
        println!("{}", team_member_line(member));
    }
}

fn team_member_line(member: &Value) -> String {
    let tab_id = member.get("tab_id").and_then(Value::as_str).unwrap_or("?");
    let title = member.get("title").and_then(Value::as_str).unwrap_or("");
    let role = team_member_role_label(member);
    let peer = member
        .get("peer")
        .and_then(Value::as_str)
        .map(|peer| format!("\tpeer={peer}"))
        .unwrap_or_default();
    format!("  {tab_id}\t{role}\t{title}{peer}")
}

fn remote_lifecycle_lines(value: &Value) -> Vec<String> {
    let mut lines = Vec::new();
    for item in value
        .get("remote_members")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        lines.push(format!(
            "Remote Worker {}@{}: {}",
            item["tab_id"].as_str().unwrap_or("?"),
            item["peer_id"].as_str().unwrap_or("?"),
            item["outcome"].as_str().unwrap_or("unknown")
        ));
    }
    for item in value
        .get("remote_transfers")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        lines.push(format!(
            "Pending remote transfer {}: {}@{} -> {}",
            item["operation_id"].as_str().unwrap_or("?"),
            item["tab_id"].as_str().unwrap_or("?"),
            item["peer"].as_str().unwrap_or("?"),
            item["destination_tab_id"].as_str().unwrap_or("?")
        ));
    }
    lines
}

fn team_member_role_label(member: &Value) -> String {
    if member.get("role_type").and_then(Value::as_str) == Some("Manager")
        && member.get("role_profile").and_then(Value::as_str) == Some("cartographer")
    {
        return "Manager (Cartographer)".into();
    }
    member
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or("-")
        .to_string()
}

pub(crate) fn team_specialization_lines(value: &Value) -> Vec<String> {
    let mut lines = Vec::new();
    if let Some(lead) = value.get("managed_by").filter(|item| item.is_object()) {
        let source = lead.get("source").and_then(Value::as_str).unwrap_or("?");
        let profile = lead.get("profile").and_then(Value::as_str).unwrap_or("?");
        let harness = lead.get("harness").and_then(Value::as_str).unwrap_or("?");
        let rev = lead.get("revision").and_then(Value::as_u64).unwrap_or(0);
        let summary = lead
            .get("summary")
            .and_then(Value::as_str)
            .map(|text| format!(" — {text}"))
            .unwrap_or_default();
        lines.push(format!(
            "Managed by: {source} / {profile} (harness={harness}, rev={rev}){summary}"
        ));
    }
    let others: Vec<&Value> = value
        .get("specializations")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|item| {
            value
                .get("managed_by")
                .and_then(|lead| lead.get("role"))
                .and_then(Value::as_str)
                != item.get("role").and_then(Value::as_str)
        })
        .collect();
    if !others.is_empty() {
        lines.push("Role specializations:".into());
        for item in others {
            let role = item.get("role").and_then(Value::as_str).unwrap_or("?");
            let source = item.get("source").and_then(Value::as_str).unwrap_or("?");
            let profile = item.get("profile").and_then(Value::as_str).unwrap_or("?");
            let harness = item.get("harness").and_then(Value::as_str).unwrap_or("?");
            let rev = item.get("revision").and_then(Value::as_u64).unwrap_or(0);
            let summary = item
                .get("summary")
                .and_then(Value::as_str)
                .map(|text| format!("\t{text}"))
                .unwrap_or_default();
            lines.push(format!(
                "  {role}\t{source}\t{profile}\tharness={harness}\trev={rev}{summary}"
            ));
        }
    }
    lines
}

fn print_team(team: &Value) {
    let id = team.get("id").and_then(Value::as_str).unwrap_or("?");
    let name = team
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("unnamed");
    let lifecycle = team
        .get("lifecycle")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    println!("{id}\t{name}\t{lifecycle}");
}

#[cfg(test)]
mod tests;
