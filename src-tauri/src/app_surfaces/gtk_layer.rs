//! Linux: tauri packs child webviews into the window's vertical box, where bounds have no effect.
//! The host webview moves once into a GtkOverlay; every app webview becomes an overlay child that
//! fills the overlay and is inset to its slot by margins on all four sides. A start-aligned child
//! would get its natural size, which for WebKit is its last content size: it could grow but never
//! shrink. Everything here runs on the main thread, which also owns (and drops) every GTK object.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;

use codeterm_client_shell::app_runtime::AppHandle;
use gtk::prelude::*;
use webkit2gtk::{WebProcessTerminationReason, WebViewExt};

use super::commands::{emit_stopped, CallerWebview};
use super::registry::{
    edge_insets, gtk_mapping, logical_per_device_pixel, GtkMapping, HostViewport, SurfaceSyncEntry,
};

/// A slot in GTK logical pixels relative to the overlay.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct SlotRect {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

struct Surface {
    widget: gtk::Widget,
    view: webkit2gtk::WebView,
    slot: Option<SlotRect>,
    /// Mapped invisibly at its slot only so WebKit can render a still of it.
    priming: bool,
}

thread_local! {
    static LAYER: RefCell<Option<gtk::Overlay>> = const { RefCell::new(None) };
    static SURFACES: RefCell<HashMap<String, Surface>> = RefCell::new(HashMap::new());
    /// The overlay size the end and bottom insets were computed for.
    static INSET_BASIS: Cell<(i32, i32)> = const { Cell::new((0, 0)) };
}

/// Main thread, in the turn that created `child`: moves it into the overlay layer and reports its
/// content process crashes. On the main thread `with_webview` runs before it returns.
pub(super) fn adopt(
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
    let (sender, receiver) = std::sync::mpsc::channel();
    let label = child.label().to_owned();
    let app = app.clone();
    let app_id = app_id.to_owned();
    child
        .with_webview(move |platform| {
            let _ = sender.send(attach(label, &platform.inner(), app, app_id));
        })
        .map_err(|error| format!("app surface: webview unavailable: {error}"))?;
    receiver.try_recv().map_err(|_| {
        "app surface: overlay placement did not run in the creating turn".to_string()
    })?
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
    // End and bottom insets depend on the overlay size; a window resize that moves no slot (a
    // floating app) still has to refit them. Changing margins inside an allocation is deferred.
    overlay.connect_size_allocate(|overlay, allocation| {
        if INSET_BASIS.with(Cell::get) != (allocation.width(), allocation.height()) {
            let overlay = overlay.clone();
            gtk::glib::idle_add_local_once(move || refit_all(&overlay));
        }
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
    widget.set_halign(gtk::Align::Fill);
    widget.set_valign(gtk::Align::Fill);
    widget.set_size_request(-1, -1);
    // The window's own show-all at startup must not map an app webview that has no slot yet: it
    // would fill the whole window. Only placement shows it.
    widget.set_no_show_all(true);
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
                slot: None,
                priming: false,
            },
        )
    });
    Ok(())
}

/// Main thread only. Widgets are changed after the surface map is released, because GTK may run
/// handlers that reach it while they change.
pub(super) fn apply(placements: &[(String, SurfaceSyncEntry)], viewport: Option<HostViewport>) {
    let Some(overlay) = LAYER.with(|layer| layer.borrow().clone()) else {
        return;
    };
    let factor = scale_of(&overlay, viewport);
    place(&overlay, placements, factor);
    lay_out(&overlay);
    // The host itself may have been allocated only now (first pass at startup): place again with
    // the scale it really has.
    let settled = scale_of(&overlay, viewport);
    if (settled - factor).abs() > 1e-4 {
        place(&overlay, placements, settled);
        lay_out(&overlay);
    }
    if super::probe_enabled() {
        log_placements(&overlay, placements, settled, viewport);
    }
}

fn scale_of(overlay: &gtk::Overlay, viewport: Option<HostViewport>) -> f64 {
    let host_width = overlay.child().map_or(0, |host| host.allocated_width());
    logical_per_device_pixel(host_width, viewport, overlay.scale_factor())
}

fn place(overlay: &gtk::Overlay, placements: &[(String, SurfaceSyncEntry)], factor: f64) {
    let logical = |value: f64| (value * factor).round() as i32;
    if overlay.allocated_width() <= 1 || overlay.allocated_height() <= 1 {
        lay_out(overlay);
    }
    let changes: Vec<(gtk::Widget, Option<SlotRect>, bool, bool, bool)> =
        SURFACES.with(|surfaces| {
            let mut surfaces = surfaces.borrow_mut();
            placements
                .iter()
                .filter_map(|(label, entry)| {
                    let surface = surfaces.get_mut(label)?;
                    let slot = entry.bounds.to_physical().map(|placement| SlotRect {
                        x: logical(f64::from(placement.x)),
                        y: logical(f64::from(placement.y)),
                        width: logical(f64::from(placement.width)).max(1),
                        height: logical(f64::from(placement.height)).max(1),
                    });
                    if slot.is_some() {
                        surface.slot = slot;
                    }
                    let priming = surface.priming;
                    if entry.visible {
                        surface.priming = false;
                    }
                    Some((
                        surface.widget.clone(),
                        slot,
                        surface.slot.is_some(),
                        entry.visible,
                        priming,
                    ))
                })
                .collect()
        });
    let basis = overlay_size(overlay);
    for (widget, slot, committed, visible, priming) in changes {
        let mapping = gtk_mapping(committed, basis, visible, priming);
        if mapping == GtkMapping::Unmapped {
            widget.hide();
        }
        if let Some(slot) = slot {
            inset(&widget, slot, basis);
        }
        if mapping == GtkMapping::Shown {
            if priming {
                reveal(overlay, &widget);
            }
            widget.show();
        }
    }
}

