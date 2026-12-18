mod client;
mod cmd;
mod local_admission;
mod local_api;
mod mesh_cli;
mod protocol;
mod stdout;
mod tab_name;
mod transport;

use cmd::identify::{resolve_api_config, resolved_data_root, resolved_instance};
use cmd::print::{handle_result, print_object};

use clap::{CommandFactory, Parser};
use client::SocketClient;

pub use mesh_cli::{MeshAction, MeshPeerAction};

/// Resolve tab ID: explicit arg > $CODETERM_TAB_ID env var > refuse.
///
/// When running inside Domios, $CODETERM_TAB_ID is set automatically by the PTY.
/// There is no focused-tab fallback: a caller that can prove neither is refused,
/// so a command can never act on a tab the caller does not own.
pub fn resolve_tab(client: &mut SocketClient, id: Option<String>) -> String {
    cmd::local_io::resolve_tab(client, id)
}

/// Determine the Domios data directory.
/// Dev instances use `~/.domios-dev[-<slug>]/`, prod uses `~/.domios/`.
/// A named dev socket also selects its matching data directory when
/// CODETERM_INSTANCE is absent, keeping local commands on the socket's instance.
pub fn data_dir_name() -> String {
    let is_dev = std::env::var("CODETERM_SOCKET_PATH")
        .map(|sp| sp.contains("domios-dev"))
        .unwrap_or(false)
        || std::env::var("CODETERM_API_PORT")
            .map(|port| !port.trim().is_empty() && port.trim() != "7685")
            .unwrap_or(false)
        || resolved_instance().value.is_some();
    if is_dev {
        return format!(".domios-dev{}", instance_suffix());
    }
    ".domios".to_string()
}

/// Suffix for the resolved named dev instance.
/// Sanitized to `[a-z0-9-]+`; empty when unset.
fn instance_suffix() -> String {
    match resolved_instance().value {
        Some(instance) => {
            let slug: String = instance
                .to_lowercase()
                .chars()
                .map(|c| {
                    if c.is_ascii_alphanumeric() || c == '-' {
                        c
                    } else {
                        '-'
                    }
                })
                .collect();
            format!("-{}", slug)
        }
        _ => String::new(),
    }
}

/// Resolve the Domios data root used by local filesystem commands.
///
/// `CODETERM_DATA_DIR` is an explicit test/dev harness override. It must be
/// absolute so a typo cannot silently route plugin operations into a relative
/// workspace path.
pub fn data_root() -> std::path::PathBuf {
    resolved_data_root().value
}

/// Read API config (host, port, token).
/// Priority: $CODETERM_API_PORT env var (set by the Domios PTY) > config.toml.
/// This ensures CLI works in both dev (7686) and prod (7685) when called from inside Domios.
pub fn read_api_config() -> (String, Option<String>) {
    let resolved = resolve_api_config();
    (
        format!("http://{}:{}", resolved.host, resolved.port),
        resolved.token,
    )
}

pub fn build_local_api() -> Result<local_api::LocalApiClient, local_api::LocalApiError> {
    local_api::LocalApiClient::connect()
}

mod args;
pub use args::agent::AgentAction;
pub use args::cli::{Cli, Commands};
pub use args::cron::CronAction;
pub use args::delayed::DelayedAction;
pub use args::effort::EffortAction;
pub use args::essence_map::EssenceMapAction;
pub use args::mem::{
    MemAction, MemCalibrationAction, MemDreamAction, MemEmbedderAction, MemEmbedderKeyAction,
    MemGraphAction, MemSecretAction, MemSkillAction, MemWorkerAction,
};
pub use args::misc::{
    AppearanceAction, BridgeAction, ConfigAction, KeepAwakeAction, NotifyAction, PasteAction,
    TabAction, ThemeAction, WallpaperAction, WebAction, WorkspaceAction,
};
pub use args::pad::PadAction;
pub use args::plan::PlanAction;
pub use args::plugin::{PluginAction, PluginChannelAction};
pub use args::radar::RadarAction;
pub use args::service::ServiceAction;
pub use args::sessions::SessionsAction;
pub use args::spec::SpecAction;
pub use args::supporter::{SupporterAction, SupporterMode, SupporterTokenAction};
pub use args::surface::SurfaceAction;
pub use args::system::SystemAction;
pub use args::task::{CanvasAction, TaskAction};
pub use args::team::TeamAction;
pub use args::update::UpdateAction;
pub use args::usage::UsageAction;

