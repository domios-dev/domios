use crate::ignore_plan::Inputs;
use crate::WatchSpec;
use codeterm_util::watch_plan::{DirectoryPlan, PathCase};
use notify::Watcher;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

mod events;
#[cfg(not(target_os = "macos"))]
pub(crate) use events::merge_changes;
pub(crate) use events::{Change, PendingChanges};

#[cfg(test)]
thread_local! {
    pub(crate) static STAT_PROBES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    pub(crate) static EXPANSIONS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

struct Worktree {
    inputs: Inputs,
    plan: DirectoryPlan,
}

#[derive(Default)]
pub(crate) struct Coverage {
    worktrees: BTreeMap<PathBuf, Worktree>,
    last_specs: Option<Vec<WatchSpec>>,
}

impl Coverage {
    pub fn invalidate(&mut self) {
        self.worktrees.clear();
        self.last_specs = None;
    }

    pub fn invalidate_on_signal(&mut self, signal: &crate::WatchSignal) -> bool {
        let lost = matches!(
            signal,
            crate::WatchSignal::Rescan | crate::WatchSignal::Failed(_)
        );
        if lost {
            self.invalidate();
        }
        lost
    }

    pub fn reconcile(
        &mut self,
        watcher: &mut (impl Watcher + ?Sized),
        active: &mut BTreeMap<PathBuf, bool>,
        specs: &[WatchSpec],
        changes: &[Change],
    ) -> Result<bool, String> {
        let same_specs = self.last_specs.as_deref() == Some(specs);
        let refreshed = match self.refresh_worktrees(specs, changes) {
            Ok(refreshed) => refreshed,
            Err(error) => {
                self.invalidate();
                for path in active.keys() {
                    let _ = watcher.unwatch(path);
                }
                active.clear();
                return Err(error);
            }
        };
        let has_replaced = changes.iter().any(|change| change.replaced);
        let optional_changed = specs
            .iter()
            .any(|spec| spec.optional && active.contains_key(&spec.path) != spec.path.exists());
        if same_specs && !refreshed && !has_replaced && !optional_changed {
            return Ok(false);
        }
        let desired = match self.collect_desired(specs) {
            Ok(desired) => desired,
            Err(error) => {
                self.invalidate();
                for path in active.keys() {
                    let _ = watcher.unwatch(path);
                }
                active.clear();
                return Err(error);
            }
        };
        let replaced: Vec<_> = changes
            .iter()
            .filter(|change| change.replaced)
            .map(|change| change.path.clone())
            .collect();
        let before = active.len();
        crate::subscriptions::invalidate(watcher, active, &replaced)?;
        let rearmed = active.len() != before;
        let changed = crate::subscriptions::reconcile_desired(watcher, active, desired)
            .map(|changed| changed || rearmed)?;
        self.last_specs = Some(specs.to_vec());
        Ok(changed)
    }

    #[cfg(target_os = "macos")]
    pub fn directory_plan(&self, root: &Path) -> Option<&DirectoryPlan> {
        self.worktrees.get(root).map(|worktree| &worktree.plan)
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn expand(
        &mut self,
        specs: &[WatchSpec],
        changes: &[Change],
    ) -> Result<BTreeMap<PathBuf, bool>, String> {
        self.refresh_worktrees(specs, changes)?;
        self.collect_desired(specs)
    }

    fn refresh_worktrees(
        &mut self,
        specs: &[WatchSpec],
        changes: &[Change],
    ) -> Result<bool, String> {
        let before_count = self.worktrees.len();
        self.worktrees.retain(|root, _| {
            specs
                .iter()
                .any(|spec| spec.partitioned && spec.path == *root)
        });
        let mut changed = self.worktrees.len() != before_count;
        for spec in specs {
            if spec.optional && !spec.path.exists() {
                continue;
            }
            if spec.partitioned {
                changed |= self.refresh(&spec.path, changes)?;
            }
        }
        Ok(changed)
    }

    fn collect_desired(&self, specs: &[WatchSpec]) -> Result<BTreeMap<PathBuf, bool>, String> {
        #[cfg(test)]
        EXPANSIONS.with(|count| count.set(count.get() + 1));
        let mut desired = BTreeMap::new();
        for spec in specs {
            if spec.optional && !spec.path.exists() {
                continue;
            }
            if !spec.partitioned {
                desired.insert(spec.path.clone(), spec.recursive);
                continue;
            }
            if let Some(worktree) = self.worktrees.get(&spec.path) {
                for watch in &worktree.plan.watches {
                    desired.insert(watch.path.clone(), watch.recursive);
                }
            }
        }
        crate::subscriptions::check_limit(&desired)?;
        Ok(desired)
    }

    fn refresh(&mut self, root: &Path, changes: &[Change]) -> Result<bool, String> {
        let case = PathCase::native();
        let cached = self.worktrees.get(root);
        let mut rebuild = cached.is_none();
        let mut inputs_changed = false;
        if let Some(cached) = cached {
            for change in changes {
                inputs_changed |= case.same(&change.path, &cached.inputs.index)
                    || case.same(&change.path, &cached.inputs.config);
                rebuild |= cached
                    .inputs
                    .sources
                    .iter()
                    .any(|path| case.same(path, &change.path))
                    || (case.within(&change.path, root)
                        && change.path.file_name().is_some_and(|name| {
                            case.same(Path::new(name), Path::new(".gitignore"))
                        }))
                    || directory_changed(root, cached, change, case);
            }
        }
        if !rebuild && !inputs_changed {
            return Ok(false);
        }
        let inputs = Inputs::read(root)?;
        if !rebuild && cached.is_some_and(|cached| cached.inputs == inputs) {
            return Ok(false);
        }
        let started = std::time::Instant::now();
        let plan = crate::ignore_plan::build(root, &inputs)?;
        log::debug!(
            "[repowatch] coverage rebuilt root={} tracked={} watches={} elapsed_ms={}",
            root.display(),
            inputs.tracked.len(),
            plan.watches.len(),
            started.elapsed().as_millis()
        );
        self.worktrees
            .insert(root.to_path_buf(), Worktree { inputs, plan });
        Ok(true)
    }
}

fn directory_changed(root: &Path, cached: &Worktree, change: &Change, case: PathCase) -> bool {
    if case.within(&change.path, &cached.inputs.gitdir)
        || case.within(&change.path, &cached.inputs.common)
        || !(case.within(&change.path, root) || case.within(root, &change.path))
    {
        return false;
    }
    // Ordinary in-place file content/metadata writes cannot change directory topology
    // or turn a file into a symlink; skip per-file stat syscalls under write bursts.
    if change.directory == Some(false) && !change.replaced && !change.created {
        return false;
    }
    #[cfg(test)]
    STAT_PROBES.with(|count| count.set(count.get() + 1));
    if change.path.is_symlink() {
        return true;
    }
    let covered_directory = cached
        .plan
        .watches
        .iter()
        .any(|watch| case.within(&watch.path, &change.path))
        || cached
            .plan
            .excluded
            .iter()
            .any(|excluded| case.within(&excluded.path, &change.path));
    if change.replaced && covered_directory {
        return true;
    }
    match change.directory {
        Some(directory) => directory,
        None => change.path.is_dir() || covered_directory,
    }
}

#[cfg(test)]
mod tests;
