use clap::Subcommand;

#[derive(Subcommand)]
pub enum TeamSpecializationAction {
    /// Show a Team's role specialization bindings or one role's full definition and history
    Show {
        /// Team ID
        team_id: String,
        /// Optional role name to inspect full specialization definition and revision history
        #[arg(long)]
        role: Option<String>,
    },
    /// Bind or revise a Team role's harness specialization with monotonic revision audit
    Revise {
        /// Team ID
        team_id: String,
        /// Registered Team role name (e.g. orchestrator)
        #[arg(long)]
        role: String,
        /// Target harness ID (e.g. rotterdom)
        #[arg(long)]
        harness: String,
        /// Specialization profile ID
        #[arg(long)]
        profile: String,
        /// Provenance: `bundled`, `team`, or `plugin:<plugin-id>`
        #[arg(long)]
        source: String,
        /// Short human-readable summary shown in `domios team show`
        #[arg(long)]
        summary: Option<String>,
        /// UTF-8 JSON or YAML specialization profile file (allowed only when `--source team`), or `-` for stdin
        #[arg(long)]
        profile_file: Option<String>,
        /// Expected current revision number (optimistic concurrency guard)
        #[arg(long)]
        expected_revision: Option<u64>,
        /// Owner-visible reason recorded in the revision audit log
        #[arg(long)]
        reason: Option<String>,
    },
}