#[path = "../../src-tauri/crates/domios-server/src/bundle.rs"]
mod plugin_bundle;

fn main() {
    let scope = std::env::var_os("CODETERM_CLI_SCOPE");
    let launch_credential = crate::nonempty_env("CODETERM_API_TOKEN").is_some()
        || (scope.is_some()
            && codeterm_util::tab_launch::lookup(|key| std::env::var(key).ok())
                .is_ok_and(|token| token.is_some()));
    if let Err(reason) = restricted_cli_scope(scope.as_deref(), launch_credential) {
        eprintln!("{reason}");
        std::process::exit(7);
    }
    codeterm_build_info::install_version(env!("CARGO_PKG_VERSION"));
    stdout::run(|| {
        main_impl();
        cmd::inbound::after_command();
    });
}

fn restricted_cli_scope(
    scope: Option<&std::ffi::OsStr>,
    inherited_credential: bool,
) -> Result<(), &'static str> {
    let Some(scope) = scope else {
        return Ok(());
    };
    if scope != "service-operations" {
        return Err("Restricted CLI scope is unknown");
    }
    if !inherited_credential {
        return Err("Restricted CLI scope requires its launch credential; restart the tab");
    }
    Ok(())
}

#[cfg(test)]
#[path = "main/tests.rs"]
mod restricted_cli_tests;

