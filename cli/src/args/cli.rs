//! SOURCE OF TRUTH for the CodeTerm CLI surface.
//! On any change here run `domios cli-manifest --write` to regenerate
//! generated/cli/cli-manifest.json + generated/cli/cli.md. The tests `cli_manifest_is_fresh`,
//! `docs_cli_md_is_fresh`, and `prompt_cli_commands_exist` (cli/src/cmd/manifest.rs)
//! plus the chat-ui `recognize.test.ts` fail CI if anything drifts.
//! See .agents/skills/cli-contributor/SKILL.md.

use clap::{Parser, Subcommand};

use crate::mesh_cli::MeshAction;

use super::agent::AgentAction;
use super::blueprint::BlueprintAction;
use super::canvas::CanvasAction;
use super::cron::CronAction;
use super::debug::DebugAction;
use super::delayed::DelayedAction;
use super::effort::EffortAction;
use super::essence_map::EssenceMapAction;
use super::integration::IntegrationAction;
use super::mem::MemAction;
use super::misc::{
    AppearanceAction, BridgeAction, ConfigAction, KeepAwakeAction, NotifyAction, PasteAction,
    TabAction, ThemeAction, WallpaperAction, WorkspaceAction,
};
use super::orchestrator::OrchestratorAction;
use super::pad::PadAction;
use super::plan::PlanAction;
use super::plugin::PluginAction;
use super::radar::RadarAction;
use super::role::RoleAction;
use super::secret::SecretAction;
use super::service::ServiceAction;
use super::sessions::SessionsAction;
use super::spec::SpecAction;
use super::supporter::SupporterAction;
use super::surface::SurfaceAction;
use super::system::SystemAction;
use super::task::TaskAction;
use super::team::TeamAction;
use super::todo::TodoAction;
use super::update::UpdateAction;
use super::usage::UsageAction;

#[derive(Parser)]
#[command(
    name = "domios",
    bin_name = "domios",
    version,
    about = "Domios CLI — control your terminal multiplexer",
    after_help = "Plugin management is available via `domios plugin --help`."
)]
pub struct Cli {
    /// Output JSON with the payload under result
    #[arg(long, global = true)]
    pub json: bool,

    /// Include detailed diagnostics, scores and warnings
    #[arg(long, global = true)]
    pub verbose: bool,

    /// Execute command on a remote mesh peer instead of locally
    #[arg(long, global = true)]
    pub mesh: Option<String>,

    #[command(subcommand)]
    pub command: Commands,
}

#[derive(Subcommand)]
#[allow(
    clippy::large_enum_variant,
    reason = "Clap command enums keep parsed options inline."
)]
pub enum Commands {
    /// Work with a tab's committed microphone transcript and routing
    LiveTranscript {
        #[command(subcommand)]
        action: super::live_transcript::LiveTranscriptAction,
    },
    /// Tab-scoped MCP tools using inherited launch authority
    Mcp {
        #[command(subcommand)]
        action: super::mcp::McpAction,
    },
    /// Finish the current Team Curator round
    Curator {
        #[command(subcommand)]
        action: super::curator::CuratorAction,
    },
    /// Workspace Apps and exact local application lifecycle
    App {
        #[command(subcommand)]
        action: super::app::AppAction,
    },
    /// Sign in, inspect identity or sign out on this machine
    Account {
        #[command(subcommand)]
        action: super::account::AccountAction,
    },
    /// Request owner-submitted masked secrets for local or Full-access mesh machines
    Secret {
        #[command(subcommand)]
        action: SecretAction,
    },
    /// Manage local product analytics (on by default)
    Analytics {
        #[command(subcommand)]
        action: super::analytics::AnalyticsAction,
    },
    /// Read this instance's DEV flow trace without contacting the daemon
    Trace {
        #[command(subcommand)]
        action: super::trace::TraceAction,
    },
    /// Show Domios version and system info
    Identify,

    /// Show CPU load, available memory and free data-disk space of this machine or a peer (--mesh)
    MachineLoad,

    /// Read-only local owner diagnostics.
    Diagnostics {
        #[command(subcommand)]
        action: DiagnosticsAction,
    },

