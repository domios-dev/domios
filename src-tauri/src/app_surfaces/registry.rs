//! Platform-free bookkeeping for native app surfaces: which webview label serves which surface
//! key, and the latest placement per surface waiting for the next main-thread pass.

use std::collections::HashMap;

use serde::Deserialize;

use super::SURFACE_LABEL_PREFIX;

const EMBED_PAGE: &str = "app-embed.html";
const MAX_KEY_LEN: usize = 300;
/// Larger than any real display, small enough that physical math never overflows.
const MAX_SURFACE_SIDE: f64 = 32_768.0;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SurfaceRecord {
    pub(crate) key: String,
    pub(crate) label: String,
    pub(crate) app_id: String,
}

/// Surfaces by host key. Every mount gets a fresh label, so a recreated webview never shares a
/// label with one that is still closing.
#[derive(Debug, Default)]
pub(crate) struct SurfaceRegistry {
    by_key: HashMap<String, SurfaceRecord>,
    next_id: u64,
}

impl SurfaceRegistry {
    /// Reserves a label for `key`; None when the key already has a webview.
    pub(crate) fn reserve(&mut self, key: &str, app_id: &str) -> Option<SurfaceRecord> {
        if self.by_key.contains_key(key) {
            return None;
        }
        self.next_id += 1;
        let record = SurfaceRecord {
            key: key.to_owned(),
            label: format!("{SURFACE_LABEL_PREFIX}{}", self.next_id),
            app_id: app_id.to_owned(),
        };
        self.by_key.insert(key.to_owned(), record.clone());
        Some(record)
    }

    #[cfg(not(windows))]
    pub(crate) fn get(&self, key: &str) -> Option<&SurfaceRecord> {
        self.by_key.get(key)
    }

    pub(crate) fn by_label(&self, label: &str) -> Option<&SurfaceRecord> {
        self.by_key.values().find(|record| record.label == label)
    }

    pub(crate) fn remove(&mut self, key: &str) -> Option<SurfaceRecord> {
        self.by_key.remove(key)
    }

    pub(crate) fn surface_count(&self) -> usize {
        self.by_key.len()
    }

    /// Forgets every surface; labels keep counting, so a later mount never reuses a closing label.
    pub(crate) fn clear(&mut self) -> Vec<SurfaceRecord> {
        self.by_key.drain().map(|(_, record)| record).collect()
    }
}

pub(crate) fn validate_surface_key(key: &str) -> Result<(), String> {
    if key.is_empty() || key.len() > MAX_KEY_LEN || key.chars().any(char::is_control) {
        return Err("app surface: invalid surface key".into());
    }
    Ok(())
}

/// Slot rectangle in physical pixels of the host webview, as the host page measured it.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
pub(crate) struct SurfaceBounds {
    pub(crate) x: f64,
    pub(crate) y: f64,
    pub(crate) width: f64,
    pub(crate) height: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct PhysicalPlacement {
    pub(crate) x: i32,
    pub(crate) y: i32,
    pub(crate) width: u32,
    pub(crate) height: u32,
}

impl SurfaceBounds {
    /// None for non-finite or empty input; a hidden surface keeps its previous placement.
    pub(crate) fn to_physical(self) -> Option<PhysicalPlacement> {
        let values = [self.x, self.y, self.width, self.height];
        if values.iter().any(|value| !value.is_finite()) || self.width < 1.0 || self.height < 1.0 {
            return None;
        }
        let clamp_side = |value: f64| value.round().min(MAX_SURFACE_SIDE) as u32;
        let clamp_origin =
            |value: f64| value.round().clamp(-MAX_SURFACE_SIDE, MAX_SURFACE_SIDE) as i32;
        Some(PhysicalPlacement {
            x: clamp_origin(self.x),
            y: clamp_origin(self.y),
            width: clamp_side(self.width),
            height: clamp_side(self.height),
        })
    }
}

/// The host page's viewport in device pixels, measured with the placements it travels with.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
// macOS places in device pixels and never needs it.
#[cfg_attr(target_os = "macos", allow(dead_code))]
pub(crate) struct HostViewport {
    pub(crate) width: f64,
    pub(crate) height: f64,
}

/// GTK places children in its logical pixels. The host widget's logical width over the host's
/// viewport width in device pixels converts one into the other, whatever page zoom or display
/// scale lies between; without a usable measure the display scale stands in.
#[cfg(any(all(unix, not(target_os = "macos")), test))]
pub(crate) fn logical_per_device_pixel(
    host_logical_width: i32,
    viewport: Option<HostViewport>,
    scale_factor: i32,
) -> f64 {
    match viewport {
        Some(viewport)
            if host_logical_width > 0 && viewport.width.is_finite() && viewport.width >= 1.0 =>
        {
            f64::from(host_logical_width) / viewport.width
        }
        _ => 1.0 / f64::from(scale_factor.max(1)),
    }
}

/// How a GTK app webview may be on screen. A fill-aligned child without a committed slot, or in an
/// overlay not laid out yet, covers the whole window, so it is never mapped then.
#[cfg(any(all(unix, not(target_os = "macos")), test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum GtkMapping {
    Unmapped,
    Shown,
    /// Mapped at its slot fully transparent and input-transparent while a still is taken.
    Transparent,
}

