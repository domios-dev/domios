//! Paired creation (task_7e5f9354): spawn an Orchestrator and, when the package lists a
//! with_team planner, a Planner together, linked from birth by tab hierarchy; the plan is
//! created lazily on the Orchestrator's first goal/plan create. Without a Planner the
//! Orchestrator drafts the plan itself. Builds entirely on the
//! planner-attachment primitives already wired by the peer-foundation
//! (`codeterm_service_core::plan::peer`) and Lane 1 (`codeterm_service_core::service::plan::peer_mandate`,
//! Manager + planner binding in `Self::spawn_agent`) - this module
//! only sequences the two spawns and records the pending pair.

use codeterm_service_core::service::MuxEmitCause;
use codeterm_types::agent::role_kind::builtins::{ORCHESTRATOR, PLANNER};
use codeterm_types::team::general_agent_membership::{CorrectiveShape, MembershipAttempt};

use codeterm_service_core::service::startup_lease::StartupTeamLease;
use codeterm_service_core::service::ServiceContext;
use codeterm_service_core::service::SpawnAgentParams;

pub use codeterm_wire::api_contracts::OrchestrationPairParams;

/// Success shape only — a failed Planner spawn returns `Err(String)` with the
/// exact recovery command embedded (see `create_orchestration_pair`), never a
/// half-populated `Ok`. There is no silent half-pair to represent here.
pub use codeterm_wire::api_contracts::OrchestrationPairResult;

fn pair_retry_command(
    workspace_id: &str,
    orchestrator_agent: &str,
    orchestrator_model: Option<&str>,
    planner: Option<(&str, Option<&str>)>,
) -> String {
    let provider_spec = |provider: &str, model: Option<&str>| match model
        .map(str::trim)
        .filter(|model| !model.is_empty())
    {
        Some(model) => format!("{provider}:{model}"),
        None => provider.to_string(),
    };
    let planner = planner
        .map(|(agent, model)| format!(" --planner {}", provider_spec(agent, model)))
        .unwrap_or_default();
    format!(
        "domios team pair --orchestrator {}{planner} --workspace {}",
        provider_spec(orchestrator_agent, orchestrator_model),
        workspace_id
    )
}

fn derive_planner_name<'a>(
    existing_titles: impl IntoIterator<Item = &'a str>,
    orch_title: &str,
) -> String {
    let mut occupied: Vec<String> = existing_titles.into_iter().map(str::to_string).collect();
    occupied.push(orch_title.to_string());
    occupied.push("Planner".to_string());
    for _ in 0..8 {
        let candidate = codeterm_service_core::multiplexer::state::names::generate_unique_tab_name(
            occupied.iter().map(String::as_str),
        );
        if !candidate.to_ascii_lowercase().starts_with("planner") {
            return candidate;
        }
        occupied.push(candidate);
    }
    "Specialist".to_string()
}

fn is_pair_creation_leaf(tab: &codeterm_service_core::multiplexer::types::Tab) -> bool {
    matches!(
        tab.role,
        Some(codeterm_service_core::multiplexer::types::AgentRole::Manager)
            | Some(codeterm_service_core::multiplexer::types::AgentRole::Worker)
    ) && !codeterm_service_core::service::general_agent::is_general_agent(tab)
}

/// The exact command a refused leaf caller runs to create the pair
/// deliberately, attributed to its own tab — never to a throwaway
/// intermediary shell.
const LEAF_PAIR_CREATION_FIX_COMMAND: &str = "domios team pair --acknowledge-leaf ...";

fn leaf_pair_creation_refusal() -> String {
    format!(
        "Manager and Worker Tabs need an explicit declaration to create orchestration pairs: \
         pass --acknowledge-leaf to create it attributed to this tab, e.g. `{LEAF_PAIR_CREATION_FIX_COMMAND}`."
    )
}

/// codeterm#400: gated on STATED INTENT, not a held capability. No grant for
/// this exists today, and gating on one would leave the workaround this
/// replaces open for every caller without the grant — a leaf still spawns an
/// anonymous throwaway shell and creates the pair from there, attributed to
/// that intermediary instead of the real caller. An explicit flag both proves
/// the caller's awareness and is what lets attribution land on the caller's
/// own tab; a held capability could not do the latter without also being
/// granted to every leaf that would otherwise take the workaround.
fn pair_creation_refusal_for_leaf(
    is_leaf: bool,
    leaf_creation_acknowledged: bool,
) -> Option<String> {
    (is_leaf && !leaf_creation_acknowledged).then(leaf_pair_creation_refusal)
}

