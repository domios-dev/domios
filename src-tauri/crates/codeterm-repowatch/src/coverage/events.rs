use codeterm_util::watch_plan::PathCase;
use notify::event::{CreateKind, ModifyKind, RemoveKind};
use notify::{Event, EventKind};
use std::collections::BTreeMap;
use std::path::PathBuf;

#[derive(Clone, Debug)]
pub(crate) struct Change {
    pub path: PathBuf,
    pub directory: Option<bool>,
    pub replaced: bool,
    pub created: bool,
}

#[derive(Default)]
pub(crate) struct PendingChanges(BTreeMap<String, Change>);

impl PendingChanges {
    pub fn clear(&mut self) {
        self.0.clear();
    }

    pub fn record(&mut self, event: &Event) {
        let (directory, replaced, created) = match event.kind {
            EventKind::Access(_) => return,
            EventKind::Create(CreateKind::File) => (Some(false), false, true),
            EventKind::Create(CreateKind::Folder) => (Some(true), false, true),
            EventKind::Create(_) => (None, false, true),
            EventKind::Remove(RemoveKind::File) => (Some(false), true, false),
            EventKind::Remove(RemoveKind::Folder) => (Some(true), true, false),
            EventKind::Modify(ModifyKind::Name(_)) => {
                let file_destination = event.paths.iter().any(|path| path.is_file());
                let directory_destination = event.paths.iter().any(|path| path.is_dir());
                (
                    (file_destination && !directory_destination).then_some(false),
                    true,
                    false,
                )
            }
            EventKind::Modify(ModifyKind::Data(_) | ModifyKind::Metadata(_) | ModifyKind::Any) => {
                (Some(false), false, false)
            }
            EventKind::Remove(_) => (None, true, false),
            _ => (None, false, false),
        };
        for path in &event.paths {
            let key = PathCase::native().key(path);
            self.0
                .entry(key)
                .and_modify(|change| {
                    change.directory = merge_directory(change.directory, directory);
                    change.replaced |= replaced;
                    change.created |= created;
                })
                .or_insert_with(|| Change {
                    path: path.clone(),
                    directory,
                    replaced,
                    created,
                });
        }
    }

    pub fn take(&mut self, paths: &[PathBuf]) -> Vec<Change> {
        paths
            .iter()
            .filter_map(|path| self.0.remove(&PathCase::native().key(path)))
            .collect()
    }
}

fn merge_directory(left: Option<bool>, right: Option<bool>) -> Option<bool> {
    match (left, right) {
        (Some(true), _) | (_, Some(true)) => Some(true),
        (Some(false), Some(false)) => Some(false),
        _ => None,
    }
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn merge_changes(into: &mut Vec<Change>, more: Vec<Change>) {
    if more.is_empty() {
        return;
    }
    let case = PathCase::native();
    let mut merged: BTreeMap<String, Change> = BTreeMap::new();
    for change in into.drain(..).chain(more) {
        let key = case.key(&change.path);
        merged
            .entry(key)
            .and_modify(|existing| {
                existing.directory = merge_directory(existing.directory, change.directory);
                existing.replaced |= change.replaced;
                existing.created |= change.created;
            })
            .or_insert(change);
    }
    into.extend(merged.into_values());
}