    /// Configure model endpoints through the installed provider capability
    ModelProvider {
        #[command(subcommand)]
        action: super::model_provider::ModelProviderAction,
    },

    /// List CLI commands and clearly marked RPC-only/internal methods
    Capabilities,

    /// Inspect the current agent tab's private ephemeral filesystem pad
    Pad {
        #[command(subcommand)]
        action: PadAction,
    },

    /// Plugin management — install, update, remove, manage channels
    Plugin {
        #[command(subcommand)]
        action: PluginAction,
    },

    /// Dump the CLI command tree as JSON (source of truth for docs/prompts/cards)
    CliManifest {
        /// Write the CLI manifest, Markdown reference and command-path exports
        #[arg(long)]
        write: bool,
        /// Emit the Markdown command reference instead of JSON
        #[arg(long, conflicts_with = "write")]
        markdown: bool,
    },

    /// Workspace management
    Workspace {
        #[command(subcommand)]
        action: WorkspaceAction,
    },

    /// Team registry, 1:1 plan binding, and paired creation
    Team {
        #[command(subcommand)]
        action: TeamAction,
    },

    /// Read or update the current agent tab's bounded checklist.
    Todo {
        #[command(subcommand)]
        action: TodoAction,
    },

    /// Orchestrator helpers
    Orchestrator {
        #[command(subcommand)]
        action: OrchestratorAction,
    },

    /// Inspect the shared role resolver — kinds, overlays, and the exact text each delivery occasion emits
    Role {
        #[command(subcommand)]
        action: RoleAction,
    },

    /// Tab management
    #[command(name = "tab")]
    Tab {
        #[command(subcommand)]
        action: TabAction,
    },

    /// Send text to a tab (default: current tab).
    ///
    /// Sending to a SHELL tab delivers raw text/keys verbatim — no agent
    /// return-address marker is injected, so the shell runs exactly what you
    /// send. Sending to an AGENT tab prepends the sender marker so the agent
    /// knows who to reply to. To stop task charters from being executed as
    /// shell commands, task-shaped (multiline/long) prose bound for a raw
    /// shell is REFUSED by default — pass --to-shell (alias --force) to send
    /// it anyway, or --require-agent to refuse any non-agent target.
    /// Key/sequence examples (use --actions):
    ///   --actions "up,up,enter"   replay last commands
    ///   --actions "ctrl-c"        interrupt
    ///   --actions "y"             answer a character prompt
    ///   --actions "esc"           dismiss
    ///   --actions "down*3,enter"  repeat with *N
    ///   "git status" --actions "enter"   text then submit
    #[command(name = "send")]
    SendText {
        /// Text to send (positional, or omit and use --from-file/--stdin)
        #[arg(allow_hyphen_values = true)]
        text: Option<String>,

        /// Target tab ID (default: $CODETERM_TAB_ID; no focused-tab fallback).
        /// Comma-separated ids address several tabs in one call — the same
        /// payload is delivered per tab, every target is reported, and the
        /// call exits non-zero if any of them failed. Multi-target does not
        /// accept mesh ids: run it on the owning peer, one peer per call.
        #[arg(long = "tab", value_name = "TAB")]
        tab: Option<String>,

        /// Read text from a file instead of the positional arg. Lets you
        /// pass payloads that would otherwise be eaten by shell quoting.
        #[arg(long, visible_alias = "file", value_name = "PATH")]
        from_file: Option<String>,

        /// Read text from a relative file in the current agent tab's pad
        #[arg(long, value_name = "PATH", conflicts_with_all = ["text", "from_file", "stdin"])]
        from_pad: Option<String>,

        /// Share a relative file from the current tab's pad in the recipient's chat. Repeat to share several files.
        #[arg(long, value_name = "PATH", conflicts_with_all = ["actions", "delay", "at", "every", "until", "count", "system_context", "to_shell"])]
        attach: Vec<String>,

        /// Put a snapshot of each attachment in the receiving tab's pad inbox.
        #[arg(long, requires = "attach")]
        copy: bool,

        /// Read text from stdin. Pair with a single-quoted heredoc to bypass
        /// the shell entirely:
        ///   domios send --tab X --stdin <<'EOF'
        ///   any `backticks`, $vars, etc — zero interpolation
        ///   EOF
        ///
        /// A local background route reports `OK (pending)` after accepting
        /// work and `OK (written; submit unconfirmed)` after a write that still
        /// lacks submit confirmation; `OK (sent)` means the selected route
        /// completed its write.
        /// Neither status waits for the agent to answer.
        #[arg(long, visible_alias = "from-stdin", conflicts_with = "text")]
        stdin: bool,

        /// Deliver a host system notice with this context and no reply address.
        #[arg(long, value_name = "CONTEXT", conflicts_with_all = ["actions", "delay", "at", "every", "until", "count", "to_shell"])]
        system_context: Option<String>,

        /// Terminal actions to run after optional text, comma-separated.
        /// Keys: literal characters, enter, esc, tab, backspace, delete, up,
        /// down, left, right, home, end, pageup, pagedown, space, ctrl-c, plus
        /// delay:250ms / delay:1s pauses. Repeats: key*3 (e.g. down*3).
        /// With --actions, text is inserted first but not auto-submitted;
        /// include enter when you want to submit it.
        #[arg(long, conflicts_with_all = ["delay", "at", "every", "until", "count"])]
        actions: Option<String>,

        /// Queue instead of sending immediately. Examples: 45s, 10m, 1h30m, 2d.
        /// Bare number means minutes. NOT the normal send path: use only for
        /// future delivery the user asked for — plain send is immediate and
        /// must never be buffered.
        #[arg(long, conflicts_with = "at")]
        delay: Option<String>,

        /// Queue for an absolute fire time: unix milliseconds, RFC3339, or local YYYY-MM-DDTHH:MM.
        #[arg(long, conflicts_with = "delay")]
        at: Option<String>,

        /// Repeat delivery to this existing tab at an anchored interval (minimum 1m).
        #[arg(long)]
        every: Option<String>,

        /// Stop recurring delivery at this unix millisecond, RFC3339, or local YYYY-MM-DDTHH:MM time.
        #[arg(long, conflicts_with = "count")]
        until: Option<String>,

        /// Stop after this many delivered or skipped ticks.
        #[arg(long, conflicts_with = "until")]
        count: Option<u32>,

        /// Refuse unless the target tab has an agent attached. Guards task
        /// dispatch so prose never lands in a raw shell (issue #8).
        #[arg(long)]
        require_agent: bool,

        /// Override the raw-shell prose guard and deliver text verbatim to a
        /// shell tab (the shell will execute it). Alias: --force.
        #[arg(long, visible_alias = "force", conflicts_with = "require_agent")]
        to_shell: bool,
    },

