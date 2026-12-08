//! Exact-input memo for screen parsers (`parsePrompt`, `parseDirectoryTrustPrompt`)
//! of plugins that declare `pureScreenParsers`. PTY output re-parses an unchanged
//! screen on every chunk; for a pure parser the same text yields the same parse.

use std::collections::VecDeque;

use serde_json::Value;

/// Recent screens across all tabs of one provider; a provider instance never
/// outlives its VM, so a hot reload starts with an empty memo.
const CAPACITY: usize = 32;

#[derive(Default)]
pub(super) struct ScreenMemo {
    entries: parking_lot::Mutex<VecDeque<Entry>>,
}

struct Entry {
    method: &'static str,
    screen: String,
    result: Value,
}

impl ScreenMemo {
    /// Return the memoized result for `screen`, or compute it. `compute`
    /// returning `None` (missing export, script failure) is never memoized.
    pub(super) fn get_or_compute(
        &self,
        method: &'static str,
        screen: &str,
        compute: impl FnOnce() -> Option<Value>,
    ) -> Option<Value> {
        if let Some(result) = self.lookup(method, screen) {
            return Some(result);
        }
        let result = compute()?;
        let mut entries = self.entries.lock();
        // A concurrent miss on the same screen may have stored it meanwhile.
        if entries
            .iter()
            .any(|entry| entry.method == method && entry.screen == screen)
        {
            return Some(result);
        }
        if entries.len() >= CAPACITY {
            entries.pop_front();
        }
        entries.push_back(Entry {
            method,
            screen: screen.to_string(),
            result: result.clone(),
        });
        Some(result)
    }

    fn lookup(&self, method: &str, screen: &str) -> Option<Value> {
        let mut entries = self.entries.lock();
        let index = entries
            .iter()
            .position(|entry| entry.method == method && entry.screen == screen)?;
        let entry = entries.remove(index)?;
        let result = entry.result.clone();
        entries.push_back(entry);
        Some(result)
    }
}

#[cfg(test)]
mod tests;
