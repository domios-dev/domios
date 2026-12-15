//! Mesh CLI dispatch: relay local commands to paired peers via /api/mesh/relay.
//! Submodules: auth, update, relay, api_map, parse.

use clap::Subcommand;

use super::{Commands, TabAction, UpdateAction};

pub(crate) mod api_map;
pub(crate) mod cloud;
mod parse;
mod relay;
pub(crate) mod rpc;
mod tab_list;
mod tty_line_guard;
mod update;
mod workspace_topology;

#[cfg(test)]
mod tests;

pub use cloud::MeshCloudAction;
pub use parse::parse_ip_port;
pub use relay::mesh_relay_cmd;
pub(crate) use relay::{
    mesh_relay_fetch_json, mesh_relay_invoke_result, with_answering_peer, AnsweringPeer,
};

fn remote_close_tab_id(command: &Commands) -> Option<&str> {
    match command {
        Commands::Tab {
            action:
                super::TabAction::Close {
                    id: Some(id),
                    tab: None,
                    ..
                },
        } => Some(id),
        _ => None,
    }
}

#[derive(Subcommand)]
pub enum MeshAction {
    /// Show mesh status (identity, peers)
    Status,
    /// List account installations and their connection state
    Peers,
    /// List tabs on a remote mesh peer
    Tabs {
        /// Target peer name or instance ID
        target: String,
    },
    /// Re-detect local addresses (Tailscale + LAN) and announce them to all
    /// paired peers. Use after a network swap so peers update their cache
    /// without restarting Domios.
    Refresh,
    /// Push our current address list to paired peers without re-detecting
    /// locally. Use --to to limit to one peer.
    Announce {
        /// Optional target peer (instance_id or name). Omit for all peers.
        #[arg(long)]
        to: Option<String>,
    },
    /// Per-peer address management.
    Peer {
        #[command(subcommand)]
        action: MeshPeerAction,
    },
    /// Manage the kind icon of an installation.
    Identity {
        #[command(subcommand)]
        action: MeshIdentityAction,
    },
    /// Go offline: stop pinging peers, stop announcing, stop refreshing
    /// local addresses (which keeps Tailscale alive). The daemon stays up;
    /// peers will time out our presence on their side. Local-only command.
    Offline,
    /// Come back online — resume mesh activity. Local-only.
    Online,
    /// Remove another machine from the account mesh, or batch-remove stale machines.
    /// Single removal signs out an online machine first. Never removes the current machine. Local-only.
    Remove {
        /// Target machine (installation ID, display name, or disambiguated label)
        #[arg(required_unless_present = "stale", conflicts_with = "stale")]
        machine: Option<String>,
        /// Batch-remove expired, signed-out, and long-unreachable machines
        #[arg(long)]
        stale: bool,
        /// Only include stale machines inactive for at least this many days (with --stale)
        #[arg(
            long = "older-than",
            value_name = "DAYS",
            requires = "stale",
            conflicts_with = "machine"
        )]
        older_than: Option<u64>,
        /// Preview which stale machines would be removed without removing them (with --stale)
        #[arg(long = "dry-run", requires = "stale", conflicts_with = "machine")]
        dry_run: bool,
    },
    /// Manage existing cloud machines on this controller. Local-only.
    Cloud {
        #[command(subcommand)]
        action: MeshCloudAction,
    },
}

#[derive(Subcommand)]
pub enum MeshIdentityAction {
    /// Set the machine's kind icon. Requires owner authority.
    Set {
        #[arg(long, value_parser = ["laptop", "desktop", "server", "mac", "phone", "vm", "small", "other"])]
        kind: String,
        /// Set the identity on this paired machine by name or ID.
        #[arg(long)]
        peer: Option<String>,
    },
}

#[derive(Subcommand)]
pub enum MeshPeerAction {
    /// Manually override our cached address for a paired peer. Useful when
    /// auto-detection is wrong or you want to point at a specific interface.
    /// Format: ip[:port]. Examples:
    ///   domios mesh peer set-addr PEER-NAME 100.100.100.100
    ///   domios mesh peer set-addr PEER-NAME 192.168.1.42:7685
    #[clap(name = "set-addr")]
    SetAddr {
        /// Target peer (instance_id or name)
        peer: String,
        /// New address as ip[:port]
        addr: String,
    },
}

