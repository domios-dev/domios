mod body_source;
pub(crate) mod cli_status;
mod context;
pub(crate) mod package;
mod receiver_target;
pub(crate) mod remote;
mod update;
mod validate;

use crate::args::plugin::{PluginAction, PluginChannelAction};
use codeterm_plugins::{PluginAction as Action, PluginChannelAction as ChannelAction};
use std::io::IsTerminal;

pub fn handle_plugin(json: bool, action: PluginAction) {
    match action {
        PluginAction::Export { id, out } => {
            package::run_export(json, &id, out.as_deref());
            return;
        }
        PluginAction::Import { file, accept } => {
            package::run_import(json, &file, accept);
            return;
        }
        _ => {}
    }
    let (ctx, daemon) =
        context::resolve(&action).unwrap_or_else(|error| crate::cmd::print::fail(1, error));
    let report_cli = matches!(
        &action,
        PluginAction::Install { .. }
            | PluginAction::Update { .. }
            | PluginAction::UpdateSystem { .. }
    );
    let requested_id = match &action {
        PluginAction::Update { id } => id.clone(),
        _ => None,
    };
    let root = ctx.data_root.clone();
    let result = match action {
        PluginAction::Validate { dir } => {
            validate::run(json, std::path::Path::new(&dir));
            return;
        }
        PluginAction::Export { id, out } => {
            package::run_export(json, &id, out.as_deref());
            return;
        }
        PluginAction::Import { file, accept } => {
            package::run_import(json, &file, accept);
            return;
        }
        PluginAction::Pass(parts) => {
            let r = pass_command(parts.clone());
            if let Err(e) = &r {
                codeterm_plugins::audit_failure(ctx, &Action::Pass(parts), e);
            }
            r
        }
        PluginAction::ReceiverTarget { id, set, clear } => {
            receiver_target::run_over_socket(&id, set.as_deref(), clear)
        }
        other => match update::routed_action(&other, daemon) {
            Some(result) => result,
            None => match convert_action(other) {
                Ok(action) => codeterm_plugins::run(ctx, action),
                Err(error) => Err(error),
            },
        },
    };

    match result {
        Ok(mut value) => {
            if report_cli {
                cli_status::attach(&mut value, &root, requested_id.as_deref());
                if let Err(error) = cli_status::register_installed(&mut value) {
                    crate::cmd::print::fail(1, error);
                }
            }
            if json {
                println!("{}", crate::cmd::output::encode(&value).unwrap());
            } else {
                print_human(&value);
                if crate::cmd::output::verbose() || !crate::cmd::output::is_collection() {
                    cli_status::print(&value);
                }
            }
        }
        Err(e) => {
            crate::cmd::print::fail(1, e.to_string());
        }
    }
}

fn convert_action(action: PluginAction) -> Result<Action, String> {
    match action {
        PluginAction::List => Ok(Action::List),
        PluginAction::Install {
            id,
            from_dir,
            id_override,
            channel,
        } => Ok(Action::Install {
            id,
            from_dir,
            id_override,
            channel,
        }),
        PluginAction::Update { id } => Ok(Action::Update { id }),
        PluginAction::UpdateSystem { id } => Ok(Action::UpdateSystem { id }),
        PluginAction::Remove {
            id,
            force,
            remove_data,
        } => Ok(Action::Remove {
            id,
            force,
            remove_data,
        }),
        PluginAction::Channel { command } => Ok(Action::Channel(convert_channel(command))),
        PluginAction::Get { id } => Ok(Action::Get { id }),
        PluginAction::Config {
            id,
            set,
            values_json,
            secret,
            grant,
            revoke,
        } => {
            if grant
                .iter()
                .chain(&revoke)
                .any(|key| key == "local_recording")
            {
                return Err("Change microphone recording permission in the local Domios UI".into());
            }
            let secret = secret
                .map(|field| read_secret_stdin().map(|value| (field, value)))
                .transpose()?;
            Ok(Action::Config {
                id,
                set,
                values_json,
                secret,
                grant,
                revoke,
            })
        }
        PluginAction::Settings {
            id,
            allow_host,
            disallow_host,
        } => Ok(Action::Settings {
            id,
            allow_host,
            disallow_host,
        }),
        PluginAction::Pass(parts) => Ok(Action::Pass(parts)),
        // Handled in handle_plugin — no codeterm-plugins counterpart.
        PluginAction::Validate { .. }
        | PluginAction::Export { .. }
        | PluginAction::Import { .. }
        | PluginAction::ReceiverTarget { .. } => {
            unreachable!(
                "validate, export, import, and receiver-target never reach the plugins crate"
            )
        }
    }
}

fn read_secret_stdin() -> Result<codeterm_plugins::PluginSecretValue, String> {
    let stdin = std::io::stdin();
    let mut input = stdin.lock();
    codeterm_plugins::PluginSecretValue::read_from(&mut input, stdin.is_terminal())
}