fn validate_pair_creator(
    mux: &codeterm_service_core::multiplexer::state::MultiplexerState,
    creator_tab_id: Option<&str>,
    leaf_creation_acknowledged: bool,
) -> Result<(), String> {
    let Some(creator_tab_id) = creator_tab_id else {
        return Ok(());
    };
    let creator_tab_id = creator_tab_id.trim();
    if creator_tab_id.is_empty() {
        return Err("spawned_by_tab_id must identify the calling Tab".into());
    }
    let tab = mux
        .get_tab(creator_tab_id)
        .ok_or_else(|| format!("calling Tab '{creator_tab_id}' does not exist"))?;
    if let Some(refusal) =
        pair_creation_refusal_for_leaf(is_pair_creation_leaf(tab), leaf_creation_acknowledged)
    {
        return Err(refusal);
    }
    Ok(())
}

fn validate_pair_provider(
    service: &ServiceContext,
    provider: &str,
    role: &str,
    role_profile: Option<&str>,
    model: Option<&str>,
    reasoning_effort: Option<&str>,
    launch_profile: Option<&str>,
) -> Result<(), String> {
    let spawn_params = SpawnAgentParams {
        agent: Some(provider.to_string()),
        model: model.map(str::to_string),
        reasoning_effort: reasoning_effort.map(str::to_string),
        launch_profile: launch_profile.map(str::to_string),
        role: Some(role.to_string()),
        role_profile: role_profile.map(str::to_string),
        ..Default::default()
    };
    if service.classify_spawn_target_for_params(provider, &spawn_params)? {
        return Ok(());
    }
    // The model was decided by the shared decision service in the template rail.
    codeterm_service_core::service::spawn::validate_agent_reasoning_effort(
        &service.agent_registry,
        provider,
        model,
        reasoning_effort,
    )?;
    let full_access =
        codeterm_service_core::service::permission_policy::configured_permission_bypass_for(
            &service,
            &service.agent_registry,
            provider,
        )?
        .is_some();
    codeterm_service_core::service::unattended_launch::preflight(
        &service.agent_registry,
        &codeterm_service_core::service::unattended_launch::UnattendedLaunch {
            provider_id: provider,
            model,
            role: Some(role),
            role_profile,
            has_task: true,
            full_access,
            ..Default::default()
        },
    )
}

/// The Planner tab a pair reserves when the package lists a with_team planner.
#[derive(Debug)]
struct ReservedPlanner {
    tab_id: String,
    name: String,
}

#[derive(Debug)]
struct ReservedPairTabs {
    orchestrator_tab_id: String,
    planner: Option<ReservedPlanner>,
    orchestrator_tab_created: bool,
    claimed_orchestrator_before: Option<codeterm_service_core::multiplexer::types::Tab>,
    claimed_orchestrator_pad_existed: bool,
    team: codeterm_service_core::service::spawn_factory::TeamIdentity,
    team_minted: bool,
}

/// A newly minted pair Team dies with the pair; a Team the claimed Tab already
/// belonged to is adopted, so it is never leased and never reaped.
fn pair_startup_lease(
    creator_tab_id: &str,
    reserved: &ReservedPairTabs,
) -> Option<StartupTeamLease> {
    reserved.team_minted.then(|| StartupTeamLease {
        team_id: reserved.team.id.clone(),
        creator_tab_id: creator_tab_id.to_string(),
        member_tab_ids: reserved_member_tab_ids(reserved),
    })
}

fn release_minted_pair_team(
    mux: &mut codeterm_service_core::multiplexer::state::MultiplexerState,
    reserved: &ReservedPairTabs,
) -> Option<codeterm_service_core::service::startup_lease::TeamReapOutcome> {
    if !reserved.team_minted {
        return None;
    }
    Some(
        codeterm_service_core::service::startup_lease::release_owned_reservation(
            mux,
            &reserved.team.id,
            &reserved_member_tab_ids(reserved),
        ),
    )
}

