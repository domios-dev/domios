use clap::Subcommand;

#[derive(Subcommand)]
#[allow(
    clippy::large_enum_variant,
    reason = "Clap command enums keep parsed options inline."
)]
pub enum TaskAction {
    /// List tasks across active plans
    List {
        #[arg(long)]
        active: bool,
        #[arg(long)]
        all: bool,
        #[arg(long)]
        mine: bool,
        #[arg(long)]
        unassigned: bool,
        #[arg(long)]
        workspace: bool,
        #[arg(long)]
        plan: Option<String>,
        #[arg(
            long,
            help = "Task status: pending | in_progress | in_review | blocked | paused | done | cancelled"
        )]
        status: Option<String>,
    },
    /// Show one task with plan and section context
    Show {
        task_id: String,
        #[arg(long, help = "List sibling tasks (open-only unless --all)")]
        siblings: bool,
        #[arg(long, help = "With --siblings, include done/cancelled tasks")]
        all: bool,
    },
    /// Assign the task to the caller's tab
    Take { task_id: String },
    /// Release the task assignment
    Drop { task_id: String },
}

pub use super::canvas::CanvasAction;