    /// Manage delayed Chat UI sends
    Delayed {
        #[command(subcommand)]
        action: DelayedAction,
    },

    /// Web mirror helpers (share links, etc.)
    Web {
        #[command(subcommand)]
        action: crate::args::misc::WebAction,
    },

    /// Cross-mesh ephemeral pastebin — stash payloads with short ids (#98)
    Paste {
        #[command(subcommand)]
        action: PasteAction,
    },

    /// Send, list, and clear notifications
    Notify {
        #[command(subcommand)]
        action: NotifyAction,
    },

    /// Prevent the system from sleeping while an agent is running
    Keepawake {
        #[command(subcommand)]
        action: Option<KeepAwakeAction>,
    },

    /// Provider hook integration: install it with recorded consent and trust, or read its state
    Integration {
        #[command(subcommand)]
        action: IntegrationAction,
    },

    /// Theme management
    Theme {
        #[command(subcommand)]
        action: ThemeAction,
    },

    /// Per-machine chat wallpaper
    Wallpaper {
        #[command(subcommand)]
        action: WallpaperAction,
    },

    /// Propose, review, apply and undo a machine's appearance
    Appearance {
        #[command(subcommand)]
        action: AppearanceAction,
    },

    /// Plugin surface tabs: app tabs whose content a plugin view renders
    Surface {
        #[command(subcommand)]
        action: SurfaceAction,
    },

    /// Agent hierarchy management
    Agent {
        #[command(subcommand)]
        action: AgentAction,
    },

    /// Cheap hash-gated watchers with closed-set routes
    Blueprint {
        #[command(subcommand)]
        action: BlueprintAction,
    },