fn minted_pair_team_stores_empty(service: &ServiceContext, team_id: &str) -> bool {
    if service.plan_store.plan_id_for_team(team_id).is_some() {
        return false;
    }
    let plans_empty = service
        .plan_store
        .team_execution_projection(&[team_id.to_string()])
        .is_ok_and(|plans| plans.is_empty());
    if !plans_empty {
        return false;
    }
    let crons_empty = service
        .try_ext::<codeterm_service_core::CronState>()
        .is_none_or(|cron| cron.lock().list_for_team(team_id).is_empty());
    if !crons_empty {
        return false;
    }
    let sentinels_empty = service
        .try_ext::<codeterm_service_core::ports::sentinel::SentinelPorts>()
        .is_none_or(|ports| {
            !ports
                .store
                .records()
                .iter()
                .any(|record| record.team_id.as_deref() == Some(team_id))
        });
    sentinels_empty
}

fn reap_verified_minted_pair_team(service: &ServiceContext, reserved: &ReservedPairTabs) {
    let outcome = {
        let mut mux = service.mux.write();
        release_minted_pair_team(&mut mux, reserved)
    };
    if outcome
        != Some(codeterm_service_core::service::startup_lease::TeamReapOutcome::StoresUnverified)
    {
        return;
    }
    if !minted_pair_team_stores_empty(service, &reserved.team.id) {
        return;
    }
    let mut mux = service.mux.write();
    let still_empty_forming = mux
        .get_team(&reserved.team.id)
        .is_some_and(|team| team.lifecycle == codeterm_types::team::TeamLifecycle::Forming)
        && mux.team_member_tab_ids(&reserved.team.id).is_empty();
    if still_empty_forming {
        mux.remove_team(&reserved.team.id);
    }
}

fn apply_reserved_team_title(
    mux: &mut codeterm_service_core::multiplexer::state::MultiplexerState,
    reserved: &mut ReservedPairTabs,
    title: &str,
) -> Result<(), String> {
    apply_team_title(mux, &reserved.team.id, Some(title))?;
    reserved.team.name = title.trim().to_string();
    Ok(())
}

fn reserved_member_tab_ids(reserved: &ReservedPairTabs) -> Vec<String> {
    std::iter::once(reserved.orchestrator_tab_id.clone())
        .chain(
            reserved
                .planner
                .as_ref()
                .map(|planner| planner.tab_id.clone()),
        )
        .collect()
}

fn created_member_tab_ids(reserved: &ReservedPairTabs) -> Vec<String> {
    reserved
        .orchestrator_tab_created
        .then(|| reserved.orchestrator_tab_id.clone())
        .into_iter()
        .chain(
            reserved
                .planner
                .as_ref()
                .map(|planner| planner.tab_id.clone()),
        )
        .collect()
}

/// A pair adds its Orchestrator tab unless one is claimed, its Planner tab when the package
/// lists one, and, unless the claimed Orchestrator already has one, a Team.
fn admit_pair(
    gate: &codeterm_service_core::service::billing::LimitGate,
    mux: &codeterm_service_core::multiplexer::state::MultiplexerState,
    existing_orchestrator: Option<&str>,
    with_planner: bool,
) -> Result<(), String> {
    use codeterm_service_core::service::billing::LimitKey;
    let tabs = mux.all_tabs().count();
    let new_tabs = usize::from(existing_orchestrator.is_none()) + usize::from(with_planner);
    if new_tabs == 0 {
        return admit_new_pair_team(gate, mux, existing_orchestrator);
    }
    gate.admit(LimitKey::AgentTabs, tabs + new_tabs - 1)
        .map_err(|refusal| {
            codeterm_service_core::service::billing::LimitRefusal {
                count: tabs as u64,
                ..refusal
            }
            .to_string()
        })?;
    admit_new_pair_team(gate, mux, existing_orchestrator)
}

fn admit_new_pair_team(
    gate: &codeterm_service_core::service::billing::LimitGate,
    mux: &codeterm_service_core::multiplexer::state::MultiplexerState,
    existing_orchestrator: Option<&str>,
) -> Result<(), String> {
    let mints_team = existing_orchestrator
        .and_then(|tab_id| mux.get_tab(tab_id))
        .is_none_or(|tab| tab.team_id.is_none());
    if mints_team {
        codeterm_service_core::service::billing::admit_new_team(gate)(mux.team_count())?;
    }
    Ok(())
}

