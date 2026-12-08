use std::collections::HashMap;

use codeterm_browser::viewport::Viewport;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Holder {
    pub viewer: String,
    pub stream: u64,
    pub lease: u64,
}

#[derive(Debug)]
pub(super) struct ControlLease {
    holder: Option<Holder>,
    canonical: Viewport,
    current: Viewport,
    viewport_generation: u64,
    observations: HashMap<String, u64>,
    revoked: HashMap<(String, u64), u64>,
}

impl Default for ControlLease {
    fn default() -> Self {
        Self::new(Viewport::default())
    }
}

impl ControlLease {
    pub fn new(canonical: Viewport) -> Self {
        Self {
            holder: None,
            canonical,
            current: canonical,
            viewport_generation: 0,
            observations: HashMap::new(),
            revoked: HashMap::new(),
        }
    }
    pub fn holder(&self) -> Option<&Holder> {
        self.holder.as_ref()
    }

    pub fn claim(&mut self, viewer: &str, stream: u64, lease: u64) -> bool {
        if lease == 0
            || self
                .revoked
                .get(&(viewer.to_owned(), stream))
                .is_some_and(|revoked| lease <= *revoked)
        {
            return false;
        }
        self.revoked.insert((viewer.to_owned(), stream), lease);
        self.holder = Some(Holder {
            viewer: viewer.to_owned(),
            stream,
            lease,
        });
        true
    }

    pub fn owns(&self, viewer: &str, stream: u64, lease: u64) -> bool {
        self.holder.as_ref().is_some_and(|holder| {
            holder.viewer == viewer && holder.stream == stream && holder.lease == lease
        })
    }

    pub fn release(&mut self, viewer: &str, stream: u64, lease: u64) -> bool {
        let revoked = self.revoked.entry((viewer.to_owned(), stream)).or_default();
        *revoked = (*revoked).max(lease);
        if !self.holder.as_ref().is_some_and(|holder| {
            holder.viewer == viewer && holder.stream == stream && holder.lease <= lease
        }) {
            return false;
        }
        self.holder = None;
        true
    }

    pub fn disconnect(&mut self, viewer: &str, stream: u64) -> bool {
        self.revoked.remove(&(viewer.to_owned(), stream));
        if !self
            .holder
            .as_ref()
            .is_some_and(|holder| holder.viewer == viewer && holder.stream == stream)
        {
            return false;
        }
        self.holder = None;
        true
    }

    pub fn canonical(&self) -> Viewport {
        self.canonical
    }

    pub fn set_canonical(&mut self, viewport: Viewport) {
        self.canonical = viewport;
        self.set_current(viewport);
    }

    pub fn set_current(&mut self, viewport: Viewport) {
        if self.current != viewport {
            self.current = viewport;
            self.invalidate_viewport();
        }
    }

    pub fn invalidate_viewport(&mut self) {
        self.viewport_generation += 1;
    }

    pub fn observe(&mut self, caller: &str) {
        if self.observations.len() >= 256 && !self.observations.contains_key(caller) {
            self.observations.clear();
        }
        self.observations
            .insert(caller.to_owned(), self.viewport_generation);
    }

    pub fn generation(&self) -> u64 {
        self.viewport_generation
    }

    /// A temporary-viewport capture has no live generation; its unreachable marker stays internal.
    pub fn observe_temporary(&mut self, caller: &str) {
        if self.observations.len() >= 256 && !self.observations.contains_key(caller) {
            self.observations.clear();
        }
        self.observations.insert(caller.to_owned(), u64::MAX);
    }

    pub fn admit_agent(
        &self,
        caller: &str,
        coordinate: bool,
        generation: Option<u64>,
    ) -> Result<(), String> {
        if let Some(holder) = &self.holder {
            return Err(format!("user_has_control: {}", holder.viewer));
        }
        let observed = generation.or_else(|| self.observations.get(caller).copied());
        if coordinate && observed.unwrap_or(0) != self.viewport_generation {
            return Err("viewport_changed: re-snapshot before acting".into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
