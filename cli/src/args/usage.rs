use clap::{Args, Subcommand, ValueEnum};

#[derive(Subcommand)]
pub enum UsageAction {
    /// Latest usage snapshot (session + weekly %, reset times).
    Latest {
        #[arg(long, default_value = "claude")]
        provider: String,
        #[arg(long)]
        account_id: Option<String>,
    },
    /// End-of-today and end-of-cycle projection based on your historical
    /// rhythm scaled by today's observed pace. Plan-independent (the
    /// rhythm is normalized; today's % anchors the absolute scale).
    Projection {
        #[arg(long, default_value = "claude")]
        provider: String,
        #[arg(long)]
        account_id: Option<String>,
    },
    /// Re-derive KPI token usage from provider transcripts so each response counts once; safe to repeat.
    RebuildLedger,
    /// Read-only gate over the rebuilt usage facts: empty required fields, per-turn duration,
    /// parent = sum of children and anomalous units. Exits 1 on any violation.
    Audit,
    /// Clean analytics history: snapshots the ledger, moves the cutoff forward (to now, or to
    /// --since) for the writers and rebuild to honor, then deletes older usage rows.
    /// Without --since a repeat changes nothing; --since must be later than the current cutoff.
    CleanHistory {
        /// New cutoff: RFC3339 instant or epoch seconds; not in the future.
        #[arg(long, value_parser = parse_since)]
        since: Option<u64>,
    },
    /// Re-read usage from the provider's own quota-free source (never spends quota).
    Refresh {
        #[arg(long, default_value = "claude")]
        provider: String,
        #[arg(long)]
        account_id: Option<String>,
    },
    /// Read-only per-task cell compare report from recorded attempts + KPI.
    /// Machine-local only; never spawns workers or invents dollar costs.
    Compare {
        #[command(flatten)]
        args: CompareArgs,
    },
    /// Read-only Overview Provider→Model→Effort tables (totals + per-task normalized).
    /// Machine-local only; never invents dollar costs. Money stays empty under subscription.
    Overview {
        #[command(flatten)]
        args: OverviewArgs,
    },
    /// Record executor self-minus quality events (never stores message text).
    Quality {
        #[command(subcommand)]
        action: QualityAction,
    },
    /// Open a new Overview work unit on this tab when it has no plan task_id.
    Unit {
        #[command(subcommand)]
        action: UnitAction,
    },
}

#[derive(Subcommand)]
pub enum UnitAction {
    /// Start a new Orchestrator/Main work unit; correction/scolding stays on the current unit.
    New,
}

#[derive(Subcommand)]
pub enum QualityAction {
    /// Persist a countable quality KPI event from the calling session.
    Record {
        #[command(subcommand)]
        action: QualityRecordAction,
    },
}

#[derive(Subcommand)]
pub enum QualityRecordAction {
    /// Record one quality minus on this role×model×effort cell.
    Minus {
        /// Why the inbound counted as a minus.
        #[arg(long, value_enum)]
        reason: QualityMinusReason,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
#[clap(rename_all = "kebab-case")]
pub enum QualityMinusReason {
    Correction,
    Scolding,
}

impl QualityMinusReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Correction => "correction",
            Self::Scolding => "scolding",
        }
    }
}

#[derive(Debug, Clone, Args)]
pub struct CompareArgs {
    /// Inclusive range start (YYYY-MM-DD) in `--tz`.
    #[arg(long)]
    pub from: String,
    /// Inclusive range end (YYYY-MM-DD) in `--tz`.
    #[arg(long)]
    pub to: String,
    /// IANA time zone for the range (default UTC).
    #[arg(long, default_value = "UTC")]
    pub tz: String,
    /// Fairness mode: same-task-id or same-task-class.
    #[arg(long, value_enum, default_value_t = FairnessCli::SameTaskId)]
    pub fairness: FairnessCli,
    /// Task class tag (required with `--fairness same-task-class` unless `--task-class-section`).
    #[arg(long)]
    pub task_class_tag: Option<String>,
    /// Task class section id (required with `--fairness same-task-class` unless `--task-class-tag`).
    #[arg(long)]
    pub task_class_section: Option<String>,
    /// Limit to one plan held on this machine.
    #[arg(long)]
    pub plan: Option<String>,
    /// Limit to these task ids (repeatable). Same-task-id fairness uses the listed units.
    #[arg(long = "task-id")]
    pub task_ids: Vec<String>,
    /// Provider filter. Omit to include every provider.
    #[arg(long)]
    pub provider: Option<String>,
    /// Role filter. Omit to include every role. Pass empty string for the null role key.
    #[arg(long)]
    pub role: Option<String>,
}

