pub mod agent;
pub mod config;
pub mod dictation;
pub mod host_transcript;
pub mod launch_failure;
pub mod live_transcript;
pub mod native_host;
pub mod native_update;
pub mod plan;
pub mod pty;
pub mod startup_records;
pub mod svg;
pub mod team;
pub mod trace;
pub mod update;

pub mod server_bootstrap;
#[cfg(test)]
mod test_support;

pub mod app_quit;

pub mod api_contracts;
pub mod workspace_close_preview;

pub use codeterm_team_package::specialization;
pub use workspace_close_preview::*;

pub mod workspace_app;
