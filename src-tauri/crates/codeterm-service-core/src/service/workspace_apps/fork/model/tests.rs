use super::*;
use crate::service::workspace_apps::types::{AppScope, WorkspaceAppSource};

fn app(slug: &str, source: WorkspaceAppSource) -> SavedWorkspaceApp {
    SavedWorkspaceApp {
        id: format!("id:{slug}"),
        slug: slug.into(),
        workspace_id: "ws-local".into(),
        scope: AppScope::General,
        installed_scopes: vec![AppScope::General],
        bundled_by_team: None,
        bundled_by_plugin: None,
        bundled_by_plugin_name: None,
        channel_version: None,
        core: false,
        audience: None,
        title: slug.into(),
        description: "d".into(),
        icon: "box".into(),
        open_handles: Vec::new(),
        opens: Vec::new(),
        embeds: Vec::new(),
        when: Vec::new(),
        cli: None,
        skill: None,
        forked_from: None,
        imported_from: None,
        revision: 1,
        source,
        backend: None,
        protocol_version: 1,
        created_at: 0,
        updated_at: 0,
    }
}

fn core(slug: &str) -> SavedWorkspaceApp {
    let mut saved = app(
        slug,
        WorkspaceAppSource::Core {
            slug: slug.into(),
            entry: "index.html".into(),
        },
    );
    saved.core = true;
    saved.workspace_id = "ws-general".into();
    saved.installed_scopes = vec![AppScope::Team {
        team_id: "team-a".into(),
    }];
    saved
}

fn local(slug: &str) -> SavedWorkspaceApp {
    app(
        slug,
        WorkspaceAppSource::Dir {
            path: format!("/apps/{slug}"),
            entry: "index.html".into(),
        },
    )
}

fn upstream(slug: &str, revision: u64, version: &str) -> BundledUpstream {
    BundledUpstream {
        slug: slug.into(),
        revision,
        version: Some(version.into()),
    }
}

fn fork_of(slug: &str, recorded: &BundledUpstream) -> SavedWorkspaceApp {
    let mut fork = local(slug);
    fork.forked_from = Some(recorded.provenance());
    fork
}

#[test]
fn shadow_fork_is_a_plain_local_app_naming_its_own_slug_upstream() {
    let up = upstream("canvas", 2, "h1");
    assert!(is_shadow_fork(&fork_of("canvas", &up)));
    assert!(!is_shadow_fork(&fork_of("canvas-copy", &up)));
    assert!(!is_shadow_fork(&local("canvas")));
    let mut plugin_owned = fork_of("canvas", &up);
    plugin_owned.bundled_by_plugin = Some("demo".into());
    assert!(!is_shadow_fork(&plugin_owned));
    let mut team_owned = fork_of("canvas", &up);
    team_owned.bundled_by_team = Some("team-a".into());
    assert!(!is_shadow_fork(&team_owned));
}

#[test]
fn upstream_moves_on_a_newer_revision_or_new_content_at_the_same_revision() {
    let recorded = upstream("canvas", 2, "h1").provenance();
    assert!(!upstream_moved(&recorded, &upstream("canvas", 2, "h1")));
    assert!(upstream_moved(&recorded, &upstream("canvas", 3, "h1")));
    assert!(upstream_moved(&recorded, &upstream("canvas", 2, "h2")));
    assert!(!upstream_moved(&recorded, &upstream("canvas", 1, "h0")));
    let unversioned = BundledUpstream {
        slug: "canvas".into(),
        revision: 2,
        version: None,
    };
    assert!(!upstream_moved(&recorded, &unversioned));
}