#[derive(Debug, Clone, Args)]
pub struct OverviewArgs {
    /// Inclusive range start (YYYY-MM-DD) in `--tz`.
    #[arg(long)]
    pub from: String,
    /// Inclusive range end (YYYY-MM-DD) in `--tz`.
    #[arg(long)]
    pub to: String,
    /// IANA time zone for the range (default UTC). Prefer Europe/Moscow for MSK windows.
    #[arg(long, default_value = "UTC")]
    pub tz: String,
    /// Bucket size. Omit to pick `day` for ≤31 days and `week` otherwise.
    #[arg(long, value_enum)]
    pub bucket: Option<OverviewBucketCli>,
    /// Breakdown group-by: provider-model (default), role, workspace, team, plan or task-kind
    /// (the task's work: tag; units without one fall under unset).
    #[arg(long, value_enum, default_value_t = OverviewGroupByCli::ProviderModel)]
    pub group_by: OverviewGroupByCli,
    /// Optional provider filter. Omit to include every provider.
    #[arg(long)]
    pub provider: Option<String>,
    /// Role filter. Omit to include every role. Pass empty string for the null role key.
    #[arg(long)]
    pub role: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
#[clap(rename_all = "kebab-case")]
pub enum FairnessCli {
    SameTaskId,
    SameTaskClass,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
#[clap(rename_all = "kebab-case")]
pub enum OverviewBucketCli {
    Day,
    Week,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
#[clap(rename_all = "kebab-case")]
pub enum OverviewGroupByCli {
    ProviderModel,
    Role,
    Workspace,
    Team,
    Plan,
    TaskKind,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::args::cli::{Cli, Commands};
    use clap::Parser;

    #[test]
    fn usage_quality_record_minus_parses_reason() {
        let parsed = Cli::try_parse_from([
            "codeterm",
            "usage",
            "quality",
            "record",
            "minus",
            "--reason",
            "correction",
        ])
        .expect("quality record minus parses");
        match parsed.command {
            Commands::Usage {
                action:
                    UsageAction::Quality {
                        action:
                            QualityAction::Record {
                                action: QualityRecordAction::Minus { reason },
                            },
                    },
            } => assert_eq!(reason, QualityMinusReason::Correction),
            _ => panic!("unexpected command; expected usage quality record minus"),
        }
    }

    #[test]
    fn usage_unit_new_parses() {
        let parsed = Cli::try_parse_from(["codeterm", "usage", "unit", "new"])
            .expect("usage unit new parses");
        match parsed.command {
            Commands::Usage {
                action:
                    UsageAction::Unit {
                        action: UnitAction::New,
                    },
            } => {}
            _ => panic!("unexpected command; expected usage unit new"),
        }
    }

    #[test]
    fn usage_quality_record_minus_rejects_message_text_flag() {
        let err = match Cli::try_parse_from([
            "codeterm",
            "usage",
            "quality",
            "record",
            "minus",
            "--reason",
            "scolding",
            "--message",
            "fix this",
        ]) {
            Ok(_) => panic!("message text flag must not exist"),
            Err(e) => e,
        };
        let rendered = err.to_string();
        assert!(
            rendered.contains("unexpected argument") || rendered.contains("--message"),
            "got: {rendered}"
        );
    }
}

fn parse_since(raw: &str) -> Result<u64, String> {
    let raw = raw.trim();
    if let Ok(secs) = raw.parse::<u64>() {
        return Ok(secs);
    }
    let instant = chrono::DateTime::parse_from_rfc3339(raw)
        .map_err(|e| format!("expected RFC3339 or epoch seconds: {e}"))?;
    u64::try_from(instant.timestamp()).map_err(|_| "cutoff before 1970".to_string())
}
