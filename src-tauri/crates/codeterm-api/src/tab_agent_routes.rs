use crate::blocking_json::handler as blocking_json;
use axum::{
    middleware,
    routing::{delete, get, post},
    Router,
};

use super::{
    agent_routes, delayed_send_routes, hook_routes, output_stream, pty_routes, routes::AppState,
    tab_chat_routes, tab_routes,
};

mod accounts;
mod mcp;
mod profiles;

pub(crate) fn mount(router: Router<AppState>) -> Router<AppState> {
    router
        .route(
            "/api/tabs/{id}/account",
            get(accounts::tab_status)
                .post(accounts::select)
                .layer(axum::extract::DefaultBodyLimit::max(16 * 1024)),
        )
        .route(
            "/api/tabs/{id}/account/verify",
            post(accounts::verify).layer(axum::extract::DefaultBodyLimit::max(16 * 1024)),
        )
        .route(
            "/api/tabs/{id}/account/refresh",
            post(accounts::refresh).layer(axum::extract::DefaultBodyLimit::max(4096)),
        )
        .route(
            "/api/agents/providers/{id}/accounts",
            get(accounts::list)
                .post(accounts::update)
                .layer(axum::extract::DefaultBodyLimit::max(16 * 1024))
                .route_layer(middleware::from_fn(
                    super::plugin_host_action_routes::require_local_owner,
                )),
        )
        .route(
            "/api/agents/providers/{id}/profiles",
            get(profiles::list).merge(super::plugin_host_action_routes::owner_post(
                profiles::setup,
            )),
        )
        .route(
            "/api/agents/providers/acp/registry",
            get(profiles::registry::search).route_layer(middleware::from_fn(
                super::plugin_host_action_routes::require_local_owner,
            )),
        )
        .route(
            "/api/agents/providers/acp/registry/install",
            super::plugin_host_action_routes::owner_post(profiles::registry::install),
        )
        .route(
            "/api/agents/providers/acp/profiles/{name}",
            delete(profiles::registry::remove).route_layer(middleware::from_fn(
                super::plugin_host_action_routes::require_local_owner,
            )),
        )
        .route(
            "/api/tabs/{id}/agent/runtime/mcp",
            post(mcp::operate).layer(axum::extract::DefaultBodyLimit::max(4096)),
        )
        .route(
            "/api/tabs/{id}/agent/mcp-config",
            post(mcp::configure).layer(axum::extract::DefaultBodyLimit::max(64 * 1024)),
        )
        .route(
            "/api/tabs/{id}/agent/capabilities/refresh",
            post(super::capability_probe_routes::refresh),
        )
        .route("/api/tabs/{id}/send", post(tab_routes::send_text))
        .route(
            "/api/tabs/{id}/chat",
            get(blocking_json(tab_chat_routes::snapshot)),
        )
        .route(
            "/api/tabs/{id}/closed-children",
            get(tab_chat_routes::closed::closed_children),
        )
        .route(
            "/api/tabs/{id}/chat-send",
            post(tab_routes::chat_send_text).get(tab_routes::chat_send_status),
        )
        .route(
            "/api/tabs/{id}/chat-send/dismissals",
            get(tab_routes::chat_send_dismissals).post(tab_routes::chat_send_delete),
        )
        .route(
            "/api/tabs/{id}/chat-send/admissions",
            post(tab_routes::chat_send_admissions),
        )
        .route(
            "/api/tabs/{id}/chat-send/queue",
            get(tab_routes::chat_send_queue).post(tab_routes::chat_send_queue_change),
        )
        .route(
            "/api/tabs/{id}/prompt-suggestion",
            get(super::prompt_suggestion_routes::get_suggestion)
                .delete(super::prompt_suggestion_routes::dismiss_suggestion),
        )
        .route(
            "/api/tabs/{id}/attachments",
            post(super::mesh_attachment::ingest).layer(axum::extract::DefaultBodyLimit::max(
                super::mesh_attachment::MESH_ATTACHMENT_RELAY_BODY_LIMIT,
            )),
        )
        .route("/api/tabs/{id}/stop", post(tab_routes::stop_tab))
        .route(
            "/api/tabs/{id}/rerun-restored-shell",
            post(tab_routes::rerun_restored_shell),
        )
        .route(
            "/api/tabs/{id}/agent/fork",
            post(super::agent_fork_routes::fork),
        )
        .route(
            "/api/tabs/{id}/agent/switch-provider",
            post(super::agent_provider_switch_routes::switch_provider),
        )
        .route(
            "/api/tabs/{id}/agent/switch-provider/sessions",
            get(super::agent_provider_switch_routes::switch_sessions),
        )
        .route(
            "/api/tabs/{id}/agent/switch-provider/{operation}",
            get(super::agent_provider_switch_routes::switch_status),
        )
        .route(
            "/api/tabs/{id}/agent/provider-history",
            get(blocking_json(
                super::agent_provider_switch_routes::provider_history,
            )),
        )
        .route("/api/tabs/{id}/timeout", post(tab_routes::set_timeout))
        .route("/api/tabs/{id}/focus", post(tab_routes::focus_tab))
        .route(
            "/api/tabs/{id}/sleep",
            post(super::tab_sleep_routes::sleep_tab),
        )
        .route("/api/tabs/{id}/close", post(tab_routes::close_tab))
        .route(
            "/api/tabs/{id}/release-ownership",
            post(tab_routes::release_remote_ownership),
        )
        .route(
            "/api/tabs/{id}/restart",
            post(tab_routes::restart_shell_tab),
        )
        .route("/api/tabs/{id}/rename", post(tab_routes::rename_tab))
        .route("/api/tabs/{id}/describe", post(tab_routes::describe_tab))
        .route(
            "/api/tabs/{id}/output",
            get(blocking_json(tab_routes::get_tab_output)),
        )
        .route(
            "/api/tabs/{id}/output/stream",
            get(output_stream::stream_tab_output),
        )
        .route(
            "/api/agent-runs/{tab_id}/log",
            get(blocking_json(tab_routes::agent_run_log)),
        )
        .route(
            "/api/tabs/{id}/text",
            get(blocking_json(tab_routes::get_tab_text)),
        )
        .route(
            "/api/tabs/{id}/shell-commands",
            get(blocking_json(tab_routes::shell_command_snapshot)),
        )
        .route(
            "/api/tabs/{id}/usage",
            get(blocking_json(tab_routes::get_tab_usage)),
        )
        .route("/api/tabs/{id}/exec", post(tab_routes::exec_in_tab))
        .route(
            "/api/tabs/{id}/capture/start",
            post(tab_routes::start_capture),
        )
        .route(
            "/api/tabs/{id}/capture/stop",
            post(tab_routes::stop_capture),
        )
        .route("/api/tabs/{id}/resize", post(tab_routes::resize_tab))
        .route(
            "/api/tabs/{id}/resize-owner",
            post(pty_routes::claim_resize_owner),
        )
        .route("/api/tabs/{id}/link-pty", post(tab_routes::link_pty))
        .route(
            "/api/agents/providers/{id}/cli",
            get(super::provider_cli_routes::status).post(super::provider_cli_routes::run),
        )
        .route(
            "/api/agents/providers/{id}/install-in-tab",
            post(agent_routes::install_provider_in_tab),
        )
        .route(
            "/api/tabs/{id}/delayed-messages",
            get(delayed_send_routes::list).post(delayed_send_routes::create),
        )
        .route(
            "/api/tabs/{id}/system-heartbeats",
            get(delayed_send_routes::system_heartbeats),
        )
        .route(
            "/api/delayed-messages/{id}",
            axum::routing::patch(delayed_send_routes::update).delete(delayed_send_routes::delete),
        )
        .route(
            "/api/delayed-messages/{id}/send-now",
            post(delayed_send_routes::send_now),
        )
        .route(
            "/api/tabs/{id}/role",
            post(agent_routes::set_tab_role).delete(agent_routes::clear_tab_role),
        )
        .route("/api/tabs/{id}/status", get(agent_routes::get_tab_status))
        .route("/api/tabs/{id}/report", post(agent_routes::submit_report))
        .route("/api/tabs/{id}/reports", get(agent_routes::get_reports))
        .route(
            "/api/tabs/{id}/can-spawn",
            post(agent_routes::set_can_spawn),
        )
        .route(
            "/api/tabs/{id}/agent/restart",
            post(agent_routes::agent_restart_handler),
        )
        .route(
            "/api/tabs/{id}/agent/model",
            post(super::agent_model_routes::agent_model_handler),
        )
        .route(
            "/api/tabs/{id}/agent/service-tiers",
            get(super::agent_model_routes::agent_service_tiers),
        )
        .route(
            "/api/tabs/{id}/agent-type",
            post(agent_routes::set_agent_type),
        )
        .route(
            "/api/tabs/{id}/prompt/respond",
            post(agent_routes::respond_prompt),
        )
        .route(
            "/api/tabs/{id}/prompt/clear",
            post(agent_routes::clear_prompt),
        )
        .route(
            "/api/tabs/{id}/permission-auto-confirm",
            get(super::permission_auto_confirm_routes::get_permission_auto_confirm)
                .post(super::permission_auto_confirm_routes::set_permission_auto_confirm),
        )
        .route(
            "/api/tabs/{id}/hook/permission",
            post(hook_routes::hook_permission),
        )
        .route("/api/tabs/{id}/hook/stop", post(hook_routes::hook_stop))
        .route(
            "/api/tabs/{id}/hook/context",
            post(hook_routes::context_feed::ingest)
                .layer(axum::extract::DefaultBodyLimit::max(65_536)),
        )
        .route(
            "/api/tabs/{id}/hook/session_start",
            post(hook_routes::hook_session_start),
        )
        .route(
            "/api/tabs/{id}/hook/provider_event",
            post(hook_routes::hook_provider_event),
        )
        .route(
            "/api/tabs/{id}/launch-artifacts/release",
            post(hook_routes::release_launch_artifacts_api),
        )
        .route(
            "/api/tabs/{id}/session/rebind",
            post(super::session_binding_routes::rebind_session),
        )
        .route(
            "/api/tabs/{id}/repair",
            post(super::tab_repair_routes::repair_tab),
        )
        .route(
            "/api/tabs/{id}/adopt-agent",
            post(super::tab_adopt_routes::adopt_agent),
        )
        .route(
            "/api/tabs/{id}/session/binding-state",
            get(super::session_binding_routes::binding_state),
        )
        .route(
            "/api/agents/providers",
            get(agent_routes::list_agent_providers),
        )
        .route(
            "/api/agents/providers/refresh",
            post(super::agent_model_catalog_routes::refresh_agent_provider_models),
        )
        .route(
            "/api/remote-workers",
            get(agent_routes::remote_workers)
                .post(agent_routes::record_remote_worker)
                .delete(agent_routes::forget_remote_worker),
        )
}
