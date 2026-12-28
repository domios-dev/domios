use super::tab_restart::handle_shell_restart;
use crate::client::{RpcClient, SocketClient};
use crate::cmd::agent::normalize_tab_description;
use crate::cmd::print::{
    exit_with_cli_error, handle_cli_result, handle_result, print_json,
    tab_list_json_envelope_with_request, CliError,
};
use crate::{build_local_api, read_api_config, resolve_tab, TabAction};

pub(crate) const INVALID_REMOTE_TAB_ID: &str = "invalid remote tab id";

mod adopt;
mod capture;
mod chat_view;
pub(crate) mod exec;
mod inspect;
pub(crate) mod labels;
pub(crate) mod remote_target;
mod render;
mod repair;
mod search;
mod team_utility;
mod text;
mod workspace_topology;
use adopt::handle_tab_adopt_agent;
use capture::handle_tab_capture;
pub(crate) use chat_view::print_tab_chat;
use inspect::handle_tab_inspect;
#[cfg(test)]
use remote_target::remote_inspect_target;
use remote_target::{
    classify_remote_tab_id, parse_remote_tab_id, remote_tab_chat_path, RemoteTabTarget,
};
#[cfg(test)]
use render::format_tab_row;
pub use render::render_tab_tree_with_scope;
#[cfg(test)]
use render::{render_tab_tree, render_tab_tree_with_current};
use repair::handle_tab_repair;
pub use search::print_tab_find_results;
#[cfg(test)]
use search::rank_tabs;

