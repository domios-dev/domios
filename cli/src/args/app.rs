use clap::{Subcommand, ValueEnum};

#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum AppScopeArg {
    Tab,
    Team,
    General,
}

impl AppScopeArg {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Tab => "tab",
            Self::Team => "team",
            Self::General => "general",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum AppDockZoneArg {
    Top,
    Right,
    Bottom,
    #[value(name = "bottom-right", alias = "corner")]
    BottomRight,
}

impl AppDockZoneArg {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Top => "top",
            Self::Right => "right",
            Self::Bottom => "bottom",
            Self::BottomRight => "bottom-right",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum AppUndockTargetArg {
    Tab,
    Floating,
}

impl AppUndockTargetArg {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Tab => "tab",
            Self::Floating => "floating",
        }
    }
}

#[derive(Subcommand)]
pub enum AppRootAction {
    /// Show the current Workspace Apps folder and its subdirectories
    Show,
    /// Safely move saved apps, app data, and runtime apps to a new folder (owner or local General on owner request)
    Set {
        /// Target folder path (resolved against current working directory; omit with --default)
        #[arg(
            value_name = "PATH",
            required_unless_present = "default",
            conflicts_with = "default"
        )]
        path: Option<String>,
        /// Reset back to the default Domios data directory
        #[arg(long)]
        default: bool,
    },
}

