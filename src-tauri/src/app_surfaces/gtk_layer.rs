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
use super::registry::{logical_per_device_pixel, HostViewport, SurfaceSyncEntry};

struct Surface {
    widget: gtk::Widget,
    view: webkit2gtk::WebView,
}

thread_local! {
    static LAYER: RefCell<Option<gtk::Overlay>> = const { RefCell::new(None) };
    static SURFACES: RefCell<HashMap<String, Surface>> = RefCell::new(HashMap::new());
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
    SURFACES.with(|surfaces| {
        surfaces.borrow_mut().insert(
            label,
            Surface {
                widget,
                view: view.clone(),
            },
        )
    });
    Ok(())
}

/// Main thread only. GTK places overlay children in logical pixels. Widgets are taken out of the
/// surface map first, because GTK may run handlers that reach it while they change.
pub(super) fn apply(placements: &[(String, SurfaceSyncEntry)], viewport: Option<HostViewport>) {
    let Some(overlay) = LAYER.with(|layer| layer.borrow().clone()) else {
        return;
    };
    let widgets: Vec<(&str, gtk::Widget, &SurfaceSyncEntry)> = SURFACES.with(|surfaces| {
        let surfaces = surfaces.borrow();
        placements
            .iter()
            .filter_map(|(label, entry)| {
                let surface = surfaces.get(label)?;
                Some((label.as_str(), surface.widget.clone(), entry))
            })
            .collect()
    });
    let measure = || {
        let host_width = overlay.child().map_or(0, |host| host.allocated_width());
        (
            host_width,
            logical_per_device_pixel(host_width, viewport, overlay.scale_factor()),
        )
    };
    let (mut host_width, mut factor) = measure();
    place(&widgets, factor);
    lay_out(&overlay);
    // The host itself may have been allocated only now (first pass at startup): place again with
    // the scale it really has.
    let (settled_width, settled_factor) = measure();
    if (settled_factor - factor).abs() > 1e-4 {
        (host_width, factor) = (settled_width, settled_factor);
        place(&widgets, factor);
        lay_out(&overlay);
    }
    if super::probe_enabled() {
        for (label, widget, entry) in &widgets {
            log::info!(
                target: "app_surfaces",
                "gtk {label} visible={} placement={:?} factor={factor:.4} host_width={host_width} viewport={viewport:?} mapped={} allocated={}x{}",
                entry.visible,
                entry.bounds.to_physical(),
                widget.is_mapped(),
                widget.allocated_width(),
                widget.allocated_height(),
            );
        }
    }
}

fn place(widgets: &[(&str, gtk::Widget, &SurfaceSyncEntry)], factor: f64) {
    let logical = |value: f64| (value * factor).round() as i32;
    for (_, widget, entry) in widgets {
        let placement = entry.bounds.to_physical();
        if !entry.visible {
            widget.hide();
        }
        if let Some(placement) = placement {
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
}

/// GTK lays out on its next frame, which a window that is not drawing yet (startup) never
/// reaches; a webview shown before it was allocated stayed at 1x1 until the window resized.
fn lay_out(overlay: &gtk::Overlay) {
    if let Some(window) = overlay
        .toplevel()
        .and_then(|toplevel| toplevel.downcast::<gtk::Container>().ok())
    {
        window.check_resize();
    }
}

/// Main thread. The window owning the overlay was destroyed; a new main window builds its own.
pub(super) fn reset() {
    let surfaces = SURFACES.with(|surfaces| std::mem::take(&mut *surfaces.borrow_mut()));
    for surface in surfaces.into_values() {
        surface.view.terminate_web_process();
    }
    LAYER.with(|layer| layer.borrow_mut().take());
}

/// A page that hangs never notices its view closing, so its content process is ended explicitly
/// before the view goes (Reload, Stop, close, client exit).
pub(super) fn release(app: &AppHandle, label: &str) -> Result<(), String> {
    let label = label.to_owned();
    app.run_on_main_thread(move || {
        let released = SURFACES.with(|surfaces| surfaces.borrow_mut().remove(&label));
        if let Some(surface) = released {
            surface.view.terminate_web_process();
        }
    })
    .map_err(|error| format!("app surface: release not scheduled: {error}"))
}