fn main_impl() {
    let args: Vec<String> =
        normalize_agent_spawn_label_args(normalize_app_run_args(std::env::args().collect()));
    if matches!(
        args.as_slice(),
        [_, command, flag]
            if command == "docs" && (flag == "--help" || flag == "-h")
    ) {
        print!("{}", cmd::docs::render_help());
        return;
    }
    cmd::error_contract::set_json_mode(
        args.iter()
            .skip(1)
            .take_while(|arg| arg.as_str() != "--")
            .any(|arg| arg == "--json"),
    );
    let mut cli = Cli::try_parse_from(&args).unwrap_or_else(|e| {
        if e.use_stderr() && cmd::error_contract::json_mode() {
            cmd::print::fail_with(e.exit_code(), &cmd::print::CliError::usage(&e));
        }
        if is_plan_dash_leading_text_error(&args, &e) {
            println!(
                "✗ dash-leading free text was parsed as a flag.\nfix: use --field=value or --field-file PATH, for example --body='- note' or --body-file notes.md."
            );
            std::process::exit(2);
        }
        e.exit()
    });
    cmd::error_contract::set_json_mode(cli.json);
    cmd::output::set_verbose(cli.verbose);
    cmd::output::configure(&args);
    if let Commands::Plugin { action } = &mut cli.command {
        if let Err(error) = action.lift_mesh_target(&mut cli.mesh) {
            cmd::print::fail(2, error);
        }
    }
    if cli.mesh.is_some()
        && matches!(
            &cli.command,
            Commands::System {
                action: SystemAction::ApiToken
            }
        )
    {
        cmd::system::handle_api_token(true);
        return;
    }
    if let Commands::Mcp {
        action: args::mcp::McpAction::Serve { tab, binding_nonce },
    } = &cli.command
    {
        cmd::mcp::serve(tab, binding_nonce, cli.mesh.as_deref());
        return;
    }
    let scoped = std::env::var_os("CODETERM_CLI_SCOPE").is_some();
    if let Some(operation) = local_admission::operation_for_cli(&cli, scoped) {
        if local_admission::requires_admission(scoped) {
            if let Err(reason) = local_admission::require(operation) {
                cmd::print::fail(7, reason);
            }
        }
        plugin_bundle::install();
    }

    if let Commands::App {
        action: action @ args::app::AppAction::Quit { .. },
    } = &cli.command
    {
        cmd::app::handle(action, cli.json, cli.mesh.is_some());
    }
    if let Commands::Tab { action } = &mut cli.command {
        if let Err(error) = args::misc::normalize_required_tab_selector(action) {
            crate::cmd::print::fail(2, error.to_string());
        }
    }

    if let Commands::Plan {
        action: PlanAction::Delete { plan_id, yes },
    } = &cli.command
    {
        if let Err(e) = cmd::plan::validate_plan_delete_confirmation(plan_id, *yes) {
            crate::cmd::print::fail(1, e.to_string());
        }
    }

    if let Commands::Blueprint { action } = &cli.command {
        if cmd::blueprint::handle_local(cli.json, action) {
            return;
        }
    }

    if let Commands::Blueprint {
        action: args::blueprint::BlueprintAction::Recipe { name: Some(name) },
    } = &cli.command
    {
        cmd::blueprint::handle_recipe(cli.json, Some(name));
        return;
    }

    if matches!(
        &cli.command,
        Commands::System {
            action: SystemAction::ApiToken
        }
    ) {
        cmd::system::handle_api_token(cli.mesh.is_some());
        return;
    }
    if cli.mesh.is_some()
        && matches!(
            &cli.command,
            Commands::Mem {
                action: MemAction::Embedder {
                    action: MemEmbedderAction::Key { .. }
                }
            }
        )
    {
        cmd::print::fail(7, "embedder keys are local-only; run on the owning machine");
    }

    if let Some(mesh_target) = cli.mesh.clone() {
        if matches!(&cli.command, Commands::ModelProvider { .. }) {
            cmd::print::fail(1, "model provider secrets and configuration are local-only");
        }
        if matches!(&cli.command, Commands::Supporter { .. }) {
            cmd::print::fail(
                7,
                "Supporter Agent settings and tokens are local-only; run the command on the owning machine.",
            );
        }
        if matches!(
            &cli.command,
            Commands::Plan {
                action: PlanAction::Task {
                    action: args::plan::PlanTaskAction::Dispatch { .. }
                }
            }
        ) {
            mesh_cli::run_plan_task_dispatch_origin(cli, &mesh_target);
            return;
        }
        if matches!(
            &cli.command,
            Commands::Team {
                action: TeamAction::Template { action },
            } if cmd::team::template_start::hosted_on_peer(action)
        ) {
            if let Commands::Team {
                action: TeamAction::Template { action },
            } = cli.command
            {
                cmd::team::template_start::handle_peer(cli.json, action, &mesh_target);
            }
            return;
        }
        // Secrets are local-only — refuse to proxy them across the mesh. Cross-mesh secret access needs a trust model we haven't designed yet.
        if matches!(
            cli.command,
            Commands::Mem {
                action: MemAction::Secret { .. }
            }
        ) {
            eprintln!(
                "Error: secrets do not cross the mesh. Run on the local machine \
                 (vault peer), or design a trust model first."
            );
            std::process::exit(7);
        }
        if matches!(
            cli.command,
            Commands::Bridge {
                action: BridgeAction::Migrate { .. }
            }
        ) {
            eprintln!(
                "Error: bridge migrate must run locally on the source machine, not via --mesh."
            );
            std::process::exit(6);
        }
        mesh_cli::run_via_mesh(cli, &mesh_target);
        return;
    }

    if transport::should_dispatch_direct_local(&cli.command, cli.mesh.as_deref()) {
        match cli.command {
            Commands::Plugin { action } => cmd::plugin::handle_plugin(cli.json, action),
            Commands::Supporter { action } => cmd::supporter::handle_supporter(cli.json, action),
            _ => unreachable!(),
        }
        return;
    }

    if cmd::update::run_app_retry(cli.json, &cli.command) {
        return;
    }

    let Some(mut cli) = transport::pre_socket::dispatch(cli) else {
        return;
    };

    let connection = if matches!(&cli.command, Commands::RestApi { .. }) {
        SocketClient::connect_socket_only()
    } else {
        SocketClient::connect_local()
    };
    let (mut client, resolved_socket) = match connection {
        Ok(connection) => connection,
        Err(e) => {
            if matches!(
                &cli.command,
                Commands::Blueprint {
                    action: args::blueprint::BlueprintAction::Check { .. }
                }
            ) {
                crate::cmd::print::fail(2, format!("Call check requires host resolution: {e}"));
            }
            crate::cmd::print::fail(1, e.to_string());
        }
    };
    cmd::inbound::mark_daemon_reached();

    if command_consumes_binding(&cli.command) {
        if let Err(error) = hydrate_tab_task_binding_env(&args, &mut client) {
            crate::cmd::print::fail(1, error);
        }
        cli = Cli::try_parse_from(&args).unwrap_or_else(|error| error.exit());
    }

    let result = match cli.command {
        Commands::App { action } => {
            cmd::app_workspace::handle(client, cli.json, action);
            return;
        }
        Commands::Trace { .. } => unreachable!(),
        Commands::Identify => cmd::identify::handle(&mut client, cli.json, resolved_socket),
        Commands::Diagnostics {
            action: args::cli::DiagnosticsAction::Memory,
        } => client.call("diagnostics.memory", None),

        Commands::Capabilities => {
            let params = nonempty_env("CODETERM_TAB_ID")
                .map(|caller_tab_id| serde_json::json!({ "caller_tab_id": caller_tab_id }));
            let result = client.call("system.capabilities", params);
            if cli.json {
                result
            } else {
                match result {
                    Ok(value) => print!("{}", cmd::capabilities::render(&value)),
                    Err(error) => {
                        crate::cmd::print::fail(1, error.to_string());
                    }
                }
                return;
            }
        }

        Commands::Workspace { action } => {
            match cmd::local_io::handle_workspace_action(&mut client, action, cli.json) {
                Some(result) => result,
                None => return,
            }
        }

        Commands::Team { action } => {
            cmd::team::handle(&mut client, cli.json, action);
            return;
        }

        Commands::Orchestrator { action } => {
            match cmd::orchestrator::handle(&mut client, cli.json, action) {
                Ok(Some(value)) => Ok(value),
                Ok(None) => return,
                Err(e) => Err(e),
            }
        }

        Commands::Curator { action } => cmd::curator::handle(&mut client, action),

        Commands::Role { action } => match cmd::role::handle(&mut client, cli.json, action) {
            Ok(Some(value)) => Ok(value),
            Ok(None) => return,
            Err(e) => Err(e),
        },

        Commands::Tab { action } => {
            cmd::tab::handle_tab(&mut client, cli.json, action);
            return;
        }

        Commands::Todo { action } => {
            cmd::todo::handle(&mut client, cli.json, action);
            return;
        }

        Commands::Web { action } => {
            cmd::web::handle_web(cli.json, action);
            return;
        }

        Commands::Paste { action } => {
            cmd::paste::handle_paste(cli.json, action);
            return;
        }

        Commands::Pad { action } => {
            cmd::pad::handle_pad(cli.json, action);
            return;
        }

        Commands::SendText {
            tab,
            text,
            from_file,
            from_pad,
            attach,
            copy,
            stdin,
            actions,
            delay,
            at,
            every,
            until,
            count,
            require_agent,
            to_shell,
            system_context,
        } => {
            cmd::local_io::handle_send_text(
                &mut client,
                cli.json,
                tab,
                text,
                from_file,
                from_pad,
                (attach, copy),
                stdin,
                actions,
                delay,
                at,
                every,
                until,
                count,
                require_agent,
                to_shell,
                system_context,
            );
            return;
        }

        Commands::Delayed { action } => {
            cmd::delayed::handle_delayed(&mut client, cli.json, action);
            return;
        }

        Commands::Notify { action } => match action {
            NotifyAction::Send {
                title,
                from_pad,
                severity,
                level,
                event_key,
                choice,
                offer,
                offer_accept,
                target_tab,
                chat_message,
                ..
            } => {
                cmd::notify::handle_send(
                    &mut client,
                    cli.json,
                    cmd::notify::with_target(
                        cmd::notify::send_params(
                            &title,
                            &severity,
                            level,
                            event_key.as_deref(),
                            from_pad.as_deref(),
                            &choice,
                            cmd::notify::Offer {
                                surface: offer.as_deref(),
                                accept: offer_accept.as_deref(),
                            },
                        ),
                        target_tab.as_deref(),
                        chat_message.as_deref(),
                    ),
                );
                return;
            }
            NotifyAction::List { unread } => client.call(
                "notification.list",
                Some(serde_json::json!({ "unread_only": unread })),
            ),
            NotifyAction::Clear => client.call("notification.clear", None),
            NotifyAction::Resolve { id } => {
                client.call("notification.resolve", Some(serde_json::json!({"id": id})))
            }
        },

        Commands::Bridge { action } => {
            cmd::bridge::handle_bridge(&mut client, cli.json, action);
            return;
        }

        Commands::Keepawake { action } => {
            let (base, _) = read_api_config();
            let http = match build_local_api() {
                Ok(c) => c,
                Err(e) => {
                    crate::cmd::print::fail(1, format!("failed to build HTTP client: {}", e));
                }
            };
            let result: Result<serde_json::Value, String> =
                match action.unwrap_or(KeepAwakeAction::Status) {
                    KeepAwakeAction::Status => http
                        .get(format!("{}/api/keepawake", base))
                        .send()
                        .map_err(|e| e.to_string())
                        .and_then(|r| r.json::<serde_json::Value>().map_err(|e| e.to_string())),
                    KeepAwakeAction::Start {
                        duration_secs,
                        display,
                        gnome_policy,
                        system_block,
                    } => http
                        .post(format!("{}/api/keepawake/start", base))
                        .json(&serde_json::json!({
                            "duration_secs": duration_secs,
                            "display": display,
                            "gnome_policy": gnome_policy,
                            "system_block": system_block,
                        }))
                        .send()
                        .map_err(|e| e.to_string())
                        .and_then(|r| r.json::<serde_json::Value>().map_err(|e| e.to_string())),
                    KeepAwakeAction::Stop => http
                        .post(format!("{}/api/keepawake/stop", base))
                        .send()
                        .map_err(|e| e.to_string())
                        .and_then(|r| r.json::<serde_json::Value>().map_err(|e| e.to_string())),
                };
            match result {
                Ok(val) => {
                    if cli.json {
                        println!("{}", crate::cmd::output::encode(&val).unwrap());
                    } else {
                        print_object(&val);
                    }
                    return;
                }
                Err(e) => {
                    crate::cmd::print::fail(1, e.to_string());
                }
            }
        }

        Commands::Integration { action } => {
            cmd::integration::handle_integration(cli.json, &action);
            return;
        }

        Commands::LiveTranscript { action } => {
            cmd::live_transcript::handle(client, cli.json, action);
            return;
        }

        Commands::ModelProvider { action } => {
            cmd::model_provider::handle(&mut client, cli.json, action);
            return;
        }

        Commands::Agent { action } => {
            cmd::agent::handle_agent(&mut client, cli.json, action);
            return;
        }

        Commands::Plan { action } => {
            cmd::plan::handle_plan(&mut client, cli.json, action);
            return;
        }

        Commands::Spec { action } => {
            cmd::spec::handle_spec(&mut client, cli.json, action);
            return;
        }

        Commands::Effort { action } => {
            cmd::effort::handle_effort(&mut client, cli.json, action);
            return;
        }

        Commands::EssenceMap { action } => {
            cmd::essence_map::handle(cli.json, action);
            return;
        }

        Commands::Task { action } => {
            cmd::task::handle_task(&mut client, cli.json, action);
            return;
        }

        Commands::Radar { action } => {
            cmd::radar::handle_radar(&mut client, cli.json, action);
            return;
        }

        Commands::Canvas { action } => {
            cmd::canvas::handle(client, cli.json, action, &args);
            return;
        }

        Commands::Theme { action } => {
            cmd::theme::handle_theme(cli.json, action);
            return;
        }

        Commands::Wallpaper { action } => {
            cmd::wallpaper::handle(cli.json, &action);
            return;
        }

        Commands::Appearance { action } => {
            cmd::appearance::handle(cli.json, &action);
            return;
        }

        Commands::Surface { action } => {
            cmd::surface::handle_surface(cli.json, action);
            return;
        }

        Commands::Blueprint { action } => {
            cmd::blueprint::handle_blueprint(&mut client, cli.json, action);
            return;
        }

        Commands::Cron { action } => {
            cmd::cron::handle_cron(&mut client, cli.json, action);
            return;
        }

        Commands::RestApi { action } => {
            let result = cmd::rest_api::command_result(
                &action,
                client.call_detailed(cmd::rest_api::rpc_method(&action), None),
            );
            match result {
                Ok(value) if !cli.json => print!("{}", cmd::rest_api::render_status(&value)),
                result => cmd::print::handle_cli_result(cli.json, result),
            }
            return;
        }

        Commands::Service { action } => {
            cmd::service::handle_service(&mut client, cli.json, action);
            return;
        }

        Commands::Update {
            action,
            manifest_url,
            after_update,
        } => {
            cmd::update::handle_update(cli.json, cli.verbose, action, manifest_url, after_update);
            return;
        }

        // Docs are handled before socket connect (embedded markdown)
        Commands::Docs { .. } => unreachable!(),

        // Config is handled before socket connect (uses HTTP API)
        Commands::Config { .. } => unreachable!(),

        // cli-manifest is handled before socket connect (introspects clap tree)
        Commands::Mcp { .. } => unreachable!(),
        Commands::CliManifest { .. } => unreachable!(),

        // plugin is handled before socket connect (filesystem-local)
        Commands::Plugin { .. } => unreachable!(),

        Commands::Account { .. } => unreachable!(),
        Commands::Secret { .. } => unreachable!(),
        Commands::Analytics { .. } => unreachable!(),
        Commands::Supporter { .. } => unreachable!(),

        Commands::Mesh { action } => {
            cmd::mesh::handle_mesh(&mut client, cli.json, action);
            return;
        }
        Commands::Mem { action } => {
            if let MemAction::RunWorker { kind, db_path } = action {
                cmd::worker::run_mem_worker(&kind, db_path.as_deref());
                return;
            }
            let json_mode = cli.json;
            cmd::mem::handle_mem(&mut client, json_mode, action);
            return;
        }
        Commands::Sessions { action } => {
            let (base_url, token) = read_api_config();
            let http = match build_local_api() {
                Ok(c) => c,
                Err(e) => {
                    crate::cmd::print::fail(1, format!("failed to build HTTP client: {}", e));
                }
            };
            cmd::sessions::handle_sessions(cli.json, action, &http, &base_url, token.as_deref());
            return;
        }
        Commands::MachineLoad => {
            cmd::machine_load::handle(cli.json);
            return;
        }
        Commands::Usage { action } => {
            let (base_url, token) = read_api_config();
            let http = match build_local_api() {
                Ok(c) => c,
                Err(e) => {
                    crate::cmd::print::fail(1, format!("failed to build HTTP client: {}", e));
                }
            };
            cmd::usage::handle_usage(cli.json, action, &http, &base_url, token.as_deref());
            return;
        }
        Commands::System { action } => {
            cmd::system::handle_system(cli.json, action);
            return;
        }
        Commands::Debug { action } => {
            use args::debug::DebugAction;
            match action {
                DebugAction::Crash { kind } => {
                    let res = client.call(
                        "debug.crash",
                        Some(serde_json::json!({ "kind": kind.as_str() })),
                    );
                    match res {
                        Ok(_) => {
                            if cli.json {
                                cmd::print::print_json(&serde_json::json!({
                                    "ok": true,
                                    "dispatched": true,
                                    "kind": kind.as_str(),
                                }));
                            } else {
                                eprintln!(
                                    "[debug.crash] trigger dispatched (kind={}). For segv/abort the daemon will die; check ~/.domios[-dev]/crashes/ for the report.",
                                    kind.as_str()
                                );
                            }
                        }
                        Err(e) => {
                            // Expected for segv/abort — connection drops mid-call.
                            if cli.json {
                                cmd::print::print_json(&serde_json::json!({
                                    "ok": true,
                                    "dispatched": true,
                                    "kind": kind.as_str(),
                                    "connection_dropped": e.to_string(),
                                }));
                            } else {
                                eprintln!(
                                    "[debug.crash] dispatch returned error (expected for segv/abort): {}",
                                    e
                                );
                            }
                        }
                    }
                    return;
                }
            }
        }
    };

    handle_result(cli.json, result);
}