pub(crate) fn is_socket_relayed(command: &Commands) -> bool {
    crate::transport::is_socket_relayed(command)
}

pub(crate) fn run_plan_task_dispatch_origin(cli: super::Cli, peer: &str) {
    let Commands::Plan {
        action:
            crate::PlanAction::Task {
                action: task @ crate::args::plan::PlanTaskAction::Dispatch { .. },
            },
    } = cli.command
    else {
        return;
    };
    let (mut client, _) = match crate::client::SocketClient::connect_local() {
        Ok(connection) => connection,
        Err(error) => {
            crate::cmd::print::fail(1, error.to_string());
        }
    };
    crate::cmd::plan::handle_mesh_dispatch(&mut client, cli.json, task, peer);
}

/// Execute a CLI command on a remote mesh peer via relay.
/// Reconstructs the command as an API call and sends through relay proxy.
pub fn run_via_mesh(cli: super::Cli, target: &str) {
    if is_socket_relayed(&cli.command) {
        let (base, token) = super::read_api_config();
        let mut client = match rpc::MeshRpcClient::connect(&base, &token, target) {
            Ok(client) => client,
            Err(error) => {
                crate::cmd::print::fail(1, error.to_string());
            }
        };
        match cli.command {
            Commands::Capabilities => {
                use crate::client::RpcClient;
                match client.call("system.capabilities", None) {
                    Ok(value) if cli.json => crate::cmd::print::print_json(&value),
                    Ok(value) => print!("{}", crate::cmd::capabilities::render(&value)),
                    Err(error) => crate::cmd::print::fail(1, error),
                }
            }
            Commands::Plan { action } => {
                crate::cmd::plan::handle_plan(&mut client, cli.json, action)
            }
            Commands::Team { action } => crate::cmd::team::handle(&mut client, cli.json, action),
            Commands::Spec { action } => {
                crate::cmd::spec::handle_spec(&mut client, cli.json, action)
            }
            Commands::Effort { action } => {
                crate::cmd::effort::handle_effort(&mut client, cli.json, action)
            }
            Commands::Task { action } => {
                crate::cmd::task::handle_task(&mut client, cli.json, action)
            }
            Commands::Radar { action } => {
                crate::cmd::radar::handle_radar(&mut client, cli.json, action)
            }
            Commands::Plugin {
                action: crate::PluginAction::Pass(parts),
            } => crate::cmd::plugin::remote::handle_pass(&mut client, cli.json, parts),
            _ => unreachable!(),
        }
        return;
    }

    // Mesh management commands are local-only — cannot be relayed.
    if let super::Commands::Mesh {
        action:
            MeshAction::Peer { .. }
            | MeshAction::Offline
            | MeshAction::Online
            | MeshAction::Remove { .. }
            | MeshAction::Cloud { .. },
    } = &cli.command
    {
        crate::cmd::print::fail_refused(
            1,
            "mesh management commands are local-only and cannot be relayed via --mesh",
            Some("run this command on the target machine without --mesh"),
        );
    }

    let (base, _) = super::read_api_config();

    // `update install` is a two-step flow: force-check then install, with or without `--auto`.
    if let Commands::Update {
        action,
        manifest_url,
        after_update,
    } = &cli.command
    {
        let resolved = update::resolve_update_action(
            action.as_ref(),
            manifest_url.clone(),
            after_update.clone(),
        );
        if let UpdateAction::Install {
            auto: _,
            manifest_url,
            from_file: None,
            continue_prompt: None,
            continue_tab: None,
            no_continue: false,
            after_update,
        } = &resolved
        {
            update::run_update_apply_via_mesh(
                target,
                manifest_url.as_deref(),
                after_update.as_deref(),
                cli.json,
            );
            return;
        }
    }

    // tab search needs local fuzzy ranking; relay-only output has no relevance ordering.
    // Fetch raw list then rank locally for predictable results.
    if let Commands::Tab {
        action: super::TabAction::Search { pattern },
    } = &cli.command
    {
        let tabs = relay::mesh_relay_fetch_json(target, "GET", "/api/tabs", None);
        let arr = tabs.as_array().cloned().unwrap_or_default();
        crate::cmd::tab::print_tab_find_results(cli.json, pattern, &arr);
        return;
    }

    // Human list views reuse local formatters over remote state.
    if cli.verbose && workspace_topology::should_render(&cli.command, cli.json) {
        workspace_topology::print_remote_workspace_topology(target);
        return;
    }
    // Tab list is formatted locally in both modes, so `--json` emits the same
    // envelope as the local path instead of the peer's bare REST array.
    if let Some(rendering) = tab_list::rendering_for(&cli) {
        let (_, path, _) = api_map::cli_command_to_api(&cli.command);
        let answer = relay::mesh_relay_invoke_with_peer(target, "GET", &path, None, cli.json);
        if !cli.json {
            relay::announce_answering_peer(target, answer.peer.as_ref());
        }
        let tabs = answer.data;
        let requested_workspace = match &cli.command {
            Commands::Tab {
                action: TabAction::List { workspace, .. },
            } => workspace.as_deref(),
            _ => None,
        };
        tab_list::print(rendering, &tabs, requested_workspace, answer.peer.as_ref());
        return;
    }

    if let Commands::Paste {
        action: super::PasteAction::Get { .. },
    } = &cli.command
    {
        let (method, path, _) = api_map::cli_command_to_api(&cli.command);
        let answer = relay::mesh_relay_invoke_with_peer(target, &method, &path, None, cli.json);
        let data = if cli.json {
            relay::with_answering_peer(answer.data, answer.peer.as_ref())
        } else {
            relay::announce_answering_peer(target, answer.peer.as_ref());
            answer.data
        };
        print!("{}", crate::cmd::paste::render_paste(&data, cli.json));
        return;
    }

    if let Commands::Agent {
        action: action @ (super::AgentAction::Providers | super::AgentAction::Models { .. }),
    } = &cli.command
    {
        let answer = relay::mesh_relay_invoke_with_peer(
            target,
            "GET",
            "/api/agents/providers",
            None,
            cli.json,
        );
        if !cli.json {
            relay::announce_answering_peer(target, answer.peer.as_ref());
        }
        let output = match action {
            super::AgentAction::Models { provider, .. } => {
                crate::cmd::agent::render_agent_models(&answer.data, provider, cli.json)
            }
            _ => crate::cmd::agent::render_agent_providers(&answer.data, cli.json),
        }
        .unwrap_or_else(|error| crate::cmd::print::exit_with_cli_error(cli.json, &error));
        print!("{output}");
        return;
    }

    if let Commands::Canvas {
        action: action @ crate::CanvasAction::View { .. },
    } = &cli.command
    {
        if let Err(error) = crate::cmd::canvas::validate_view_action(action) {
            crate::cmd::print::exit_with_cli_error(cli.json, &error);
        }
        let (method, path, _) = api_map::cli_command_to_api(&cli.command);
        let answer = relay::mesh_relay_invoke_with_peer(target, &method, &path, None, cli.json);
        if !cli.json {
            relay::announce_answering_peer(target, answer.peer.as_ref());
        }
        match crate::cmd::canvas::render_view_envelope(action, &answer.data, None) {
            Ok(rendered) if cli.json => {
                let data = relay::with_answering_peer(rendered.json, answer.peer.as_ref());
                crate::cmd::print::print_json(&data);
            }
            Ok(rendered) => {
                for line in rendered.lines {
                    println!("{line}");
                }
            }
            Err(error) => crate::cmd::print::exit_with_cli_error(cli.json, &error),
        }
        return;
    }

    let (method, path, body) = api_map::cli_command_to_api(&cli.command);
    if method == api_map::UNSUPPORTED_OVER_MESH {
        let hint = (path != crate::transport::MESH_PAD_ATTACHMENT_REFUSAL)
            .then_some("run this command on the target machine without --mesh");
        crate::cmd::print::fail_refused(2, path, hint);
    }
    if !cli.json
        && matches!(
            cli.command,
            Commands::Mem {
                action: super::MemAction::Search { .. }
            }
        )
    {
        let answer = relay::mesh_relay_invoke_with_peer(target, &method, &path, None, false);
        relay::announce_answering_peer(target, answer.peer.as_ref());
        print!("{}", crate::cmd::mem::render_search_hits(&answer.data));
        return;
    }
    // sidebar ghosts it under its report target immediately (before any report).
    if matches!(
        cli.command,
        Commands::Agent {
            action: super::AgentAction::Spawn { .. }
        }
    ) {
        relay::mesh_spawn_and_register(target, body.as_deref(), cli.json);
        return;
    }
    if let Some(id) = remote_close_tab_id(&cli.command) {
        relay::mesh_close_tab_and_forget_remote_worker(&base, target, id, cli.json);
        return;
    }
    if !cli.json && matches!(cli.command, Commands::MachineLoad) {
        let answer = relay::mesh_relay_invoke_with_peer(target, &method, &path, None, false);
        relay::announce_answering_peer(target, answer.peer.as_ref());
        print!("{}", crate::cmd::machine_load::render(&answer.data));
        return;
    }
    if matches!(
        cli.command,
        Commands::Tab {
            action: super::TabAction::Exec { .. }
        }
    ) {
        let answer =
            relay::mesh_relay_invoke_with_peer(target, &method, &path, body.as_deref(), cli.json);
        let data = if cli.json {
            relay::with_answering_peer(answer.data, answer.peer.as_ref())
        } else {
            relay::announce_answering_peer(target, answer.peer.as_ref());
            answer.data
        };
        if data.get("output").is_some() {
            crate::cmd::tab::exec::finish_exec(cli.json, data);
        }
        crate::cmd::tab::exec::fail_exec(cli.json, "the peer returned no exec result".into());
    }
    if matches!(cli.command, Commands::SendText { to_shell: true, .. }) {
        tty_line_guard::enforce(target, body.as_deref(), cli.json);
    }
    let body = if matches!(cli.command, Commands::SendText { .. }) {
        let local = match super::build_local_api() {
            Ok(client) => client,
            Err(e) => {
                crate::cmd::print::fail(1, format!("failed to connect to local API: {}", e));
            }
        };
        body.map(|b| enrich_send_body_with_local_source(&local, &base, b))
    } else {
        body
    };
    relay::mesh_relay_generic(target, &method, &path, body.as_deref(), cli.json);
}

