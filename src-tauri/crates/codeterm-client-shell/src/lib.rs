//! Native window shell of the client: Tauri runtime aliases, desktop commands and the pair updater.

pub mod app_runtime;
pub mod application_host;
mod autostart;
#[cfg(target_os = "linux")]
pub use autostart::refresh_owned_linux_unit;
#[cfg(target_os = "macos")]
pub use autostart::refresh_owned_macos_agent;
#[cfg(target_os = "windows")]
pub use autostart::refresh_owned_windows_task;
pub mod clipboard_files;
pub mod commands;
mod update;
