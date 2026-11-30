use codeterm_client_shell::app_runtime::{AppHandle, WebviewWindow};
use serde::{Deserialize, Serialize};

use super::{
    CLOSING_ALL_FOR_QUIT, DEFAULT_HEIGHT, DEFAULT_WIDTH, EVENT_APP_WINDOW_DRAG, MIN_HEIGHT,
    MIN_WIDTH,
};

#[cfg(windows)]
use std::sync::atomic::Ordering;
#[cfg(windows)]
use tauri::{Emitter, Manager};

/// Style bits that Windows inspects for Aero Snap (edge half-screen snap + top maximize / Snap Bar).
pub(crate) const AERO_SNAP_STYLE_MASK: u32 = 0x0004_0000 | 0x0001_0000;
const SWP_NOSIZE_FLAG: u32 = 0x0001;
const MAIN_WINDOW_AERO_SNAP_MARGIN_PX: i32 = 2;

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum DetachedAppWindowDragPhase {
    Move,
    End,
    Cancel,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub(crate) struct DetachedAppWindowDragPayload {
    pub(crate) app_id: String,
    pub(crate) phase: DetachedAppWindowDragPhase,
    pub(crate) cursor_x: f64,
    pub(crate) cursor_y: f64,
    pub(crate) x: f64,
    pub(crate) y: f64,
    pub(crate) width: f64,
    pub(crate) height: f64,
    pub(crate) main_visible: bool,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct DetachedDragProjectionInput {
    pub(crate) phase: DetachedAppWindowDragPhase,
    pub(crate) cursor_phys: (f64, f64),
    pub(crate) detached_phys_pos: (f64, f64),
    pub(crate) detached_phys_size: (f64, f64),
    pub(crate) main_inner_phys_pos: (f64, f64),
    pub(crate) main_scale: f64,
    pub(crate) main_visible: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct PhysicalRect {
    pub(crate) left: i32,
    pub(crate) top: i32,
    pub(crate) right: i32,
    pub(crate) bottom: i32,
}

impl PhysicalRect {
    pub(crate) fn contains_with_margin(self, x: i32, y: i32, margin: i32) -> bool {
        if self.right <= self.left || self.bottom <= self.top {
            return false;
        }
        x >= self.left.saturating_sub(margin)
            && x <= self.right.saturating_add(margin)
            && y >= self.top.saturating_sub(margin)
            && y <= self.bottom.saturating_add(margin)
    }
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct AeroSnapCheckInput {
    pub(crate) moving: bool,
    pub(crate) sizing: bool,
    pub(crate) cursor_phys: (i32, i32),
    pub(crate) main_rect_phys: Option<PhysicalRect>,
    pub(crate) main_visible: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct AeroSnapStyleTransition {
    pub(crate) next_style: u32,
    pub(crate) next_suppressed: u32,
    pub(crate) changed: bool,
}

pub(crate) fn project_detached_drag_to_main_logical(
    app_id: &str,
    input: DetachedDragProjectionInput,
) -> DetachedAppWindowDragPayload {
    let scale = if input.main_scale.is_finite() && input.main_scale > 0.0 {
        input.main_scale
    } else {
        1.0
    };
    DetachedAppWindowDragPayload {
        app_id: app_id.to_owned(),
        phase: input.phase,
        cursor_x: (input.cursor_phys.0 - input.main_inner_phys_pos.0) / scale,
        cursor_y: (input.cursor_phys.1 - input.main_inner_phys_pos.1) / scale,
        x: (input.detached_phys_pos.0 - input.main_inner_phys_pos.0) / scale,
        y: (input.detached_phys_pos.1 - input.main_inner_phys_pos.1) / scale,
        width: (input.detached_phys_size.0 / scale).max(MIN_WIDTH),
        height: (input.detached_phys_size.1 / scale).max(MIN_HEIGHT),
        main_visible: input.main_visible,
    }
}

pub(crate) fn resolve_detached_drag_end_phase(
    start_pos: Option<(i32, i32)>,
    last_moving_pos: Option<(i32, i32)>,
    final_pos: Option<(i32, i32)>,
) -> DetachedAppWindowDragPhase {
    let cancelled = start_pos.is_some() && final_pos == start_pos && last_moving_pos != start_pos;
    if cancelled {
        DetachedAppWindowDragPhase::Cancel
    } else {
        DetachedAppWindowDragPhase::End
    }
}

/// Decides which terminal drag phase (if any) must be emitted when a modal move loop exits.
pub(crate) fn resolve_detached_exit_phase(
    emitted_move: bool,
    was_moving: bool,
    start_pos: Option<(i32, i32)>,
    last_moving_pos: Option<(i32, i32)>,
    final_pos: Option<(i32, i32)>,
) -> Option<DetachedAppWindowDragPhase> {
    if was_moving {
        Some(resolve_detached_drag_end_phase(
            start_pos,
            last_moving_pos,
            final_pos,
        ))
    } else if emitted_move {
        // A Move event already lit main-window overlays before sizing/abort intervened: always cancel.
        Some(DetachedAppWindowDragPhase::Cancel)
    } else {
        None
    }
}

pub(crate) fn should_suppress_aero_snap(input: AeroSnapCheckInput) -> bool {
    if !input.moving || input.sizing || !input.main_visible {
        return false;
    }
    let Some(rect) = input.main_rect_phys else {
        return false;
    };
    rect.contains_with_margin(
        input.cursor_phys.0,
        input.cursor_phys.1,
        MAIN_WINDOW_AERO_SNAP_MARGIN_PX,
    )
}

pub(crate) fn compute_aero_snap_style_transition(
    current_style: u32,
    suppressed_mask: u32,
    suppress: bool,
) -> AeroSnapStyleTransition {
    if suppress {
        let to_strip = current_style & AERO_SNAP_STYLE_MASK;
        let next_style = current_style & !AERO_SNAP_STYLE_MASK;
        let next_suppressed = suppressed_mask | to_strip;
        AeroSnapStyleTransition {
            next_style,
            next_suppressed,
            changed: next_style != current_style,
        }
    } else if suppressed_mask != 0 {
        let next_style = current_style | suppressed_mask;
        AeroSnapStyleTransition {
            next_style,
            next_suppressed: 0,
            changed: next_style != current_style,
        }
    } else {
        AeroSnapStyleTransition {
            next_style: current_style,
            next_suppressed: 0,
            changed: false,
        }
    }
}

pub(crate) fn should_block_snap_window_pos_resize(
    suppress: bool,
    in_dpi_change: bool,
    swp_flags: u32,
    proposed_size: (i32, i32),
    drag_phys_size: Option<(i32, i32)>,
) -> bool {
    if !suppress || in_dpi_change || (swp_flags & SWP_NOSIZE_FLAG) != 0 {
        return false;
    }
    let Some(expected) = drag_phys_size else {
        return false;
    };
    proposed_size.0 != expected.0 || proposed_size.1 != expected.1
}

#[cfg(windows)]
#[derive(Clone, Copy, Debug)]
struct MainWindowMetrics {
    visible: bool,
    scale: f64,
    inner_phys_pos: (f64, f64),
    rect_phys: Option<PhysicalRect>,
}

#[cfg(windows)]
fn read_main_window_metrics(window: &WebviewWindow) -> Option<MainWindowMetrics> {
    use windows_sys::Win32::{
        Foundation::{HWND, RECT},
        UI::WindowsAndMessaging::{GetWindowRect, IsIconic, IsWindowVisible},
    };

    let main_window = window.app_handle().get_webview_window("main")?;
    let main_hwnd = main_window.hwnd().ok().map(|raw| raw.0 as HWND);
    let visible = match main_hwnd {
        Some(hwnd) => unsafe { IsWindowVisible(hwnd) != 0 && IsIconic(hwnd) == 0 },
        None => {
            main_window.is_visible().unwrap_or(false)
                && !main_window.is_minimized().unwrap_or(false)
        }
    };
    let scale = main_window.scale_factor().unwrap_or(1.0);
    let inner_pos = main_window
        .inner_position()
        .or_else(|_| main_window.outer_position())
        .map(|pos| (pos.x, pos.y))
        .unwrap_or((0, 0));
    let inner_size = main_window
        .inner_size()
        .ok()
        .map(|size| (size.width as i32, size.height as i32));
    let rect_phys = if let Some((w, h)) = inner_size.filter(|(w, h)| *w > 0 && *h > 0) {
        Some(PhysicalRect {
            left: inner_pos.0,
            top: inner_pos.1,
            right: inner_pos.0.saturating_add(w),
            bottom: inner_pos.1.saturating_add(h),
        })
    } else if let Some(hwnd) = main_hwnd {
        let mut wr = RECT {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        if unsafe { GetWindowRect(hwnd, &mut wr) } != 0 {
            Some(PhysicalRect {
                left: wr.left,
                top: wr.top,
                right: wr.right,
                bottom: wr.bottom,
            })
        } else {
            None
        }
    } else {
        None
    };

    Some(MainWindowMetrics {
        visible,
        scale,
        inner_phys_pos: (f64::from(inner_pos.0), f64::from(inner_pos.1)),
        rect_phys,
    })
}

#[cfg(windows)]
fn emit_detached_drag_event(
    app_id: &str,
    window: &WebviewWindow,
    metrics: MainWindowMetrics,
    phase: DetachedAppWindowDragPhase,
    cursor_phys: (f64, f64),
    detached_phys_pos: (f64, f64),
    detached_phys_size: (f64, f64),
) {
    let payload = project_detached_drag_to_main_logical(
        app_id,
        DetachedDragProjectionInput {
            phase,
            cursor_phys,
            detached_phys_pos,
            detached_phys_size,
            main_inner_phys_pos: metrics.inner_phys_pos,
            main_scale: metrics.scale,
            main_visible: metrics.visible,
        },
    );
    log::debug!(
        "[app-windows] emit drag app={app_id} phase={:?} cursor=({:.1},{:.1}) main_visible={}",
        payload.phase,
        payload.cursor_x,
        payload.cursor_y,
        payload.main_visible,
    );
    if let Err(error) = window
        .app_handle()
        .emit_to("main", EVENT_APP_WINDOW_DRAG, payload)
    {
        log::debug!("[app-windows] failed to emit drag event for '{app_id}': {error}");
    }
}

#[cfg(windows)]
pub(crate) async fn ensure_detached_drag_hook(
    app: &AppHandle,
    app_id: &str,
    window: &WebviewWindow,
) {
    // Win32 SetWindowSubclass rejects cross-thread calls; open_workspace_app_window runs on Tokio.
    let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
    let hook_app_id = app_id.to_owned();
    let hook_window = window.clone();
    if let Err(error) = app.run_on_main_thread(move || {
        let installed = install_detached_drag_hook_on_main_thread(&hook_app_id, &hook_window);
        let _ = tx.send(installed);
    }) {
        log::warn!(
            "[app-windows] failed to dispatch detached drag hook onto main thread for '{app_id}': {error}"
        );
        return;
    }
    match rx.await {
        Ok(true) => {
            log::debug!("[app-windows] Windows detached drag hook active for '{app_id}'");
        }
        Ok(false) => {
            log::warn!("[app-windows] failed to install Windows detached drag hook for '{app_id}'");
        }
        Err(_) => {
            log::warn!(
                "[app-windows] detached drag hook main-thread installer dropped for '{app_id}'"
            );
        }
    }
}

#[cfg(not(windows))]
pub(crate) async fn ensure_detached_drag_hook(
    _app: &AppHandle,
    _app_id: &str,
    _window: &WebviewWindow,
) {
}

#[cfg(windows)]
fn sync_aero_snap_style(
    hwnd: windows_sys::Win32::Foundation::HWND,
    suppressed_mask: &mut u32,
    suppress: bool,
) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetWindowLongW, SetWindowLongW, GWL_STYLE};

    let current_style = unsafe { GetWindowLongW(hwnd, GWL_STYLE) } as u32;
    let transition = compute_aero_snap_style_transition(current_style, *suppressed_mask, suppress);
    *suppressed_mask = transition.next_suppressed;
    if transition.changed {
        unsafe { SetWindowLongW(hwnd, GWL_STYLE, transition.next_style as i32) };
    }
}

#[cfg(windows)]
fn read_hwnd_outer_rect(
    hwnd: windows_sys::Win32::Foundation::HWND,
) -> Option<windows_sys::Win32::Foundation::RECT> {
    use windows_sys::Win32::{Foundation::RECT, UI::WindowsAndMessaging::GetWindowRect};
    let mut rect = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    (unsafe { GetWindowRect(hwnd, &mut rect) } != 0).then_some(rect)
}

#[cfg(windows)]
fn read_hwnd_client_size(hwnd: windows_sys::Win32::Foundation::HWND) -> Option<(i32, i32)> {
    use windows_sys::Win32::{Foundation::RECT, UI::WindowsAndMessaging::GetClientRect};
    let mut rect = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    (unsafe { GetClientRect(hwnd, &mut rect) } != 0).then_some((
        (rect.right - rect.left).max(1),
        (rect.bottom - rect.top).max(1),
    ))
}

#[cfg(windows)]
fn install_detached_drag_hook_on_main_thread(app_id: &str, window: &WebviewWindow) -> bool {
    use windows_sys::Win32::{
        Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
        UI::{
            Shell::{DefSubclassProc, GetWindowSubclass, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::{
                GetCursorPos, IsIconic, IsZoomed, SC_MAXIMIZE, SC_MOVE, SC_SIZE, SWP_NOSIZE,
                WINDOWPOS, WM_CANCELMODE, WM_DPICHANGED, WM_ENTERSIZEMOVE, WM_EXITSIZEMOVE,
                WM_MOVING, WM_NCDESTROY, WM_SIZING, WM_SYSCOMMAND, WM_WINDOWPOSCHANGING,
            },
        },
    };

    const DETACHED_DRAG_SUBCLASS_ID: usize = 0x4354_4447;

    struct DetachedDragHookState {
        app_id: String,
        window: WebviewWindow,
        pending_sys_move: bool,
        in_size_move: bool,
        saw_moving: bool,
        saw_sizing: bool,
        emitted_move: bool,
        in_dpi_change: bool,
        start_pos: Option<(i32, i32)>,
        drag_phys_size: Option<(i32, i32)>,
        last_moving_pos: Option<(i32, i32)>,
        last_emitted_cursor: Option<(i32, i32)>,
        suppressed_snap_styles: u32,
    }

    fn emit_cancel_and_reset(hwnd: HWND, state: &mut DetachedDragHookState) {
        let should_cancel = state.emitted_move && !CLOSING_ALL_FOR_QUIT.load(Ordering::Acquire);
        sync_aero_snap_style(hwnd, &mut state.suppressed_snap_styles, false);
        state.in_size_move = false;
        state.pending_sys_move = false;
        state.saw_moving = false;
        state.saw_sizing = false;
        state.emitted_move = false;
        state.in_dpi_change = false;
        state.drag_phys_size = None;
        state.last_emitted_cursor = None;
        if should_cancel {
            if let Some(metrics) = read_main_window_metrics(&state.window) {
                emit_detached_drag_event(
                    &state.app_id,
                    &state.window,
                    metrics,
                    DetachedAppWindowDragPhase::Cancel,
                    (0.0, 0.0),
                    (0.0, 0.0),
                    (DEFAULT_WIDTH, DEFAULT_HEIGHT),
                );
            }
        }
    }

    unsafe fn current_cursor_over_main(
        state: &DetachedDragHookState,
        moving: bool,
    ) -> (Option<MainWindowMetrics>, Option<POINT>, bool) {
        let mut pt = POINT { x: 0, y: 0 };
        let cursor = (GetCursorPos(&mut pt) != 0).then_some(pt);
        let metrics = read_main_window_metrics(&state.window);
        let suppress = match (metrics, cursor) {
            (Some(m), Some(p)) => should_suppress_aero_snap(AeroSnapCheckInput {
                moving,
                sizing: state.saw_sizing,
                cursor_phys: (p.x, p.y),
                main_rect_phys: m.rect_phys,
                main_visible: m.visible,
            }),
            _ => false,
        };
        (metrics, cursor, suppress)
    }

    unsafe extern "system" fn detached_drag_subclass_proc(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        subclass_id: usize,
        state_ptr: usize,
    ) -> LRESULT {
        let state = &mut *(state_ptr as *mut DetachedDragHookState);
        match message {
            WM_SYSCOMMAND => {
                let cmd = (wparam as u32) & 0xFFF0;
                if cmd == SC_MAXIMIZE
                    && state.in_size_move
                    && !state.saw_sizing
                    && state.suppressed_snap_styles != 0
                {
                    return 0;
                }
                if cmd == SC_SIZE {
                    if state.emitted_move {
                        emit_cancel_and_reset(hwnd, state);
                    }
                    state.saw_sizing = true;
                }
                if cmd == SC_MOVE
                    && !CLOSING_ALL_FOR_QUIT.load(Ordering::Acquire)
                    && IsIconic(hwnd) == 0
                {
                    state.pending_sys_move = true;
                    let zoomed = IsZoomed(hwnd) != 0;
                    state.drag_phys_size = if zoomed {
                        None
                    } else {
                        read_hwnd_outer_rect(hwnd)
                            .map(|wr| ((wr.right - wr.left).max(1), (wr.bottom - wr.top).max(1)))
                    };
                    if !zoomed {
                        let (_, _, suppress) = current_cursor_over_main(state, true);
                        sync_aero_snap_style(hwnd, &mut state.suppressed_snap_styles, suppress);
                    }
                    let result = DefSubclassProc(hwnd, message, wparam, lparam);
                    // Re-verify subclass presence before touching state in case WM_NCDESTROY ran mid-loop.
                    let mut live_ref: usize = 0;
                    if GetWindowSubclass(
                        hwnd,
                        Some(detached_drag_subclass_proc),
                        subclass_id,
                        &mut live_ref,
                    ) != 0
                        && live_ref == state_ptr
                    {
                        let live_state = &mut *(live_ref as *mut DetachedDragHookState);
                        live_state.pending_sys_move = false;
                        if live_state.emitted_move || live_state.in_size_move {
                            // Modal SC_MOVE returned without WM_EXITSIZEMOVE; clear any live main-window overlay.
                            emit_cancel_and_reset(hwnd, live_state);
                        } else {
                            sync_aero_snap_style(
                                hwnd,
                                &mut live_state.suppressed_snap_styles,
                                false,
                            );
                        }
                    }
                    return result;
                }
            }
            WM_ENTERSIZEMOVE => {
                state.in_size_move = true;
                state.pending_sys_move = false;
                state.saw_moving = false;
                state.saw_sizing = false;
                state.emitted_move = false;
                state.in_dpi_change = false;
                let outer = read_hwnd_outer_rect(hwnd);
                state.start_pos = outer.map(|wr| (wr.left, wr.top));
                state.last_moving_pos = state.start_pos;
                state.drag_phys_size = if IsZoomed(hwnd) != 0 {
                    None
                } else {
                    outer.map(|wr| ((wr.right - wr.left).max(1), (wr.bottom - wr.top).max(1)))
                };
                state.last_emitted_cursor = None;
            }
            WM_SIZING => {
                state.saw_sizing = true;
                sync_aero_snap_style(hwnd, &mut state.suppressed_snap_styles, false);
                if state.emitted_move {
                    state.emitted_move = false;
                    state.saw_moving = false;
                    if !CLOSING_ALL_FOR_QUIT.load(Ordering::Acquire) {
                        if let Some(metrics) = read_main_window_metrics(&state.window) {
                            emit_detached_drag_event(
                                &state.app_id,
                                &state.window,
                                metrics,
                                DetachedAppWindowDragPhase::Cancel,
                                (0.0, 0.0),
                                (0.0, 0.0),
                                (DEFAULT_WIDTH, DEFAULT_HEIGHT),
                            );
                        }
                    }
                }
            }
            WM_CANCELMODE => {
                if state.in_size_move || state.emitted_move {
                    emit_cancel_and_reset(hwnd, state);
                }
            }
            WM_DPICHANGED => {
                if lparam != 0 {
                    let suggested = *(lparam as *const RECT);
                    state.drag_phys_size = Some((
                        (suggested.right - suggested.left).max(1),
                        (suggested.bottom - suggested.top).max(1),
                    ));
                }
                state.in_dpi_change = true;
                let result = DefSubclassProc(hwnd, message, wparam, lparam);
                let mut live_ref: usize = 0;
                if GetWindowSubclass(
                    hwnd,
                    Some(detached_drag_subclass_proc),
                    subclass_id,
                    &mut live_ref,
                ) != 0
                    && live_ref == state_ptr
                {
                    let live_state = &mut *(live_ref as *mut DetachedDragHookState);
                    live_state.in_dpi_change = false;
                }
                return result;
            }
            WM_MOVING => {
                if state.in_size_move
                    && !state.saw_sizing
                    && !CLOSING_ALL_FOR_QUIT.load(Ordering::Acquire)
                    && lparam != 0
                {
                    state.saw_moving = true;
                    let rect = *(lparam as *const RECT);
                    let width = (rect.right - rect.left).max(1);
                    let height = (rect.bottom - rect.top).max(1);
                    if state.drag_phys_size.is_none() && IsZoomed(hwnd) == 0 {
                        state.drag_phys_size = Some((width, height));
                    }
                    state.last_moving_pos = Some((rect.left, rect.top));
                    let (metrics, cursor, suppress) = current_cursor_over_main(state, true);
                    sync_aero_snap_style(hwnd, &mut state.suppressed_snap_styles, suppress);
                    if let (Some(metrics), Some(pt)) = (metrics, cursor) {
                        if state.last_emitted_cursor != Some((pt.x, pt.y)) {
                            state.last_emitted_cursor = Some((pt.x, pt.y));
                            state.emitted_move = true;
                            emit_detached_drag_event(
                                &state.app_id,
                                &state.window,
                                metrics,
                                DetachedAppWindowDragPhase::Move,
                                (f64::from(pt.x), f64::from(pt.y)),
                                (f64::from(rect.left), f64::from(rect.top)),
                                (f64::from(width), f64::from(height)),
                            );
                        }
                    }
                }
            }
            WM_WINDOWPOSCHANGING => {
                if state.in_size_move && !state.saw_sizing && lparam != 0 {
                    let (_, _, live_suppress) = current_cursor_over_main(state, true);
                    let suppress = live_suppress || state.suppressed_snap_styles != 0;
                    let wp = &mut *(lparam as *mut WINDOWPOS);
                    if should_block_snap_window_pos_resize(
                        suppress,
                        state.in_dpi_change,
                        wp.flags,
                        (wp.cx, wp.cy),
                        state.drag_phys_size,
                    ) {
                        if let Some((expected_w, expected_h)) = state.drag_phys_size {
                            wp.cx = expected_w;
                            wp.cy = expected_h;
                            wp.flags |= SWP_NOSIZE;
                            if let Some((last_x, last_y)) = state.last_moving_pos {
                                wp.x = last_x;
                                wp.y = last_y;
                            }
                        }
                    }
                }
            }
            WM_EXITSIZEMOVE => {
                let was_moving = state.in_size_move && state.saw_moving && !state.saw_sizing;
                let emitted_move = state.emitted_move;
                let start_pos = state.start_pos;
                let last_moving_pos = state.last_moving_pos;
                sync_aero_snap_style(hwnd, &mut state.suppressed_snap_styles, false);
                state.in_size_move = false;
                state.pending_sys_move = false;
                state.saw_moving = false;
                state.saw_sizing = false;
                state.emitted_move = false;
                state.in_dpi_change = false;
                state.drag_phys_size = None;
                state.last_emitted_cursor = None;
                if !CLOSING_ALL_FOR_QUIT.load(Ordering::Acquire) {
                    let outer = read_hwnd_outer_rect(hwnd);
                    let final_pos = outer.map(|wr| (wr.left, wr.top));
                    if let Some(phase) = resolve_detached_exit_phase(
                        emitted_move,
                        was_moving,
                        start_pos,
                        last_moving_pos,
                        final_pos,
                    ) {
                        let mut pt = POINT { x: 0, y: 0 };
                        let cursor = if GetCursorPos(&mut pt) != 0 {
                            (f64::from(pt.x), f64::from(pt.y))
                        } else {
                            (0.0, 0.0)
                        };
                        let pos = final_pos
                            .map(|(x, y)| (f64::from(x), f64::from(y)))
                            .unwrap_or((0.0, 0.0));
                        let size = read_hwnd_client_size(hwnd)
                            .map(|(w, h)| (f64::from(w), f64::from(h)))
                            .unwrap_or((DEFAULT_WIDTH, DEFAULT_HEIGHT));
                        if let Some(metrics) = read_main_window_metrics(&state.window) {
                            emit_detached_drag_event(
                                &state.app_id,
                                &state.window,
                                metrics,
                                phase,
                                cursor,
                                pos,
                                size,
                            );
                        }
                    }
                }
            }
            WM_NCDESTROY => {
                emit_cancel_and_reset(hwnd, state);
                RemoveWindowSubclass(hwnd, Some(detached_drag_subclass_proc), subclass_id);
                drop(Box::from_raw(state_ptr as *mut DetachedDragHookState));
            }
            _ => {}
        }
        DefSubclassProc(hwnd, message, wparam, lparam)
    }

    let Ok(raw_hwnd) = window.hwnd() else {
        return false;
    };
    let hwnd = raw_hwnd.0 as HWND;
    let mut existing_ref: usize = 0;
    if unsafe {
        GetWindowSubclass(
            hwnd,
            Some(detached_drag_subclass_proc),
            DETACHED_DRAG_SUBCLASS_ID,
            &mut existing_ref,
        )
    } != 0
    {
        return true;
    }

    let state = Box::into_raw(Box::new(DetachedDragHookState {
        app_id: app_id.to_owned(),
        window: window.clone(),
        pending_sys_move: false,
        in_size_move: false,
        saw_moving: false,
        saw_sizing: false,
        emitted_move: false,
        in_dpi_change: false,
        start_pos: None,
        drag_phys_size: None,
        last_moving_pos: None,
        last_emitted_cursor: None,
        suppressed_snap_styles: 0,
    }));
    let installed = unsafe {
        SetWindowSubclass(
            hwnd,
            Some(detached_drag_subclass_proc),
            DETACHED_DRAG_SUBCLASS_ID,
            state as usize,
        )
    };
    if installed == 0 {
        unsafe { drop(Box::from_raw(state)) };
        return false;
    }
    true
}
