//! Linux: tauri packs child webviews into the window's vertical box, where bounds have no effect.
//! The host webview moves once into a GtkOverlay; every app webview becomes an overlay child,
//! start-aligned and placed by its margins and size request. Everything here runs on the main
//! thread, which also owns (and drops) every GTK object kept below.

use std::cell::RefCell;
use std::collections::HashMap;

use codeterm_client_shell::app_runtime::AppHandle;
use gtk::prelude::*;
use webkit2gtk::{WebProcessTerminationReason, WebViewExt};

use super::commands::{emit_stopped, CallerWebview};
use super::registry::SurfaceSyncEntry;

thread_local! {
    static LAYER: RefCell<Option<gtk::Overlay>> = const { RefCell::new(None) };
    static SURFACES: RefCell<HashMap<String, gtk::Widget>> = RefCell::new(HashMap::new());
}

/// Moves a new child webview into the overlay layer and reports its content process crashes.
pub(super) async fn adopt(
    app: &AppHandle,
    host: &CallerWebview,
    child: &CallerWebview,
    app_id: &str,
) -> Result<(), String> {
    host.with_webview(|platform| {
        if let Err(error) = ensure_layer(&platform.inner()) {
            log::warn!(target: "app_surfaces", "{error}");
        }
    })
    .map_err(|error| format!("app surface: host webview unavailable: {error}"))?;
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let label = child.label().to_owned();
    let app = app.clone();
    let app_id = app_id.to_owned();
    child
        .with_webview(move |platform| {
            let _ = sender.send(attach(label, &platform.inner(), app, app_id));
        })
        .map_err(|error| format!("app surface: webview unavailable: {error}"))?;
    receiver
        .await
        .map_err(|_| "app surface: overlay placement was dropped".to_string())?
}

fn ensure_layer(host: &webkit2gtk::WebView) -> Result<(), String> {
    if LAYER.with(|layer| layer.borrow().is_some()) {
        return Ok(());
    }
    let host_widget = host.clone().upcast::<gtk::Widget>();
    let container = host_widget
        .parent()
        .and_then(|parent| parent.downcast::<gtk::Box>().ok())
        .ok_or_else(|| "app surface: host webview is not inside the window box".to_string())?;
    let overlay = gtk::Overlay::new();
    container.remove(&host_widget);
    overlay.add(&host_widget);
    container.pack_start(&overlay, true, true, 0);
    overlay.show();
    LAYER.with(|layer| *layer.borrow_mut() = Some(overlay));
    Ok(())
}

fn attach(
    label: String,
    view: &webkit2gtk::WebView,
    app: AppHandle,
    app_id: String,
) -> Result<(), String> {
    let overlay = LAYER
        .with(|layer| layer.borrow().clone())
        .ok_or_else(|| "app surface: overlay layer unavailable".to_string())?;
    let widget = view.clone().upcast::<gtk::Widget>();
    if let Some(parent) = widget
        .parent()
        .and_then(|parent| parent.downcast::<gtk::Container>().ok())
    {
        parent.remove(&widget);
    }
    widget.set_halign(gtk::Align::Start);
    widget.set_valign(gtk::Align::Start);
    widget.hide();
    overlay.add_overlay(&widget);
    view.connect_web_process_terminated(move |_, reason| {
        if matches!(
            reason,
            WebProcessTerminationReason::Crashed | WebProcessTerminationReason::ExceededMemoryLimit
        ) {
            emit_stopped(&app, &app_id);
        }
    });
    SURFACES.with(|surfaces| surfaces.borrow_mut().insert(label, widget));
    Ok(())
}

/// Main thread only. GTK places overlay children in logical pixels.
pub(super) fn apply(placements: &[(String, SurfaceSyncEntry)]) {
    SURFACES.with(|surfaces| {
        let surfaces = surfaces.borrow();
        for (label, entry) in placements {
            let Some(widget) = surfaces.get(label) else {
                continue;
            };
            let placement = entry.bounds.to_physical();
            if !entry.visible {
                widget.hide();
            }
            if let Some(placement) = placement {
                let scale = f64::from(widget.scale_factor().max(1));
                let logical = |value: f64| (value / scale).round() as i32;
                widget.set_margin_start(logical(f64::from(placement.x)).max(0));
                widget.set_margin_top(logical(f64::from(placement.y)).max(0));
                widget.set_size_request(
                    logical(f64::from(placement.width)).max(1),
                    logical(f64::from(placement.height)).max(1),
                );
            }
            if entry.visible && placement.is_some() {
                widget.show_all();
            }
        }
    });
}

/// Main thread. The window owning the overlay was destroyed; a new main window builds its own.
pub(super) fn reset() {
    SURFACES.with(|surfaces| surfaces.borrow_mut().clear());
    LAYER.with(|layer| layer.borrow_mut().take());
}

pub(super) fn release(app: &AppHandle, label: &str) -> Result<(), String> {
    let label = label.to_owned();
    app.run_on_main_thread(move || {
        SURFACES.with(|surfaces| surfaces.borrow_mut().remove(&label));
    })
    .map_err(|error| format!("app surface: release not scheduled: {error}"))
}
