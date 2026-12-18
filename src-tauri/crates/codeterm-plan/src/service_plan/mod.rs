pub mod atomic_write;
mod attempt_binding_refusal;
pub use attempt_binding_refusal::AttemptBindingRefusalKind;
pub mod attachments;
pub mod batch;
mod binding_projection;
pub use binding_projection::{KpiPlanContextRead, RestoredPlanBindingRead, TaskBindingRead};
pub mod body_files;
pub mod canvas_elements;
pub mod change_feed;
pub mod chat_snapshot;
pub mod cleanup_debt;
pub mod competition;
pub mod complete_wrapup;
pub mod curator;
mod curator_notice_projection;
mod curator_projection;
pub use curator_notice_projection::CuratorNoticeRead;
pub mod digest_rules;
pub mod element_queries;
mod export_projection;
pub mod external_refs;
pub use export_projection::{BoundedPlanExportLimits, PlanExportEncoder};
pub mod gates;
pub mod handoff;
pub use store_db::read_projections::hierarchy::HierarchyAuthorityRead;
pub use store_db::read_projections::hierarchy_routing::{
    GateAnswerNoticeRead, PlannerRehydrateGateRead, PlannerRehydrateRead, TaskReviewNoticeRead,
};
pub use store_db::read_projections::launch_restore::{LaunchLaneRead, TabLaunchTaskRead};
pub use store_db::read_projections::reminder::{
    reminder_targets, ReminderAdmissionRead, ReminderAdmissionTaskRead, ReminderAttemptRead,
    ReminderCandidateRead, ReminderCompositionRead, ReminderOwnerRowRead, ReminderPlanRead,
    ReminderReadSnapshot, ReminderTargetRead, ReminderTaskRead, ReminderWorkerBindingRead,
};
pub use store_db::read_projections::runtime_identity::RuntimePlanIdentityRead;
pub use store_db::read_projections::transfer_authority::TransferTaskAuthorityRead;
mod header_projection;
pub use header_projection::{NoticeDeliveryTargetRead, PlanIdentityRead};
pub mod heartbeat;
pub mod hints;
mod index_projection;
pub mod ingest;
pub mod interruption;
pub mod lane_cleanup;
mod lane_metadata;
pub mod lane_ownership;
pub mod lifecycle;
#[cfg(any(test, feature = "test-support"))]
pub mod load_audit;
pub mod locate;
pub mod loop_mutations;
pub mod milestone_gates;
pub mod mutations;
pub mod next_actions;
mod notice_digest_projection;
pub use notice_digest_projection::{
    NoticeCartographyRead, NoticeClosedGroup, NoticeDigestInput, NoticeFinishedBinding,
    NoticeInventoryTargets, NoticeQueueRead,
};
pub mod paths;
pub mod pause;
pub mod pause_operation;
pub mod peer_mandate;
#[cfg(any(test, feature = "test-support"))]
mod plan_fixture;
pub mod plan_match;
pub mod plan_skills;
pub mod planner_replay;
pub mod planner_requests;
mod planner_session;
pub mod ports;
pub mod project_paths;
pub mod prompts_plan;
pub mod qa;
pub mod radar;
mod reconcile_fixes;
pub mod reflection;
mod relink;
pub mod reminders;
pub mod resolve;
pub mod retention;
pub mod retrospective;
pub mod review_gate;
pub mod search_index;
pub mod search_related;
pub mod section_links;
pub mod section_queries;
pub mod shared_checkout;
pub mod skill_registry;
pub mod spec;
pub mod spec_render;
pub mod spec_store;
pub mod state;
mod status_projection;
pub use curator_projection::{
    CuratorDigestRead, CuratorDigestScope, CuratorRoundCursorRead, CuratorRuntimeNotice,
};
mod store_convert_118;
mod store_db;
pub use status_projection::{
    CuratorAuthorityRead, CuratorScheduleMetadata, CuratorScheduleRead, PlanNoticeRead,
    PlanStatusRead,
};
pub use store_db::read_projections::close_inventory::PlanCloseRestoreRead;
pub use store_db::read_projections::lane_clean::{LaneCleanupPlanRead, LaneCleanupTaskRead};
pub use store_db::read_projections::lane_readers::TaskLaneReferenceRead;
pub use store_db::read_projections::lane_settlement::LaneSettlementRead;
pub use store_db::read_projections::lane_stats::{LaneAttemptRead, LaneWatchRead};
pub use store_db::read_projections::lane_watchdog::{LaneWatchdogRead, LaneWatchdogTaskRead};
pub use store_db::read_projections::lifecycle::PlanLifecycleRead;
pub use store_db::read_projections::team_close::{
    TeamCloseLaneRead, TeamClosePlanRead, TeamCloseProjectionError, TeamCloseTaskRead,
};
pub use store_db::read_projections::team_mutation::{TeamCloseFlagRead, TeamPlanMutationRead};
pub use store_db::read_projections::team_readers::TeamExecutionRead;
pub mod board_state;
mod document_projection;
mod store_index;
pub use store_index::{RelocatedPlanSnapshot, TeamPlanRelocation};
mod store_persist;
mod store_queries;
mod store_rows;
mod store_sync;
pub mod store_v2;
pub mod stride_context;
pub mod stride_log;
pub mod tag_model;
pub mod task_assignment;
mod task_attempt_gates;
pub mod task_attempts;
pub mod task_brief;
mod task_dispatch;
pub mod task_history;
mod task_keys;
pub mod task_queries;
pub mod task_recovery;
mod task_remove;
mod task_speed;
pub mod team_mission_control;
mod text_bounds;
mod types;
pub mod ui_projections;
pub mod usage_digest;
pub mod worker_charter;
pub mod worker_identity;
pub use document_projection::{PlanDocumentMetadata, PlannerGateRead};

