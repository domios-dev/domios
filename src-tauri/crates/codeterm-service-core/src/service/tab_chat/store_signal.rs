//! One native watcher per session store directory, shared by every tab waiting on it.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::mpsc::SyncSender;
use std::sync::{Arc, LazyLock};

use codeterm_plugin::session_locator::SessionStoreSignal;
use notify::{RecursiveMode, Watcher};
use parking_lot::Mutex;

type Subscribers = Arc<Mutex<BTreeMap<u64, (String, SyncSender<()>)>>>;
type Key = (PathBuf, bool);

struct Root {
    _watcher: notify::RecommendedWatcher,
    subscribers: Subscribers,
}

#[derive(Default)]
struct Registry {
    roots: HashMap<Key, Root>,
    next_id: u64,
}

static REGISTRY: LazyLock<Mutex<Registry>> = LazyLock::new(Mutex::default);

pub(super) struct StoreSubscription {
    key: Key,
    id: u64,
}

impl Drop for StoreSubscription {
    fn drop(&mut self) {
        let idle = {
            let mut registry = REGISTRY.lock();
            let empty = registry.roots.get(&self.key).is_some_and(|root| {
                let mut subscribers = root.subscribers.lock();
                subscribers.remove(&self.id);
                subscribers.is_empty()
            });
            empty.then(|| registry.roots.remove(&self.key)).flatten()
        };
        drop(idle);
    }
}

/// None when the directory cannot be watched yet; the caller keeps its timed checks.
pub(super) fn subscribe(
    signal: &SessionStoreSignal,
    wake: SyncSender<()>,
) -> Option<StoreSubscription> {
    let key = (signal.directory.clone(), signal.recursive);
    let mut registry = REGISTRY.lock();
    if !registry.roots.contains_key(&key) {
        let root = watch(&signal.directory, signal.recursive)
            .map_err(|error| log::debug!("[tab_chat] store watch unavailable: {error}"))
            .ok()?;
        registry.roots.insert(key.clone(), root);
    }
    registry.next_id += 1;
    let id = registry.next_id;
    registry.roots[&key]
        .subscribers
        .lock()
        .insert(id, (signal.needle.clone(), wake));
    Some(StoreSubscription { key, id })
}

fn watch(directory: &Path, recursive: bool) -> notify::Result<Root> {
    let subscribers = Subscribers::default();
    let listeners = subscribers.clone();
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        let changed = match &event {
            Ok(event) if event.kind.is_access() => return,
            Ok(event) if !event.need_rescan() => Some(event.paths.as_slice()),
            _ => None,
        };
        deliver(&listeners, changed);
    })?;
    let mode = if recursive {
        RecursiveMode::Recursive
    } else {
        RecursiveMode::NonRecursive
    };
    watcher.watch(directory, mode)?;
    Ok(Root {
        _watcher: watcher,
        subscribers,
    })
}

/// Unknown changes (`None`) wake everyone; otherwise only subscribers named by a path.
fn deliver(subscribers: &Subscribers, changed: Option<&[PathBuf]>) {
    for (needle, wake) in subscribers.lock().values() {
        if changed.is_none_or(|paths| paths.iter().any(|path| names(path, needle))) {
            let _ = wake.try_send(());
        }
    }
}

/// SQLite's shared-memory index is excluded: readers touch it, which would self-wake.
fn names(path: &Path, needle: &str) -> bool {
    path.file_name()
        .map(|name| name.to_string_lossy())
        .is_some_and(|name| name.contains(needle) && !name.ends_with("-shm"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::sync_channel;

    #[test]
    fn a_change_wakes_only_the_tabs_it_names() {
        let subscribers = Subscribers::default();
        let (first, first_woken) = sync_channel(1);
        let (second, second_woken) = sync_channel(1);
        subscribers.lock().insert(1, ("aaa".into(), first));
        subscribers.lock().insert(2, ("bbb".into(), second));

        deliver(&subscribers, Some(&[PathBuf::from("d/rollout-aaa.jsonl")]));
        assert!(first_woken.try_recv().is_ok());
        assert!(second_woken.try_recv().is_err());

        deliver(&subscribers, Some(&[PathBuf::from("d/bbb.db-shm")]));
        assert!(second_woken.try_recv().is_err());

        deliver(&subscribers, None);
        assert!(first_woken.try_recv().is_ok() && second_woken.try_recv().is_ok());
    }
}
