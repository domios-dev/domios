use clap::Subcommand;

#[derive(Subcommand)]
pub enum PlanTaskAction {
    /// Extend this Worker's declared edit files; overlapping live ownership is refused
    ExtendFiles {
        plan_id: Option<String>,
        task_id: Option<String>,
        #[arg(long = "edit-file", value_name = "PATH", required = true)]
        edit: Vec<String>,
    },
    /// Replace structured task context files (relative paths resolve against the Worker cwd)
    Files {
        plan_id: String,
        task_id: String,
        #[arg(long = "edit-file", value_name = "PATH")]
        edit: Vec<String>,
        #[arg(long = "read-file", value_name = "PATH")]
        read: Vec<String>,
    },
    /// List a plan's tasks, optionally filtered by status
    List {
        plan_id: Option<String>,
        #[arg(
            long,
            help = "Task status: pending | in_progress | in_review | blocked | paused | done | cancelled"
        )]
        status: Option<String>,
        #[arg(long, help = "Include paused, done, and cancelled tasks")]
        all: bool,
    },
    /// Show one task in the plan with full detail (body, criteria, test_plan, correctness, executor_role, sections)
    #[command(
        after_help = "Pass the plan id first and the task id second as positional arguments:\n  domios plan task show pl_example task_example\n  domios plan task show pl_example task_example --siblings\nUse ids from domios plan list and domios plan task list <PLAN_ID>.\nThere is no --plan option on this command."
    )]
    Show {
        /// Plan containing the task (first positional argument).
        plan_id: String,
        /// Task to inspect (second positional argument).
        task_id: String,
        #[arg(long, help = "List sibling tasks (open-only unless --all)")]
        siblings: bool,
        #[arg(long, help = "With --siblings, include done/cancelled tasks")]
        all: bool,
    },
    /// Split a task into dispatchable child tasks
    Split {
        plan_id: String,
        task_id: String,
        #[arg(
            long = "child",
            allow_hyphen_values = true,
            conflicts_with = "from_file"
        )]
        children: Vec<String>,
        #[arg(long = "from-file", value_name = "PATH", conflicts_with = "children")]
        from_file: Option<String>,
    },
    /// Add a task to a plan (carries model/why routing + quality fields)
    #[command(
        after_help = "Example: domios plan task add <plan> --name <task> --personality Ada --executor-role Engineer --role-guidance <guidance>"
    )]
    Add {
        plan_id: String,
        #[arg(long, allow_hyphen_values = true, default_value = "")]
        name: String,
        #[arg(long = "type", allow_hyphen_values = true)]
        kind: Option<String>,
        #[arg(
            long,
            help = "Section selectors; omission uses area matching or the plan's sole section"
        )]
        sections: Option<String>,
        #[arg(
            long,
            allow_hyphen_values = true,
            help = "Provider:model, model id, or bare provider resolved at dispatch"
        )]
        model: Option<String>,
        #[arg(
            long,
            allow_hyphen_values = true,
            help = "Routing rationale; stored as model_rationale in task JSON."
        )]
        why: Option<String>,
        #[arg(
            long,
            value_name = "PATH",
            help = "Routing rationale; stored as model_rationale in task JSON."
        )]
        why_file: Option<String>,
        #[arg(long = "criterion", allow_hyphen_values = true)]
        criterion: Vec<String>,
        #[arg(
            long = "criterion-file",
            value_name = "PATH",
            help = "Read acceptance criteria from a file: a JSON string array, or one criterion per line. Appends to --criterion"
        )]
        criterion_file: Option<String>,
        #[arg(
            long = "external-ref",
            value_name = "URL_OR_REPO#NUMBER",
            help = "GitHub issue reference; repeatable. Accepts a full issue URL or owner/repository#number"
        )]
        external_ref: Vec<String>,
        #[arg(long, allow_hyphen_values = true)]
        test_plan: Option<String>,
        #[arg(long, value_name = "PATH")]
        test_plan_file: Option<String>,
        #[arg(long, allow_hyphen_values = true)]
        qa_plan: Option<String>,
        #[arg(long, value_name = "PATH")]
        qa_plan_file: Option<String>,
        #[arg(long, allow_hyphen_values = true)]
        correctness: Option<String>,
        #[arg(long, value_name = "PATH")]
        correctness_file: Option<String>,
        #[arg(long, allow_hyphen_values = true)]
        body: Option<String>,
        #[arg(long, value_name = "PATH")]
        body_file: Option<String>,
        #[arg(
            long,
            allow_hyphen_values = true,
            help = "REQUIRED: initial worker conditioning. Presence alone is the machine contract; prose quality is a human judgment"
        )]
        role_guidance: Option<String>,
        #[arg(
            long,
            value_name = "PATH",
            help = "Read required initial worker conditioning from a file"
        )]
        role_guidance_file: Option<String>,
        #[arg(
            long = "executor-role",
            default_value = "",
            allow_hyphen_values = true,
            help = "REQUIRED: who executes this task. Specialization scoping what surface they own, e.g. rust-backend-dev, frontend-dev, docs-sync. Presence is the contract; no vocabulary is enforced"
        )]
        executor_role: String,
        #[arg(
            long,
            allow_hyphen_values = true,
            value_name = "ONE_WORD_PERSONA",
            required = true,
            value_parser = codeterm_types::plan::validate_executor_name,
            help = "Required executor persona, for example --personality Ada; one word made only of letters"
        )]
        personality: String,
        #[arg(long, allow_hyphen_values = true)]
        intent: Option<String>,
        #[arg(long, value_name = "PATH")]
        intent_file: Option<String>,
        #[arg(
            long,
            value_parser = parse_task_add_execution_intent,
            help = "Classifies whether this task changes the repository; dispatch uses read_only | mutating instead"
        )]
        execution_intent: Option<String>,
        #[arg(long)]
        parent: Option<String>,
        #[arg(
            long = "depends-on",
            value_name = "TASK_ID_OR_HANDLE",
            help = "Task this one waits on; repeatable. Accepts a full task id (task_xxxxxx), a unique id prefix, a task handle (see --handle), or a task key (COD-12)"
        )]
        depends_on: Vec<String>,
        #[arg(long = "assign-tab", value_name = "TAB")]
        assign_tab: Option<String>,
        #[arg(long)]
        workspace_id: Option<String>,
        #[arg(long)]
        workspace_name: Option<String>,
        #[arg(long)]
        worktree: Option<String>,
        #[arg(long)]
        branch: Option<String>,
        #[arg(long)]
        base: Option<String>,
        #[arg(long)]
        destination: Option<String>,
        #[arg(long)]
        cleanup_status: Option<String>,
        #[arg(long = "cleanup-hint", allow_hyphen_values = true)]
        cleanup_hints: Vec<String>,
        #[arg(long)]
        group: Option<String>,
        #[arg(long)]
        priority: Option<String>,
        #[arg(long = "tag")]
        tags: Vec<String>,
        #[arg(long)]
        primary: Option<String>,
        #[arg(long)]
        handle: Option<String>,
        #[arg(long)]
        force: bool,
        #[arg(long)]
        loop_from: Option<String>,
    },
    /// Update task metadata, status, quality fields, or lane assignment
    Update {
        plan_id: Option<String>,
        task_id: Option<String>,
        #[arg(long, allow_hyphen_values = true)]
        name: Option<String>,
        #[arg(long = "type", allow_hyphen_values = true)]
        kind: Option<String>,
        #[arg(long, allow_hyphen_values = true)]
        model: Option<String>,
        #[arg(
            long,
            value_name = "TIER",
            help = "Provider-declared service tier for this launch"
        )]
        speed: Option<String>,
        #[arg(
            long,
            allow_hyphen_values = true,
            help = "Routing rationale; stored as model_rationale in task JSON."
        )]
        why: Option<String>,
        #[arg(
            long,
            value_name = "PATH",
            help = "Routing rationale; stored as model_rationale in task JSON."
        )]
        why_file: Option<String>,
        #[arg(
            long,
            help = "Task status: pending | in_progress | in_review | blocked | paused | done | cancelled"
        )]
        status: Option<String>,
        #[arg(long, allow_hyphen_values = true)]
        status_label: Option<String>,
        #[arg(long, allow_hyphen_values = true)]
        body: Option<String>,
        #[arg(long, value_name = "PATH")]
        body_file: Option<String>,
        #[arg(
            long,
            allow_hyphen_values = true,
            help = "Replace initial worker conditioning. Cannot be emptied; presence alone is the machine contract"
        )]
        role_guidance: Option<String>,
        #[arg(long, value_name = "PATH")]
        role_guidance_file: Option<String>,
        #[arg(
            long = "executor-role",
            allow_hyphen_values = true,
            help = "Replace the executor role. Cannot be emptied: an update carrying a blank value is refused"
        )]
        executor_role: Option<String>,
        #[arg(
            long,
            allow_hyphen_values = true,
            help = "Executor persona name, e.g. Alex, Emma, Leo"
        )]
        personality: Option<String>,
        #[arg(long, allow_hyphen_values = true)]
        intent: Option<String>,
        #[arg(long, value_name = "PATH")]
        intent_file: Option<String>,
        #[arg(long)]
        sections: Option<String>,
        #[arg(
            long = "criterion",
            allow_hyphen_values = true,
            help = "Add an acceptance criterion; repeatable. Appends to the existing array by default — pass --replace-criteria to replace it wholesale instead"
        )]
        criterion: Vec<String>,
        #[arg(
            long = "criterion-file",
            value_name = "PATH",
            help = "Read acceptance criteria from a file: a JSON string array, or one criterion per line. Appends to --criterion, subject to the same --replace-criteria semantics"
        )]
        criterion_file: Option<String>,
        #[arg(
            long = "replace-criteria",
            help = "Replace the whole acceptance-criteria array with --criterion/--criterion-file instead of appending to it. Destructive: reports before/after counts"
        )]
        replace_criteria: bool,
        #[arg(
            long = "external-ref",
            value_name = "URL_OR_REPO#NUMBER",
            help = "GitHub issue reference to add; repeatable. Accepts a full issue URL or owner/repository#number"
        )]
        external_ref: Vec<String>,
        #[arg(long, allow_hyphen_values = true)]
        test_plan: Option<String>,
        #[arg(long, value_name = "PATH")]
        test_plan_file: Option<String>,
        #[arg(long, allow_hyphen_values = true)]
        qa_plan: Option<String>,
        #[arg(long, value_name = "PATH")]
        qa_plan_file: Option<String>,
        #[arg(long, allow_hyphen_values = true)]
        correctness: Option<String>,
        #[arg(long, value_name = "PATH")]
        correctness_file: Option<String>,
        #[arg(long)]
        parent: Option<String>,
        #[arg(
            long = "depends-on",
            value_name = "TASK_ID_OR_HANDLE",
            conflicts_with = "clear_dependencies",
            help = "Add a dependency; repeatable. Appends to existing dependencies (dedup). Accepts a full task id (task_xxxxxx), a unique id prefix, a task handle, or a task key (COD-12). Use --replace-dependencies for wholesale replacement"
        )]
        depends_on: Vec<String>,
        #[arg(
            long = "remove-dependency",
            value_name = "TASK_ID_OR_HANDLE",
            conflicts_with = "clear_dependencies",
            help = "Remove a specific dependency edge; repeatable. Applied after --depends-on additions"
        )]
        remove_dependency: Vec<String>,
        #[arg(
            long = "replace-dependencies",
            conflicts_with = "clear_dependencies",
            help = "Replace the whole dependency set with --depends-on instead of appending"
        )]
        replace_dependencies: bool,
        #[arg(long = "clear-dependencies")]
        clear_dependencies: bool,
        #[arg(long = "tab", value_name = "TAB")]
        tab: Option<String>,
        #[arg(long)]
        workspace_id: Option<String>,
        #[arg(long)]
        workspace_name: Option<String>,
        #[arg(long)]
        worktree: Option<String>,
        #[arg(long)]
        branch: Option<String>,
        #[arg(long)]
        base: Option<String>,
        #[arg(long)]
        destination: Option<String>,
        #[arg(long)]
        cleanup_status: Option<String>,
        #[arg(long = "cleanup-hint", allow_hyphen_values = true)]
        cleanup_hints: Vec<String>,
        #[arg(long)]
        group: Option<String>,
        #[arg(long)]
        priority: Option<String>,
        #[arg(long = "tag")]
        tags: Vec<String>,
        /// Remove an exact tag after additions; repeatable
        #[arg(long = "untag", value_name = "TAG")]
        remove_tags: Vec<String>,
        #[arg(long)]
        primary: Option<String>,
        #[arg(long)]
        handle: Option<String>,
    },
    /// Replace facet/topic tags and regenerate the task handle
    Retag {
        plan_id: String,
        task_id: String,
        #[arg(long = "tag")]
        tags: Vec<String>,
        #[arg(long)]
        primary: Option<String>,
    },
    /// Close a task from any lifecycle state. The authenticated Plan Orchestrator overrides worker owner-epoch drift; open subtasks still block
    Close {
        plan_id: String,
        task_id: Option<String>,
        #[arg(long, allow_hyphen_values = true)]
        result: Option<String>,
        #[arg(long, value_name = "PATH")]
        result_file: Option<String>,
        #[arg(long)]
        mesh: Option<String>,
    },
    /// Assign a task to a tab (exports CODETERM_TASK_ID to that tab)
    Assign {
        plan_id: String,
        task_id: Option<String>,
        #[arg(long = "tab", value_name = "TAB")]
        tab: String,
        #[arg(long, alias = "peer")]
        mesh: Option<String>,
    },
    /// Spawn a worker, assign the task, and deliver its brief in one atomic call
    Dispatch {
        plan_id: String,
        task_id: Option<String>,
        #[arg(long, help = "Agent provider to spawn (e.g. claude, codex, opencode)")]
        agent: Option<String>,
        #[arg(
            long = "authorized-gate",
            value_name = "GATE",
            allow_hyphen_values = true,
            help = "Gate token the worker may claim as executed; repeatable"
        )]
        authorized_gates: Vec<String>,
        #[arg(
            long = "canonical-writer",
            help = "Opt this mutating Worker into the canonical checkout as its one exclusive writer; never inferred; needs a git repository with a commit"
        )]
        canonical_writer: bool,
        #[arg(
            long,
            value_parser = ["shared", "lane"],
            conflicts_with = "canonical_writer",
            help = "Mutating placement: shared (declared disjoint edit files; the only placement in a project folder without git) or lane (isolated worktree; needs git history)"
        )]
        placement: Option<String>,
        #[arg(
            long = "role",
            value_parser = crate::args::agent::parse_role_name,
            help = "Team-registered or builtin Worker role; managers and unknown names refuse. Omitted uses the Team's worker default. The task's executor_role is unchanged"
        )]
        role: Option<crate::args::agent::RoleName>,
        #[arg(long, allow_hyphen_values = true)]
        model: Option<String>,
        #[arg(
            long = "profile",
            value_name = "ID",
            help = "ACP launch profile declared by the provider"
        )]
        launch_profile: Option<String>,
        #[arg(
            long,
            value_name = "TIER",
            help = "Provider-declared service tier for this launch"
        )]
        speed: Option<String>,
        #[arg(
            long,
            allow_hyphen_values = true,
            help = "Worker tab description (defaults to a short summary of the task name)"
        )]
        description: Option<Vec<String>>,
        #[arg(
            long = "reasoning-effort",
            help = "Selected-model reasoning effort; provider fallback applies without per-model levels (rejected if unsupported)"
        )]
        reasoning_effort: Option<String>,
        #[arg(
            long = "parent-tab",
            help = "Parent tab override (defaults to the caller tab)"
        )]
        parent: Option<String>,
        #[arg(long)]
        workspace: Option<String>,
        #[arg(long)]
        cwd: Option<String>,
        #[arg(
            long = "execution-intent",
            value_parser = ["read_only", "mutating"],
            help = "Explicit task intent; mutating work reports the advisory provider allowance"
        )]
        execution_intent: String,
        /// Explicit OS confinement for this launch; Workers default to full access.
        #[arg(long, value_parser = ["read-only", "workspace-write"])]
        sandbox: Option<String>,
        #[arg(
            long = "provider-reserve-pct",
            default_value_t = 0.0,
            help = "Advisory provider allowance reserve for mutating work: below it, or when exhausted, the receipt carries a provider_allowance_low warning; never blocks (0 = warn only when exhausted)"
        )]
        provider_reserve_pct: f32,
        #[arg(
            long,
            value_name = "TARGET",
            num_args = 0..=1,
            default_missing_value = "auto",
            help = "Target an existing Domios cloud machine by ID, name, or auto (reuse awake or wake sleeping)"
        )]
        cloud: Option<String>,
    },
    /// Acknowledge a remote Worker attempt on the origin plan
    RemoteAck {
        plan_id: String,
        task_id: String,
        attempt_id: String,
    },
    /// Persist a remote Worker's in-review report on the origin plan
    RemoteReport {
        plan_id: String,
        task_id: String,
        attempt_id: String,
        #[arg(long, allow_hyphen_values = true)]
        message: Option<String>,
        #[arg(long, value_name = "PATH")]
        message_file: Option<String>,
        #[arg(long)]
        sha: Option<String>,
        #[arg(long = "changed-file")]
        changed_files: Vec<String>,
        #[arg(long)]
        test_cmd: Option<String>,
        #[arg(long)]
        test_result: Option<String>,
        #[arg(long)]
        skipped: Option<String>,
    },
    /// Fetch a reviewed remote lane through its paired peer and merge it into the origin checkout
    MergeRemoteLane {
        plan_id: String,
        task_id: String,
        attempt_id: String,
    },
    /// List execution attempts for a plan task
    Attempts { plan_id: String, task_id: String },
    /// Show one execution attempt for a plan task
    Attempt {
        plan_id: String,
        task_id: String,
        attempt_id: String,
    },
    /// Attach a file to a plan task
    Attach {
        plan_id: String,
        task_id: String,
        #[arg(value_name = "PATH")]
        file: String,
    },
    /// Respawn a worker from one prior attempt, inheriting its recorded execution intent and provider/model.
    Respawn {
        #[arg(long, value_parser = crate::args::agent::parse_role_name, help = "Worker role override; inherits the source attempt when omitted")]
        role: Option<crate::args::agent::RoleName>,
        plan_id: String,
        task_id: String,
        #[arg(long)]
        attempt: String,
        #[arg(long)]
        provider: Option<String>,
        #[arg(long)]
        model: Option<String>,
        #[arg(
            long = "profile",
            value_name = "ID",
            help = "ACP launch profile; inherits the source attempt when omitted and the provider stays the same"
        )]
        launch_profile: Option<String>,
        #[arg(long)]
        reasoning_effort: Option<String>,
        #[arg(
            long,
            value_name = "TIER",
            help = "Provider-declared service tier for this launch"
        )]
        speed: Option<String>,
        #[arg(long)]
        parent: Option<String>,
        #[arg(long)]
        workspace: Option<String>,
        #[arg(long)]
        title: Option<String>,
    },
    /// Adopt a sealed handoff checkpoint into this authenticated Worker tab
    AdoptCheckpoint { plan_id: String, task_id: String },
    /// Link a task to one or more plan sections (CSV)
    Link {
        plan_id: String,
        task_id: String,
        #[arg(long)]
        sections: String,
    },
    /// Preview or apply automatic section links for unlinked tasks (--apply)
    Relink {
        plan_id: String,
        #[arg(long)]
        apply: bool,
    },
    /// Remove a task from the plan, or --all to reset generated tasks
    Rm {
        plan_id: String,
        task_id: Option<String>,
        #[arg(long)]
        all: bool,
        #[arg(long)]
        yes: bool,
    },
}

fn parse_task_add_execution_intent(value: &str) -> Result<String, String> {
    match value {
        "repository_mutation" | "non_repository" => Ok(value.to_string()),
        _ => Err(format!(
            "invalid execution intent for `plan task add`; use repository_mutation or non_repository. `{value}` belongs to `plan task dispatch` (read_only | mutating)."
        )),
    }
}

#[cfg(test)]
mod tests;