fn command_consumes_binding(command: &Commands) -> bool {
    matches!(
        command,
        Commands::Agent {
            action: AgentAction::Ack { .. } | AgentAction::Report(_) | AgentAction::Spawn { .. }
        } | Commands::Orchestrator { .. }
            | Commands::Plan {
                action: PlanAction::Record { .. }
                    | PlanAction::Task {
                        action: args::plan::PlanTaskAction::ExtendFiles { .. }
                    }
                    | PlanAction::Loop {
                        action: args::plan::PlanLoopAction::Record { .. }
                    }
            }
    )
}

fn hydrate_tab_task_binding_env(
    args: &[String],
    client: &mut impl client::RpcClient,
) -> Result<(), String> {
    if option_is_present(args, "--mesh") {
        return Ok(());
    }
    let Some(tab_id) = nonempty_env("CODETERM_TAB_ID") else {
        return Ok(());
    };
    let response = client
        .call(
            "plan.binding.resolve",
            Some(serde_json::json!({"tab_id": tab_id, "caller_tab_id": tab_id})),
        )
        .map_err(|error| format!("Current tab binding could not be resolved: {error}"))?;
    if response.get("tab_id").and_then(serde_json::Value::as_str) != Some(tab_id.as_str()) {
        return Err("Current tab binding returned a different tab".into());
    }
    let binding = response
        .get("binding")
        .ok_or("Current tab binding is missing")?;
    if !binding.is_null() && !binding.is_object() {
        return Err("Current tab binding is invalid".into());
    }
    if binding.is_object()
        && (binding
            .get("plan_id")
            .and_then(serde_json::Value::as_str)
            .is_none_or(|value| value.trim().is_empty())
            || binding.get("task_id").is_none())
    {
        return Err("Current tab binding is incomplete".into());
    }
    let fields = [
        ("CODETERM_PLAN_ID", "plan_id"),
        ("CODETERM_TASK_ID", "task_id"),
        ("CODETERM_ATTEMPT_ID", "attempt_id"),
        ("CODETERM_LANE_BASE", "base"),
    ];
    for (_, field) in fields {
        if binding
            .get(field)
            .is_some_and(|value| !value.is_null() && !value.is_string())
        {
            return Err(format!("Current tab binding has an invalid {field}"));
        }
    }
    for (key, field) in fields {
        match binding
            .get(field)
            .and_then(serde_json::Value::as_str)
            .filter(|value| !value.trim().is_empty())
        {
            Some(value) => std::env::set_var(key, value),
            None => std::env::remove_var(key),
        }
    }
    Ok(())
}