fn reserve_pair_tabs(
    mux: &mut codeterm_service_core::multiplexer::state::MultiplexerState,
    workspace_id: &str,
    existing_orchestrator_tab_id: Option<&str>,
    claimed_orchestrator_pad_existed: bool,
    shape: &CorrectiveShape,
    with_planner: bool,
) -> Result<ReservedPairTabs, String> {
    // Membership door 1: claiming a Tab as the pair Orchestrator binds a Team
    // onto it. Guarded before the claim, so a refusal reserves nothing.
    if let Some(tab_id) = existing_orchestrator_tab_id {
        codeterm_service_core::service::general_agent::refuse_general_agent_team_membership(
            mux,
            tab_id,
            MembershipAttempt::Join,
            shape,
        )?;
    }
    let claimed_orchestrator_before =
        existing_orchestrator_tab_id.and_then(|tab_id| mux.get_tab(tab_id).cloned());
    let orchestrator_tab_created = existing_orchestrator_tab_id.is_none();
    let mut created_tab_ids = Vec::new();
    let mut minted_team_id: Option<String> = None;
    let result = (|| {
        let orchestrator_tab_id = match existing_orchestrator_tab_id {
            Some(tab_id) => mux.claim_existing_tab(workspace_id, tab_id)?,
            None => {
                let tab_id = mux.create_tab(workspace_id)?;
                created_tab_ids.push(tab_id.clone());
                tab_id
            }
        };
        let orchestrator_label = mux.display_label_for_tab(&orchestrator_tab_id);
        let planner = if with_planner {
            let existing_titles: Vec<String> = mux
                .get_workspace(workspace_id)
                .into_iter()
                .flat_map(|workspace| workspace.tabs.iter())
                .filter_map(|tab_id| mux.get_tab(tab_id).map(|tab| tab.title.clone()))
                .collect();
            let name = derive_planner_name(
                existing_titles.iter().map(String::as_str),
                &orchestrator_label,
            );
            let tab_id = mux.create_tab(workspace_id)?;
            created_tab_ids.push(tab_id.clone());
            mux.rename_tab_at_level(
                &tab_id,
                &name,
                codeterm_service_core::multiplexer::types::TitleLevel::User,
            )?;
            Some(ReservedPlanner { tab_id, name })
        } else {
            None
        };
        let booting: Vec<String> = std::iter::once(orchestrator_tab_id.clone())
            .chain(planner.as_ref().map(|planner| planner.tab_id.clone()))
            .collect();
        for tab_id in &booting {
            if let Some(tab) = mux.get_tab_mut(tab_id) {
                tab.agent_booting = true;
                codeterm_service_core::service::boot_stage::apply_boot_stage(
                    tab,
                    codeterm_types::pty::BootStage::PtyStarting,
                    None,
                );
            }
        }
        mux.set_orchestrator_role(&orchestrator_tab_id)?;
        let reservation = mux.resolve_or_mint_team_for_parent(&orchestrator_tab_id)?;
        if reservation.minted {
            minted_team_id = Some(reservation.team_id.clone());
        }
        if let Some(tab) = planner
            .as_ref()
            .and_then(|planner| mux.get_tab_mut(&planner.tab_id))
        {
            tab.team_id = Some(reservation.team_id.clone());
        }
        let team_name = mux
            .get_team(&reservation.team_id)
            .and_then(|team| team.name.clone());
        Ok(ReservedPairTabs {
            orchestrator_tab_id,
            planner,
            orchestrator_tab_created,
            claimed_orchestrator_before: claimed_orchestrator_before.clone(),
            claimed_orchestrator_pad_existed,
            team: codeterm_service_core::service::spawn_factory::TeamIdentity::new(
                reservation.team_id,
                team_name.as_deref(),
            ),
            team_minted: reservation.minted,
        })
    })();
    if result.is_err() {
        for tab_id in created_tab_ids {
            mux.rollback_spawn_tab(workspace_id, &tab_id);
        }
        if let (Some(tab_id), Some(previous)) =
            (existing_orchestrator_tab_id, claimed_orchestrator_before)
        {
            if let Some(tab) = mux.get_tab_mut(tab_id) {
                *tab = previous;
            }
        }
        if let Some(team_id) = minted_team_id {
            mux.remove_team(&team_id);
        }
    }
    result
}

