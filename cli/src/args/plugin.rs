use clap::Subcommand;

#[derive(Clone, Subcommand)]
pub enum PluginAction {
    /// List installed plugins.
    List,
    /// Install a plugin by id from channels, or directly from a local folder.
    Install {
        /// Plugin id to install from registered channels.
        id: Option<String>,
        /// Install from a local plugin directory.
        #[arg(long = "from-dir")]
        from_dir: Option<String>,
        /// Rename the installed runtime plugin id, including plugin.json#id.
        #[arg(long = "id-override")]
        id_override: Option<String>,
        /// Disambiguate channel installs when more than one channel offers the id.
        #[arg(long)]
        channel: Option<String>,
    },
    /// Update one installed plugin, or all plugins when id is omitted.
    Update { id: Option<String> },
    /// Update bundled system provider plugins from the official plugin channel.
    #[command(alias = "system-update")]
    UpdateSystem { id: Option<String> },
    /// Remove an installed plugin.
    Remove {
        id: String,
        /// Allow removing a verified/system plugin folder.
        #[arg(long)]
        force: bool,
        /// Also remove plugin-owned downloaded data.
        #[arg(long = "remove-data")]
        remove_data: bool,
    },
    /// Manage plugin channels.
    Channel {
        #[command(subcommand)]
        command: PluginChannelAction,
    },
    /// Show a plugin's agent-facing config and guidance: its config.yaml, settings
    /// schema, secret field presence, configHelp, agent verbs, agent guide, and
    /// installed/configured/reload state.
    Get { id: String },
    /// Configure plugin settings. Non-secret fields use the comment-preserving
    /// config.yaml; secret values are read from stdin and stored in the plugin bucket.
    Config {
        id: String,
        /// Set a field: --set key=value (repeatable).
        #[arg(long = "set", value_name = "KEY=VALUE")]
        set: Vec<String>,
        /// Set a declared secret field from stdin.
        #[arg(
            long = "secret",
            value_name = "FIELD",
            conflicts_with_all = ["set", "values_json", "grant", "revoke"]
        )]
        secret: Option<String>,
        /// Set multiple fields from a JSON object (named --values-json so it does
        /// not collide with the global --json output flag).
        #[arg(long = "values-json", value_name = "JSON")]
        values_json: Option<String>,
        /// Grant a permission, persisted to the plugin's grants.yaml so the
        /// decision survives (e.g. --grant spawn_agents). Repeatable. Takes
        /// effect on the plugin's next reload.
        #[arg(long = "grant", value_name = "PERMISSION")]
        grant: Vec<String>,
        /// Revoke a previously granted permission (repeatable).
        #[arg(long = "revoke", value_name = "PERMISSION")]
        revoke: Vec<String>,
    },
    /// Manage a plugin's exact-host network grants.
    Settings {
        id: String,
        /// Allow a host or host:port for outbound fetch (repeatable).
        #[arg(long = "allow-host", value_name = "HOST[:PORT]")]
        allow_host: Vec<String>,
        /// Remove a user-granted host or host:port (repeatable).
        #[arg(long = "disallow-host", value_name = "HOST[:PORT]")]
        disallow_host: Vec<String>,
    },
    /// Validate a plugin directory without installing it: strict manifest parse
    /// (the daemon's deny-unknown-fields PluginManifest), a real QuickJS load of
    /// the entry script, then a report of which AgentProvider exports plugin.js
    /// implements and which fallbacks serve the rest. Exits non-zero on the
    /// first failure, naming it.
    Validate {
        /// Path to the plugin directory (the folder containing plugin.json).
        dir: String,
    },
    /// Export an installed plugin as a portable `.dompl` package archive.
    Export {
        /// Installed plugin id to export.
        id: String,
        /// Output `.dompl` file path (defaults to `./<id>.dompl` in the current directory).
        #[arg(long, value_name = "FILE")]
        out: Option<String>,
    },
    /// Preview or install a portable `.dompl` plugin package (confirm with `--accept`).
    Import {
        /// Path to the `.dompl` package file.
        file: String,
        /// Confirm and install the validated plugin.
        #[arg(long)]
        accept: bool,
    },
    /// Show, set, or clear the tab that receives a webhook plugin's events.
    ReceiverTarget {
        /// Plugin id that declares a webhook receiver.
        id: String,
        /// Bind this tab id as the receiver target.
        #[arg(long, value_name = "TAB_ID", conflicts_with = "clear")]
        set: Option<String>,
        /// Clear the binding so events return to the General Agent.
        #[arg(long)]
        clear: bool,
    },
    /// Passthrough to a plugin's `onAgentCommand`: `domios plugin <id> <verb>
    /// [args…]`. Routes the reserved `plugin:<id>.<verb>` socket method to the
    /// owning plugin (requires its `agent_commands` grant). Catch-all for any
    /// first token that isn't one of the built-in subcommands above.
    #[command(external_subcommand)]
    Pass(Vec<String>),
}

impl PluginAction {
    // Clap hands the plugin every token after its id, global flags included, so a
    // trailing `--mesh` must be reclaimed here or the verb silently runs locally.
    pub(crate) fn lift_mesh_target(&mut self, mesh: &mut Option<String>) -> Result<(), String> {
        let Self::Pass(parts) = self else {
            return Ok(());
        };
        let mut kept = Vec::with_capacity(parts.len());
        let mut tokens = std::mem::take(parts).into_iter();
        while let Some(token) = tokens.next() {
            if token == "--" {
                kept.push(token);
                kept.extend(tokens);
                break;
            }
            let target = if token == "--mesh" {
                tokens.next()
            } else if let Some(value) = token.strip_prefix("--mesh=") {
                Some(value.to_string())
            } else {
                kept.push(token);
                continue;
            };
            let target = target
                .filter(|target| !target.is_empty() && !target.starts_with('-'))
                .ok_or("--mesh requires a peer name or id")?;
            if mesh.replace(target).is_some() {
                return Err("--mesh was given more than once; name one peer".into());
            }
        }
        *parts = kept;
        Ok(())
    }
}

#[derive(Clone, Subcommand)]
pub enum PluginChannelAction {
    /// Add a local path or git URL channel.
    Add {
        url: String,
        #[arg(long)]
        name: Option<String>,
    },
    /// Register the default marketplace channel (codeterm-plugins) if missing.
    /// Register-only: nothing is installed. Best-effort/offline-tolerant.
    EnsureDefault,
    /// List registered channels.
    List,
    /// Refresh one channel, or all channels when name is omitted.
    Refresh { name: Option<String> },
    /// Compare installed plugins against a channel without installing.
    Diff { name: Option<String> },
    /// Remove a channel cache and registry entry.
    Remove {
        name: String,
        /// Allow removing the protected system channel registration.
        #[arg(long)]
        force: bool,
    },
}
