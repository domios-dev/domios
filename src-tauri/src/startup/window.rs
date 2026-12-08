//! Window styling + system tray setup.

/// Set window icon and apply platform-specific styling.
pub(crate) fn setup_window_styling(window: &codeterm_client_shell::app_runtime::WebviewWindow) {
    let icon_bytes = include_bytes!("../../icons/icon.png");
    if let Ok(mut reader) = png::Decoder::new(std::io::Cursor::new(icon_bytes)).read_info() {
        let info = reader.info().clone();
        let mut rgba = vec![0u8; reader.output_buffer_size()];
        if reader.next_frame(&mut rgba).is_ok() {
            let icon = tauri::image::Image::new_owned(rgba, info.width, info.height);
            let _ = window.set_icon(icon);
        }
    }

    #[cfg(target_os = "macos")]
    style_macos_window(window);
}

/// AppKit accepts window changes only on the main thread; an async command (app pop-out) runs
/// on a runtime worker, where setStyleMask threw and aborted the client. Off the main thread the
/// styling is queued to it, ahead of any later show of this window.
#[cfg(target_os = "macos")]
fn style_macos_window(window: &codeterm_client_shell::app_runtime::WebviewWindow) {
    if objc2::MainThreadMarker::new().is_some() {
        apply_macos_styling(window);
        return;
    }
    let target = window.clone();
    if let Err(error) = window.run_on_main_thread(move || apply_macos_styling(&target)) {
        log::warn!("[window] macOS styling not scheduled: {error}");
    }
}

#[cfg(target_os = "macos")]
fn apply_macos_styling(window: &codeterm_client_shell::app_runtime::WebviewWindow) {
    use objc2_app_kit::{NSWindow, NSWindowStyleMask, NSWindowTitleVisibility};
    debug_assert!(
        objc2::MainThreadMarker::new().is_some(),
        "NSWindow styling off the main thread"
    );
    let ns_win_raw = match window.ns_window() {
        Ok(h) => h,
        Err(_) => {
            log::warn!("[window] ns_window() failed — skipping macOS styling");
            return;
        }
    };
    let ns_win = ns_win_raw as *mut objc2::runtime::AnyObject;
    let styled = objc2::exception::catch(std::panic::AssertUnwindSafe(|| unsafe {
        let ns_window: &NSWindow = &*(ns_win as *const NSWindow);
        let mut mask = ns_window.styleMask();
        mask |= NSWindowStyleMask::Titled;
        mask |= NSWindowStyleMask::FullSizeContentView;
        ns_window.setStyleMask(mask);
        ns_window.setTitlebarAppearsTransparent(true);
        ns_window.setTitleVisibility(NSWindowTitleVisibility::Hidden);
        ns_window.setHasShadow(true);
        use objc2::msg_send;
        for i in 0..3_isize {
            let btn: *mut objc2::runtime::AnyObject = msg_send![ns_window, standardWindowButton: i];
            if !btn.is_null() {
                let _: () = msg_send![btn, setHidden: true];
            }
        }
    }));
    if let Err(exception) = styled {
        log::error!("[window] macOS styling raised {exception:?}");
    }
}

/// Build and configure the system tray icon and menu.
pub(crate) fn build_system_tray(
    app: &codeterm_client_shell::app_runtime::App,
) -> Result<(), Box<dyn std::error::Error>> {
    use tauri::menu::{MenuBuilder, MenuItemBuilder};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let show = MenuItemBuilder::with_id("show", "Show Domios").build(app)?;
    let retry = MenuItemBuilder::with_id("retry-daemon", "Retry daemon listener").build(app)?;
    let quit = MenuItemBuilder::with_id("quit", "Quit").build(app)?;
    let menu = MenuBuilder::new(app)
        .item(&show)
        .item(&retry)
        .separator()
        .item(&quit)
        .build()?;

    let tray_icon = {
        // macOS: template image (white on transparent, auto-adapts to light/dark)
        #[cfg(target_os = "macos")]
        let bytes = include_bytes!("../../icons/tray-template.png");
        #[cfg(not(target_os = "macos"))]
        let bytes = include_bytes!("../../icons/32x32.png");

        let mut reader = png::Decoder::new(std::io::Cursor::new(bytes))
            .read_info()
            .expect("Failed to decode tray icon PNG");
        let info = reader.info().clone();
        let mut rgba = vec![0u8; reader.output_buffer_size()];
        reader
            .next_frame(&mut rgba)
            .expect("Failed to read tray icon frame");
        tauri::image::Image::new_owned(rgba, info.width, info.height)
    };

    let _tray = TrayIconBuilder::new()
        .tooltip("Domios")
        .icon(tray_icon)
        .icon_as_template(cfg!(target_os = "macos"))
        .menu(&menu)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "retry-daemon" => super::frontend_shell::retry(app),
            "show" => super::desktop_lifecycle::activate(app),
            "quit" => {
                crate::app_windows::close_all_app_windows(app);
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                super::desktop_lifecycle::activate(tray.app_handle());
            }
        })
        .build(app)?;

    Ok(())
}