pub fn handle_tab(client: &mut SocketClient, json: bool, action: TabAction) {
    let command = match &action {
        TabAction::New { cmd, .. } | TabAction::Restart { cmd, .. } => cmd.as_deref(),
        TabAction::Exec { command, .. } => Some(command.as_str()),
        _ => None,
    };
    if let Some(command) = command {
        if let Err(error) = codeterm_wire::shell_command::validate(command) {
            exit_with_cli_error(json, &CliError::new(error));
        }
    }
    if let Err(error) = validate_user_tab_selectors(&action) {
        exit_with_cli_error(json, &CliError::new(error));
    }
    match action {
        TabAction::SendCancel { send_id } => {
            let result = client.call(
                "tab.send_cancel",
                Some(serde_json::json!({"send_id": send_id})),
            );
            handle_result(json, result);
        }
        TabAction::SendStatus { send_id } => {
            let result = client.call(
                "tab.send_status",
                Some(serde_json::json!({"send_id": send_id})),
            );
            handle_result(json, result);
        }
        TabAction::List { workspace, agents } => {
            let requested_workspace = workspace.clone();
            if !json && crate::cmd::output::verbose() && requested_workspace.is_none() {
                if let Err(error) = workspace_topology::print_local_workspace_map(client, agents) {
                    crate::cmd::print::fail(1, error.to_string());
                }
                return;
            }
            let workspace_id = workspace;
            let params = tab_list_params(workspace_id, agents);
            match fetch_ordinary_tabs(&params) {
                Ok(value) => {
                    let Some(arr) = value.as_array() else {
                        handle_result(json, Ok(value));
                        return;
                    };
                    let list = arr.clone();
                    if json {
                        print_json(&tab_list_json_envelope_with_request(
                            list.clone(),
                            requested_workspace.as_deref(),
                        ));
                    } else if !crate::cmd::output::verbose() {
                        print!(
                            "{}",
                            crate::cmd::output::compact_list(
                                &value,
                                crate::nonempty_env("CODETERM_TAB_ID").as_deref()
                            )
                        );
                    } else {
                        let current_tab = crate::nonempty_env("CODETERM_TAB_ID");
                        print!(
                            "{}",
                            render_tab_tree_with_scope(
                                &list,
                                current_tab.as_deref(),
                                requested_workspace.as_deref(),
                            )
                        );
                    }
                }
                other => handle_result(json, other),
            }
        }
        TabAction::Inspect {
            tabs,
            tab,
            lifecycle,
        } => {
            handle_tab_inspect(client, json, tabs, tab, lifecycle);
        }
        TabAction::New {
            timeout,
            shell,
            list_shells,
            purpose,
            description,
            icon,
            workspace,
            cwd,
            title,
            team,
            no_team,
            cmd,
            resume_lost_command,
            eager,
            chat_backend,
            config,
        } => {
            if list_shells {
                match client.call("tab.shells", None) {
                    Ok(profiles) => {
                        if json {
                            crate::cmd::print::print_json(&profiles);
                        } else if let Some(profiles) = profiles.as_array() {
                            for profile in profiles {
                                println!(
                                    "{}\t{}",
                                    profile["id"].as_str().unwrap_or_default(),
                                    profile["name"].as_str().unwrap_or_default()
                                );
                            }
                        }
                    }
                    Err(error) => crate::cmd::print::fail(1, error.to_string()),
                }
                return;
            }
            let (base, _) = read_api_config();
            let api = match build_local_api() {
                Ok(c) => c,
                Err(e) => {
                    crate::cmd::print::fail(1, format!("failed to connect to local API: {}", e));
                }
            };
            let mut body = serde_json::json!({ "purpose": purpose, "description": description, "icon": icon, "shell": shell });
            if let Some(timeout) = timeout {
                body["timeout"] = timeout.into();
            }
            if let Some(w) = workspace {
                body["workspace_id"] = serde_json::Value::String(w);
            }
            if let Some(c) = cwd {
                body["cwd"] = serde_json::Value::String(c);
            }
            if let Some(t) = title {
                body["title"] = serde_json::Value::String(t);
            }
            // Caller identity lets the daemon inherit the calling tab's own
            // workspace instead of falling back to the focused one.
            let caller_tab_id = crate::nonempty_env("CODETERM_TAB_ID");
            if let Some(caller) = caller_tab_id.as_deref() {
                body["creator_tab_id"] = serde_json::Value::String(caller.to_string());
            }
            if let Some(team_id) = team.as_deref() {
                if caller_tab_id.is_none() {
                    crate::cmd::print::fail(
                        1,
                        "--team requires CODETERM_TAB_ID from a live Team member",
                    );
                }
                body["team_id"] = serde_json::Value::String(team_id.to_string());
            }
            if no_team {
                body["detach_from_team"] = serde_json::Value::Bool(true);
            }
            if eager {
                body["eager"] = serde_json::Value::Bool(true);
            }
            if let Some(plugin_id) = chat_backend {
                body["chat_backend"] = serde_json::Value::String(plugin_id);
                if let Some(cfg) = config.as_deref() {
                    match serde_json::from_str::<serde_json::Value>(cfg) {
                        Ok(v) => body["config"] = v,
                        Err(e) => {
                            crate::cmd::print::fail(
                                1,
                                format!("--config is not valid JSON: {}", e),
                            );
                        }
                    }
                }
            }
            if let Some(command) = cmd {
                body["cmd"] = serde_json::Value::String(command);
            }
            if resume_lost_command {
                body["resume_lost_command"] = serde_json::Value::Bool(true);
            }
            let create_result = api
                .post(format!("{}/api/tabs", base))
                .json(&body)
                .send()
                .map_err(|e| e.to_string())
                .and_then(|r| {
                    let status = r.status();
                    let txt = r.text().unwrap_or_default();
                    if status.is_success() {
                        serde_json::from_str::<serde_json::Value>(&txt).map_err(|e| e.to_string())
                    } else {
                        Err(format!("HTTP {}: {}", status.as_u16(), txt))
                    }
                });

            team_utility::handle_create_result(json, team.as_deref(), create_result);
        }
        TabAction::Timeout { tab, timeout } => {
            let tab_id = resolve_tab(client, tab);
            super::tab_restart::handle_timeout(json, &tab_id, &timeout);
        }
        TabAction::Current { last } => {
            // The env var is the tab this RUNS IN; focus is whatever the human
            // looks at. Adopting focus inside a tab mis-parents the caller.
            if !last {
                if let Some(own) = crate::nonempty_env("CODETERM_TAB_ID") {
                    if !own.trim().is_empty() {
                        println!("{}", own.trim());
                        return;
                    }
                }
            }
            let result = client.call("tab.list", None);
            match result {
                Ok(value) => {
                    if let Some(arr) = value.as_array() {
                        let tab = if last {
                            arr.last()
                        } else {
                            eprintln!(
                                "warning: no CODETERM_TAB_ID in this shell — falling back to the FOCUSED tab, which may not be yours"
                            );
                            arr.iter()
                                .find(|p| {
                                    p.get("focused").and_then(|v| v.as_bool()).unwrap_or(false)
                                })
                                .or_else(|| arr.first())
                        };
                        if let Some(id) = tab.and_then(|p| p.get("id").and_then(|v| v.as_str())) {
                            println!("{}", id);
                        }
                    }
                }
                Err(e) => {
                    crate::cmd::print::fail(1, e.to_string());
                }
            }
        }
        TabAction::Focus { id, tab } => {
            let id = crate::args::misc::required_tab_selector(&id, &tab, "focus").unwrap_or_else(
                |error| {
                    crate::cmd::print::fail(2, error.to_string());
                },
            );
            if let RemoteTabTarget::Remote(peer, remote_tab) = classify_remote_tab_id(id) {
                let path = format!("/api/tabs/{}/focus", urlencoding::encode(&remote_tab));
                handle_result(json, Ok(relay_tab_json(&peer, "POST", &path, None)));
                return;
            }
            let result = focus_tab(client, id);
            handle_cli_result(json, result);
        }
        TabAction::Close { id, tab, force } => {
            let id = crate::args::misc::required_tab_selector(&id, &tab, "close").unwrap_or_else(
                |error| {
                    crate::cmd::print::fail(2, error.to_string());
                },
            );
            if let RemoteTabTarget::Remote(peer, remote_tab) = classify_remote_tab_id(id) {
                let mut path = format!("/api/tabs/{}/close", urlencoding::encode(&remote_tab));
                if force {
                    path.push_str("?force=true");
                }
                let closed = relay_tab_json(&peer, "POST", &path, None);
                handle_result(json, Ok(acknowledged_remote_close(closed, &remote_tab)));
                return;
            }
            let mut params = close_tab_params(id, force);
            crate::cmd::plan::maybe_inject_caller_tab(&mut params);
            let result = close_tab(client, params);
            handle_cli_result(json, result);
        }
        TabAction::ReleaseOwnership { tab } => {
            if let Some(value) = tab.as_deref() {
                match classify_remote_tab_id(value) {
                    RemoteTabTarget::Remote(_, _) => exit_with_cli_error(
                        json,
                        &CliError::new("tab release-ownership can target local tabs only"),
                    ),
                    RemoteTabTarget::Invalid => {
                        exit_with_cli_error(json, &CliError::new(INVALID_REMOTE_TAB_ID))
                    }
                    RemoteTabTarget::Local => {}
                }
            }
            let tab_id = resolve_tab(client, tab);
            let (api_url, _) = read_api_config();
            let api = match build_local_api() {
                Ok(client) => client,
                Err(error) => {
                    crate::cmd::print::fail(1, format!("ownership release failed: {error}"));
                }
            };
            let result = api
                .post(format!(
                    "{api_url}/api/tabs/{}/release-ownership",
                    urlencoding::encode(&tab_id)
                ))
                .json(&serde_json::json!({}))
                .send()
                .map_err(|error| error.to_string())
                .and_then(|response| {
                    let status = response.status();
                    let body = response.text().unwrap_or_default();
                    if status.is_success() {
                        serde_json::from_str(&body).map_err(|error| error.to_string())
                    } else {
                        Err(format!("HTTP {}: {body}", status.as_u16()))
                    }
                });
            handle_result(json, result);
        }
        TabAction::Restart {
            tab,
            cwd,
            cmd,
            timeout,
        } => {
            handle_shell_restart(client, json, tab, cwd, cmd, timeout);
        }
        TabAction::Rename { tab, title } => {
            if let Some((peer, remote_tab)) = tab.as_deref().and_then(parse_remote_tab_id) {
                let body = serde_json::json!({ "title": title }).to_string();
                let data = relay_tab_json(
                    &peer,
                    "POST",
                    &format!("/api/tabs/{}/rename", urlencoding::encode(&remote_tab)),
                    Some(&body),
                );
                handle_result(json, Ok(data));
                return;
            }
            if tab
                .as_deref()
                .is_some_and(|id| matches!(classify_remote_tab_id(id), RemoteTabTarget::Invalid))
            {
                exit_with_cli_error(json, &CliError::new(INVALID_REMOTE_TAB_ID));
            }
            let tab_id = resolve_tab(client, tab);
            let result = rename_tab(client, &tab_id, &title);
            handle_cli_result(json, result);
        }
        TabAction::Describe { tab, summary } => {
            let description = match normalize_tab_description(&summary) {
                Ok(Some(d)) => d,
                Ok(None) => String::new(),
                Err(e) => {
                    crate::cmd::print::fail(1, e.to_string());
                }
            };
            match tab.as_deref().map(classify_remote_tab_id) {
                Some(RemoteTabTarget::Remote(peer, remote_tab)) => {
                    let body = serde_json::json!({ "description": description }).to_string();
                    let path = format!("/api/tabs/{}/describe", urlencoding::encode(&remote_tab));
                    handle_result(json, Ok(relay_tab_json(&peer, "POST", &path, Some(&body))));
                    return;
                }
                Some(RemoteTabTarget::Invalid) => {
                    exit_with_cli_error(json, &CliError::new(INVALID_REMOTE_TAB_ID));
                }
                _ => {}
            }
            let tab_id = resolve_tab(client, tab);
            let result = describe_tab(client, &tab_id, &description);
            handle_cli_result(json, result);
        }
        TabAction::GetText { tab, formatted } => {
            if let Some((peer, remote_tab)) = tab.as_deref().and_then(parse_remote_tab_id) {
                let data = relay_tab_json(
                    &peer,
                    "GET",
                    &format!(
                        "/api/tabs/{}/text?formatted={formatted}",
                        urlencoding::encode(&remote_tab)
                    ),
                    None,
                );
                match data.get("text").and_then(|value| value.as_str()) {
                    Some(text) => text::print_tab_text(json, formatted, &remote_tab, text),
                    None => crate::cmd::print::fail(
                        1,
                        format!("tab {remote_tab} on {peer} returned no screen text"),
                    ),
                }
                return;
            }
            if tab
                .as_deref()
                .is_some_and(|id| matches!(classify_remote_tab_id(id), RemoteTabTarget::Invalid))
            {
                exit_with_cli_error(json, &CliError::new(INVALID_REMOTE_TAB_ID));
            }
            let tab_id = resolve_tab(client, tab);
            let (api_url, _) = read_api_config();
            let http = match build_local_api() {
                Ok(c) => c,
                Err(e) => {
                    crate::cmd::print::fail(1, format!("failed to build HTTP client: {}", e));
                }
            };
            let url = format!(
                "{}/api/tabs/{}/text?formatted={}",
                api_url, tab_id, formatted
            );
            match http.get(url).send() {
                Ok(resp) => {
                    let status = resp.status().as_u16();
                    let body = resp.text().unwrap_or_default();
                    text::print_local_tab_text(json, formatted, &tab_id, status, &body);
                }
                Err(e) => {
                    crate::cmd::print::fail(1, format!("get-text request failed: {}", e));
                }
            }
        }
        TabAction::Exec {
            tab,
            command,
            timeout,
        } => {
            let body = serde_json::json!({
                "command": command,
                "timeout_ms": timeout,
                "strip_ansi": true,
            });
            if let Some((peer, remote_tab)) = tab.as_deref().and_then(parse_remote_tab_id) {
                let data = relay_tab_json(
                    &peer,
                    "POST",
                    &format!("/api/tabs/{}/exec", urlencoding::encode(&remote_tab)),
                    Some(&body.to_string()),
                );
                if data.get("output").is_some() {
                    exec::finish_exec(json, data);
                }
                exec::fail_exec(json, "the peer returned no exec result".into());
            }
            if tab
                .as_deref()
                .is_some_and(|id| matches!(classify_remote_tab_id(id), RemoteTabTarget::Invalid))
            {
                exit_with_cli_error(json, &CliError::new(INVALID_REMOTE_TAB_ID));
            }
            let tab_id = resolve_tab(client, tab);
            let (api_url, _) = read_api_config();
            let api = match build_local_api() {
                Ok(c) => c,
                Err(e) => exec::fail_exec(json, format!("failed to connect to local API: {e}")),
            };
            match api
                .post(format!("{}/api/tabs/{}/exec", api_url, tab_id))
                .json(&body)
                .send()
            {
                Ok(resp) if resp.status().is_success() => match resp.json::<serde_json::Value>() {
                    Ok(val) => exec::finish_exec(json, val),
                    Err(e) => exec::fail_exec(json, format!("unreadable exec result: {e}")),
                },
                Ok(resp) => {
                    let status = resp.status().as_u16();
                    let text = resp.text().unwrap_or_default();
                    exec::fail_exec_http(json, status, &text);
                }
                Err(e) => exec::fail_exec_transport(json, &e.to_string()),
            }
        }
        TabAction::Search { pattern } => {
            let result = fetch_search_tabs(client);
            match result {
                Ok(value) => {
                    let arr = value.as_array().cloned().unwrap_or_default();
                    print_tab_find_results(json, &pattern, &arr);
                }
                Err(e) => {
                    crate::cmd::print::fail(1, e.to_string());
                }
            }
        }
        TabAction::Status { tab } => {
            match tab.as_deref().map(classify_remote_tab_id) {
                Some(RemoteTabTarget::Remote(peer, remote_tab)) => {
                    let path = format!("/api/tabs/{}/status", urlencoding::encode(&remote_tab));
                    handle_result(json, Ok(relay_tab_json(&peer, "GET", &path, None)));
                    return;
                }
                Some(RemoteTabTarget::Invalid) => {
                    exit_with_cli_error(json, &CliError::new(INVALID_REMOTE_TAB_ID));
                }
                _ => {}
            }
            let tab_selector = tab.unwrap_or_else(|| resolve_tab(client, None));
            let (api_url, _) = read_api_config();
            let http = match build_local_api() {
                Ok(c) => c,
                Err(e) => {
                    crate::cmd::print::fail(1, format!("failed to build HTTP client: {}", e));
                }
            };
            match http
                .get(format!("{}/api/tabs/{}/status", api_url, tab_selector))
                .send()
            {
                Ok(resp) => {
                    if !resp.status().is_success() {
                        let status = resp.status().as_u16();
                        let body = resp.text().unwrap_or_default();
                        crate::cmd::print::fail_http(1, status, &body);
                    }
                    if let Ok(p) = resp.json::<serde_json::Value>() {
                        let tab_id = p
                            .get("tab_id")
                            .and_then(|v| v.as_str())
                            .unwrap_or(&tab_selector);
                        let at = p.get("agent_type").and_then(|v| v.as_str()).unwrap_or("-");
                        let status = p.get("status").and_then(|v| v.as_str()).unwrap_or("-");
                        let title = p.get("title").and_then(|v| v.as_str()).unwrap_or("-");
                        if json {
                            print_json(&p);
                        } else {
                            println!("tab:     {}", tab_id);
                            println!("agent:   {}", at);
                            println!("title:   {}", title);
                            println!("status:  {}", status);
                            if let Some(line) = status_failure_line(&p) {
                                println!("{line}");
                            }
                            for line in status_prompt_lines(&p) {
                                println!("{line}");
                            }
                        }
                        return;
                    }
                    crate::cmd::print::fail(
                        1,
                        format!("tab {tab_selector} returned an unreadable status"),
                    );
                }
                Err(e) => {
                    crate::cmd::print::fail(1, format!("status request failed: {}", e));
                }
            }
        }
        TabAction::Respond {
            option,
            request,
            tab,
        } => {
            let body = respond_body(&option, request.as_deref());
            // "0" can be somebody's own answer to a named question, never an option number.
            if (option.trim() == "0" && request.is_none()) || option.trim().is_empty() {
                exit_with_cli_error(
                    json,
                    &CliError::new("tab respond needs an option number from 1, or an answer"),
                );
            }
            match tab.as_deref().map(classify_remote_tab_id) {
                Some(RemoteTabTarget::Remote(peer, remote_tab)) => {
                    let path = format!(
                        "/api/tabs/{}/prompt/respond",
                        urlencoding::encode(&remote_tab)
                    );
                    let body = body.to_string();
                    handle_result(json, Ok(relay_tab_json(&peer, "POST", &path, Some(&body))));
                    return;
                }
                Some(RemoteTabTarget::Invalid) => {
                    exit_with_cli_error(json, &CliError::new(INVALID_REMOTE_TAB_ID));
                }
                _ => {}
            }
            let tab_id = resolve_tab(client, tab);
            let (api_url, _) = read_api_config();
            let api = match build_local_api() {
                Ok(client) => client,
                Err(error) => {
                    exit_with_cli_error(
                        json,
                        &CliError::new(format!("Prompt response failed: {error}")),
                    );
                }
            };
            let result = api
                .post(format!("{api_url}/api/tabs/{tab_id}/prompt/respond"))
                .json(&body)
                .send()
                .map_err(|error| error.to_string())
                .and_then(|response| {
                    let status = response.status();
                    let body = response.text().unwrap_or_default();
                    if status.is_success() {
                        serde_json::from_str(&body).map_err(|error| error.to_string())
                    } else if let Some(reason) = respond_refusal(&body) {
                        Err(reason.to_string())
                    } else if matches!(status.as_u16(), 403 | 409) && !body.trim().is_empty() {
                        // The host says who may answer, or which request to name.
                        Err(body)
                    } else {
                        Err(format!("HTTP {}: {body}", status.as_u16()))
                    }
                });
            handle_result(json, result);
        }
        TabAction::AutoConfirm { mode, tab } => {
            let (method, body) = mode.request();
            match tab.as_deref().map(classify_remote_tab_id) {
                Some(RemoteTabTarget::Remote(peer, remote_tab)) => {
                    let path = format!(
                        "/api/tabs/{}/permission-auto-confirm",
                        urlencoding::encode(&remote_tab)
                    );
                    let body = body.map(|value| value.to_string());
                    handle_result(
                        json,
                        Ok(relay_tab_json(&peer, method, &path, body.as_deref())),
                    );
                    return;
                }
                Some(RemoteTabTarget::Invalid) => {
                    exit_with_cli_error(json, &CliError::new(INVALID_REMOTE_TAB_ID));
                }
                _ => {}
            }
            let tab_id = resolve_tab(client, tab);
            let (api_url, _) = read_api_config();
            let api = match build_local_api() {
                Ok(client) => client,
                Err(error) => {
                    exit_with_cli_error(
                        json,
                        &CliError::new(format!("Auto-confirm request failed: {error}")),
                    );
                }
            };
            let url = format!("{api_url}/api/tabs/{tab_id}/permission-auto-confirm");
            let request = match body {
                Some(body) => api.post(url).json(&body),
                None => api.get(url),
            };
            let result = request
                .send()
                .map_err(|error| error.to_string())
                .and_then(|response| {
                    let status = response.status();
                    let body = response.text().unwrap_or_default();
                    if status.is_success() {
                        serde_json::from_str(&body).map_err(|error| error.to_string())
                    } else {
                        Err(format!("HTTP {}: {body}", status.as_u16()))
                    }
                });
            handle_result(json, result);
        }
        TabAction::Rebind { session_id, tab } => {
            match tab.as_deref().map(classify_remote_tab_id) {
                Some(RemoteTabTarget::Remote(peer, remote_tab)) => {
                    let body = serde_json::json!({"session_id": session_id}).to_string();
                    let path = format!(
                        "/api/tabs/{}/session/rebind",
                        urlencoding::encode(&remote_tab)
                    );
                    print_rebind_result(json, relay_tab_json(&peer, "POST", &path, Some(&body)));
                    return;
                }
                Some(RemoteTabTarget::Invalid) => {
                    exit_with_cli_error(json, &CliError::new(INVALID_REMOTE_TAB_ID));
                }
                _ => {}
            }
            let tab_id = resolve_tab(client, tab);
            let (api_url, _) = read_api_config();
            let api = match build_local_api() {
                Ok(client) => client,
                Err(error) => {
                    crate::cmd::print::fail(1, format!("rebind failed: {error}"));
                }
            };
            match api
                .post(format!("{api_url}/api/tabs/{tab_id}/session/rebind"))
                .json(&serde_json::json!({"session_id": session_id}))
                .send()
            {
                Ok(response) => {
                    let status = response.status();
                    if !status.is_success() {
                        let message = response.text().unwrap_or_default();
                        crate::cmd::print::fail_http(1, status.as_u16(), &message);
                    }
                    let value = response
                        .json::<serde_json::Value>()
                        .unwrap_or_else(|_| serde_json::json!({}));
                    print_rebind_result(json, value);
                }
                Err(error) => {
                    crate::cmd::print::fail(1, format!("rebind failed: {error}"));
                }
            }
        }
        TabAction::Repair {
            provider,
            session,
            from_evidence,
            from_journal,
            tab,
        } => handle_tab_repair(
            client,
            json,
            provider,
            session,
            from_evidence,
            from_journal,
            tab,
        ),
        TabAction::AdoptAgent {
            provider,
            force,
            tab,
        } => handle_tab_adopt_agent(client, json, provider, force, tab),
        TabAction::Stop { tab } => {
            match tab.as_deref().map(classify_remote_tab_id) {
                Some(RemoteTabTarget::Remote(peer, remote_tab)) => {
                    let path = format!("/api/tabs/{}/stop", urlencoding::encode(&remote_tab));
                    handle_result(
                        json,
                        Ok(relay_tab_json(
                            &peer,
                            "POST",
                            &path,
                            Some(r#"{"agent":true}"#),
                        )),
                    );
                    return;
                }
                Some(RemoteTabTarget::Invalid) => {
                    exit_with_cli_error(json, &CliError::new(INVALID_REMOTE_TAB_ID));
                }
                _ => {}
            }
            let tab_id = resolve_tab(client, tab);
            let (api_url, _) = read_api_config();
            let api = match build_local_api() {
                Ok(c) => c,
                Err(e) => {
                    crate::cmd::print::fail(1, format!("failed to connect to local API: {}", e));
                }
            };
            match api
                .post(format!("{}/api/tabs/{}/stop", api_url, tab_id))
                .header("Content-Type", "application/json")
                .body(r#"{"agent":true}"#)
                .send()
            {
                Ok(resp) => {
                    let status = resp.status();
                    if !status.is_success() {
                        let text = resp.text().unwrap_or_default();
                        crate::cmd::print::fail_http(1, status.as_u16(), &text);
                    }
                    let body: serde_json::Value =
                        resp.json().unwrap_or_else(|_| serde_json::json!({}));
                    if json {
                        print_json(&body);
                    } else if body
                        .get("stopped")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false)
                    {
                        println!("Stopped tab {}", tab_id);
                    } else if let Some(status) = body
                        .get("reason")
                        .filter(|reason| reason.as_str() == Some("not_working"))
                        .and(body.get("status"))
                        .and_then(|v| v.as_str())
                    {
                        println!(
                            "Tab {} is not working (status: {}); nothing to stop",
                            tab_id, status
                        );
                    } else if let Some(line) = body
                        .get("reason")
                        .and_then(|v| v.as_str())
                        .and_then(stop_pending_line)
                    {
                        println!("Tab {}: {}", tab_id, line);
                    } else {
                        println!("Tab {} has no agent to stop", tab_id);
                    }
                }
                Err(e) => {
                    crate::cmd::print::fail(1, format!("stop request failed: {}", e));
                }
            }
        }
        TabAction::Chat { tab, since } => {
            if let Some((peer, remote_tab)) = tab.as_deref().and_then(parse_remote_tab_id) {
                let path = remote_tab_chat_path(&remote_tab, since);
                let data = relay_tab_json(&peer, "GET", &path, None);
                if json {
                    handle_result(true, Ok(data));
                } else {
                    print_tab_chat(&data);
                }
                return;
            }
            if tab
                .as_deref()
                .is_some_and(|id| matches!(classify_remote_tab_id(id), RemoteTabTarget::Invalid))
            {
                exit_with_cli_error(json, &CliError::new(INVALID_REMOTE_TAB_ID));
            }
            let tab_id = resolve_tab(client, tab);
            let (api_url, _) = read_api_config();
            let api = match build_local_api() {
                Ok(c) => c,
                Err(e) => {
                    crate::cmd::print::fail(1, format!("failed to connect to local API: {}", e));
                }
            };
            let url = format!("{}/api/tabs/{}/chat?since={}", api_url, tab_id, since);
            match api.get(url).send() {
                Ok(resp) => {
                    let status = resp.status();
                    if !status.is_success() {
                        let body = resp.text().unwrap_or_default();
                        crate::cmd::print::fail_http(1, status.as_u16(), &body);
                    }
                    // Non-JSON / empty body (e.g. tab not bound yet) -> {} so the renderer prints an honest "(no chat ...)" instead of a decode error.
                    let v = resp
                        .json::<serde_json::Value>()
                        .unwrap_or_else(|_| serde_json::json!({}));
                    if json {
                        handle_result(json, Ok(v));
                    } else {
                        print_tab_chat(&v);
                    }
                }
                Err(e) => {
                    crate::cmd::print::fail(1, format!("chat read failed: {}", e));
                }
            }
        }
        TabAction::Capture { action } => handle_tab_capture(client, json, action),
        TabAction::Todo { action } => crate::cmd::tab_todo::handle_tab(client, json, action),
    }
}

fn stop_pending_line(reason: &str) -> Option<&'static str> {
    match reason {
        "interrupt_unconfirmed" => Some("stop requested; the agent has not confirmed it yet"),
        "turn_ended" => Some("the turn already ended; nothing to stop"),
        "turn_changed" => Some("a new turn started; press stop again to end it"),
        _ => None,
    }
}

