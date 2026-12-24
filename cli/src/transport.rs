//! `transport_for` has no wildcard arm, so a new `Commands` variant fails to compile.
//! The two mesh fields disagree today; `SocketRpc` returns before `ApiVerdict` is read.

pub(crate) mod pre_socket;

use crate::{Commands, MemAction, TeamAction};

const TEAM_LOCAL_ONLY: &str = "team management is local-only — run it on the target machine";
const TASK_LOCAL_ONLY: &str = "task management is local-only — run it on the target machine";
const SURFACE_LOCAL_ONLY: &str =
    "surface tabs are owned by a local tab — run it on the target machine";
pub(crate) const MESH_PAD_ATTACHMENT_REFUSAL: &str =
    "--attach and --copy require local tabs. For mesh delivery, put a file card with an absolute sender pad path in the message and send it with --from-pad (see domios docs CHAT-BLOCKS).";

/// Where a command is handled before the socket dispatch match sees it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Local {
    /// Handled directly after the `--mesh` branch and before socket discovery.
    PreMesh,
    /// Handled after the `--mesh` branch but before socket discovery.
    PreSocket,
    /// Offered to a local handler that may decline and fall through to the socket.
    PreSocketOrSocket,
    /// Reaches `SocketClient::connect` and the dispatch match.
    Socket,
}

/// Layer one: what `run_via_mesh` does before consulting `api_map`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MeshRelay {
    /// Relayed as a socket RPC through `MeshRpcClient`; `api_map` is never reached.
    SocketRpc,
    /// Continues into the REST mapping.
    Fallthrough,
}

