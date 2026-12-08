//! Linux: tauri packs child webviews into the window's vertical box, where bounds have no effect.
//! The host webview moves once into a GtkOverlay; every app webview becomes an overlay child whose
//! allocation the overlay asks us for (`get-child-position`). A pass stores the new rectangles and
//! queues one overlay allocation: no size negotiation up the window, no per-widget resize queue,
//! and children may extend past the window edge without being pushed back in.
//! Everything here runs on the main thread, which also owns (and drops) every GTK object kept below.

use std::cell::RefCell;
use std::collections::HashMap;

use codeterm_client_shell::app_runtime::AppHandle;
use gtk::prelude::*;
use webkit2gtk::{WebProcessTerminationReason, WebViewExt};

use super::commands::{emit_stopped, CallerWebview};
use super::registry::SurfaceSyncEntry;

struct Surface {
    widget: gtk::Widget,
    view: webkit2gtk::WebView,
    /// Logical pixels relative to the overlay; None until the host placed it once.
    allocation: Option<gtk::Allocation>,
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
    overlay.connect_get_child_position(|_, widget| {
        let allocation = SURFACES.with(|surfaces| {
            surfaces
                .borrow()
                .values()
                .find(|surface| &surface.widget == widget)
                .and_then(|surface| surface.allocation)
        })?;
        // GTK expects a measure before every allocation; the result is cached and cheap.
        let _ = widget.preferred_size();
        Some(allocation)
    });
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
                allocation: None,
            },
        )
    });
    Ok(())
}

/// Main thread only. GTK places overlay children in logical pixels. Widgets are shown and hidden
/// after the surface map is released, because GTK may call back into it (`get-child-position`).
pub(super) fn apply(placements: &[(String, SurfaceSyncEntry)]) {
    let mut moved = false;
    let mut hide = Vec::new();
    let mut show = Vec::new();
    SURFACES.with(|surfaces| {
        let mut surfaces = surfaces.borrow_mut();
        for (label, entry) in placements {
            let Some(surface) = surfaces.get_mut(label) else {
                continue;
            };
            let placement = entry.bounds.to_physical();
            if let Some(placement) = placement {
                let scale = f64::from(surface.widget.scale_factor().max(1));
                let logical = |value: f64| (value / scale).round() as i32;
                let allocation = gtk::Allocation::new(
                    logical(f64::from(placement.x)),
                    logical(f64::from(placement.y)),
                    logical(f64::from(placement.width)).max(1),
                    logical(f64::from(placement.height)).max(1),
                );
                if surface.allocation != Some(allocation) {
                    surface.allocation = Some(allocation);
                    moved = true;
                }
            }
            if !entry.visible {
                hide.push(surface.widget.clone());
            } else if placement.is_some() {
                show.push(surface.widget.clone());
            }
        }
    });
    for widget in hide.iter().filter(|widget| widget.is_visible()) {
        widget.hide();
    }
    if moved {
        LAYER.with(|layer| {
            if let Some(overlay) = layer.borrow().as_ref() {
                overlay.queue_allocate();
            }
        });
    }
    for widget in show.iter().filter(|widget| !widget.is_visible()) {
        widget.show_all();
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
