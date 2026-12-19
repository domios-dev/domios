pub mod account;
pub mod agent;
pub(crate) mod agent_provider_switch;
pub(crate) mod agent_restart;
pub mod agent_runtime;
mod agent_spawn;
pub mod analytics;
pub mod appearance;
pub mod blueprint;
pub mod bridge;
pub mod canvas;
pub mod capabilities;
pub mod cron;
pub mod curator;
pub mod delayed;
pub mod docs;
pub mod dream;
pub mod effort;
pub mod error_contract;
pub mod essence_map;
pub mod graph_hubs;
pub mod graph_mutate;
pub mod hints;
mod host_credentials;
pub mod identify;
pub(crate) mod inbound;
pub mod install;
pub mod integration;
pub mod live_transcript;
pub mod local_io;
pub mod machine_load;
pub mod manifest;
pub mod mcp;
pub mod mem;
pub mod mem_secret;
pub mod mem_secret_autounlock;
pub mod mem_secret_failure;
pub mod mesh;
pub mod model_error;
pub mod model_provider;
pub mod notify;
pub mod orchestrator;
pub mod output;
pub mod pad;
pub mod paste;
pub mod payload_source;
pub mod plan;
pub mod plan_curator;
pub mod plan_doctor;
pub mod plan_doctor_competition;
pub mod plan_elements;
pub mod plan_errors;
pub mod plan_files;
pub mod plan_handoff;
pub mod plan_heartbeat;
pub mod plan_in_progress;
pub mod plan_lanes;
pub mod plan_linking;
pub mod plan_local;
pub mod plan_markdown;
pub mod plan_next;
pub mod plan_output;
pub mod plan_prune;
pub mod plan_reconcile;
pub mod plan_record;
pub mod plan_render;
pub mod plan_sections;
pub mod plan_skill;
pub mod plan_state;
pub mod plan_tags;
pub mod plan_task_retag;
pub mod plan_task_update;
pub mod plugin;
pub mod print;
pub mod quoted_handoff;
pub mod radar;
mod remote_team;
pub mod report_attribution;
pub mod report_body;
pub mod report_guard;
pub mod report_lane;
pub mod resolved_text;
pub mod rest_api;
pub mod role;
pub mod secret;
pub mod send_text;
pub mod service;
pub mod sessions;
pub mod spec;
pub mod supporter;
pub(crate) mod supporter_render;
pub mod surface;
pub mod system;
pub mod tab;
mod tab_restart;
pub mod tab_todo;
pub mod task;
pub mod task_list_render;
pub mod team;
pub mod test_plan;
pub mod theme;
pub mod todo;
pub mod trace;
pub mod update;
pub mod usage;
pub mod wallpaper;
pub mod web;
pub mod worker;
mod workspace_map;

pub(crate) fn render_workspace_map(
    workspaces: &serde_json::Value,
    tabs: Option<&serde_json::Value>,
    teams: Option<&serde_json::Value>,
    plans: Option<&serde_json::Value>,
    caller_workspace_id: Option<&str>,
    caller_tab_id: Option<&str>,
) -> String {
    workspace_map::render(
        workspaces,
        tabs,
        teams,
        plans,
        caller_workspace_id,
        caller_tab_id,
    )
}

pub mod app;
pub mod app_workspace;