fn option_is_present(args: &[String], name: &str) -> bool {
    args.iter().any(|arg| {
        arg == name
            || arg
                .strip_prefix(name)
                .is_some_and(|rest| rest.starts_with('='))
    })
}

pub(crate) fn nonempty_env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

pub(crate) fn normalize_app_run_args(args: Vec<String>) -> Vec<String> {
    let mut i = 1usize;
    while i < args.len() {
        let arg = args[i].as_str();
        if arg == "--" {
            return args;
        }
        if arg == "--json" || arg == "--verbose" {
            i += 1;
        } else if arg == "--mesh" {
            i += 2;
        } else if arg.starts_with("--mesh=") {
            i += 1;
        } else {
            break;
        }
    }
    if i + 1 >= args.len() || args[i] != "app" || args[i + 1] != "run" {
        return args;
    }
    let mut cursor = i + 2;
    let mut slug_seen = false;
    while cursor < args.len() {
        let token = args[cursor].as_str();
        if token == "--" {
            return args;
        }
        if !slug_seen && (token == "--help" || token == "-h") {
            return args;
        }
        if token == "--instance" {
            if cursor + 1 < args.len() {
                cursor += 2;
            } else {
                return args;
            }
            continue;
        }
        if token.starts_with("--instance=") {
            cursor += 1;
            continue;
        }
        if !slug_seen {
            if token.starts_with('-') {
                return args;
            }
            slug_seen = true;
            cursor += 1;
            continue;
        }
        break;
    }
    if !slug_seen || cursor >= args.len() {
        return args;
    }
    let mut out = Vec::with_capacity(args.len() + 1);
    out.extend_from_slice(&args[..cursor]);
    out.push("--".to_string());
    out.extend_from_slice(&args[cursor..]);
    out
}