fn status_failure_line(status: &serde_json::Value) -> Option<String> {
    let failure = status.get("failure").filter(|value| value.is_object())?;
    let text = |key: &str| failure.get(key).and_then(|value| value.as_str());
    let states = [text("boot_stage"), text("runtime_state")]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(", ");
    let code = text("code")
        .map(|code| format!(" ({code})"))
        .unwrap_or_default();
    Some(format!(
        "failure: {}{code}: {}",
        if states.is_empty() { "failed" } else { &states },
        text("reason").unwrap_or("no reason recorded")
    ))
}

fn status_prompt_lines(status: &serde_json::Value) -> Vec<String> {
    let Some(prompt) = status
        .get("pending_prompt")
        .filter(|value| !value.is_null())
    else {
        return Vec::new();
    };
    let mut lines = Vec::new();
    if let Some(question) = prompt.get("question").and_then(|value| value.as_str()) {
        lines.push(format!("prompt:  {question}"));
    }
    if let Some(options) = prompt.get("options").and_then(|value| value.as_array()) {
        for (index, option) in options.iter().enumerate() {
            let Some(label) = option.get("label").and_then(|value| value.as_str()) else {
                continue;
            };
            lines.push(format!("  {}. {}", index + 1, label));
        }
    }
    lines
}

