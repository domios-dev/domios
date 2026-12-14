//! Which tabs a person really has in front of them. Every window in use reports
//! the tabs it shows and repeats that while nothing changes; a window that fell
//! silent counts as gone.

use crate::service::ServiceContext;
use parking_lot::Mutex;
use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
    time::{Duration, Instant},
};

/// How long one report counts. Windows repeat theirs every 10 seconds.
const LEASE: Duration = Duration::from_secs(30);

/// More than one person has open. A further window is not counted, so its questions are pushed.
const MAX_WINDOWS: usize = 64;

static PRESENCE: LazyLock<Mutex<Presence>> = LazyLock::new(Mutex::default);

struct Window {
    sequence: u64,
    tabs: HashSet<String>,
    until: Instant,
}

#[derive(Default)]
struct Presence {
    windows: HashMap<String, Window>,
}

/// What became of a window whose report ran out.
enum Lease {
    Until(Instant),
    /// The tabs nobody looks at any more.
    Over(Vec<String>),
}

impl Presence {
    /// Returns the tabs nobody looks at any more. A report that was overtaken by a newer one changes nothing.
    fn report(
        &mut self,
        window: &str,
        sequence: u64,
        tabs: HashSet<String>,
        now: Instant,
    ) -> Vec<String> {
        let known = self.windows.get(window);
        if known.is_some_and(|known| known.sequence >= sequence)
            || (known.is_none() && self.windows.len() >= MAX_WINDOWS)
        {
            return Vec::new();
        }
        let next = Window {
            sequence,
            tabs,
            until: now + LEASE,
        };
        let before = self.windows.insert(window.to_owned(), next);
        self.unseen(before, now)
    }

    fn lapse(&mut self, window: &str, now: Instant) -> Lease {
        if let Some(known) = self.windows.get(window) {
            if known.until > now {
                return Lease::Until(known.until);
            }
        }
        let before = self.windows.remove(window);
        Lease::Over(self.unseen(before, now))
    }

    fn unseen(&self, before: Option<Window>, now: Instant) -> Vec<String> {
        before
            .into_iter()
            .flat_map(|window| window.tabs)
            .filter(|tab| !self.shows(tab, now))
            .collect()
    }

    fn shows(&self, tab: &str, now: Instant) -> bool {
        self.windows
            .values()
            .any(|window| window.until > now && window.tabs.contains(tab))
    }
}

/// Takes one window's report. `window` is unique per caller, `sequence` grows with every report.
pub fn report(svc: &ServiceContext, window: &str, sequence: u64, tabs: HashSet<String>) {
    let (left, first) = {
        let mut presence = PRESENCE.lock();
        let known = presence.windows.contains_key(window);
        let left = presence.report(window, sequence, tabs, Instant::now());
        // A window over the limit was not taken, so there is nothing to end.
        (left, !known && presence.windows.contains_key(window))
    };
    tell(svc, left);
    if first {
        crate::async_runtime::spawn(end_when_silent(svc.clone(), window.to_owned()));
    }
}

async fn end_when_silent(svc: ServiceContext, window: String) {
    loop {
        let lease = PRESENCE.lock().lapse(&window, Instant::now());
        match lease {
            Lease::Until(until) => tokio::time::sleep_until(until.into()).await,
            Lease::Over(left) => return tell(&svc, left),
        }
    }
}

fn tell(svc: &ServiceContext, left: Vec<String>) {
    for tab in left {
        super::prompt_notices::person_left(svc, &tab);
    }
}

pub(super) fn is_watched(tab: &str) -> bool {
    PRESENCE.lock().shows(tab, Instant::now())
}

#[cfg(test)]
pub(super) mod tests;