#[derive(Subcommand)]
pub enum AppAction {
    /// Quit the exact local application after successful server cleanup and observed exits
    Quit {
        #[arg(long, required = true)]
        exact: bool,
    },
    /// List active running apps and saved Workspace Apps
    List {
        /// Filter by workspace ID
        #[arg(long, value_name = "ID", conflicts_with = "all")]
        workspace: Option<String>,
        /// Filter by app scope (tab, team, or general)
        #[arg(long, value_enum, value_name = "SCOPE", conflicts_with = "all")]
        scope: Option<AppScopeArg>,
        /// Filter by team ID (matches primary scope or installed scopes)
        #[arg(long, value_name = "TEAM_ID", conflicts_with = "all")]
        team: Option<String>,
        /// Filter by tab ID
        #[arg(long, value_name = "TAB_ID", conflicts_with = "all")]
        tab: Option<String>,
        /// List all active and saved apps globally across every scope
        #[arg(long)]
        all: bool,
    },
    /// Search installed and official channel apps by title, triggers and description; run before building a new one
    Search {
        /// What the app should do, e.g. `drawing board`
        #[arg(value_name = "WORDS", required = true)]
        query: Vec<String>,
    },
    /// Open or focus a registered app in its scope, or create an app from a directory or local URL
    Open {
        /// Optional registered Workspace App slug to open directly (e.g. browser)
        #[arg(
            value_name = "APP_SLUG",
            conflicts_with_all = [
                "title",
                "dir",
                "watch_path",
                "entry",
                "description",
                "icon",
                "bundled_by_team",
                "save",
                "slug",
                "open_handles",
                "when",
                "cli",
                "cli_entry",
                "cli_runtime",
                "cli_help",
                "skill",
                "backend_cmd",
                "backend_args",
                "backend_mount",
                "backend_health",
            ]
        )]
        app: Option<String>,
        /// Display title shown in the sidebar and app header
        #[arg(long, value_name = "TITLE", required_unless_present = "app")]
        title: Option<String>,
        /// Directory containing static web assets (resolved to an absolute path; omitted allocates a managed ephemeral directory)
        #[arg(long, value_name = "DIR", conflicts_with = "url")]
        dir: Option<String>,
        /// Local loopback dev server URL (http://127.0.0.1:<port> or http://localhost:<port>), or page URL when opening a native surface app
        #[arg(long, value_name = "LOCAL_URL", conflicts_with = "dir")]
        url: Option<String>,
        /// Local directory to watch for live refresh of a --url app (resolved to an absolute path; requires --url)
        #[arg(
            long = "watch-path",
            value_name = "DIR",
            requires = "url",
            conflicts_with = "dir"
        )]
        watch_path: Option<String>,
        /// HTML entry file inside the app directory (default: index.html)
        #[arg(long, value_name = "FILE", conflicts_with = "url")]
        entry: Option<String>,
        /// Required short description of the app (1..=240 chars)
        #[arg(long, value_name = "DESC", required_unless_present = "app")]
        description: Option<String>,
        /// Required icon key (e.g. box, gamepad, monitor, sparkles, layout)
        #[arg(long, value_name = "ICON", required_unless_present = "app")]
        icon: Option<String>,
        /// Owning app scope (tab, team, or general; defaults to caller's tab for agents)
        #[arg(long, value_enum, value_name = "SCOPE")]
        scope: Option<AppScopeArg>,
        /// Team ID when --scope team (defaults to the calling tab's team)
        #[arg(long, value_name = "TEAM_ID")]
        team: Option<String>,
        /// Tab ID when --scope tab (defaults to the calling tab)
        #[arg(long, value_name = "TAB_ID")]
        tab: Option<String>,
        /// Team ID or template slug when this app ships bundled with a team
        #[arg(long = "bundled-by-team", value_name = "TEAM")]
        bundled_by_team: Option<String>,
        /// Persist the app into the global saved Apps catalog immediately
        #[arg(long)]
        save: bool,
        /// Stable lowercase slug ([a-z0-9-]) for a saved Workspace App
        #[arg(long, value_name = "SLUG")]
        slug: Option<String>,
        /// Optional owning workspace ID (defaults to the resolved scope's workspace)
        #[arg(long, value_name = "ID")]
        workspace: Option<String>,
        /// Declare an open handle name (or '*') that other tabs in the same workspace may post to (repeatable)
        #[arg(long = "open-handle", value_name = "NAME")]
        open_handles: Vec<String>,
        /// Object kind this app can open via deep links (e.g. audio-project, board; repeatable)
        #[arg(long = "opens", value_name = "KIND")]
        opens: Vec<String>,
        /// Trigger phrase describing when agents should use this app (repeatable)
        #[arg(long = "when", value_name = "PHRASE")]
        when: Vec<String>,
        /// CLI command agents use to drive this app (e.g. vs)
        #[arg(long = "cli", value_name = "CMD")]
        cli: Option<String>,
        /// Relative path inside the app directory to the runnable CLI script (e.g. cli/stroika.mjs; requires --cli)
        #[arg(long = "cli-entry", value_name = "PATH", requires = "cli")]
        cli_entry: Option<String>,
        /// Optional runtime for --cli-entry (node, python, python3, bun, bash, sh, pwsh; inferred from extension if omitted)
        #[arg(long = "cli-runtime", value_name = "RUNTIME", requires = "cli_entry")]
        cli_runtime: Option<String>,
        /// Help command for the app CLI (e.g. "vs --help"; requires --cli)
        #[arg(long = "cli-help", value_name = "CMD", requires = "cli")]
        cli_help: Option<String>,
        /// Optional mem skill slug teaching agents how to drive this app (e.g. video-studio)
        #[arg(long = "skill", value_name = "SLUG")]
        skill: Option<String>,
        /// Command executable for a managed local app backend supervised by Domios (conflicts with --url)
        #[arg(long = "backend-cmd", value_name = "CMD", conflicts_with = "url")]
        backend_cmd: Option<String>,
        /// Argument passed to the managed backend command (repeatable; requires --backend-cmd)
        #[arg(
            long = "backend-arg",
            value_name = "ARG",
            requires = "backend_cmd",
            allow_hyphen_values = true
        )]
        backend_args: Vec<String>,
        /// URL path prefix proxied to the managed backend in --dir mode (default: /api; requires --backend-cmd)
        #[arg(long = "backend-mount", value_name = "MOUNT", requires = "backend_cmd")]
        backend_mount: Option<String>,
        /// Optional HTTP readiness probe path on the managed backend (e.g. /api/health; requires --backend-cmd)
        #[arg(long = "backend-health", value_name = "PATH", requires = "backend_cmd")]
        backend_health: Option<String>,
    },
    /// Launch or focus a saved Workspace App in its tab, team, or general scope
    Launch {
        /// Saved Workspace App slug
        slug: String,
        /// Optional page URL to open when launching a native surface app (e.g. browser)
        #[arg(long, value_name = "URL")]
        url: Option<String>,
        /// Target app scope (tab, team, or general)
        #[arg(long, value_enum, value_name = "SCOPE")]
        scope: Option<AppScopeArg>,
        /// Team ID when --scope team (defaults to the calling tab's team)
        #[arg(long, value_name = "TEAM_ID")]
        team: Option<String>,
        /// Tab ID when --scope tab (defaults to the calling tab)
        #[arg(long, value_name = "TAB_ID")]
        tab: Option<String>,
        /// Optional workspace ID
        #[arg(long, value_name = "ID")]
        workspace: Option<String>,
    },
    /// Open or focus an installed Workspace App in scope on a specific object (delivers { object, payload } on the 'open' handle)
    #[command(
        name = "open-link",
        after_help = "Examples:\n  domios app open-link audio-studio --object proj_123\n  domios app open-link canvas --object brd_1a2b3c4d --scope team\n  domios app open-link audio-studio --object proj_123 --payload '{\"clip\":\"intro\"}'"
    )]
    OpenLink {
        /// Installed Workspace App slug to open or focus
        slug: String,
        /// Target object identifier delivered to the app
        #[arg(long, value_name = "ID")]
        object: String,
        /// Optional JSON payload delivered alongside the object
        #[arg(long, allow_hyphen_values = true, value_name = "JSON")]
        payload: Option<String>,
        /// Optional target handle name (defaults to 'open')
        #[arg(long, value_name = "NAME")]
        handle: Option<String>,
        /// Target app scope (tab, team, or general)
        #[arg(long, value_enum, value_name = "SCOPE")]
        scope: Option<AppScopeArg>,
        /// Team ID when --scope team (defaults to the calling tab's team)
        #[arg(long, value_name = "TEAM_ID")]
        team: Option<String>,
        /// Tab ID when --scope tab (defaults to the calling tab)
        #[arg(long, value_name = "TAB_ID")]
        tab: Option<String>,
        /// Optional workspace ID
        #[arg(long, value_name = "ID")]
        workspace: Option<String>,
    },
    /// Show or change the local development source of an app
    Source {
        /// Workspace App slug
        slug: String,
        /// Directory containing the app payload
        #[arg(long, conflicts_with = "released", value_name = "DIR")]
        dir: Option<String>,
        /// Return to the released source
        #[arg(long)]
        released: bool,
    },
    /// Fork a core or plugin-bundled app into a local copy that replaces it everywhere (owner only; from an agent this asks the owner to approve)
    Fork {
        /// Bundled Workspace App slug to fork
        slug: String,
        /// Launch the fork into General right away (owner only)
        #[arg(long)]
        launch: bool,
    },
    /// Delete the owner's fork of a bundled app and fall back to the bundled app (owner only)
    Unfork {
        /// Forked bundled Workspace App slug
        slug: String,
    },
    /// Permanently delete a local saved app, its running instances and data, when the user asks (owner or General; bundled apps are refused)
    Delete {
        /// Local saved Workspace App slug
        slug: String,
        /// Confirm the permanent deletion
        #[arg(long, required = true)]
        confirm: bool,
    },
    /// Export a saved, core, or bundled Workspace App to a portable .domapp archive
    Export {
        /// Workspace App slug to export
        slug: String,
        /// Output .domapp file path (defaults to ./<slug>.domapp)
        #[arg(long, value_name = "FILE")]
        out: Option<String>,
        /// Optional workspace ID to help locate legacy saved apps
        #[arg(long, value_name = "ID")]
        workspace: Option<String>,
    },
    /// Preview or import a portable .domapp Workspace App package
    Import {
        /// Path to the .domapp archive file
        file: String,
        /// Optional slug override for the imported app
        #[arg(long = "slug", value_name = "NEW")]
        new_slug: Option<String>,
        /// Target app scope (tab, team, or general)
        #[arg(long, value_enum, value_name = "SCOPE")]
        scope: Option<AppScopeArg>,
        /// Team ID when --scope team (defaults to the calling tab's team)
        #[arg(long, value_name = "TEAM_ID")]
        team: Option<String>,
        /// Tab ID when --scope tab (defaults to the calling tab)
        #[arg(long, value_name = "TAB_ID")]
        tab: Option<String>,
        /// Optional workspace ID
        #[arg(long, value_name = "ID")]
        workspace: Option<String>,
        /// Launch the imported app immediately into the target scope
        #[arg(long)]
        launch: bool,
        /// Confirm and install the package (including packages with setup or backend host commands)
        #[arg(long)]
        yes: bool,
    },
    /// Install an official channel app in one step, or add a saved Workspace App into a tab, team, or general scope
    Install {
        /// Workspace App slug (installed catalog slug or official channel app slug)
        slug: String,
        /// Target scope to install the app into (tab, team, or general; defaults to general)
        #[arg(long, value_enum, value_name = "SCOPE")]
        scope: Option<AppScopeArg>,
        /// Team ID when --scope team (defaults to the calling tab's team)
        #[arg(long, value_name = "TEAM_ID")]
        team: Option<String>,
        /// Tab ID when --scope tab (defaults to the calling tab)
        #[arg(long, value_name = "TAB_ID")]
        tab: Option<String>,
        /// Approve consent when installing an official channel app that runs a backend or requests host permissions from an owner shell
        #[arg(long)]
        yes: bool,
    },
    /// Save a running ephemeral Workspace App into the persistent global Apps catalog
    Save {
        /// Running app ID (e.g. app_1a2b3c4d)
        app_id: String,
        /// Optional slug override ([a-z0-9-])
        #[arg(long, value_name = "SLUG")]
        slug: Option<String>,
        /// Optional display title override
        #[arg(long, value_name = "TITLE")]
        title: Option<String>,
        /// Optional description override
        #[arg(long, value_name = "DESC")]
        description: Option<String>,
        /// Optional icon override
        #[arg(long, value_name = "ICON")]
        icon: Option<String>,
        /// Optional open handle names (or '*') to persist (repeatable; omitted keeps current open handles)
        #[arg(long = "open-handle", value_name = "NAME")]
        open_handles: Vec<String>,
        /// Object kinds this app can open via deep links (repeatable; omitted keeps existing)
        #[arg(long = "opens", value_name = "KIND")]
        opens: Vec<String>,
        /// Trigger phrases describing when agents should use this app (repeatable; omitted keeps existing)
        #[arg(long = "when", value_name = "PHRASE")]
        when: Vec<String>,
        /// CLI command agents use to drive this app (e.g. vs; omitted keeps existing)
        #[arg(long = "cli", value_name = "CMD")]
        cli: Option<String>,
        /// Relative path inside the app directory to the runnable CLI script (e.g. cli/stroika.mjs; requires --cli)
        #[arg(long = "cli-entry", value_name = "PATH", requires = "cli")]
        cli_entry: Option<String>,
        /// Optional runtime for --cli-entry (node, python, python3, bun, bash, sh, pwsh; inferred from extension if omitted)
        #[arg(long = "cli-runtime", value_name = "RUNTIME", requires = "cli_entry")]
        cli_runtime: Option<String>,
        /// Help command for the app CLI (e.g. "vs --help"; requires --cli)
        #[arg(long = "cli-help", value_name = "CMD", requires = "cli")]
        cli_help: Option<String>,
        /// Mem skill slug teaching agents how to drive this app (omitted keeps existing)
        #[arg(long = "skill", value_name = "SLUG")]
        skill: Option<String>,
    },
    /// Update declared open handles on a running Workspace App live
    Handles {
        /// Running app ID (e.g. app_1a2b3c4d)
        app_id: String,
        /// Open handle name (or '*') that other tabs in the same workspace may post to (repeatable)
        #[arg(long = "open-handle", value_name = "NAME", conflicts_with = "clear")]
        open_handles: Vec<String>,
        /// Clear all open handles (restricts posting back to controller and owner only)
        #[arg(long, conflicts_with = "open_handles")]
        clear: bool,
    },
    /// Deliver a JSON message payload to a running Workspace App via window.domios.onMessage / onHandle
    Post {
        /// Running app ID (e.g. app_1a2b3c4d)
        app_id: String,
        /// Optional named handle to target (required for non-controlling same-workspace tabs)
        #[arg(long, value_name = "NAME")]
        handle: Option<String>,
        /// JSON payload string delivered to the app
        #[arg(allow_hyphen_values = true, value_name = "JSON")]
        payload: String,
    },
    /// Read the latest JSON state snapshot published by a running Workspace App
    State {
        /// Running app ID (e.g. app_1a2b3c4d)
        app_id: String,
    },
    /// Inspect a running Workspace App's live UI as a bounded accessibility outline (read-only)
    #[command(
        after_help = "Examples:\n  domios app inspect app_1a2b3c4d\n  domios app inspect canvas --within slot-S03 --depth 4 --max-lines 80\n  domios app inspect canvas --json"
    )]
    Inspect {
        /// Running app ID (e.g. app_1a2b3c4d) or unambiguous running app slug (e.g. canvas)
        #[arg(value_name = "APP")]
        app: String,
        /// Scope snapshot to a subtree matching data-agent-id (e.g. slot-S03) or role:name (e.g. region:Timeline)
        #[arg(long, value_name = "SELECTOR")]
        within: Option<String>,
        /// Maximum expanded tree depth (1..=20, default: 6)
        #[arg(long, value_name = "N")]
        depth: Option<usize>,
        /// Maximum outline lines / node budget (1..=500, default: 120)
        #[arg(long = "max-lines", value_name = "N")]
        max_lines: Option<usize>,
    },
    /// Trigger a cache-busted reload of a running Workspace App iframe (restarts managed backend if configured)
    Reload {
        /// Running app ID (e.g. app_1a2b3c4d)
        app_id: String,
    },
    /// Dock a running Workspace App into a layout zone (top, right, bottom, or bottom-right)
    Dock {
        /// Running app ID (e.g. app_1a2b3c4d)
        app_id: String,
        /// Target dock zone (top, right, bottom, or bottom-right; alias: corner)
        #[arg(long, value_enum, default_value_t = AppDockZoneArg::Right, value_name = "ZONE")]
        zone: AppDockZoneArg,
    },
    /// Undock a running Workspace App to a full tab or floating window
    Undock {
        /// Running app ID (e.g. app_1a2b3c4d)
        app_id: String,
        /// Destination mode after undocking (tab or floating)
        #[arg(long = "to", value_enum, default_value_t = AppUndockTargetArg::Tab, value_name = "TARGET")]
        target: AppUndockTargetArg,
    },
    /// Focus a running Workspace App (reopening its dock zone if collapsed)
    Focus {
        /// Running app ID (e.g. app_1a2b3c4d)
        app_id: String,
    },
    /// Run a Workspace App's declared CLI entry script bound to its running instance
    #[command(
        after_help = "Note: `--instance <APP_ID>` is consumed by Domios right after `<SLUG>`; place `--` before app arguments if the app CLI itself accepts `--instance`.\n\nExamples:\n  domios app run stroika status\n  domios app run stroika march loc_1_5\n  domios app run stroika --instance app_1a2b3c4d -- status --json"
    )]
    Run {
        /// Saved or installed Workspace App slug (e.g. stroika)
        #[arg(value_name = "SLUG")]
        slug: String,
        /// Explicit running instance ID (e.g. app_1a2b3c4d) consumed right after <SLUG> when multiple instances match
        #[arg(long, value_name = "APP_ID")]
        instance: Option<String>,
        /// Arguments forwarded unchanged to the app's CLI entry script
        #[arg(
            trailing_var_arg = true,
            allow_hyphen_values = true,
            value_name = "ARGS"
        )]
        args: Vec<String>,
    },
    /// Show recent stdout/stderr logs captured from a running Workspace App's managed backend
    Logs {
        /// Running app ID (e.g. app_1a2b3c4d)
        app_id: String,
        /// Number of most recent log lines to return (1..=200)
        #[arg(long, default_value_t = 100, value_name = "N")]
        tail: usize,
    },
    /// Print the bundled SKILL.md documentation for an installed Workspace App (core, bundled, imported, or fork)
    #[command(after_help = "Examples:\n  domios app docs canvas\n  domios app docs canvas --json")]
    Docs {
        /// Installed Workspace App slug
        slug: String,
    },
    /// List declared chat embed views and parameter schemas for an installed Workspace App
    #[command(
        after_help = "Examples:\n  domios app embeds canvas\n  domios app embeds video-studio --json"
    )]
    Embeds {
        /// Installed Workspace App slug
        slug: String,
    },
    /// Close a running Workspace App (stops managed backend and wipes managed ephemeral directories when unsaved)
    Close {
        /// Running app ID (e.g. app_1a2b3c4d)
        app_id: String,
    },
    /// Show or safely change the Workspace Apps folder (owner or local General on owner request)
    #[command(
        after_help = "Examples:\n  domios app root show\n  domios app root set /path/to/domios-apps\n  domios app root set --default"
    )]
    Root {
        #[command(subcommand)]
        action: AppRootAction,
    },
}