fn print_rebind_result(json: bool, value: serde_json::Value) {
    if json {
        print_json(&value);
        return;
    }
    let tab = value.get("tab_id").and_then(|v| v.as_str()).unwrap_or("-");
    let found = value
        .get("found_session_id")
        .and_then(|v| v.as_str())
        .unwrap_or("-");
    let requested = value
        .get("requested_session_id")
        .and_then(|v| v.as_str())
        .unwrap_or("-");
    let changed = value
        .get("changed")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    println!(
        "Tab {tab}: found session {found}; requested session {requested}; {}",
        if changed { "rebound" } else { "already bound" }
    );
}

fn tab_rpc(
    client: &mut dyn RpcClient,
    method: &str,
    params: serde_json::Value,
) -> Result<serde_json::Value, CliError> {
    client
        .call_detailed(method, Some(params))
        .map_err(CliError::from)
}

fn focus_tab(client: &mut dyn RpcClient, id: &str) -> Result<serde_json::Value, CliError> {
    tab_rpc(client, "tab.focus", serde_json::json!({ "tab_id": id }))
}

/// The relay exits on refusal or failure, so a returned body is an accepted close.
fn acknowledged_remote_close(mut body: serde_json::Value, tab_id: &str) -> serde_json::Value {
    if !body.is_object() {
        body = serde_json::json!({ "tab_id": tab_id });
    }
    if body.get("ok").is_none() {
        body["ok"] = serde_json::json!(true);
    }
    body
}