fn convert_channel(action: PluginChannelAction) -> ChannelAction {
    match action {
        PluginChannelAction::Add { url, name } => ChannelAction::Add { url, name },
        PluginChannelAction::EnsureDefault => ChannelAction::EnsureDefault,
        PluginChannelAction::List => ChannelAction::List,
        PluginChannelAction::Refresh { name } => ChannelAction::Refresh { name },
        PluginChannelAction::Diff { name } => ChannelAction::Diff { name },
        PluginChannelAction::Remove { name, force } => ChannelAction::Remove { name, force },
    }
}

/// One line per system plugin whose bundled copy stands in for an installed one.
fn print_fallbacks(value: &serde_json::Value) {
    for plugin in value["plugins"].as_array().into_iter().flatten() {
        let fallback = &plugin["fallback"];
        if fallback.is_object() {
            println!(
                "{}: running bundled {}; installed {} cannot load: {}",
                plugin["id"].as_str().unwrap_or("?"),
                fallback["running_version"].as_str().unwrap_or("?"),
                fallback["installed_version"].as_str().unwrap_or("?"),
                fallback["reason"].as_str().unwrap_or("unknown reason")
            );
        }
    }
}

fn print_human(value: &serde_json::Value) {
    if crate::cmd::output::is_collection()
        && !crate::cmd::output::verbose()
        && crate::cmd::output::has_collection(value)
    {
        print!("{}", crate::cmd::output::compact_list(value, None));
        print_fallbacks(value);
        return;
    }
    if let Some(arr) = value.get("plugins").and_then(|v| v.as_array()) {
        if arr.is_empty() {
            println!("No plugins installed.");
            return;
        }
        for p in arr {
            let id = p.get("id").and_then(|v| v.as_str()).unwrap_or("?");
            let version = p
                .get("version")
                .and_then(|v| v.as_str())
                .unwrap_or("unknown");
            let path = p.get("path").and_then(|v| v.as_str()).unwrap_or("");
            let reason = p["update"]["reason"].as_str().unwrap_or("unknown");
            let remote = p["update"]["remote_version"].as_str().unwrap_or("-");
            println!("{id}\t{version}\t{path}\tupdate={reason}\tchannel_version={remote}");
        }
        print_fallbacks(value);
        return;
    }
    if let Some(arr) = value.get("channels").and_then(|v| v.as_array()) {
        if arr.is_empty() {
            println!("No plugin channels registered.");
            return;
        }
        for c in arr {
            let name = c.get("name").and_then(|v| v.as_str()).unwrap_or("?");
            let url = c.get("url").and_then(|v| v.as_str()).unwrap_or("");
            println!("{name}\t{url}");
        }
        return;
    }
    if let Some(rows) = value.get("diff").and_then(|v| v.as_array()) {
        if rows.is_empty() {
            println!("No plugin channel differences.");
            return;
        }
        for row in rows {
            let field = |key: &str| row.get(key).and_then(|v| v.as_str()).unwrap_or("-");
            println!(
                "{}\t{}\t{}\t{} -> {}",
                field("channel"),
                field("id"),
                field("drift"),
                field("local_version"),
                field("remote_version")
            );
        }
        return;
    }
    if let Some(line) = receiver_target::render(value) {
        println!("{line}");
        return;
    }
    if let Some(msg) = value.get("message").and_then(|v| v.as_str()) {
        println!("{msg}");
        return;
    }
    // Passthrough (`domios plugin <id> <verb>`) → the plugin's `{ result }`.
    if let Some(result) = value.get("result").and_then(|v| v.as_str()) {
        println!("{result}");
        return;
    }
    println!("{}", serde_json::to_string_pretty(value).unwrap());
}

/// `domios plugin <id> <verb> [args…]` → route `plugin:<id>.<verb>` over the
/// socket to the owning plugin's `onAgentCommand` (the inverse seam). The caller's
/// worker/tab id is sent as `sessionId` so the host can scope the verb to the
/// commands the plugin declared at spawn. A plugin-reported `{ error }` surfaces
/// as a non-zero exit.
fn pass_command(parts: Vec<String>) -> Result<serde_json::Value, String> {
    let (method, mut params) = pass_request(parts)?;
    let (mut client, _) = crate::client::SocketClient::connect_local()?;
    params["sessionId"] = crate::nonempty_env("CODETERM_WORKER_ID")
        .or_else(|| crate::nonempty_env("CODETERM_TAB_ID"))
        .unwrap_or_default()
        .into();
    send_pass(&mut client, &method, params)
}

fn pass_request(parts: Vec<String>) -> Result<(String, serde_json::Value), String> {
    let mut it = parts.into_iter();
    let id = it
        .next()
        .ok_or("usage: domios plugin <id> <verb> [args…]")?;
    let verb = it
        .next()
        .ok_or("usage: domios plugin <id> <verb> [args…]")?;
    let (args, body) = body_source::resolve(it.collect())?;

    let mut params = serde_json::json!({ "args": args });
    if let Some(body) = body {
        params["body"] = body.into();
    }
    Ok((format!("plugin:{id}.{verb}"), params))
}

fn send_pass(
    client: &mut impl crate::client::RpcClient,
    method: &str,
    params: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let resp = client.call(method, Some(params))?;
    if let Some(e) = resp.get("error").and_then(|v| v.as_str()) {
        return Err(e.to_string());
    }
    Ok(resp)
}