fn restore_claimed_pair_tab(
    service: &ServiceContext,
    tab_id: &str,
    previous: &codeterm_service_core::multiplexer::types::Tab,
    pad_existed: bool,
) -> Vec<String> {
    let mut errors = Vec::new();
    let (provider_id, pty_id) = service
        .mux
        .read()
        .get_tab(tab_id)
        .map(|tab| (tab.agent_type.clone(), tab.pty_id.clone()))
        .unwrap_or_default();
    service.cancel_agent_startup_supervision(tab_id);
    codeterm_service_core::service::launch_session_detection::clear_launch_marker(tab_id);
    service.chat_registry.shutdown_tab(tab_id);
    service.deferred_session_bindings.clear(tab_id);
    if let Some((plugin_id, session_id)) = service.tab_chat_backing(tab_id) {
        if let Err(error) = service.chatbackend_close(&plugin_id, &session_id) {
            errors.push(format!("claimed Tab chat session cleanup failed: {error}"));
        }
    }
    if let Some(provider_id) = provider_id {
        service.release_tab_launch_artifacts(tab_id, &provider_id);
    }
    if let Some(pty_id) = pty_id.filter(|pty_id| Some(pty_id) != previous.pty_id.as_ref()) {
        service.kill_ptys(&[pty_id]);
    }
    if !pad_existed {
        if let Err(error) = service.revoke_agent_pad(tab_id) {
            errors.push(format!("claimed Tab AgentPad cleanup failed: {error}"));
        }
    }
    if let Some(tab) = service.mux.write().get_tab_mut(tab_id) {
        *tab = previous.clone();
    } else {
        errors.push(format!(
            "claimed Tab {tab_id} disappeared during pair rollback"
        ));
    }
    service.emit_state_changed(MuxEmitCause::Team);
    errors
}

fn rollback_pair_tabs(service: &ServiceContext, reserved: &ReservedPairTabs) -> Vec<String> {
    let mut cleanup_errors = Vec::new();
    let planner = reserved
        .planner
        .as_ref()
        .map(|planner| (&planner.tab_id, true));
    let orchestrator = (
        &reserved.orchestrator_tab_id,
        reserved.orchestrator_tab_created,
    );
    for (tab_id, created) in planner.into_iter().chain([orchestrator]) {
        if !created {
            if let Some(previous) = reserved.claimed_orchestrator_before.as_ref() {
                cleanup_errors.extend(restore_claimed_pair_tab(
                    service,
                    tab_id,
                    previous,
                    reserved.claimed_orchestrator_pad_existed,
                ));
            } else {
                cleanup_errors.push(format!("claimed Tab {tab_id} has no saved pre-pair state"));
            }
            continue;
        }
        if service.mux.read().get_tab(tab_id).is_none() {
            service.cancel_agent_startup_supervision(tab_id);
            continue;
        }
        let cleanup = service.rollback_failed_agent_spawn(tab_id, "pair creation rolled back");
        if cleanup != "pair creation rolled back" {
            cleanup_errors.push(cleanup);
        }
    }
    reap_verified_minted_pair_team(service, reserved);
    if reserved.team_minted {
        crate::team::template_start::forget_minted(&reserved.team.id);
    }
    service.forget_pair_startup_lease(&reserved.team.id);
    let mux = service.mux.read();
    let remaining_tabs: Vec<_> = created_member_tab_ids(reserved)
        .into_iter()
        .filter(|tab_id| mux.get_tab(tab_id).is_some())
        .collect();
    if !remaining_tabs.is_empty() {
        cleanup_errors.push(format!(
            "Tabs remain after pair rollback: {}",
            remaining_tabs.join(", ")
        ));
    }
    if reserved.team_minted && mux.get_team(&reserved.team.id).is_some() {
        cleanup_errors.push(format!(
            "Team {} remains after pair rollback",
            reserved.team.id
        ));
    }
    if !reserved.orchestrator_tab_created && mux.get_tab(&reserved.orchestrator_tab_id).is_none() {
        cleanup_errors.push(format!(
            "claimed Tab {} is missing after pair rollback",
            reserved.orchestrator_tab_id
        ));
    }
    drop(mux);
    codeterm_service_core::service::session_persist::persist_session_after_close(service);
    service.emit_state_changed(MuxEmitCause::Team);
    cleanup_errors
}

pub trait OrchestrationPairExt {
    fn create_orchestration_pair(
        &self,
        params: OrchestrationPairParams,
    ) -> impl std::future::Future<Output = Result<OrchestrationPairResult, String>> + Send;
}