fn close_tab_params(id: &str, force: bool) -> serde_json::Value {
    let mut params = serde_json::json!({ "tab_id": id });
    if force {
        params["force"] = serde_json::json!(true);
    }
    params
}

fn close_tab(
    client: &mut dyn RpcClient,
    params: serde_json::Value,
) -> Result<serde_json::Value, CliError> {
    tab_rpc(client, "tab.close", params)
}

fn rename_tab(
    client: &mut dyn RpcClient,
    tab_id: &str,
    title: &str,
) -> Result<serde_json::Value, CliError> {
    tab_rpc(
        client,
        "tab.rename",
        serde_json::json!({ "tab_id": tab_id, "title": title }),
    )
}

fn describe_tab(
    client: &mut dyn RpcClient,
    tab_id: &str,
    description: &str,
) -> Result<serde_json::Value, CliError> {
    tab_rpc(
        client,
        "tab.describe",
        serde_json::json!({ "tab_id": tab_id, "description": description }),
    )
}

fn tab_list_params(workspace_id: Option<String>, agents_only: bool) -> serde_json::Value {
    serde_json::json!({
        "workspace_id": workspace_id,
        "focused_workspace": false,
        "agents_only": agents_only,
    })
}

fn tab_search_params() -> serde_json::Value {
    tab_list_params(None, false)
}

