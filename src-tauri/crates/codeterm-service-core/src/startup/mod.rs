//! Crate startup orchestration: state init, window/tray, background tasks,
//! CLI install, server boot, logging, bridge.
//!
//! Layout matches the order the entry-point in `lib.rs` calls them in.

pub mod boot_timing;
mod bridge;
mod cli_install;
pub(crate) mod conpty_cleanup;
pub mod desk;
pub(crate) mod frontend_bundles;
pub use frontend_bundles::check as frontend_bundles_check;
mod frontend_origins;
mod frontend_ready;
pub use frontend_origins::declared_frontend_origins as frontend_shell_declared_frontend_origins;
mod progress;
pub mod rest_api;
mod storage;

pub use bridge::{
    delete_telegram_host_token_at, get_telegram_host_secret_ref_at,
    get_telegram_host_secret_value_at, has_telegram_host_token, has_telegram_host_token_at,
    is_telegram_host_secret_slot, legacy_telegram_token_path,
    migrate_telegram_token_after_backend_init, read_telegram_host_token_at,
    resolve_or_migrate_telegram_token_at, resolve_telegram_token, restart_telegram_bridge,
    save_telegram_host_token_at, spawn_stop_telegram_bridge, spawn_telegram_bridge,
    spawn_telegram_token_migration, start_telegram_bridge, stop_telegram_bridge,
    unmark_tab_connected_service, BridgeStartError, ResolvedTelegramToken, TelegramTokenError,
    TelegramTokenSource, TELEGRAM_HOST_SECRET_ACCOUNT, TELEGRAM_HOST_SECRET_ITEM_ID,
    TELEGRAM_HOST_SECRET_SERVICE, TELEGRAM_MISSING_TOKEN_ERROR, TELEGRAM_SECRET_NAME,
};
pub use cli_install::install_bundled_cli;
pub use cli_install::refresh_bundled_cli;
pub use frontend_ready::arm_frontend_readiness;
pub use frontend_ready::frontend_readiness_generation;
pub use frontend_ready::mark_frontend_ready;
pub use frontend_ready::observe_frontend_boot;
pub use frontend_ready::wait_for_frontend_ready_until;
pub use progress::StartupStep;
pub use rest_api::RestApiDiagnostic;
pub use rest_api::{
    RestApiControl, RestApiControlState, RestApiPhase, RestApiRecovery, RestApiRuntimePolicy,
    RestApiStatus,
};
mod state_types;
pub use state_types::AppStates;
#[cfg(any(test, feature = "test-support"))]
pub(crate) use storage::open_instance_storage_at;
pub use storage::StorageAuthority;
pub use storage::STORAGE_UNAVAILABLE_MESSAGE;
pub use storage::{shutdown_bounded, shutdown_bounded_with_timeout};

#[cfg(windows)]
pub use conpty_cleanup::reap_orphaned_hosts_in_background;
pub use frontend_ready::FRONTEND_READINESS_DEADLINE_ELAPSED;

pub use frontend_bundles::open as frontend_bundles_open;

pub use progress::Boundary;
pub use rest_api::listeners::additional_bind as rest_api_additional_bind;
pub use storage::{open_instance_storage, open_instance_storage_for_restore};

pub fn cleanup_runtime_transcripts(authority: &storage::StorageAuthority) -> std::io::Result<()> {
    authority.storage().ok_or_else(|| {
        std::io::Error::other("Epoch transcript cleanup requires exclusive storage authority")
    })?;
    crate::service::agent_runtime::transcript::cleanup_epoch_logs()
}

#[cfg(debug_assertions)]
pub mod runtime_diagnostics;

pub use frontend_bundles::navigation_index as frontend_bundles_navigation_index;

pub use cli_install::resolve_bundled_cli_src;