impl OrchestrationPairExt for ServiceContext {
    /// Create an Orchestrator + Planner pair in one action. No plan is created
    /// at spawn time; the Orchestrator's first goal/plan create claims a new
    /// plan and binds the already-parented Planner. If the Planner spawn fails,
    /// no pending planner is recorded and the error names the exact recovery
    /// command — never a silent half-pair.
    async fn create_orchestration_pair(
        &self,
        params: OrchestrationPairParams,
    ) -> Result<OrchestrationPairResult, String> {
        let startup_supervisor = params.spawned_by_tab_id.as_ref().and_then(|tab_id| {
            self.mux
                .read()
                .get_tab(tab_id)
                .filter(|tab| codeterm_service_core::service::worker_ack::is_agent_spawner(tab))
                .map(|_| tab_id.clone())
        });

        // The General Agent is a machine coordinator represented by Manager storage, not a Team leaf, so it is exempt regardless of the flag.
        validate_pair_creator(
            &self.mux.read(),
            params.spawned_by_tab_id.as_deref(),
            params.leaf_creation_acknowledged,
        )?;
        if let Some(team_id) = params
            .template
            .as_ref()
            .and_then(|template| template.team_id.clone())
        {
            return crate::team::template_start::rerun(self, &params, &team_id).await;
        }

        let workspace_id = {
            let mux = self.mux.read();
            params
                .workspace_id
                .clone()
                .or_else(|| mux.get_active_workspace().map(|w| w.id.clone()))
                .or_else(|| mux.list_workspaces().first().map(|w| w.id.clone()))
                .ok_or_else(|| "No workspace found".to_string())?
        };
        let svc = self.clone();
        let cwd_workspace = workspace_id.clone();
        let cwd_caller = params.spawned_by_tab_id.clone();
        codeterm_service_core::service::blocking::run(move || {
            svc.validate_request_cwd(Some(&cwd_workspace), cwd_caller.as_deref(), None)
                .map_err(String::from)
        })
        .await?;
        let project = self
            .mux
            .read()
            .get_workspace(&workspace_id)
            .map(|workspace| workspace.name.clone())
            .unwrap_or_else(|| workspace_id.clone());

        // The template rail: package, inputs, consent and manager models, before any creation.
        let rail = crate::team::template_start::prepare(self, &params).await?;
        let orchestrator_seat = rail.seat(ORCHESTRATOR)?.clone();
        let planner_seat = if rail.starts_planner() {
            Some(rail.seat(PLANNER)?.clone())
        } else {
            None
        };
        if params.orchestrator_account_id.is_some()
            && orchestrator_seat.provider != params.orchestrator_agent
        {
            return Err("Choose an account for the resolved Orchestrator harness".into());
        }
        if params.planner_account_id.is_some()
            && planner_seat
                .as_ref()
                .is_some_and(|seat| seat.provider != params.planner_agent)
        {
            return Err("Choose an account for the resolved Planner harness".into());
        }
        let orchestrator_model = orchestrator_seat.model.clone();
        let planner_model = planner_seat.as_ref().and_then(|seat| seat.model.clone());
        validate_pair_provider(
            self,
            &orchestrator_seat.provider,
            "Orchestrator",
            None,
            orchestrator_model.as_deref(),
            orchestrator_seat.effort.as_deref(),
            params.orchestrator_launch_profile.as_deref(),
        )?;
        if let Some(planner_seat) = &planner_seat {
            validate_pair_provider(
                self,
                &planner_seat.provider,
                "Manager",
                Some(PLANNER),
                planner_model.as_deref(),
                planner_seat.effort.as_deref(),
                params.planner_launch_profile.as_deref(),
            )?;
        }
        let claimed_orchestrator_pad_existed = if let Some(tab_id) = params.existing_tab_id.clone()
        {
            tokio::task::spawn_blocking(move || {
                codeterm_service_core::service::agent_pad::AgentPad::open(
                    &codeterm_service_core::paths::data_dir(),
                    &tab_id,
                )
                .is_ok()
            })
            .await
            .map_err(|error| format!("failed to inspect claimed Tab AgentPad: {error}"))?
        } else {
            false
        };
        let pair_fix_command = pair_retry_command(
            &workspace_id,
            &orchestrator_seat.provider,
            orchestrator_model.as_deref(),
            planner_seat
                .as_ref()
                .map(|seat| (seat.provider.as_str(), planner_model.as_deref())),
        );

        let membership_shape = CorrectiveShape::in_workspace(Some(&workspace_id)).with_agents(
            Some(&orchestrator_seat.provider),
            planner_seat.as_ref().map(|seat| seat.provider.as_str()),
        );
        let gate = self.limit_gate();
        let reserved = {
            let mut mux = self.mux.write();
            admit_pair(
                &gate,
                &mux,
                params.existing_tab_id.as_deref(),
                planner_seat.is_some(),
            )?;
            let mut reserved = reserve_pair_tabs(
                &mut mux,
                &workspace_id,
                params.existing_tab_id.as_deref(),
                claimed_orchestrator_pad_existed,
                &membership_shape,
                planner_seat.is_some(),
            )?;
            if let Some(title) = params
                .title
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
            {
                if let Err(error) = apply_reserved_team_title(&mut mux, &mut reserved, title) {
                    for tab_id in created_member_tab_ids(&reserved) {
                        mux.rollback_spawn_tab(&workspace_id, &tab_id);
                    }
                    if !reserved.orchestrator_tab_created {
                        if let Some(previous) = reserved.claimed_orchestrator_before.as_ref() {
                            if let Some(tab) = mux.get_tab_mut(&reserved.orchestrator_tab_id) {
                                *tab = previous.clone();
                            }
                        }
                    }
                    if reserved.team_minted {
                        mux.remove_team(&reserved.team.id);
                    }
                    return Err(error);
                }
            }
            reserved
        };
        // Registered before the managers spawn, so their prompts compose from the package roles.
        let registrations = match crate::team::template_start::register(
            self,
            &reserved.team.id,
            &rail,
        )
        .await
        {
            Ok(registrations) => registrations,
            Err(error) => {
                let cleanup_errors = rollback_pair_tabs(self, &reserved);
                let cleanup = if cleanup_errors.is_empty() {
                    "Both reserved Tabs were rolled back.".to_string()
                } else {
                    format!(
                        "Pair rollback was incomplete: {}.",
                        cleanup_errors.join("; ")
                    )
                };
                return Err(format!(
                    "Failed to register the template roles ({error}). {cleanup} Retry with: {pair_fix_command}"
                ));
            }
        };
        let orchestrator_label = self
            .mux
            .read()
            .display_label_for_tab(&reserved.orchestrator_tab_id);
        let pair_lease = startup_supervisor
            .as_deref()
            .and_then(|creator_tab_id| pair_startup_lease(creator_tab_id, &reserved));
        let supervised: Vec<(&str, &str)> = std::iter::once((
            reserved.orchestrator_tab_id.as_str(),
            orchestrator_label.as_str(),
        ))
        .chain(
            reserved
                .planner
                .as_ref()
                .map(|planner| (planner.tab_id.as_str(), planner.name.as_str())),
        )
        .collect();
        if let Some(lease) = pair_lease {
            self.register_pair_startup_lease(lease, &supervised);
        } else if let Some(supervisor_tab_id) = startup_supervisor.as_deref() {
            for (tab_id, label) in &supervised {
                self.register_agent_startup_supervision(supervisor_tab_id, tab_id, label);
            }
        }
        let orch_counterpart = codeterm_service_core::service::spawn_factory::Counterpart::new(
            "Orchestrator",
            &orchestrator_label,
            &reserved.orchestrator_tab_id,
        );
        let planner_counterpart = reserved.planner.as_ref().map(|planner| {
            codeterm_service_core::service::spawn_factory::Counterpart::new(
                "Planner",
                &planner.name,
                &planner.tab_id,
            )
        });
        let mut orchestrator_bootstrap =
            codeterm_service_core::service::spawn_factory::forming_identity_in_team(
                "Orchestrator",
                ORCHESTRATOR,
                project.clone(),
                &reserved.team,
            );
        orchestrator_bootstrap.coordination = Some(rail.coordination(match &planner_counterpart {
            Some(planner) => codeterm_service_core::service::spawn_factory::introduction_body(
                &orch_counterpart,
                planner,
            ),
            None => crate::team::template_start::SOLE_ORCHESTRATOR_INTRODUCTION.to_string(),
        }));
        let orch_params = SpawnAgentParams {
            agent: Some(orchestrator_seat.provider.clone()),
            account_id: params.orchestrator_account_id.clone(),
            launch_profile: params.orchestrator_launch_profile.clone(),
            model: orchestrator_model.clone(),
            reasoning_effort: orchestrator_seat.effort.clone(),
            role: Some("Orchestrator".into()),
            can_spawn: Some(true),
            workspace_id: Some(workspace_id.clone()),
            spawned_by_tab_id: params.spawned_by_tab_id.clone(),
            task: None,
            user_created: startup_supervisor.is_none(),
            manager_bootstrap: Some(orchestrator_bootstrap),
            existing_tab_id: Some(reserved.orchestrator_tab_id.clone()),
            skip_orchestrator_onboarding: Some(true),
            ..Default::default()
        };
        let orch_result = match self.spawn_agent(orch_params, None).await {
            Ok(result) => result,
            Err(error) => {
                let cleanup_errors = rollback_pair_tabs(self, &reserved);
                let cleanup = if cleanup_errors.is_empty() {
                    "Both reserved Tabs were rolled back.".to_string()
                } else {
                    format!(
                        "Pair rollback was incomplete: {}.",
                        cleanup_errors.join("; ")
                    )
                };
                return Err(format!(
                    "Failed to spawn Orchestrator ({error}). {cleanup} Retry with: {pair_fix_command}"
                ));
            }
        };
        let orch_tab_id = orch_result.tab_id.clone();

        let planner_result = match (&reserved.planner, &planner_seat, &planner_counterpart) {
            (Some(planner), Some(planner_seat), Some(planner_counterpart)) => {
                let mut planner_bootstrap =
                    codeterm_service_core::service::spawn_factory::forming_identity_in_team(
                        "Planner",
                        PLANNER,
                        project,
                        &reserved.team,
                    );
                planner_bootstrap.coordination = Some(rail.coordination(
                    codeterm_service_core::service::spawn_factory::introduction_body(
                        planner_counterpart,
                        &orch_counterpart,
                    ),
                ));
                let planner_params = SpawnAgentParams {
                    agent: Some(planner_seat.provider.clone()),
                    account_id: params.planner_account_id.clone(),
                    launch_profile: params.planner_launch_profile.clone(),
                    model: planner_model.clone(),
                    reasoning_effort: planner_seat.effort.clone(),
                    title: Some(planner.name.clone()),
                    role: Some("Manager".into()),
                    role_profile: Some(PLANNER.into()),
                    parent_tab_id: Some(orch_tab_id.clone()),
                    plan_id: None,
                    workspace_id: Some(workspace_id.clone()),
                    spawned_by_tab_id: Some(orch_tab_id.clone()),
                    task: None,
                    user_created: startup_supervisor.is_none(),
                    manager_bootstrap: Some(planner_bootstrap),
                    existing_tab_id: Some(planner.tab_id.clone()),
                    ..Default::default()
                };
                match self.spawn_agent(planner_params, None).await {
                    Ok(result) => Some(result),
                    Err(error) => {
                        let cleanup_errors = rollback_pair_tabs(self, &reserved);
                        let cleanup = if cleanup_errors.is_empty() {
                            "Both reserved Tabs were rolled back.".to_string()
                        } else {
                            format!(
                                "Pair rollback was incomplete: {}.",
                                cleanup_errors.join("; ")
                            )
                        };
                        return Err(format!(
                            "Failed to spawn Planner ({error}). {cleanup} Retry with: {pair_fix_command}"
                        ));
                    }
                }
            }
            _ => None,
        };
        let planner_tab_id = planner_result.as_ref().map(|result| result.tab_id.clone());
        if let Some(planner_tab_id) = &planner_tab_id {
            if let Some(tab) = self.mux.write().get_tab_mut(&orch_tab_id) {
                tab.pending_paired_planner_tab_id = Some(planner_tab_id.clone());
            }
        }
        // No client moves: the form that started the Team selects the Orchestrator itself.
        let _ = self.request_tab_focus(&orch_tab_id);
        self.emit_state_changed(MuxEmitCause::Team);
        // final count is the authoritative one for the nudge.
        let budget_notice = self.workspace_tab_budget_notice(&workspace_id);
        if reserved.team_minted {
            self.record_product_feature(codeterm_analytics::Feature::TeamCreated);
        }
        let template = crate::team::template_start::finish(
            self,
            &rail,
            &reserved.team.id,
            &orch_tab_id,
            registrations,
        )
        .await;
        Ok(OrchestrationPairResult {
            plan_id: None,
            orchestrator_tab_id: orch_tab_id,
            orchestrator_model,
            planner_tab_id,
            planner_model,
            warning: codeterm_service_core::service::spawn::merge_spawn_warnings(
                orch_result.warning,
                planner_result.and_then(|result| result.warning),
            ),
            budget_notice,
            template: Some(template),
        })
    }
}

fn apply_team_title(
    mux: &mut codeterm_service_core::multiplexer::state::MultiplexerState,
    team_id: &str,
    title: Option<&str>,
) -> Result<(), String> {
    if let Some(title) = title.map(str::trim).filter(|title| !title.is_empty()) {
        mux.rename_team(team_id, title.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests;

#[cfg(test)]
#[path = "orchestration_pair/cwd_tests.rs"]
mod cwd_tests;