fn fetch_search_tabs(client: &mut dyn RpcClient) -> Result<serde_json::Value, String> {
    client.call("tab.list", Some(tab_search_params()))
}

fn validate_user_tab_selectors(action: &TabAction) -> Result<(), String> {
    fn invalid(value: &str) -> bool {
        matches!(classify_remote_tab_id(value), RemoteTabTarget::Invalid)
    }
    let invalid_selector = match action {
        TabAction::Inspect { tabs, tab, .. } => tabs
            .iter()
            .chain(tab)
            .find(|value| invalid(value))
            .map(String::as_str),
        TabAction::Todo { action } => match action {
            crate::args::tab_todo::TabTodoAction::Init { tab, .. }
            | crate::args::tab_todo::TabTodoAction::Append { tab, .. }
            | crate::args::tab_todo::TabTodoAction::Amend { tab, .. }
            | crate::args::tab_todo::TabTodoAction::Reopen { tab, .. } => {
                invalid(tab).then_some(tab.as_str())
            }
            crate::args::tab_todo::TabTodoAction::List { tab }
            | crate::args::tab_todo::TabTodoAction::Complete { tab, .. }
            | crate::args::tab_todo::TabTodoAction::Reset { tab, .. }
            | crate::args::tab_todo::TabTodoAction::Clear { tab, .. } => {
                tab.as_deref().filter(|value| invalid(value))
            }
        },
        TabAction::Focus { id, tab } | TabAction::Close { id, tab, .. } => id
            .as_deref()
            .into_iter()
            .chain(tab.as_deref())
            .find(|value| invalid(value)),
        TabAction::Timeout { tab, .. }
        | TabAction::Restart { tab, .. }
        | TabAction::ReleaseOwnership { tab }
        | TabAction::Rename { tab, .. }
        | TabAction::Describe { tab, .. }
        | TabAction::GetText { tab, .. }
        | TabAction::Exec { tab, .. }
        | TabAction::Status { tab }
        | TabAction::Respond { tab, .. }
        | TabAction::AutoConfirm { tab, .. }
        | TabAction::Rebind { tab, .. }
        | TabAction::Repair { tab, .. }
        | TabAction::AdoptAgent { tab, .. }
        | TabAction::Stop { tab }
        | TabAction::Chat { tab, .. } => tab.as_deref().filter(|value| invalid(value)),
        TabAction::Capture { action } => match action {
            crate::args::misc::TabCaptureAction::Start { tab, .. }
            | crate::args::misc::TabCaptureAction::Stop { tab } => {
                tab.as_deref().filter(|value| invalid(value))
            }
        },
        _ => None,
    };
    invalid_selector
        .map(|selector| Err(format!("{INVALID_REMOTE_TAB_ID}: {selector}")))
        .unwrap_or(Ok(()))
}