/// Look up the local source tab's display label + agent model and inject them
/// into a `send` body as `source_label` / `source_model`. The peer applies the
/// canonical CtxPrefix with these (its own mux can't resolve a foreign tab id).
fn enrich_send_body_with_local_source(
    local: &crate::local_api::LocalApiClient,
    base: &str,
    body: String,
) -> String {
    let Ok(mut v) = serde_json::from_str::<serde_json::Value>(&body) else {
        return body;
    };
    let Some(src) = v
        .get("source_tab")
        .and_then(|x| x.as_str())
        .map(str::to_string)
    else {
        return body;
    };
    if src.is_empty() || src == "unknown" {
        return body;
    }
    let tabs = local
        .get(format!("{}/api/tabs", base))
        .send()
        .ok()
        .and_then(|r| r.json::<serde_json::Value>().ok());
    let Some(arr) = tabs.as_ref().and_then(|p| p.as_array()) else {
        return body;
    };
    let Some(tab) = arr.iter().find(|p| {
        p.get("id")
            .and_then(|x| x.as_str())
            .is_some_and(|id| id == src || id.starts_with(&src))
    }) else {
        return body;
    };
    let label = crate::tab_name::tab_name(tab);
    if !label.is_empty() {
        v["source_label"] = serde_json::json!(label);
    }
    if let Some(model) = tab
        .get("agent_session_model")
        .and_then(|x| x.as_str())
        .filter(|m| !m.is_empty())
    {
        v["source_model"] = serde_json::json!(model);
    }
    v["source_is_agent"] = serde_json::json!(
        tab.get("agent_type")
            .and_then(|value| value.as_str())
            .is_some()
            || tab
                .get("agent_booting")
                .and_then(|value| value.as_bool())
                .unwrap_or(false)
    );
    v.to_string()
}