#[cfg(test)]
mod work_facet_tests;

#[cfg(test)]
mod attachment_tests;
#[cfg(test)]
mod body_file_tests;
#[cfg(test)]
mod canonical_path_tests;
#[cfg(test)]
mod consumer_load_tab_tests;
#[cfg(test)]
mod consumer_load_tests;
#[cfg(test)]
mod core_tests;
#[cfg(test)]
mod executor_role_tests;
#[cfg(test)]
mod goal_tests;
#[cfg(test)]
mod heartbeat_tests;
#[cfg(test)]
mod reminder_tests;
#[cfg(test)]
mod review_gate_selection_tests;
#[cfg(test)]
mod subtask_close_tests;
#[cfg(test)]
mod subtask_dispatch_tests;
#[cfg(test)]
mod tab_name_contract_tests;
#[cfg(test)]
mod task_attempt_tests;
#[cfg(test)]
mod task_key_contract_tests;
#[cfg(any(test, feature = "test-support"))]
pub mod test_support;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod timestamp_tests;

use crate::plan::{Plan, PlanLifecycleEvent, PlanStatus, Spec};
#[cfg(test)]
use crate::plan::{PlanMode, TaskStatus};
use parking_lot::{Condvar, Mutex, RwLock};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub use plan_match::{AttemptMatch, AttemptState, PlanMatch, TaskMatch};
pub use relink::{relink_selected_to_owner, relink_to_owner};
pub use state::{
    build_plan_state_snapshot, planning_approval_blockers, HeartbeatSnapshot, LiveAgent,
    LoopSnapshot, OpenLane, PlanStateSnapshot, PlanningReadiness, StrideSnapshot, TaskCounts,
    TaskPresentation,
};
pub use store_db::{
    AttemptLanePathRead, CompareAttemptProjection, CompareTaskProjection, SectionRefRow,
};
pub use store_queries::{
    decide_plan_delete, LivePlanTabProbe, PlanDeleteDecision, PlanDeleteWorkerCandidate,
};
pub use task_dispatch::{
    ambiguous_subject_cause, superseded_subject_cause, unresolved_subject_cause, DispatchRollback,
    DispatchStart, DispatchStartupOwner, DispatchUndo, LiveTabAttempt, LiveTaskAttemptRead,
    TaskDispatchReservation, ACK_CAUSE_AMBIGUOUS_ATTEMPTS, ACK_CAUSE_ATTEMPT_SUPERSEDED,
    ACK_CAUSE_NO_LIVE_ATTEMPT, ACK_CAUSE_PLAN_NOT_ACTIVE, ACK_CAUSE_TASK_NOT_OPEN,
};
pub use types::{
    IndexEntry, LivePlanWorker, NewTask, OpenSubtask, PlanError, PlanIncident, ReconcileFixResult,
    SpecIndexEntry, SplitParentReason, TaskLaneUpdate, RPC_DISPATCH_IN_FLIGHT, RPC_INTERNAL_ERROR,
    RPC_NOT_FOUND, RPC_UNAUTHORIZED_GATE_CLAIM,
};

