//! Pure rules for bundled-app forks: shadowing, upstream movement and owner consent.

use std::collections::HashMap;

use super::super::types::{AppForkProvenance, SavedWorkspaceApp};

/// Daemon-question prefix binding an owner approval to one slug and one agent caller.
pub const APP_FORK_REQUEST: &str = "app-fork:";
pub const APPROVE_FORK_CHOICE: &str = "Fork";
pub const DENY_FORK_CHOICE: &str = "Deny";

/// Identity of the bundled app a fork shadows, as it ships right now.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BundledUpstream {
    pub slug: String,
    pub revision: u64,
    pub version: Option<String>,
}

impl BundledUpstream {
    pub fn provenance(&self) -> AppForkProvenance {
        AppForkProvenance {
            slug: self.slug.clone(),
            revision: self.revision,
            version: self.version.clone(),
            upstream_updated: false,
        }
    }
}

/// A shadow fork is a plain local app that records its own slug as upstream.
pub fn is_shadow_fork(app: &SavedWorkspaceApp) -> bool {
    !app.core
        && app.bundled_by_plugin.is_none()
        && app.bundled_by_team.is_none()
        && app
            .forked_from
            .as_ref()
            .is_some_and(|upstream| upstream.slug == app.slug)
}

/// True once the shipped upstream is newer than the one the fork recorded.
pub fn upstream_moved(recorded: &AppForkProvenance, current: &BundledUpstream) -> bool {
    if current.revision != recorded.revision {
        return current.revision > recorded.revision;
    }
    match (recorded.version.as_deref(), current.version.as_deref()) {
        (Some(recorded), Some(current)) => match (
            semver::Version::parse(recorded),
            semver::Version::parse(current),
        ) {
            (Ok(recorded), Ok(current)) => current.cmp_precedence(&recorded).is_gt(),
            _ => recorded != current,
        },
        _ => false,
    }
}

/// The fork takes the bundled entry's place and its scope visibility, so fork and unfork never move the app.
pub fn shadow(
    bundled: &SavedWorkspaceApp,
    upstream: &BundledUpstream,
    mut fork: SavedWorkspaceApp,
) -> SavedWorkspaceApp {
    let migrated = fork
        .forked_from
        .as_ref()
        .is_some_and(|p| p.revision == 0 && p.version.is_none());
    if !migrated {
        fork.workspace_id = bundled.workspace_id.clone();
        fork.scope = bundled.scope.clone();
        fork.installed_scopes = bundled.installed_scopes.clone();
    }
    if let Some(recorded) = fork.forked_from.as_mut() {
        recorded.upstream_updated = upstream_moved(recorded, upstream);
    }
    fork
}

/// Merges shipped entries with local saved apps. Shipped entries reserve their slug; a local app with a
/// reserved slug survives only as a shadow fork of a forkable (upstream-bearing) entry, which it replaces.
pub fn merge_catalog(
    shipped: Vec<(SavedWorkspaceApp, Option<BundledUpstream>)>,
    local: Vec<SavedWorkspaceApp>,
) -> Vec<SavedWorkspaceApp> {
    let reserved: HashMap<&str, bool> = shipped
        .iter()
        .map(|(app, upstream)| (app.slug.as_str(), upstream.is_some()))
        .collect();
    let mut forks: HashMap<String, SavedWorkspaceApp> = HashMap::new();
    let mut merged = Vec::with_capacity(local.len() + shipped.len());
    for app in local {
        match reserved.get(app.slug.as_str()) {
            None => merged.push(app),
            Some(true) if is_shadow_fork(&app) => {
                forks.insert(app.slug.clone(), app);
            }
            Some(_) => {}
        }
    }
    for (app, upstream) in shipped {
        let fork = upstream.as_ref().and_then(|_| forks.remove(&app.slug));
        match (fork, upstream) {
            (Some(fork), Some(upstream)) => merged.push(shadow(&app, &upstream, fork)),
            _ => merged.push(app),
        }
    }
    merged
}

#[derive(Debug, PartialEq, Eq)]
pub enum ForkCaller<'a> {
    Owner,
    Agent { tab_id: &'a str },
}

#[derive(Debug, PartialEq, Eq)]
pub enum ForkAdmission {
    Proceed,
    AskOwner { request: String },
}

/// Agents never fork on their own: their request becomes an owner question bound to slug and caller.
pub fn admit_fork(caller: &ForkCaller<'_>, slug: &str) -> ForkAdmission {
    match caller {
        ForkCaller::Owner => ForkAdmission::Proceed,
        ForkCaller::Agent { tab_id } => ForkAdmission::AskOwner {
            request: format!("{APP_FORK_REQUEST}{slug}:{tab_id}"),
        },
    }
}

/// Parses an owner-question request back into the exact slug and agent tab it approves.
pub fn parse_fork_request(request: &str) -> Option<(&str, &str)> {
    let (slug, tab_id) = request.strip_prefix(APP_FORK_REQUEST)?.split_once(':')?;
    (!slug.is_empty() && !tab_id.is_empty() && !tab_id.contains(':')).then_some((slug, tab_id))
}

#[cfg(test)]
mod tests;