/// Layer two: `api_map`'s own verdict, recorded even where layer one makes it
/// unreachable.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ApiVerdict {
    /// `api_map` builds a REST method, path, and body for it.
    Rest,
    /// Refused with this exact reason, carried verbatim from the old arms.
    Unsupported(&'static str),
    /// Refuses with its own message and exit code instead of a verdict.
    RefusedInPlace,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Transport {
    pub local: Local,
    pub mesh_relay: MeshRelay,
    pub api_verdict: ApiVerdict,
}

const fn socket_rest() -> Transport {
    Transport {
        local: Local::Socket,
        mesh_relay: MeshRelay::Fallthrough,
        api_verdict: ApiVerdict::Rest,
    }
}

const fn socket_unsupported(reason: &'static str) -> Transport {
    Transport {
        local: Local::Socket,
        mesh_relay: MeshRelay::Fallthrough,
        api_verdict: ApiVerdict::Unsupported(reason),
    }
}

/// Relayed as a socket RPC, so the recorded verdict is unreachable today.
const fn socket_rpc_relayed(unreachable_reason: &'static str) -> Transport {
    Transport {
        local: Local::Socket,
        mesh_relay: MeshRelay::SocketRpc,
        api_verdict: ApiVerdict::Unsupported(unreachable_reason),
    }
}

const fn pre_socket_unsupported(reason: &'static str) -> Transport {
    Transport {
        local: Local::PreSocket,
        mesh_relay: MeshRelay::Fallthrough,
        api_verdict: ApiVerdict::Unsupported(reason),
    }
}

pub(crate) fn transport_for(command: &Commands) -> Transport {
    match command {
        Commands::Mcp { .. } => pre_socket_unsupported("MCP stdio is local-only"),
        Commands::App { action } => app_transport(action),
        Commands::Account { .. } => pre_socket_unsupported("account is local-only; run on the owning machine"),
        Commands::Secret { .. } => pre_socket_unsupported(
            "secret requests are created on the owner's local daemon; pass --machine <peer> instead of --mesh",
        ),
        Commands::Analytics { .. } => pre_socket_unsupported("analytics is local-only; run on the owning machine"),
        Commands::Trace { .. } => pre_socket_unsupported("trace files are local-only; run on the owning instance"),
        Commands::Identify | Commands::MachineLoad => socket_rest(),
        Commands::Diagnostics { .. } => socket_unsupported("memory diagnostics require a local owner shell"),
        Commands::ModelProvider { .. } => socket_unsupported(
            "model provider secrets and configuration are local-only; run on the target machine",
        ),
        Commands::RestApi { .. } => socket_unsupported("REST listener recovery is local-only; run it on the target machine"),
        Commands::Capabilities => socket_rpc_relayed(
            "capabilities is relayed through mesh RPC",
        ),
        Commands::Pad { .. } => {
            socket_unsupported("pad is caller-local and cannot target a mesh peer")
        }
        Commands::Plugin {
            action: crate::PluginAction::Pass(_),
        } => Transport {
            local: Local::PreMesh,
            mesh_relay: MeshRelay::SocketRpc,
            api_verdict: ApiVerdict::Unsupported("plugin verbs are relayed through mesh RPC"),
        },
        Commands::Plugin { .. } => Transport {
            local: Local::PreMesh,
            mesh_relay: MeshRelay::Fallthrough,
            api_verdict: ApiVerdict::Unsupported(
                "plugin management is local-only — run it on the target machine",
            ),
        },
        Commands::Blueprint { .. } => socket_unsupported("blueprints are creator-local; run on the owning machine"),
        Commands::Supporter { .. } => Transport {
            local: Local::PreMesh,
            mesh_relay: MeshRelay::Fallthrough,
            api_verdict: ApiVerdict::Unsupported(
                "Supporter Agent settings and tokens are local-only — run on the owning machine",
            ),
        },
        Commands::CliManifest { .. } => pre_socket_unsupported(
            "cli-manifest is local-only — it dumps this binary's own command tree",
        ),
        Commands::Workspace { .. } => socket_rest(),
        Commands::Team { action } => team_transport(action),
        Commands::Todo { .. } => {
            socket_unsupported("agent todo checklists are local to the owning tab")
        }
        Commands::Orchestrator { .. } => {
            socket_unsupported("orchestrator handoff is local-only — run it on the target machine")
        }
        Commands::Curator { .. } => socket_unsupported("Curator rounds are local to the owning Team"),
        Commands::Role { .. } => socket_unsupported(
            "role inspection is socket-only and answers for that daemon's own Team role registry — run it on the target machine",
        ),
        Commands::Tab { action: crate::TabAction::Timeout { .. } }
        | Commands::Tab { action: crate::TabAction::New { timeout: Some(_), .. } } =>
            socket_unsupported("utility shell timeouts require a local owning agent; ask an agent running on the target peer to create or manage the shell with --timeout"),
        Commands::Tab { .. } => socket_rest(),
        Commands::SendText { attach, copy, .. } if *copy || !attach.is_empty() =>
            socket_unsupported(MESH_PAD_ATTACHMENT_REFUSAL),
        Commands::SendText { .. } => socket_rest(),
        Commands::Delayed { .. } => socket_rest(),
        Commands::Web { .. } => socket_unsupported(
            "web link is local-only — each peer's link needs that peer's own token; run it there",
        ),
        Commands::Paste { .. } => socket_rest(),
        Commands::Notify { .. } => socket_rest(),
        Commands::Keepawake { .. } => socket_rest(),
        Commands::Integration { .. } => socket_rest(),
        Commands::LiveTranscript { .. } => socket_unsupported(
            "live transcript requires a local owner or active consumer credential",
        ),
        Commands::Theme { .. } | Commands::Appearance { .. } => socket_rest(),
        Commands::Wallpaper { action: crate::WallpaperAction::Set { request: Some(_), .. } } =>
            socket_unsupported("An owner-requested wallpaper must be submitted from the target machine's General Agent"),
        Commands::Wallpaper { .. } => socket_rest(),
        Commands::Surface { .. } => socket_unsupported(SURFACE_LOCAL_ONLY),
        Commands::Agent { action: crate::AgentAction::Turns { .. } } => socket_unsupported("agent turns reads this daemon's authenticated session; run on the target machine"),
        Commands::Agent { action: crate::AgentAction::Reparent { .. } } => socket_unsupported("agent reparent runs on the local origin; use --peer instead of --mesh"),
        Commands::Agent { action: crate::AgentAction::Acp { .. } } => socket_unsupported("agent acp manages this machine's profiles and secrets; run locally"),
        Commands::Agent { action: crate::AgentAction::Models { profile: Some(_), .. } } => socket_unsupported("profile option catalogs are local-only; run on the target machine"),
        Commands::Agent { .. } => socket_rest(),
        Commands::Cron { .. } => socket_rest(),
        Commands::Service { .. } => socket_rest(),
        Commands::Update { .. } => socket_rest(),
        Commands::Config { .. } => Transport {
            local: Local::PreSocket,
            mesh_relay: MeshRelay::Fallthrough,
            api_verdict: ApiVerdict::Rest,
        },
        Commands::Bridge { .. } => socket_rest(),
        Commands::Mesh { .. } => socket_rest(),
        Commands::Mem {
            action: MemAction::Backup { .. },
        } => pre_socket_unsupported("memory backups are local-only; run on the owning machine"),
        Commands::Mem { action: MemAction::Backend { .. } } => pre_socket_unsupported("memory backend migration is local-only; run on the owning machine"),
        Commands::Mem {
            action: MemAction::Embedder { action: crate::MemEmbedderAction::Key { .. } },
        } => pre_socket_unsupported("embedder keys are local-only; run on the owning machine"),
        Commands::Mem { action } => Transport {
            local: mem_local(action),
            mesh_relay: MeshRelay::Fallthrough,
            api_verdict: ApiVerdict::Rest,
        },
        Commands::Plan { .. } => socket_rpc_relayed(
            "plan management is local-only — run it on the target machine",
        ),
        Commands::Spec { .. } => socket_rpc_relayed(
            "spec management is local-only — run it on the target machine",
        ),
        Commands::Effort { .. } => socket_rpc_relayed(
            "effort management is local-only — run it on the target machine",
        ),
        Commands::EssenceMap { .. } => pre_socket_unsupported(
            "essence-map is local-only — it reads the repository's source essences",
        ),
        Commands::Task { .. } => socket_rpc_relayed(TASK_LOCAL_ONLY),
        Commands::Radar { .. } => socket_rpc_relayed(
            "radar management is local-only — run it on the target machine",
        ),
        // Read-only spatial view relays over Owner Mesh REST; mutating/UI canvas verbs stay local.
        Commands::Canvas {
            action: crate::CanvasAction::View { .. },
        } => socket_rest(),
        Commands::Canvas { .. } => {
            socket_unsupported("canvas control is local-only — run it on the target machine")
        }
        Commands::Sessions { .. } => socket_rest(),
        Commands::Usage {
            action: crate::UsageAction::Compare { .. },
        } => socket_unsupported(
            "usage compare is machine-local only; run on the owning machine",
        ),
        Commands::Usage {
            action: crate::UsageAction::Overview { .. },
        } => socket_unsupported(
            "usage overview is machine-local only; run on the owning machine",
        ),
        Commands::Usage {
            action: crate::UsageAction::Quality { .. },
        } => socket_unsupported(
            "usage quality record is machine-local only; run on the owning machine",
        ),
        Commands::Usage {
            action: crate::UsageAction::Unit { .. },
        } => socket_unsupported(
            "usage unit new is machine-local only; run on the owning machine",
        ),
        Commands::Usage { .. } => socket_rest(),
        Commands::System { .. } => pre_socket_unsupported(
            "system configuration is local-only — run it on the target machine",
        ),
        Commands::Docs { .. } => pre_socket_unsupported(
            "docs are embedded in this binary — run the command on the target machine",
        ),
        Commands::Debug { .. } => Transport {
            local: Local::Socket,
            mesh_relay: MeshRelay::Fallthrough,
            api_verdict: ApiVerdict::RefusedInPlace,
        },
    }
}

/// `app quit --exact` runs pre-socket against the local host lifecycle; Workspace Apps
/// use the authenticated local socket API and remain local-only (never relayed over mesh).
fn app_transport(action: &crate::args::app::AppAction) -> Transport {
    use crate::args::app::AppAction;
    match action {
        AppAction::Quit { .. } => {
            pre_socket_unsupported("app lifecycle is local-only; run on the owning machine")
        }
        AppAction::List { .. }
        | AppAction::Search { .. }
        | AppAction::Open { .. }
        | AppAction::Launch { .. }
        | AppAction::OpenLink { .. }
        | AppAction::Source { .. }
        | AppAction::Fork { .. }
        | AppAction::Unfork { .. }
        | AppAction::Export { .. }
        | AppAction::Import { .. }
        | AppAction::Install { .. }
        | AppAction::Save { .. }
        | AppAction::Handles { .. }
        | AppAction::Post { .. }
        | AppAction::State { .. }
        | AppAction::Inspect { .. }
        | AppAction::Reload { .. }
        | AppAction::Dock { .. }
        | AppAction::Undock { .. }
        | AppAction::Focus { .. }
        | AppAction::Run { .. }
        | AppAction::Logs { .. }
        | AppAction::Docs { .. }
        | AppAction::Embeds { .. }
        | AppAction::Close { .. }
        | AppAction::Delete { .. }
        | AppAction::Root { .. } => {
            socket_unsupported("workspace apps are local-only; run on the owning machine")
        }
    }
}

/// `team pair` is the one Team action that reaches a peer over REST; `team check`
/// reads local files; the other actions relay as socket RPCs, which makes their
/// recorded verdict unreachable.
fn team_transport(action: &TeamAction) -> Transport {
    match action {
        TeamAction::Pair { .. } => socket_rest(),
        TeamAction::Check { .. } => pre_socket_unsupported(
            "team check validates a local package — run it on the machine that holds the files",
        ),
        TeamAction::List
        | TeamAction::Show { .. }
        | TeamAction::Rename { .. }
        | TeamAction::Move { .. }
        | TeamAction::Close { .. }
        | TeamAction::AdoptPlan { .. }
        | TeamAction::AdoptAgent { .. }
        | TeamAction::ReleaseMember { .. }
        | TeamAction::AttachCartographer { .. }
        | TeamAction::Template { .. }
        | TeamAction::Channel { .. }
        | TeamAction::Distill(_)
        | TeamAction::Export(_)
        | TeamAction::Import(_)
        | TeamAction::Recall(_)
        | TeamAction::DeleteTemplate(_)
        | TeamAction::Specialization { .. } => socket_rpc_relayed(TEAM_LOCAL_ONLY),
    }
}

/// `mem` splits below the variant: three sub-paths open knowledge.db directly.
/// `graph` may decline and continue to the socket; `dream` never returns.
fn mem_local(action: &MemAction) -> Local {
    if matches!(
        action,
        MemAction::RunWorker { .. } | MemAction::Dream { .. }
    ) {
        Local::PreSocket
    } else if matches!(action, MemAction::Graph { .. }) {
        Local::PreSocketOrSocket
    } else {
        Local::Socket
    }
}

pub(crate) fn is_socket_relayed(command: &Commands) -> bool {
    transport_for(command).mesh_relay == MeshRelay::SocketRpc
}

pub(crate) fn should_dispatch_direct_local(command: &Commands, mesh_target: Option<&str>) -> bool {
    mesh_target.is_none() && transport_for(command).local == Local::PreMesh
}