pub(crate) fn respond_body(answer: &str, request: Option<&str>) -> serde_json::Value {
    let mut body = serde_json::json!({ "value": answer.trim() });
    if let Some(request) = request {
        body["request"] = request.into();
    }
    body
}

fn respond_refusal(body: &str) -> Option<&'static str> {
    let body: serde_json::Value = serde_json::from_str(body).ok()?;
    Some(match body["reason"].as_str()? {
        "stale_prompt" => {
            "This request is already closed, so nothing was sent. Run `domios tab status` to see what the tab asks now."
        }
        "prompt_not_on_screen" => {
            "The prompt left the screen, so nothing was sent. Run `domios tab status` first."
        }
        "no_pty" => "The agent in this tab is not running, so nothing was sent.",
        "invalid_option" => {
            "This request does not accept that answer. Run `domios tab status` to see its options; a secret can be typed only by the person in the tab."
        }
        _ => return None,
    })
}

pub(crate) fn todo_list_rpc_method(target: &str, actor: Option<&str>) -> &'static str {
    if actor.is_some_and(|caller| caller != target) {
        "tab.todo.parent_list"
    } else {
        "tab.todo.list"
    }
}

fn ordinary_tab_list_path(params: &serde_json::Value) -> String {
    let mut query = vec![];
    if let Some(workspace) = params
        .get("workspace_id")
        .and_then(serde_json::Value::as_str)
    {
        query.push(format!("workspace_id={workspace}"));
    }
    if params
        .get("agents_only")
        .and_then(serde_json::Value::as_bool)
        == Some(true)
    {
        query.push("agents=true".into());
    }
    if query.is_empty() {
        "/api/tabs".into()
    } else {
        format!("/api/tabs?{}", query.join("&"))
    }
}

fn fetch_ordinary_tabs(params: &serde_json::Value) -> Result<serde_json::Value, String> {
    let (base, _) = read_api_config();
    let http = build_local_api().map_err(|error| error.to_string())?;
    let response = http
        .get(format!("{base}{}", ordinary_tab_list_path(params)))
        .send()
        .map_err(|error| error.to_string())?;
    let status = response.status();
    let text = response.text().unwrap_or_default();
    if !status.is_success() {
        return Err(format!("HTTP {}: {text}", status.as_u16()));
    }
    serde_json::from_str(&text).map_err(|error| error.to_string())
}

pub(super) fn relay_tab_json(
    peer: &str,
    method: &str,
    path: &str,
    body: Option<&str>,
) -> serde_json::Value {
    crate::mesh_cli::mesh_relay_fetch_json(peer, method, path, body)
}

#[cfg(test)]
mod tests;
