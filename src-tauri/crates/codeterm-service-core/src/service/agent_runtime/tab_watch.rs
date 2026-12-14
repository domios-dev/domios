//! Which tabs a person really has in front of them. A window holds a
//! [`TabWatch`] for exactly as long as it shows the tab, so a closed, hidden or
//! lost window stops counting without a timer.

use crate::service::ServiceContext;
use parking_lot::Mutex;
use std::{collections::HashMap, sync::LazyLock};

static WATCHED: LazyLock<Mutex<HashMap<String, usize>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub struct TabWatch {
    svc: ServiceContext,
    tab: String,
}

pub fn watch(svc: &ServiceContext, tab: &str) -> TabWatch {
    enter(tab);
    TabWatch {
        svc: svc.clone(),
        tab: tab.to_owned(),
    }
}

impl Drop for TabWatch {
    fn drop(&mut self) {
        // Every window goes away when the daemon stops; that is not the person leaving.
        if leave(&self.tab) && !crate::crash::shutdown::is_shutting_down() {
            super::prompt_notices::person_left(&self.svc, &self.tab);
        }
    }
}

pub(super) fn is_watched(tab: &str) -> bool {
    WATCHED.lock().contains_key(tab)
}

pub(super) fn enter(tab: &str) {
    *WATCHED.lock().entry(tab.to_owned()).or_default() += 1;
}

/// True when the last window showing the tab went away.
pub(super) fn leave(tab: &str) -> bool {
    let mut watched = WATCHED.lock();
    let Some(windows) = watched.get_mut(tab) else {
        return false;
    };
    *windows -= 1;
    if *windows > 0 {
        return false;
    }
    watched.remove(tab);
    true
}

#[cfg(test)]
mod tests;