    /// Cron job management
    Cron {
        #[command(subcommand)]
        action: CronAction,
    },

    /// Inspect and recover the local REST listener through the socket
    RestApi {
        #[command(subcommand)]
        action: super::rest_api::RestApiAction,
    },

    /// Manage daemon services (long-running processes monitored by Domios)
    Service {
        #[command(subcommand)]
        action: ServiceAction,
    },

    /// Check for updates and manage Domios version
    Update {
        #[command(subcommand)]
        action: Option<UpdateAction>,
        /// Override manifest URL when paired with `install --auto`.
        /// Backend must be built with `dev-updater-allowlocal` for non-https URLs.
        #[arg(long)]
        manifest_url: Option<String>,
        /// Message to inject into the General Agent tab after the new daemon
        /// boots. Useful for remote-triggered updates ("run the update and
        /// then verify health") — GA reads it as user input post-restart.
        #[arg(long, value_name = "TEXT")]
        after_update: Option<String>,
    },

    /// Read or write Domios configuration
    Config {
        #[command(subcommand)]
        action: ConfigAction,
    },

    /// Send a message to an external service (Telegram, etc.)
    Bridge {
        #[command(subcommand)]
        action: BridgeAction,
    },

    /// Account mesh — installations, status and authenticated relay
    Mesh {
        #[command(subcommand)]
        action: MeshAction,
    },

    /// Unified memory store — skills, facts, notes, scripts, peers, preferences
    Mem {
        #[command(subcommand)]
        action: MemAction,
    },

    /// Configure and inspect Spinal Cord (Supporter Agent).
    #[command(visible_alias = "spinal-cord")]
    Supporter {
        #[command(subcommand)]
        action: SupporterAction,
    },

    /// Canvas plans — persistent orchestration boards
    Plan {
        #[command(subcommand)]
        action: PlanAction,
    },

    /// Requirements specs — first-class WHAT documents
    Spec {
        #[command(subcommand)]
        action: SpecAction,
    },

    /// Complete work bundles and effort lineage
    Effort {
        #[command(subcommand)]
        action: EffortAction,
    },

    /// Generate and validate the source-backed essence map
    #[command(name = "essence-map")]
    EssenceMap {
        #[command(subcommand)]
        action: EssenceMapAction,
    },

    /// Plan-backed tasks across active plans
    Task {
        #[command(subcommand)]
        action: TaskAction,
    },

    /// Workspace Radar — items noticed above plans, pulled into a plan as tasks
    Radar {
        #[command(subcommand)]
        action: RadarAction,
    },

    /// Canvas boards (domios.canvas/2) and plan-canvas focus/filter controls
    #[command(
        after_help = "Examples:\n  domios canvas create --title \"Design review\" --scope team --open\n  domios canvas add brd_1a2b3c4d --kind note --markdown \"Summary\"\n  domios canvas focus --task task_123"
    )]
    Canvas {
        #[command(subcommand)]
        action: CanvasAction,
    },

    /// Past agent sessions — search conversations across all providers
    Sessions {
        #[command(subcommand)]
        action: SessionsAction,
    },

    /// Agent usage tracking — current %, projection for end-of-today /
    /// end-of-cycle based on your historical rhythm scaled to today's pace.
    Usage {
        #[command(subcommand)]
        action: UsageAction,
    },

    /// OS-level integration: autostart, supervision, install hooks. Each
    /// subcommand is local-only and writes to platform-specific places
    /// (schtasks on Windows, LaunchAgents on macOS, user systemd on Linux).
    System {
        #[command(subcommand)]
        action: SystemAction,
    },

    /// Read embedded Domios documentation in full. Omit NAME to list documents.
    Docs {
        /// Document name. Omit to list every available name and purpose.
        name: Option<String>,
    },

    /// Internal diagnostics — verify crash reporter, etc. Dev-only;
    /// hidden from --help because the matching daemon endpoint is gated to
    /// debug builds. Calling against a prod daemon returns Method-not-found.
    #[command(hide = true)]
    Debug {
        #[command(subcommand)]
        action: DebugAction,
    },
}

#[derive(Subcommand)]
pub enum DiagnosticsAction {
    /// Approximate retained subsystem sizes; busy subsystems are skipped.
    Memory,
}