pub struct PlanStore {
    element_observer: RwLock<Option<canvas_elements::ElementObserver>>,
    product_observer: RwLock<Option<std::sync::Arc<dyn Fn() + Send + Sync>>>,
    specs: RwLock<HashMap<String, Arc<Mutex<Spec>>>>,
    /// Id, status, team, project, title and update time of every plan row, read from SQL columns.
    index: RwLock<HashMap<String, store_db::PlanIndexRow>>,
    spec_index: RwLock<HashMap<String, SpecIndexEntry>>,
    turn_counter: RwLock<Option<Arc<reminders::TurnCounter>>>,
    task_key_port: RwLock<Option<Arc<dyn ports::TaskKeyPort>>>,
    reseed_prepare_lock: Mutex<()>,
    mutation_writer: MutationWriter,
    dispatch_reservations:
        Arc<Mutex<HashMap<(String, String), task_dispatch::DispatchReservationOwner>>>,
    database: Arc<store_db::PlanDatabase>,
    retention_day: Mutex<Option<u64>>,
    shared_history: shared_checkout::SharedHistoryWatch,
    #[cfg(test)]
    persistence_hook: RwLock<Option<Arc<dyn Fn(&str) + Send + Sync>>>,
    #[cfg(any(test, feature = "test-support"))]
    plan_touches: Mutex<Vec<String>>,
    #[cfg(any(test, feature = "test-support"))]
    plan_loads: Mutex<Vec<String>>,
    #[cfg(any(test, feature = "test-support"))]
    curator_schedule_reads: Mutex<Vec<String>>,
    #[cfg(test)]
    shared_git_observer: RwLock<Option<Arc<dyn Fn(&str, &[&str]) + Send + Sync>>>,
    #[cfg(all(feature = "test-support", not(test)))]
    drain_index_on_drop: bool,
}

#[cfg(all(feature = "test-support", not(test)))]
impl Drop for PlanStore {
    fn drop(&mut self) {
        if self.drain_index_on_drop {
            let _ = search_index::wait_for_fixture_index_idle(std::time::Duration::from_secs(5));
        }
    }
}

#[derive(Default)]
struct MutationWriter {
    state: Mutex<MutationWriterState>,
    ready: Condvar,
}

#[derive(Default)]
struct MutationWriterState {
    next_ticket: u64,
    serving_ticket: u64,
}

impl MutationWriter {
    fn enter(&self) -> MutationWriterTurn<'_> {
        let mut state = self.state.lock();
        let ticket = state.next_ticket;
        state.next_ticket += 1;
        #[cfg(any(test, feature = "test-support"))]
        self.ready.notify_all();
        while state.serving_ticket != ticket {
            self.ready.wait(&mut state);
        }
        drop(state);
        MutationWriterTurn { writer: self }
    }
}

struct MutationWriterTurn<'a> {
    writer: &'a MutationWriter,
}

impl MutationWriterTurn<'_> {
    fn assert_store(&self, store: &PlanStore) {
        assert!(std::ptr::eq(self.writer, &store.mutation_writer));
    }
}

impl Drop for MutationWriterTurn<'_> {
    fn drop(&mut self) {
        let mut state = self.writer.state.lock();
        state.serving_ticket += 1;
        self.writer.ready.notify_all();
    }
}

