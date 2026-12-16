use crate::host_ports::ServerApiAttachmentSlot;
use tauri::Manager;

pub(crate) fn handle_window_event(
    window: &codeterm_client_shell::app_runtime::Window,
    event: &tauri::WindowEvent,
) {
    crate::webview_visibility::handle_window_event(window, event);
    if crate::app_windows::app_id_from_label(window.label()).is_some() {
        crate::app_windows::handle_detached_window_event(window, event);
        return;
    }
    if crate::screenshot::is_overlay_window(window.label()) {
        crate::screenshot::handle_overlay_window_event(window, event);
        return;
    }
    if window.label() == crate::main_view::MAIN_VIEW_LABEL
        && matches!(event, tauri::WindowEvent::Destroyed)
    {
        crate::main_view::forget(window.app_handle());
        crate::app_surfaces::host_window_destroyed(window.app_handle());
    }
    if window.label() == "main"
        && matches!(event, tauri::WindowEvent::Destroyed)
        && crate::app_windows::should_close_detached_windows_on_main_destroyed(
            crate::crash::shutdown::is_shutting_down(),
        )
    {
        crate::app_windows::close_all_app_windows(window.app_handle());
        crate::screenshot::destroy_all_overlays(window.app_handle());
    }
    if window.label() == "main" {
        let active = match event {
            tauri::WindowEvent::Focused(focused) => {
                Some(*focused && window.is_visible().unwrap_or(false))
            }
            tauri::WindowEvent::Destroyed | tauri::WindowEvent::CloseRequested { .. } => {
                Some(false)
            }
            _ => None,
        };
        if let (Some(active), Some(slot)) = (
            active,
            window
                .app_handle()
                .try_state::<crate::host_ports::native_client::NativeHostClientSlot>(),
        ) {
            slot.set_output_window_active(active);
        }
    }
    if matches!(event, tauri::WindowEvent::Focused(true)) && window.label() == "main" {
        if let Some(attachment) = window
            .app_handle()
            .try_state::<ServerApiAttachmentSlot>()
            .and_then(|slot| slot.current())
        {
            tauri::async_runtime::spawn(async move {
                if let Err(error) = attachment.refresh_plan_on_focus().await {
                    log::debug!("[desktop] server focus refresh failed: {error}");
                }
            });
        }
    }
    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
        if window.label() == "starting" {
            api.prevent_close();
            let _ = crate::run::request_client_quit_exact(window.app_handle(), None);
            return;
        }
        if window.label() != "main" {
            return;
        }
        if !super::desktop_lifecycle::close_requested(window) {
            return;
        }

        let app = window.app_handle();
        if let Some(attachment) = app
            .try_state::<ServerApiAttachmentSlot>()
            .and_then(|slot| slot.current())
        {
            tauri::async_runtime::spawn(async move {
                if let Err(error) = attachment.save_session().await {
                    log::debug!("[desktop] server close snapshot request failed: {error}");
                }
            });
        }
    }
}
