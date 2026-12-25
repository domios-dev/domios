pub mod account_mesh_routes;
pub mod account_routes;
pub mod analytics_routes;
mod attachment_upload;
pub mod auth;
pub mod automation_graph_routes;
mod blocking_json;
pub mod blueprint_portable_routes;
pub mod blueprint_solution_routes;
mod blueprint_webhook_routes;
#[cfg(debug_assertions)]
mod cors_diagnostics;
pub mod events;
mod request_activity;
mod request_bound;
#[cfg(debug_assertions)]
mod request_census;
pub mod routes;
mod runtime_login;
pub mod secrets_routes;
pub mod secure_input_routes;

pub mod agent_done_routes;
pub mod agent_fork_routes;
pub mod agent_model_catalog_routes;
pub mod agent_model_routes;
pub(crate) mod agent_provider_switch_routes;
pub(crate) mod agent_restart_routes;
pub mod agent_routes;
pub mod ai_helper_routes;
mod appearance_routes;
pub mod bridge_routes;
pub mod canvas_board_routes;
pub mod chat_history_routes;
pub(crate) mod cli_rpc_routes;
mod client_selection_routes;
pub mod clipboard_routes;
pub mod cloud_mesh_runtime;
pub mod cloud_routes;
pub mod config_routes;
pub mod cron_routes;
pub mod debug_routes;
pub mod delayed_send_routes;
#[cfg(debug_assertions)]
pub mod dev_cast_routes;
pub(crate) mod essence_map_routes;
pub mod frontend_bundle_routes;
pub mod frontend_shell_routes;
pub mod fs_routes;
mod general_session_routes;
pub mod health_routes;
pub mod hook_routes;
pub mod inbound_webhook;
pub(crate) mod local_preview_routes;
pub mod logs_routes;
mod media_range;
pub mod mem_routes;
mod memory_router;
pub mod mesh_attachment;
pub mod mesh_inventory;
pub mod mesh_routes;
pub mod mobile_pairing_routes;
pub(crate) mod model_provider_routes;
pub mod mux_team;
pub mod network_routes;
pub mod notification_routes;
#[cfg(test)]
mod optional_json_contract_tests;
pub mod output_stream;
pub mod pasteboard_routes;
pub(crate) mod peer_redaction;
pub(crate) mod permission_auto_confirm_routes;
pub(crate) mod phone_policy;
mod plan_quota_status;
pub mod plan_routes;
pub mod plugin_host_action_routes;
mod plugin_media_routes;
pub mod plugin_package_routes;
pub mod plugin_tab_menu_routes;
pub mod plugin_tray_routes;
mod preview_refusal;
pub mod prompt_suggestion_routes;
pub(crate) mod provider_cli_routes;
pub mod pty_routes;
pub mod remote_app_frame_routes;
pub mod remote_team_routes;
pub mod services_routes;
pub(crate) mod session_binding_routes;
pub(crate) mod session_exchange;
pub mod session_routes;
pub mod startup_routes;
pub(crate) mod stream_census;
pub(crate) mod stream_diagnostics;
pub(crate) mod stream_mux;
pub(crate) mod surface_routes;
pub(crate) mod tab_adopt_routes;
pub mod tab_agent_routes;
pub mod tab_chat_routes;
pub(crate) mod tab_media_routes;
pub(crate) mod tab_repair_routes;
pub mod tab_routes;
pub(crate) mod tab_sleep_routes;
mod tab_todo_routes;
pub mod task_routes;
pub mod team_mission_control_routes;
pub mod team_routes;
pub mod team_spend;
mod team_template_routes;
pub mod theme_routes;
pub mod transport_capabilities;
pub mod transport_orchestration;
pub mod transport_tabs;
pub mod updater_routes;
pub mod usage_routes;
mod wallpaper_routes;
pub mod web_plugin_routes;
pub mod web_routes;
pub mod webhook_routes;
mod window_presence_routes;
pub mod workspace_app_routes;
pub mod workspace_routes;

mod capability_probe_routes;

#[cfg(test)]
mod core_contract_tests;

#[cfg(test)]
mod rest_liveness_tests;

#[cfg(test)]
mod process_split_contract;
#[cfg(any(test, feature = "test-support"))]
pub mod test_support;

pub mod app_quit_routes;

#[cfg(test)]
mod ui_status_tests;

pub mod blueprint_viewer_routes;

pub fn register_api_extensions() {
    codeterm_service_core::ports::rest::register_rest_extensions(register_extensions);
}

fn register_extensions(builder: &mut codeterm_service_core::service::ExtensionsBuilder) {
    crate::mesh_routes::relay::register_extensions(builder);
    crate::cloud_routes::register_extensions(builder);
}