#[cfg(any(all(unix, not(target_os = "macos")), test))]
pub(crate) fn gtk_mapping(
    slot_committed: bool,
    overlay_size: (i32, i32),
    visible: bool,
    capturing: bool,
) -> GtkMapping {
    if !slot_committed || overlay_size.0 <= 1 || overlay_size.1 <= 1 {
        GtkMapping::Unmapped
    } else if visible {
        GtkMapping::Shown
    } else if capturing {
        GtkMapping::Transparent
    } else {
        GtkMapping::Unmapped
    }
}

/// Insets that place a slot inside a fill-aligned GTK child of `available` length. Margins cannot be
/// negative, so a slot past an edge is cut to its visible part; at least one pixel stays, as GTK
/// refuses a negative content size.
#[cfg(any(all(unix, not(target_os = "macos")), test))]
pub(crate) fn edge_insets(origin: i32, length: i32, available: i32) -> (i32, i32) {
    let available = available.max(1);
    let leading = origin.clamp(0, available - 1);
    let trailing = (available - origin - length).clamp(0, available - leading - 1);
    (leading, trailing)
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub(crate) struct SurfaceSyncEntry {
    pub(crate) key: String,
    pub(crate) bounds: SurfaceBounds,
    pub(crate) visible: bool,
}

/// Placements waiting for the main thread. A busy main thread applies only the newest placement
/// per surface: one native move per surface per pass, however many host frames queued up.
#[derive(Debug, Default)]
pub(crate) struct PendingSync {
    entries: Vec<SurfaceSyncEntry>,
    scheduled: bool,
}

impl PendingSync {
    /// True when the caller must schedule a main-thread pass.
    pub(crate) fn merge(&mut self, incoming: Vec<SurfaceSyncEntry>) -> bool {
        for entry in incoming {
            match self
                .entries
                .iter_mut()
                .find(|pending| pending.key == entry.key)
            {
                Some(pending) => *pending = entry,
                None => self.entries.push(entry),
            }
        }
        if self.scheduled || self.entries.is_empty() {
            return false;
        }
        self.scheduled = true;
        true
    }

    pub(crate) fn take(&mut self) -> Vec<SurfaceSyncEntry> {
        self.scheduled = false;
        std::mem::take(&mut self.entries)
    }

    pub(crate) fn forget(&mut self, key: &str) {
        self.entries.retain(|entry| entry.key != key);
    }

    /// The scheduled pass will never run (its main thread is gone); the next merge schedules one.
    pub(crate) fn unschedule(&mut self) {
        self.scheduled = false;
    }

    pub(crate) fn clear(&mut self) {
        self.entries.clear();
        self.scheduled = false;
    }
}

/// No app surface shows before the host reports desk-interactive (its first full UI is revealed):
/// until then placements apply hidden and the newest visible ones are held, then released at once.
#[derive(Debug, Default)]
pub(crate) struct RevealGate {
    open: bool,
    held: Vec<SurfaceSyncEntry>,
}

impl RevealGate {
    /// The placements to apply now.
    pub(crate) fn pass(&mut self, entries: Vec<SurfaceSyncEntry>) -> Vec<SurfaceSyncEntry> {
        if self.open {
            return entries;
        }
        entries
            .into_iter()
            .map(|entry| {
                self.held.retain(|held| held.key != entry.key);
                let hidden = SurfaceSyncEntry {
                    visible: false,
                    ..entry.clone()
                };
                if entry.visible {
                    self.held.push(entry);
                }
                hidden
            })
            .collect()
    }

    /// The host is interactive: the held placements to apply.
    pub(crate) fn open(&mut self) -> Vec<SurfaceSyncEntry> {
        self.open = true;
        std::mem::take(&mut self.held)
    }

    /// A new host document starts closed again.
    pub(crate) fn close(&mut self) {
        self.open = false;
        self.held.clear();
    }

    pub(crate) fn forget(&mut self, key: &str) {
        self.held.retain(|held| held.key != key);
    }
}

/// The embed page next to the host page: same origin, same bundle directory.
pub(crate) fn embed_page_url(host_page: &url::Url) -> Result<url::Url, String> {
    let mut url = host_page
        .join(EMBED_PAGE)
        .map_err(|error| format!("app surface: embed page URL: {error}"))?;
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

#[cfg(test)]
mod tests;