#[test]
fn fork_shadows_bundled_slug_with_its_scope_visibility_and_upstream_badge() {
    let recorded = upstream("canvas", 2, "h1");
    let bundled = core("canvas");

    let same = shadow(&bundled, &recorded, fork_of("canvas", &recorded));
    assert!(matches!(same.source, WorkspaceAppSource::Dir { .. }));
    assert_eq!(same.installed_scopes, bundled.installed_scopes);
    assert_eq!(same.workspace_id, "ws-general");
    assert!(!same.forked_from.as_ref().unwrap().upstream_updated);

    let moved = merge_catalog(
        vec![(bundled.clone(), Some(upstream("canvas", 3, "h9")))],
        vec![fork_of("canvas", &recorded)],
    );
    assert_eq!(moved.len(), 1);
    assert!(moved[0].forked_from.as_ref().unwrap().upstream_updated);

    // A stale on-disk badge is never trusted: it is recomputed against the shipped upstream.
    let mut stale = fork_of("canvas", &recorded);
    stale.forked_from.as_mut().unwrap().upstream_updated = true;
    assert!(
        !shadow(&bundled, &recorded, stale)
            .forked_from
            .unwrap()
            .upstream_updated
    );
}

#[test]
fn unfork_falls_back_to_the_bundled_app() {
    let up = upstream("canvas", 2, "h1");
    let bundled = core("canvas");
    let forked = merge_catalog(
        vec![(bundled.clone(), Some(up.clone()))],
        vec![fork_of("canvas", &up)],
    );
    assert_eq!(forked.len(), 1);
    assert!(!forked[0].core);

    let unforked = merge_catalog(vec![(bundled.clone(), Some(up))], Vec::new());
    assert_eq!(unforked, vec![bundled]);
}

#[test]
fn catalog_keeps_reserved_slugs_for_everything_but_shadow_forks_of_forkable_entries() {
    let up = upstream("canvas", 2, "h1");
    let builtin = app(
        "terminal",
        WorkspaceAppSource::Builtin {
            id: "terminal".into(),
        },
    );
    let merged = merge_catalog(
        vec![(core("canvas"), Some(up.clone())), (builtin.clone(), None)],
        vec![
            local("notes"),
            local("canvas"),
            fork_of("terminal", &upstream("terminal", 1, "x")),
            fork_of("canvas-copy", &up),
        ],
    );
    let slugs: Vec<&str> = merged.iter().map(|a| a.slug.as_str()).collect();
    assert_eq!(slugs, vec!["notes", "canvas-copy", "canvas", "terminal"]);
    assert!(
        merged[2].core,
        "a non-fork local app never displaces the bundled one"
    );
    assert_eq!(merged[3], builtin);
}

#[test]
fn consent_gate_admits_the_owner_and_turns_agent_forks_into_a_bound_owner_question() {
    assert_eq!(
        admit_fork(&ForkCaller::Owner, "canvas"),
        ForkAdmission::Proceed
    );
    let ForkAdmission::AskOwner { request } =
        admit_fork(&ForkCaller::Agent { tab_id: "tab-7" }, "canvas")
    else {
        panic!("agents must never fork without the owner");
    };
    assert_eq!(parse_fork_request(&request), Some(("canvas", "tab-7")));
    assert_ne!(
        request,
        match admit_fork(&ForkCaller::Agent { tab_id: "tab-8" }, "canvas") {
            ForkAdmission::AskOwner { request } => request,
            ForkAdmission::Proceed => unreachable!(),
        },
        "an approval for one caller never covers another"
    );
    assert_eq!(parse_fork_request("role-sync:canvas:tab-7"), None);
    assert_eq!(parse_fork_request("app-fork:canvas"), None);
    assert_eq!(parse_fork_request("app-fork:canvas:tab:7"), None);
}

#[test]
fn migrated_core_fork_retains_its_local_scope_and_workspace() {
    let bundled = core("canvas");
    let mut existing = local("canvas");
    existing.scope = AppScope::Team {
        team_id: "old-team".into(),
    };
    existing.installed_scopes = vec![existing.scope.clone()];
    existing.forked_from = Some(
        BundledUpstream {
            slug: "canvas".into(),
            revision: 0,
            version: None,
        }
        .provenance(),
    );
    let merged = merge_catalog(
        vec![(bundled, Some(upstream("canvas", 2, "hash")))],
        vec![existing.clone()],
    );
    assert_eq!(merged.len(), 1);
    assert_eq!(merged[0].workspace_id, existing.workspace_id);
    assert_eq!(merged[0].scope, existing.scope);
    assert_eq!(merged[0].installed_scopes, existing.installed_scopes);
    assert_eq!(merged[0].source, existing.source);
}