impl PlanStore {
    pub fn new() -> Result<Self, PlanError> {
        Self::open(paths::global_plan_database_path())
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn new_for_test(root: &Path) -> Self {
        paths::mark_test_project_root(root);
        search_index::init_search_port(std::sync::Arc::new(test_support::TestSearchPort));
        let path = root.join(".domios").join("plans.db");
        test_support::seed_plan_database(&path);
        let store = Self::open(path).expect("open test PlanStore database");
        #[cfg(all(feature = "test-support", not(test)))]
        let mut store = store;
        #[cfg(all(feature = "test-support", not(test)))]
        {
            store.drain_index_on_drop = true;
        }
        store
    }

    /// Lets a fixture remove its data directory on Windows while store clones survive.
    #[cfg(any(test, feature = "test-support"))]
    pub fn release_database_files_for_test(&self) -> Result<(), PlanError> {
        self.database.release_files()
    }

    /// Reads the plan index from SQL columns and the specs; no plan row is parsed.
    pub fn open(database_path: PathBuf) -> Result<Self, PlanError> {
        let database = Arc::new(store_db::PlanDatabase::open(database_path)?);
        let index_rows = database.load_index_rows()?;
        let specs = database.load_specs()?;
        let store = Self {
            product_observer: RwLock::new(None),
            element_observer: RwLock::new(None),
            specs: RwLock::new(HashMap::new()),
            index: RwLock::new(
                index_rows
                    .into_iter()
                    .map(|row| (row.id.clone(), row))
                    .collect(),
            ),
            spec_index: RwLock::new(HashMap::new()),
            turn_counter: RwLock::new(None),
            task_key_port: RwLock::new(None),
            reseed_prepare_lock: Mutex::new(()),
            mutation_writer: MutationWriter::default(),
            dispatch_reservations: Arc::new(Mutex::new(HashMap::new())),
            database,
            retention_day: Mutex::new(None),
            shared_history: Default::default(),
            #[cfg(test)]
            persistence_hook: RwLock::new(None),
            #[cfg(any(test, feature = "test-support"))]
            plan_touches: Mutex::new(Vec::new()),
            #[cfg(any(test, feature = "test-support"))]
            plan_loads: Mutex::new(Vec::new()),
            #[cfg(any(test, feature = "test-support"))]
            curator_schedule_reads: Mutex::new(Vec::new()),
            #[cfg(test)]
            shared_git_observer: RwLock::new(None),
            #[cfg(all(feature = "test-support", not(test)))]
            drain_index_on_drop: false,
        };
        for spec in specs {
            let id = spec.id.clone();
            let entry = Self::spec_index_entry(&spec, store.database.path());
            store
                .specs
                .write()
                .insert(id.clone(), Arc::new(Mutex::new(spec)));
            store.spec_index.write().insert(id, entry);
        }
        Ok(store)
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn database_path_for_test(&self) -> PathBuf {
        self.database.path()
    }

    #[cfg(test)]
    pub(crate) fn operation_count_for_test(&self, entity_id: Option<&str>) -> usize {
        self.database.operation_count_for_test(entity_id)
    }

    /// Stands in for the Worker ACK that moves a pending task in progress.
    #[cfg(test)]
    pub(crate) fn start_task_for_test(&self, plan_id: &str, task_id: &str, now_ms: u64) {
        self.edit_plan_fixture(plan_id, now_ms, |plan| {
            let task = plan
                .tasks
                .iter_mut()
                .find(|task| task.id == task_id)
                .ok_or(PlanError::TaskNotFound)?;
            if task.status == TaskStatus::Pending {
                task.status = TaskStatus::InProgress;
            }
            Ok(())
        })
        .expect("start task for test");
    }
}

mod task_authority_projection;
pub use document_projection::team::{TeamEventCursor, TeamPlanMetadataRead, TeamPlanRead};
pub use store_db::read_projections::competition_lane::CompetitionLaneRead;
pub use store_db::read_projections::provider_switch::{
    ProviderSwitchTaskContextRead, ProviderSwitchTaskRead,
};
pub use task_authority_projection::{
    BatchTaskRefusalRead, CanonicalWriterHoldRead, CompletedTaskRestartRead, LaneIntegrationRead,
    PlanTaskAdmissionRead, ProviderRecoveryRead, RemoteAttemptDeliveryRead,
    RemoteRecoveryAttemptRead, RemoteWorkerBindingRead, RestartAttemptRead,
    ReviewBindingRestoreRead, ReviewRestoreAttemptRead, RuntimeAttemptRestoreQuery,
    RuntimeAttemptRestoreRead, RuntimeSessionAttemptRead, TaskAttemptBindingRead,
    TaskBindingRestoreRead, TaskCheckpointAdoptionRead, TaskContextFilesRead, TaskContinuityDigest,
    TaskContinuityRead, TaskCreationRead, TaskDescriptionRead, TaskInterruptionRead,
    TaskLaneAdmissionRead, TaskLaneOwnerRead, TaskOwnerEpochRead, TaskRestartAuthorityRead,
    TaskRestartQuery, TaskRuntimeSessionRead, TaskSelectorRead, TaskSplitDefaultsRead,
    WorkerLossRead, WorkerLossRecoveryRead, WorkerLossReplacementRead,
};

pub use task_authority_projection::{TaskDispatchSeedRead, TaskLaunchRead};

pub use task_authority_projection::{SpawnAttemptBindingRead, TaskSpawnBindingRead};

pub use task_authority_projection::{
    TaskBriefStrideRead, WorkerTaskBriefRead, WorkerTaskPreparationRead,
};

pub use store_db::read_projections::lane_clean::{ClosedTaskLaneCleanupRead, ClosedTaskLaneRead};

pub use task_authority_projection::TaskDispatchPreflightRead;

pub use task_authority_projection::DispatchCheckoutOccupantRead;

pub use task_authority_projection::RemoteLaneIntegrationRead;