pub(crate) fn normalize_agent_spawn_label_args(args: Vec<String>) -> Vec<String> {
    let end_of_flags = args
        .iter()
        .position(|arg| arg == "--")
        .unwrap_or(args.len());
    let Some(spawn_idx) = args[..end_of_flags]
        .windows(2)
        .position(|pair| pair[0] == "agent" && pair[1] == "spawn")
    else {
        return args;
    };

    let mut out = Vec::with_capacity(args.len());
    out.extend_from_slice(&args[..spawn_idx + 2]);
    let mut i = spawn_idx + 2;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--" || arg == "--args" || arg.starts_with("--args=") {
            out.extend_from_slice(&args[i..]);
            break;
        } else if arg == "--title" || arg == "--description" {
            let flag = arg.clone();
            i += 1;
            let start = i;
            let mut words = Vec::new();
            while i < args.len() && !is_agent_spawn_flag(&args[i]) {
                words.push(args[i].clone());
                i += 1;
            }
            if words.is_empty() {
                out.push(flag);
            } else {
                out.push(format!("{flag}={}", words.join(" ")));
            }
            if i == start {
                continue;
            }
        } else {
            out.push(arg.clone());
            i += 1;
        }
    }
    out
}

fn is_agent_spawn_flag(arg: &str) -> bool {
    if arg == "--" {
        return true;
    }
    let root = Cli::command();
    command_defines_flag(&root, arg)
        || Cli::command()
            .find_subcommand("agent")
            .and_then(|agent| agent.find_subcommand("spawn"))
            .is_some_and(|spawn| command_defines_flag(spawn, arg))
}

