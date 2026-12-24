use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(default)]
pub struct KeybindingsConfig {
    pub new_tab: String,
    pub reopen_tab: String,
    pub close_tab: String,
    pub next_tab: String,
    pub prev_tab: String,
    pub new_workspace: String,
    pub copy: String,
    pub paste: String,
    pub search: String,
    pub zoom_in: String,
    pub zoom_out: String,
    pub zoom_reset: String,
    pub open_settings: String,
    pub dictation: String,
    pub screenshot: String,
    pub screen_recording: String,
}

impl Default for KeybindingsConfig {
    fn default() -> Self {
        Self {
            new_tab: "Ctrl+T".to_string(),
            reopen_tab: "Ctrl+Shift+T".to_string(),
            close_tab: "Ctrl+W".to_string(),
            next_tab: "Ctrl+Tab".to_string(),
            prev_tab: "Ctrl+Shift+Tab".to_string(),
            new_workspace: "Ctrl+Shift+N".to_string(),
            copy: "Ctrl+Shift+C".to_string(),
            paste: "Ctrl+Shift+V".to_string(),
            search: "Ctrl+Shift+F".to_string(),
            zoom_in: "Ctrl+=".to_string(),
            zoom_out: "Ctrl+-".to_string(),
            zoom_reset: "Ctrl+0".to_string(),
            open_settings: "Ctrl+,".to_string(),
            dictation: "Ctrl+Shift+Space".to_string(),
            #[cfg(target_os = "macos")]
            screenshot: "Option+4".to_string(),
            #[cfg(not(target_os = "macos"))]
            screenshot: "Alt+4".to_string(),
            #[cfg(target_os = "macos")]
            screen_recording: "Cmd+5".to_string(),
            #[cfg(not(target_os = "macos"))]
            screen_recording: "Alt+5".to_string(),
        }
    }
}
