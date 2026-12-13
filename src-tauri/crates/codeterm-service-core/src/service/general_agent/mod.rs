//! General Agent — always-on system agent lifecycle management.
//!
//! Layout:
//!   - [`instructions`] — General instruction files and the in-memory first-run prompt
//!     plus the `sync_identity_to_mem` helper.
//!   - [`workspace`] — General workspace + protected tab setup.
//!   - [`lifecycle`] — start / restart of the GA PTY + launch flow.
//!   - [`watchdog`] — lifecycle-event recovery.
//!
//! Public surface is re-exported below so external callers continue to use
//! `service::general_agent::ensure_directories`, `start_general_agent`,
//! `GENERAL_ALIAS`, etc., unchanged.

pub mod binding_wait;
pub mod blocker;
pub(crate) mod capability_hints;
mod first_run;
pub mod first_run_auth;
pub mod first_run_consent;
mod fresh_session;
pub mod identity;
pub mod instructions;
mod launch_files;
pub mod launch_lock;
mod lifecycle;
pub mod provider_choice;
pub(crate) mod recovery;
mod recovery_episode;
pub mod session_contract;
pub mod spawn_guard;
mod state;
pub mod team_membership;
mod watchdog;
mod workspace;

use std::path::PathBuf;

pub use lifecycle::restart_general_agent_fresh_after_exit;
pub fn persist_switched_session(provider: &str, launch_profile: Option<&str>, session: &str) {
    state::persist_session_id_for_profile(provider, launch_profile, session);
}

pub fn persist_switched_tab_session(mux: &crate::MuxState, tab_id: &str, session: &str) {
    let target = {
        let mux = mux.read();
        mux.get_tab(tab_id)
            .filter(|tab| session_contract::owns_main(&mux, tab))
            .and_then(|tab| {
                Some((
                    tab.agent_type.clone()?,
                    crate::service::agent_runtime::launch_profile::of_tab(tab),
                ))
            })
    };
    if let Some((provider, launch_profile)) = target {
        persist_switched_session(&provider, launch_profile.as_deref(), session);
    }
}

pub use first_run::{
    complete_first_run_core, complete_first_run_with_consent, ensure_first_run_tab,
    needs_first_run_picker, purge_snapshot_ghosts, purge_snapshot_ghosts_with_evictions,
    snapshot_has_protected_main, FIRST_RUN_TAB_MARKER,
};
pub use first_run_consent::{
    prepare_first_run_consent, FirstRunConsentBinding, FirstRunConsentContext,
    FirstRunConsentDecision,
};
pub use fresh_session::{
    second_general_refusal, FreshGeneralSessionRequest, SECOND_GENERAL_REFUSED,
};
pub use identity::{confine_general_agent_kind, is_general_agent, GENERAL_AGENT_KIND};
pub use instructions::{generate_instructions, sync_identity_to_mem};
pub use lifecycle::{
    claim_general_agent_tab_retry, restart_general_agent, restart_general_agent_tab,
    start_general_agent, start_general_agent_prepared, validate_general_agent_tab_retry,
};
pub use provider_choice::validate_general_agent_provider;
pub use spawn_guard::{
    general_workspace_admission_for_params, general_workspace_admission_for_spec,
    refuse_agent_spawn_in_protected_general_workspace, GeneralWorkspaceAgentAdmission,
    GENERAL_WORKSPACE_AGENT_REFUSED,
};
pub use team_membership::{
    refuse_general_agent_team_membership, refuse_parenting_under_general_agent, shape_for_tab,
};
pub(crate) use watchdog::WatchdogEvent;
pub use workspace::{
    apply_general_chat_view_default, default_chat_view_for_provider, ensure_general_workspace,
    ensure_general_workspace_named, ensure_general_workspace_with_evictions, general_workspace_id,
};

pub const GENERAL_ALIAS: &str = "general";
/// Second alias for the GA tab — `domios tab ... main` resolves to it too.
pub const MAIN_ALIAS: &str = "main";
pub const GENERAL_WORKSPACE_NAME: &str = "General";
/// The General agent's name when the owner has not chosen one; it is the General tab's title.
pub const DEFAULT_GENERAL_NAME: &str = "Domios";

/// The General tab's title for a configured name: the trimmed name, or the default when it is blank.
pub fn general_tab_title(configured: &str) -> &str {
    let name = configured.trim();
    if name.is_empty() {
        DEFAULT_GENERAL_NAME
    } else {
        name
    }
}

/// Get the General Agent workspace directory.
/// `~/.domios/general/` (or `~/.domios-dev/general/` for dev builds).
pub fn general_dir() -> PathBuf {
    crate::paths::data_dir_path().join("general")
}

/// Get the secrets directory.
pub fn secrets_dir() -> PathBuf {
    crate::paths::data_dir_path().join("secrets")
}

/// Get the integrations config directory.
pub fn integrations_dir() -> PathBuf {
    crate::paths::data_dir_path().join("integrations")
}

/// Ensure all General Agent directories exist.
pub fn ensure_directories() {
    let dirs = [
        general_dir(),
        secrets_dir(),
        integrations_dir(),
        general_dir().join("state"),
    ];
    for dir in &dirs {
        if !dir.exists() {
            if let Err(e) = std::fs::create_dir_all(dir) {
                log::error!(
                    "[general-agent] Failed to create directory {:?}: {}",
                    dir,
                    e
                );
            }
        }
    }
}

pub use lifecycle::restart_general_agent_with_force;

mod restart_guard;

pub use binding_wait::notify_binding_state_changed;