fn command_defines_flag(command: &clap::Command, arg: &str) -> bool {
    if let Some(long) = arg.strip_prefix("--") {
        let name = long.split_once('=').map_or(long, |(name, _)| name);
        return command
            .get_arguments()
            .any(|candidate| candidate.get_long() == Some(name));
    }
    let Some(short) = arg.strip_prefix('-').and_then(|value| value.chars().next()) else {
        return false;
    };
    command
        .get_arguments()
        .any(|candidate| candidate.get_short() == Some(short))
}

fn is_plan_dash_leading_text_error(args: &[String], _err: &clap::Error) -> bool {
    args.iter().any(|arg| arg == "plan")
        && args.iter().skip(1).any(|arg| {
            arg.starts_with('-')
                && !arg.starts_with("--")
                && arg.len() > 1
                && arg.chars().nth(1).is_some_and(|ch| !ch.is_ascii_digit())
        })
}

#[cfg(test)]
fn test_env_lock() -> &'static std::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| std::sync::Mutex::new(()))
}

#[cfg(test)]
#[path = "main/plan_cli_error_tests.rs"]
mod plan_cli_error_tests;

#[cfg(test)]
mod attachment_contract_tests;
#[cfg(test)]
mod diagnostics_that_speak_tests;
#[cfg(test)]
mod plan_planning_gate_tests;
#[cfg(test)]
mod plan_ref_contract_tests;
#[cfg(test)]
mod plan_skill_cli_tests;
#[cfg(test)]
mod plan_task_attempt_tests;
#[cfg(test)]
mod plan_task_executor_role_tests;
#[cfg(test)]
mod plan_task_personality_tests;
#[cfg(test)]
mod plan_task_role_guidance_tests;
#[cfg(test)]
mod plugin_cli_tests;
#[cfg(test)]
mod subcommand_contract_tests;
#[cfg(test)]
mod tab_name_contract_tests;
#[cfg(test)]
mod zero_flag_plan_context_tests;

#[cfg(test)]
mod test_support;

#[cfg(test)]
mod startup_tests;
