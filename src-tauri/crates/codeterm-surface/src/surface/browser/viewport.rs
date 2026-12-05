use codeterm_browser::viewport::{clamp, Viewport, ViewportDecision, ViewportRequest};

use super::BrowserRuntime;

pub(super) fn recursive_viewer(viewer_target: Option<&str>, page_target: Option<&str>) -> bool {
    viewer_target.is_some() && viewer_target == page_target
}

#[derive(Default)]
pub(super) struct ViewportOwner {
    viewers: Vec<(String, u64)>,
    owner: Option<String>,
    fixed: Option<Viewport>,
    generation: u64,
    emitted: Option<Viewport>,
}

impl ViewportOwner {
    pub fn join(
        &mut self,
        viewer: String,
        viewport: ViewportRequest,
        recursive: bool,
    ) -> Option<u64> {
        if recursive {
            return None;
        }
        clamp(viewport)?;
        self.generation += 1;
        self.viewers.retain(|(id, ..)| id != &viewer);
        self.viewers.push((viewer.clone(), self.generation));
        Some(self.generation)
    }

    pub fn owner(&self) -> Option<String> {
        self.owner.clone()
    }

    pub fn current(&self) -> Option<Viewport> {
        self.fixed
    }

    pub fn next_resize(&mut self) -> Option<Viewport> {
        let next = self.current()?;
        if self.emitted == Some(next) {
            return None;
        }
        self.emitted = Some(next);
        Some(next)
    }

    pub fn request(
        &mut self,
        viewer: &str,
        request: ViewportRequest,
        claim: bool,
    ) -> Option<Viewport> {
        if (!claim && self.owner.as_deref() != Some(viewer))
            || !self.viewers.iter().any(|(id, _)| id == viewer)
        {
            return None;
        }
        let viewport = clamp(request)?;
        self.fixed = Some(viewport);
        self.owner = Some(viewer.to_owned());
        Some(viewport)
    }

    pub fn viewer_generation(&self, viewer: &str) -> Option<u64> {
        self.viewers
            .iter()
            .find(|(id, _)| id == viewer)
            .map(|(_, generation)| *generation)
    }

    pub fn leave(&mut self, viewer: &str, generation: u64) -> bool {
        let before = self.viewers.len();
        self.viewers
            .retain(|(id, lease)| id != viewer || *lease != generation);
        let removed = before != self.viewers.len();
        if removed && self.owner.as_deref() == Some(viewer) {
            self.owner = None;
        }
        removed
    }

    pub fn restore(&mut self, viewport: Viewport) {
        self.fixed = Some(viewport);
        self.owner = None;
    }

    pub fn agent(&mut self, viewport: Viewport) {
        self.fixed = Some(viewport);
        self.emitted = Some(viewport);
        self.owner = None;
    }

    pub fn start(&mut self, viewport: Viewport) {
        if self.fixed.is_none() {
            self.agent(viewport);
        }
    }
}

impl BrowserRuntime {
    pub(super) async fn apply_viewer_viewport(
        &self,
        model: &mut ViewportOwner,
    ) -> Result<(), String> {
        self.shared
            .update(|state| state.viewport_owner = model.owner());
        if let Some(viewport) = model.next_resize() {
            if self.host.viewport() == viewport {
                self.control.lock().set_current(viewport);
                return Ok(());
            }
            log::debug!(
                "[browser-viewport] apply css={}x{} dpr={} owner={:?}",
                viewport.width,
                viewport.height,
                viewport.dpr,
                model.owner()
            );
            self.control.lock().invalidate_viewport();
            let result = self
                .host
                .set_device_viewport(
                    ViewportRequest {
                        width: viewport.width as f64,
                        height: viewport.height as f64,
                        dpr: viewport.dpr,
                    },
                    viewport.mobile,
                )
                .await;
            match result {
                Ok(ViewportDecision::Resize(_) | ViewportDecision::Unchanged) => {}
                Ok(ViewportDecision::Invalid) => {
                    model.emitted = None;
                    return Err("invalid_viewport".into());
                }
                Ok(ViewportDecision::RefusedAttached) => {
                    model.emitted = None;
                    return Err("refused_attached".into());
                }
                Err(error) => {
                    model.emitted = None;
                    return Err(error);
                }
            }
            self.control.lock().set_current(viewport);
        }
        Ok(())
    }

    pub(super) async fn restore_agent_viewport(&self) -> Result<(), String> {
        let _guard = self.action_gate.lock().await;
        let mut model = self.viewport.lock().await;
        let viewport = self.control.lock().canonical();
        model.restore(viewport);
        self.apply_viewer_viewport(&mut model).await
    }
}

#[cfg(test)]
mod tests;
