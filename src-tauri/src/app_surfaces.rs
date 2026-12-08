//! Native app surfaces (macOS, Linux): every docked, in-tab or floating Workspace App renders in its
//! own child webview of the main window, so each app gets its own web content process. The host page
//! owns placement and policy; this module creates, places, relays for and removes the webviews.
//! Windows keeps app iframes, which WebView2 already runs in their own renderer processes.

use serde::Serialize;

#[cfg(not(windows))]
pub(crate) mod commands;
#[cfg(all(unix, not(target_os = "macos")))]
mod gtk_layer;
#[cfg(not(windows))]
mod native;
#[cfg(any(not(windows), test))]
mod registry;

#[cfg(any(not(windows), test))]
const SURFACE_LABEL_PREFIX: &str = "appsurf-";
/// `iframe` forces the iframe backend, for side-by-side measurements on the same machine.
const BACKEND_OVERRIDE_ENV: &str = "CODETERM_APP_SURFACE_BACKEND";

/// Native child webviews unless the platform lacks them or the owner forces the iframe backend.
fn native_backend_enabled(platform_supported: bool, backend_override: Option<&str>) -> bool {
    platform_supported
        && !backend_override.is_some_and(|value| value.trim().eq_ignore_ascii_case("iframe"))
}

/// `1` in a DEV build starts the host-side measurement probe (see `commands::app_surface_probe_report`).
#[cfg(all(debug_assertions, not(windows)))]
const PROBE_ENV: &str = "CODETERM_APP_SURFACE_PROBE";

#[derive(Serialize)]
pub(crate) struct AppSurfaceCapabilities {
    native_child_webviews: bool,
    probe: bool,
}

#[tauri::command]
pub(crate) fn app_surface_capabilities() -> AppSurfaceCapabilities {
    let backend_override = std::env::var(BACKEND_OVERRIDE_ENV).ok();
    let native_child_webviews =
        native_backend_enabled(cfg!(not(windows)), backend_override.as_deref());
    #[cfg(all(debug_assertions, not(windows)))]
    let probe = std::env::var(PROBE_ENV).is_ok_and(|value| value.trim() == "1");
    #[cfg(not(all(debug_assertions, not(windows))))]
    let probe = false;
    #[cfg(all(debug_assertions, not(windows)))]
    log::info!(target: "app_surfaces", "native_child_webviews={native_child_webviews} probe={probe}");
    AppSurfaceCapabilities {
        native_child_webviews,
        probe,
    }
}

/// Child webviews get the same narrowed shell access as detached app windows, never main's.
#[cfg(any(not(windows), test))]
fn surface_capability_json(
    identifier: &str,
    remote_origin: Option<&str>,
) -> Result<String, serde_json::Error> {
    let mut capability = serde_json::json!({
        "identifier": identifier,
        "description": "Native capabilities for Workspace App child webviews",
        "webviews": [format!("{SURFACE_LABEL_PREFIX}*")],
        "permissions": [
            "allow-native-shell",
            "core:event:allow-listen",
            "core:event:allow-unlisten"
        ]
    });
    match remote_origin {
        Some(origin) => {
            capability["local"] = serde_json::json!(false);
            capability["remote"] = serde_json::json!({ "urls": [format!("{origin}/*")] });
        }
        None => capability["local"] = serde_json::json!(true),
    }
    serde_json::to_string(&capability)
}

#[cfg(test)]
mod tests;
