use std::sync::Arc;

use tokio::sync::broadcast::error::RecvError;

use super::BrowserRuntime;
use crate::surface::runtime::{SurfaceEvent, SurfaceEvents, SurfaceNotice};
use codeterm_browser::screencast::{HubNotice, HubNoticeKind};
use codeterm_browser::viewport::ViewportRequest;

fn host_notice(notice: HubNotice) -> SurfaceNotice {
    match notice.kind {
        HubNoticeKind::Plain => SurfaceNotice::plain(notice.text),
        HubNoticeKind::PreviewPaused => SurfaceNotice::preview_paused(notice.text),
    }
}

/// State first, the newest frame a late viewer missed, then live events; launching happens in-stream.
pub async fn connect(
    runtime: Arc<BrowserRuntime>,
    viewport: Option<ViewportRequest>,
    viewer: Option<String>,
    viewer_target: Option<String>,
    interactive: bool,
) -> SurfaceEvents {
    let lease = if let (Some(viewer), Some(viewport)) = (viewer, viewport) {
        let _admission = runtime.admission.lock().await;
        let _guard = runtime.action_gate.lock().await;
        let mut model = runtime.viewport.lock().await;
        let page = runtime.host.page();
        let recursive = super::viewport::recursive_viewer(
            viewer_target.as_deref(),
            page.as_ref().map(|page| page.target_id()),
        );
        model.start(runtime.host.viewport());
        let generation = model.join(viewer.clone(), viewport, recursive);
        let _ = interactive;
        log::debug!(
            "[browser-viewport] join viewer={viewer} viewport={viewport:?} recursive={recursive} lease={generation:?} owner={:?}",
            model.owner()
        );
        if let Err(error) = runtime.apply_viewer_viewport(&mut model).await {
            runtime
                .shared
                .notice(SurfaceNotice::error(format!("resize failed: {error}")));
        }
        generation.map(|generation| ViewerLease {
            runtime: runtime.clone(),
            viewer,
            generation,
        })
    } else {
        None
    };
    let mut state = runtime.shared.subscribe_state();
    let mut cursor = runtime.shared.subscribe_cursor();
    let mut notices = runtime.shared.subscribe_notices();
    let mut host_notices = runtime.host.notices();
    let mut frames = runtime.host.subscribe_screencast();
    let mut recheck = runtime.runtime_recheck.subscribe();
    let latest = runtime.host.latest_frame();
    Box::pin(async_stream::stream! {
        let _lease = lease;
        let current = state.borrow_and_update().clone();
        yield runtime.redact_event(SurfaceEvent::State(current));
        let current_cursor = cursor.borrow_and_update().clone();
        if current_cursor != "default" {
            yield SurfaceEvent::Cursor(current_cursor);
        }
        if let Some(frame) = latest {
            yield SurfaceEvent::Frame(frame);
        }
        let mut ensure = Box::pin(runtime.ensure_page());
        let mut ensured = false;
        let mut recheck_pending = false;
        loop {
            let next = tokio::select! {
                result = &mut ensure, if !ensured => {
                    ensured = true;
                    match result {
                        Ok(_) => continue,
                        Err(_) if recheck_pending && runtime.shared.state().needs_browser.is_some() => {
                            recheck_pending = false;
                            ensure.set(runtime.ensure_page());
                            ensured = false;
                            continue;
                        },
                        Err(error) if runtime.shared.state().needs_browser.is_none() => Some(SurfaceEvent::Notice(SurfaceNotice::error(format!(
                            "the browser could not start: {error}"
                        )))),
                        Err(_) => continue,
                    }
                },
                changed = recheck.changed() => {
                    if changed.is_err() { break; }
                    recheck_pending = true;
                    if ensured && runtime.shared.state().needs_browser.is_some() {
                        ensure.set(runtime.ensure_page());
                        ensured = false;
                        recheck_pending = false;
                    }
                    continue;
                },
                changed = state.changed() => match changed {
                    Ok(()) => {
                        let current = state.borrow_and_update().clone();
                        Some(SurfaceEvent::State(current))
                    }
                    Err(_) => None,
                },
                changed = cursor.changed() => match changed {
                    Ok(()) => {
                        let next = cursor.borrow_and_update().clone();
                        Some(SurfaceEvent::Cursor(next))
                    }
                    Err(_) => None,
                },
                delivery = frames.next() => delivery.map(|delivery| SurfaceEvent::Frame(delivery.frame)),
                notice = notices.recv() => match notice {
                    Ok(notice) => Some(SurfaceEvent::Notice(notice)),
                    Err(RecvError::Lagged(_)) => continue,
                    Err(RecvError::Closed) => None,
                },
                notice = host_notices.recv() => match notice {
                    Ok(notice) => Some(SurfaceEvent::Notice(host_notice(notice))),
                    Err(RecvError::Lagged(_)) => continue,
                    Err(RecvError::Closed) => None,
                },
            };
            match next {
                Some(event) => yield runtime.redact_event(event),
                None => break,
            }
        }
    })
}

struct ViewerLease {
    runtime: Arc<BrowserRuntime>,
    viewer: String,
    generation: u64,
}

impl Drop for ViewerLease {
    fn drop(&mut self) {
        let runtime = self.runtime.clone();
        let viewer = self.viewer.clone();
        let generation = self.generation;
        tokio::spawn(async move {
            let _admission = runtime.admission.lock().await;
            let released = runtime.control.lock().disconnect(&viewer, generation);
            {
                let mut model = runtime.viewport.lock().await;
                model.leave(&viewer, generation);
            }
            if released {
                if let Err(error) = runtime.restore_agent_viewport().await {
                    runtime
                        .shared
                        .notice(SurfaceNotice::error(format!("resize failed: {error}")));
                }
            }
        });
    }
}

#[cfg(test)]
mod tests;
