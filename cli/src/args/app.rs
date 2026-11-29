use clap::Subcommand;

#[derive(Subcommand)]
pub enum AppAction {
    /// Quit the exact local application after successful server cleanup and observed exits
    Quit {
        #[arg(long, required = true)]
        exact: bool,
    },
    /// List active running apps and saved Workspace Apps
    List {
        /// Filter by workspace ID (defaults to the caller's workspace)
        #[arg(long, value_name = "ID")]
        workspace: Option<String>,
    },
    /// Open an ephemeral or saved Workspace App from a directory or local URL
    Open {
        /// Display title shown in the Workspace sidebar and app header
        #[arg(long, value_name = "TITLE")]
        title: String,
        /// Directory containing static web assets (resolved to an absolute path; omitted allocates a managed ephemeral directory)
        #[arg(long, value_name = "DIR", conflicts_with = "url")]
        dir: Option<String>,
        /// Local loopback dev server URL (http://127.0.0.1:<port> or http://localhost:<port>)
        #[arg(long, value_name = "LOCAL_URL", conflicts_with = "dir")]
        url: Option<String>,
        /// HTML entry file inside the app directory (default: index.html)
        #[arg(long, value_name = "FILE", conflicts_with = "url")]
        entry: Option<String>,
        /// Optional short description of the app
        #[arg(long, value_name = "DESC")]
        description: Option<String>,
        /// Optional icon key (e.g. gamepad, box, film, sparkles, layout)
        #[arg(long, value_name = "ICON")]
        icon: Option<String>,
        /// Persist the app into the workspace's saved Apps shelf immediately
        #[arg(long)]
        save: bool,
        /// Stable lowercase slug ([a-z0-9-]) for a saved Workspace App
        #[arg(long, value_name = "SLUG")]
        slug: Option<String>,
        /// Owning workspace ID (defaults to the calling tab's workspace)
        #[arg(long, value_name = "ID")]
        workspace: Option<String>,
        /// Declare an open handle name (or '*') that other tabs in the same workspace may post to (repeatable)
        #[arg(long = "open-handle", value_name = "NAME")]
        open_handles: Vec<String>,
    },
    /// Launch a saved Workspace App by slug
    Launch {
        /// Saved Workspace App slug
        slug: String,
        /// Owning workspace ID (defaults to the calling tab's workspace)
        #[arg(long, value_name = "ID")]
        workspace: Option<String>,
    },
    /// Save a running ephemeral Workspace App into the workspace's persistent Apps shelf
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
        /// Optional open handle names (or '*') to persist (repeatable; omitted keeps current open handles)
        #[arg(long = "open-handle", value_name = "NAME")]
        open_handles: Vec<String>,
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
    /// Trigger a cache-busted reload of a running Workspace App iframe
    Reload {
        /// Running app ID (e.g. app_1a2b3c4d)
        app_id: String,
    },
    /// Close a running Workspace App (wipes managed ephemeral directories when unsaved)
    Close {
        /// Running app ID (e.g. app_1a2b3c4d)
        app_id: String,
    },
}