/// A covered surface that was never shown has no size, so WebKit cannot render a still of it. It
/// is mapped at its slot fully transparent and input-transparent until the still is taken.
pub(super) async fn prime_for_still(app: &AppHandle, label: &str) -> bool {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let label = label.to_owned();
    let scheduled = app.run_on_main_thread(move || {
        let _ = sender.send(prime(&label));
    });
    scheduled.is_ok() && receiver.await.unwrap_or(false)
}

fn prime(label: &str) -> bool {
    let Some(overlay) = LAYER.with(|layer| layer.borrow().clone()) else {
        return false;
    };
    // Insets are only right against an allocated overlay.
    lay_out(&overlay);
    let basis = overlay_size(&overlay);
    let candidate = SURFACES.with(|surfaces| {
        let mut surfaces = surfaces.borrow_mut();
        let surface = surfaces.get_mut(label)?;
        let slot = surface.slot?;
        if surface.priming
            || surface.widget.is_mapped()
            || gtk_mapping(true, basis, false, true) != GtkMapping::Transparent
        {
            return None;
        }
        surface.priming = true;
        Some((surface.widget.clone(), slot))
    });
    let Some((widget, slot)) = candidate else {
        return false;
    };
    inset(&widget, slot, basis);
    // Transparent and input-transparent before the first map, so no frame shows it over host UI.
    widget.set_opacity(0.0);
    overlay.set_overlay_pass_through(&widget, true);
    widget.show();
    lay_out(&overlay);
    true
}

/// The still is taken: a primed surface goes back to hidden unless a placement showed it meanwhile.
pub(super) fn end_still(app: &AppHandle, label: &str) {
    let label = label.to_owned();
    let _ = app.run_on_main_thread(move || {
        let widget = SURFACES.with(|surfaces| {
            let mut surfaces = surfaces.borrow_mut();
            let surface = surfaces.get_mut(&label)?;
            std::mem::take(&mut surface.priming).then(|| surface.widget.clone())
        });
        let overlay = LAYER.with(|layer| layer.borrow().clone());
        if let (Some(widget), Some(overlay)) = (widget, overlay) {
            widget.hide();
            reveal(&overlay, &widget);
        }
    });
}

fn reveal(overlay: &gtk::Overlay, widget: &gtk::Widget) {
    widget.set_opacity(1.0);
    overlay.set_overlay_pass_through(widget, false);
}

/// Main thread soon. Ends the content process of a page that stopped answering; the view stays
/// until Reload recreates it.
pub(super) fn terminate(app: &AppHandle, label: &str) {
    let label = label.to_owned();
    let _ = app.run_on_main_thread(move || {
        let view = SURFACES.with(|surfaces| {
            surfaces
                .borrow()
                .get(&label)
                .map(|surface| surface.view.clone())
        });
        if let Some(view) = view {
            view.terminate_web_process();
        }
    });
}

/// The overlay changed size: every placed surface gets insets for the new size.
fn refit_all(overlay: &gtk::Overlay) {
    let placed: Vec<(gtk::Widget, SlotRect)> = SURFACES.with(|surfaces| {
        surfaces
            .borrow()
            .values()
            .filter_map(|surface| Some((surface.widget.clone(), surface.slot?)))
            .collect()
    });
    let basis = overlay_size(overlay);
    for (widget, slot) in placed {
        inset(&widget, slot, basis);
    }
}

fn overlay_size(overlay: &gtk::Overlay) -> (i32, i32) {
    let size = (overlay.allocated_width(), overlay.allocated_height());
    INSET_BASIS.with(|basis| basis.set(size));
    size
}

fn inset(widget: &gtk::Widget, slot: SlotRect, (width, height): (i32, i32)) {
    let (start, end) = edge_insets(slot.x, slot.width, width);
    let (top, bottom) = edge_insets(slot.y, slot.height, height);
    widget.set_margin_start(start);
    widget.set_margin_end(end);
    widget.set_margin_top(top);
    widget.set_margin_bottom(bottom);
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

fn log_placements(
    overlay: &gtk::Overlay,
    placements: &[(String, SurfaceSyncEntry)],
    factor: f64,
    viewport: Option<HostViewport>,
) {
    let widgets: Vec<(&str, bool, gtk::Widget, Option<SlotRect>)> = SURFACES.with(|surfaces| {
        let surfaces = surfaces.borrow();
        placements
            .iter()
            .filter_map(|(label, entry)| {
                let surface = surfaces.get(label)?;
                Some((
                    label.as_str(),
                    entry.visible,
                    surface.widget.clone(),
                    surface.slot,
                ))
            })
            .collect()
    });
    let overlay_size = (overlay.allocated_width(), overlay.allocated_height());
    for (label, visible, widget, slot) in widgets {
        log::info!(
            target: "app_surfaces",
            "gtk {label} visible={visible} slot={slot:?} factor={factor:.4} overlay={overlay_size:?} viewport={viewport:?} mapped={} allocated={}x{}",
            widget.is_mapped(),
            widget.allocated_width(),
            widget.allocated_height(),
        );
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
