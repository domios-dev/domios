use super::*;

#[test]
fn remote_team_plan_reads_require_read_plan_and_keep_writes_full() {
    for path in [
        "/api/teams/team-B/mission-control/state?limit=1",
        "/api/plans",
        "/api/plans/plan-B/projection?view=list",
        "/api/plans/plan-B/board-state",
        "/api/plans/plan-B/tasks",
        "/api/plans/plan-B/tasks/task-B",
        "/api/plans/plan-B/tasks/task-B/history?kind=milestones",
        "/api/specs/spec-B",
    ] {
        let scope = request_scope(&Method::GET, path).unwrap();
        assert_eq!(scope.operation, PeerOperation::ReadPlan, "{path}");
        assert!(scope.allowed(&AccessLevel::ReadOnly), "{path}");
        assert!(!scope.allowed(&AccessLevel::AgentIsolated), "{path}");
        assert!(
            !scope.allowed(&AccessLevel::Custom(vec![Permission::ReadTabs])),
            "{path}"
        );
    }
    assert!(!check_access(
        &AccessLevel::ReadOnly,
        &Method::PATCH,
        "/api/plans/plan-B/tasks/task-B",
    ));
    assert!(!check_access(
        &AccessLevel::ReadOnly,
        &Method::POST,
        "/api/mesh/rpc",
    ));
    assert!(check_access(
        &AccessLevel::Full,
        &Method::POST,
        "/api/mesh/rpc",
    ));
}

#[test]
fn machine_load_is_readable_by_full_and_read_only_peers() {
    let read = |access: &AccessLevel| check_access(access, &Method::GET, "/api/machine-load");
    assert!(read(&AccessLevel::Full) && read(&AccessLevel::ReadOnly));
    assert!(!read(&AccessLevel::AgentIsolated));
}

#[test]
fn local_only_paths_are_denied_at_every_peer_access_level() {
    for path in [
        "/api/secrets/opaque/value",
        "/api/mesh/debug/sign",
        "/api/supporter/token",
        "/api/analytics/usage",
        "/api/dictation/start",
        "/api/dictation/opaque/frame/1",
        "/api/dictation/opaque/finish/2",
        "/api/dictation/opaque/cancel",
        "/api/agents/reparent",
        "/api/teams/team/adopt-remote",
        "/api/teams/team/members/release",
        "/api/account/status",
        "/api/account/logout",
        "/api/cli/rpc",
        "/api/model-providers",
        "/api/mesh/link",
        "/api/mesh/disconnect",
        "/api/mesh/unrevoke",
        "/api/mesh/peers/disconnect/peer",
        "/api/blueprints/graph/webhook/configure",
    ] {
        for suffix in ["", "?source=peer", "#fragment"] {
            let target = format!("{path}{suffix}");
            assert!(is_local_only_path(&target), "{target}");
            for access in [
                AccessLevel::Full,
                AccessLevel::ReadOnly,
                AccessLevel::AgentIsolated,
                AccessLevel::Custom(vec![Permission::Admin]),
            ] {
                for method in [Method::GET, Method::POST, Method::DELETE] {
                    assert!(!peer_access_allowed(
                        &access,
                        "peer",
                        &method,
                        &target,
                        |_| panic!("local-only paths do not resolve tab ownership"),
                    ));
                }
            }
        }
    }
    assert!(!is_local_only_path("/api/tabs/owned/text"));
    assert!(!is_local_only_path("/api/supporter/status"));
}

#[test]
fn local_preview_routes_follow_read_permissions_and_isolated_tab_ownership() {
    for suffix in ["read", "check", "prepare"] {
        let path = format!("/api/tabs/owned/preview/{suffix}");
        assert!(check_access(&AccessLevel::ReadOnly, &Method::POST, &path));
        assert!(check_access(
            &AccessLevel::Custom(vec![Permission::ReadOutput]),
            &Method::POST,
            &path
        ));
        assert!(!check_access(
            &AccessLevel::Custom(vec![Permission::WriteTabs]),
            &Method::POST,
            &path
        ));
        assert!(peer_access_allowed(
            &AccessLevel::AgentIsolated,
            "peer-a",
            &Method::POST,
            &path,
            |_| Some("peer-a".into())
        ));
        assert!(!peer_access_allowed(
            &AccessLevel::AgentIsolated,
            "peer-a",
            &Method::POST,
            &path,
            |_| Some("peer-b".into())
        ));
    }
}

#[test]
fn read_only_allows_reads_and_mesh_control_only() {
    let access = AccessLevel::ReadOnly;
    assert!(check_access(&access, &Method::GET, "/api/tabs"));
    assert!(!check_access(&access, &Method::POST, "/api/mesh/announce"));
    assert!(check_access(&access, &Method::POST, "/api/mesh/sync"));
    assert!(!check_access(&access, &Method::POST, "/api/tabs/abc/send"));
    assert!(!check_access(&access, &Method::PUT, "/api/config"));
    assert!(!check_access(&access, &Method::PATCH, "/api/config"));
    assert!(!check_access(&access, &Method::DELETE, "/api/crons/123"));
}

#[test]
fn only_full_peers_report_which_tabs_are_in_front() {
    let allowed = |access| check_access(&access, &Method::POST, "/api/presence");
    assert!(allowed(AccessLevel::Full));
    assert!(!allowed(AccessLevel::ReadOnly));
    assert!(!allowed(AccessLevel::AgentIsolated));
    assert!(!allowed(AccessLevel::Custom(vec![Permission::Admin])));
}

#[test]
fn agent_isolated_keeps_agent_scope() {
    let access = AccessLevel::AgentIsolated;
    assert!(check_access(&access, &Method::GET, "/api/tabs"));
    assert!(check_access(&access, &Method::GET, "/api/tabs/abc/text"));
    assert!(check_access(&access, &Method::POST, "/api/tabs/abc/send"));
    assert!(check_access(&access, &Method::POST, "/api/tabs/abc/exec"));
    assert!(check_access(
        &access,
        &Method::POST,
        "/api/tabs/abc/respond"
    ));
    assert!(check_access(&access, &Method::POST, "/api/tabs/abc/report"));
    assert!(check_access(&access, &Method::POST, "/api/tabs/abc/clear"));
    assert!(check_access(&access, &Method::POST, "/api/agents/spawn"));
    assert!(!check_access(&access, &Method::GET, "/api/config"));
    assert!(!check_access(&access, &Method::GET, "/api/mem/search"));
    assert!(!check_access(&access, &Method::POST, "/api/mesh/announce"));
    assert!(check_access(&access, &Method::POST, "/api/mesh/sync"));
    assert!(!check_access(&access, &Method::POST, "/api/batch"));
    assert!(!check_access(&access, &Method::POST, "/api/config"));
    assert!(!check_access(&access, &Method::DELETE, "/api/crons/123"));
}

#[test]
fn isolated_tab_close_requires_the_stored_peer_owner_and_write_access() {
    let path = "/api/tabs/owned/close?force=true";
    for (access, owner, allowed) in [
        (AccessLevel::AgentIsolated, Some("peer-a"), true),
        (AccessLevel::AgentIsolated, Some("peer-b"), false),
        (AccessLevel::AgentIsolated, None, false),
        (AccessLevel::ReadOnly, Some("peer-a"), false),
    ] {
        assert_eq!(owned_by(&access, &Method::POST, path, owner), allowed);
    }
}

fn owned_by(access: &AccessLevel, method: &Method, path: &str, owner: Option<&str>) -> bool {
    peer_access_allowed(access, "peer-a", method, path, |_| {
        owner.map(str::to_string)
    })
}

#[test]
fn query_string_does_not_change_the_access_decision() {
    let levels = [
        AccessLevel::Full,
        AccessLevel::ReadOnly,
        AccessLevel::AgentIsolated,
        AccessLevel::Custom(vec![Permission::ReadTabs, Permission::SendInput]),
    ];
    let requests = [
        (Method::GET, "/api/tabs"),
        (Method::GET, "/api/tabs/abc/text"),
        (Method::POST, "/api/tabs/abc/send"),
        (Method::POST, "/api/agents/spawn"),
        (Method::POST, "/api/mesh/announce"),
        (Method::GET, "/api/config"),
        (Method::GET, "/api/secrets/items"),
    ];
    for access in &levels {
        for (method, path) in &requests {
            let with_query = format!("{path}?agents=false&formatted=false");
            for owner in [Some("peer-a"), Some("peer-b"), None] {
                assert_eq!(
                    owned_by(access, method, path, owner),
                    owned_by(access, method, &with_query, owner),
                    "{access:?} {method} {with_query}"
                );
            }
        }
    }
    let isolated = AccessLevel::AgentIsolated;
    let listing = "/api/tabs?agents=false";
    assert!(owned_by(&isolated, &Method::GET, listing, None));
    let own_text = "/api/tabs/abc/text?formatted=false";
    assert!(owned_by(&isolated, &Method::GET, own_text, Some("peer-a")));
}

#[test]
fn agent_isolated_owner_lookup_targets_the_path_tab() {
    let isolated = AccessLevel::AgentIsolated;
    for (method, path) in [
        (Method::POST, "/api/tabs/foreign/send"),
        (Method::POST, "/api/tabs/foreign/exec"),
        (Method::POST, "/api/tabs/foreign/respond"),
        (Method::POST, "/api/tabs/foreign/prompt/respond"),
        (Method::POST, "/api/tabs/foreign/attachments"),
        (Method::GET, "/api/tabs/foreign/text?formatted=false"),
    ] {
        let mut asked = None;
        let allowed = peer_access_allowed(&isolated, "peer-a", &method, path, |tab| {
            asked = Some(tab.to_string());
            Some("peer-b".to_string())
        });
        assert!(!allowed, "{method} {path}");
        assert_eq!(asked.as_deref(), Some("foreign"), "{method} {path}");
        assert!(!owned_by(&isolated, &method, path, None));
        assert!(owned_by(&isolated, &method, path, Some("peer-a")));
    }
}

#[test]
fn full_peer_access_never_consults_tab_ownership() {
    let allowed = peer_access_allowed(
        &AccessLevel::Full,
        "peer-a",
        &Method::POST,
        "/api/tabs/foreign/send",
        |_| panic!("owner lookup is AgentIsolated-only"),
    );
    assert!(allowed);
}

#[test]
fn custom_permissions_remain_explicit() {
    let access = AccessLevel::Custom(vec![Permission::ReadTabs, Permission::SendInput]);
    assert!(check_access(&access, &Method::GET, "/api/tabs"));
    assert!(check_access(&access, &Method::POST, "/api/tabs/abc/send"));
    assert!(!check_access(&access, &Method::POST, "/api/agents/spawn"));
    assert!(!check_access(&access, &Method::POST, "/api/config"));
}

#[test]
fn mesh_control_denied_below_full() {
    for access in [AccessLevel::ReadOnly, AccessLevel::AgentIsolated] {
        assert!(!check_access(&access, &Method::POST, "/api/mesh/announce"));
        assert!(check_access(&access, &Method::POST, "/api/mesh/sync"));
    }
    assert!(check_access(
        &AccessLevel::Full,
        &Method::POST,
        "/api/mesh/announce"
    ));
}

#[test]
fn read_grants_are_scoped_to_the_actual_operation() {
    let tabs = AccessLevel::Custom(vec![Permission::ReadTabs]);
    let output = AccessLevel::Custom(vec![Permission::ReadOutput]);
    assert!(check_access(&tabs, &Method::GET, "/api/tabs"));
    assert!(!check_access(&output, &Method::GET, "/api/tabs"));
    assert!(!check_access(&tabs, &Method::GET, "/api/tabs/owned/output"));
    assert!(check_access(
        &output,
        &Method::GET,
        "/api/tabs/owned/output"
    ));
    assert!(!check_access(
        &tabs,
        &Method::POST,
        "/api/tabs/owned/chat-raw/history"
    ));
    assert!(check_access(
        &output,
        &Method::POST,
        "/api/tabs/owned/chat-raw/history"
    ));
    for (method, action) in [
        (Method::POST, "chat-raw/start"),
        (Method::POST, "chat-raw/stop"),
        (Method::POST, "chat-raw/resume"),
        (Method::POST, "chat-send/admissions"),
        (Method::GET, "chat-send"),
        (Method::GET, "chat-send/queue"),
        (Method::GET, "chat-send/dismissals"),
    ] {
        let path = format!("/api/tabs/owned/{action}");
        assert!(check_access(&output, &method, &path));
        assert!(!check_access(&tabs, &method, &path));
    }
    for action in ["dismissals", "queue"] {
        let path = format!("/api/tabs/owned/chat-send/{action}");
        assert!(!check_access(&AccessLevel::ReadOnly, &Method::POST, &path));
        assert!(check_access(
            &AccessLevel::Custom(vec![Permission::SendInput]),
            &Method::POST,
            &path,
        ));
    }
    assert!(!check_access(
        &AccessLevel::ReadOnly,
        &Method::POST,
        "/api/tabs/owned/chat-view"
    ));
    assert!(!check_access(
        &AccessLevel::ReadOnly,
        &Method::GET,
        "/api/unknown"
    ));
    assert!(!check_access(
        &AccessLevel::Full,
        &Method::GET,
        "/api/unknown"
    ));
}

#[test]
fn isolated_output_stream_requires_one_owned_tab() {
    let access = AccessLevel::AgentIsolated;
    for (path, allowed) in [
        ("/api/output/stream", false),
        ("/api/output/stream?tab_id=", false),
        ("/api/output/stream?tab_id=owned&tab_id=foreign", false),
        ("/api/output/stream?tab_id=foreign", false),
        ("/api/output/stream?tab_id=%6fwned", true),
    ] {
        assert_eq!(
            peer_access_allowed(&access, "peer", &Method::GET, path, |id| (id == "owned")
                .then(|| "peer".to_owned()),),
            allowed,
            "{path}"
        );
    }
}

#[test]
fn cron_run_history_has_a_distinct_resource_scope() {
    let path = "/api/crons/job/history/run";
    let scope = request_scope(&Method::GET, path).unwrap();
    assert_eq!(
        scope,
        PeerScope::new(
            PeerOperation::ReadCronRun,
            PeerResource::CronRun {
                cron_id: "job",
                run_id: "run"
            }
        )
    );
    assert!(scope.allowed(&AccessLevel::ReadOnly));
    assert!(scope.allowed(&AccessLevel::Custom(vec![Permission::ManageCrons])));
    assert!(!scope.allowed(&AccessLevel::Custom(vec![Permission::ReadOutput])));
    assert!(!scope.allowed(&AccessLevel::AgentIsolated));
    let rail = PeerScope::new(PeerOperation::Rail, PeerResource::Host);
    assert!(rail.allowed(&AccessLevel::Custom(vec![Permission::ManageCrons])));
}

#[test]
fn workspace_close_preview_matches_workspace_close_authority() {
    for path in [
        "/api/workspaces/ws-1/close-preview",
        "/api/workspaces/ws-1/close-preview?refresh=1",
    ] {
        let scope = request_scope(&Method::GET, path).unwrap();
        assert_eq!(
            scope,
            PeerScope::new(
                PeerOperation::ReadWorkspaceClosePreview,
                PeerResource::Workspace("ws-1"),
            ),
            "{path}"
        );
        assert!(scope.allowed(&AccessLevel::Full), "{path}");
        assert!(
            scope.allowed(&AccessLevel::Custom(vec![Permission::ManageWorkspaces])),
            "{path}"
        );
        assert!(
            scope.allowed(&AccessLevel::Custom(vec![Permission::Admin])),
            "{path}"
        );
        assert!(!scope.allowed(&AccessLevel::ReadOnly), "{path}");
        assert!(!scope.allowed(&AccessLevel::AgentIsolated), "{path}");
        assert!(
            !scope.allowed(&AccessLevel::Custom(vec![Permission::ReadTabs])),
            "{path}"
        );
        assert!(
            !scope.allowed(&AccessLevel::Custom(vec![Permission::ReadOutput])),
            "{path}"
        );
    }
    assert!(request_scope(&Method::GET, "/api/workspaces/ws-1/close-preview/extra").is_none());
    assert!(request_scope(&Method::GET, "/api/workspaces//close-preview").is_none());
    let close_scope = request_scope(&Method::POST, "/api/workspaces/ws-1/close").unwrap();
    assert_eq!(
        close_scope,
        PeerScope::new(PeerOperation::ManageWorkspace, PeerResource::Host)
    );
    assert!(close_scope.allowed(&AccessLevel::Full));
    assert!(close_scope.allowed(&AccessLevel::Custom(vec![Permission::ManageWorkspaces])));
    assert!(!close_scope.allowed(&AccessLevel::ReadOnly));
    assert!(!close_scope.allowed(&AccessLevel::AgentIsolated));
}

#[test]
fn team_close_matches_workspace_close_authority() {
    for path in ["/api/teams/team-1/close", "/api/teams/team-1/close?x=1"] {
        let scope = request_scope(&Method::POST, path).unwrap();
        assert_eq!(
            scope,
            PeerScope::new(PeerOperation::ManageWorkspace, PeerResource::Host),
            "{path}"
        );
        assert!(scope.allowed(&AccessLevel::Full), "{path}");
        assert!(
            scope.allowed(&AccessLevel::Custom(vec![Permission::ManageWorkspaces])),
            "{path}"
        );
        assert!(
            scope.allowed(&AccessLevel::Custom(vec![Permission::Admin])),
            "{path}"
        );
        assert!(!scope.allowed(&AccessLevel::ReadOnly), "{path}");
        assert!(!scope.allowed(&AccessLevel::AgentIsolated), "{path}");
        assert!(
            !scope.allowed(&AccessLevel::Custom(vec![Permission::ReadTabs])),
            "{path}"
        );
    }
    assert!(request_scope(&Method::POST, "/api/teams/team-1/close/extra").is_none());
    assert!(request_scope(&Method::POST, "/api/teams//close").is_none());
}

#[test]
fn assisted_login_and_browser_action_routes_enforce_full_peer_or_local_only_boundary() {
    for (method, path) in [
        (Method::POST, "/api/secure-input/deliver"),
        (
            Method::POST,
            "/api/secure-input/provider-login/browser-action",
        ),
        (
            Method::POST,
            "/api/secure-input/provider-login/notify-changed",
        ),
        (Method::POST, "/api/secure-input/provider-login/start"),
        (Method::POST, "/api/secure-input/provider-login/assist"),
        (Method::GET, "/api/secure-input/provider-login/assist/req-1"),
        (
            Method::POST,
            "/api/secure-input/provider-login/assist/req-1/cancel",
        ),
    ] {
        let scope = request_scope(&method, path)
            .unwrap_or_else(|| panic!("expected scope for {method} {path}"));
        assert_eq!(
            scope,
            PeerScope::new(PeerOperation::FullPeerOnly, PeerResource::Host),
            "{method} {path}"
        );
        assert!(scope.allowed(&AccessLevel::Full), "{method} {path}");
        assert!(!scope.allowed(&AccessLevel::ReadOnly), "{method} {path}");
        assert!(
            !scope.allowed(&AccessLevel::AgentIsolated),
            "{method} {path}"
        );
        assert!(
            !scope.allowed(&AccessLevel::Custom(vec![Permission::Admin])),
            "{method} {path}"
        );
    }

    assert!(check_access(
        &AccessLevel::Custom(vec![Permission::Admin]),
        &Method::PATCH,
        "/api/config",
    ));

    for local_only in [
        "/api/secure-input/requests",
        "/api/secure-input/requests/req-1",
        "/api/secure-input/requests/req-1/submit",
        "/api/secure-input/requests/req-1/provider-login/start",
        "/api/secure-input/provider-login/assist/initiate",
        "/api/secure-input/provider-login/assist/status/peer-a/req-1",
        "/api/secure-input/provider-login/assist/cancel/peer-a/req-1",
    ] {
        assert!(is_local_only_path(local_only), "{local_only}");
        assert!(
            request_scope(&Method::POST, local_only).is_none(),
            "{local_only}"
        );
        assert!(
            request_scope(&Method::GET, local_only).is_none(),
            "{local_only}"
        );
    }
}

#[test]
fn usage_analytics_and_ledger_routes_are_local_only() {
    for (method, path) in [
        (Method::POST, "/api/usage/quality/record"),
        (Method::POST, "/api/usage/overview"),
        (Method::POST, "/api/usage/compare"),
        (Method::GET, "/api/usage/audit"),
        (Method::POST, "/api/usage/ledger/clean-history"),
        (Method::POST, "/api/usage/unit/new"),
    ] {
        let with_query = format!("{path}?extra=1");
        for candidate in [path, with_query.as_str()] {
            assert!(is_local_only_path(candidate), "{candidate}");
            assert!(request_scope(&method, candidate).is_none(), "{candidate}");
            assert!(
                !peer_access_allowed(&AccessLevel::Full, "peer-a", &method, candidate, |_| None),
                "{method} {candidate}"
            );
            assert!(
                !peer_access_allowed(&AccessLevel::ReadOnly, "peer-a", &method, candidate, |_| {
                    None
                }),
                "{method} {candidate}"
            );
            assert!(
                !peer_access_allowed(
                    &AccessLevel::AgentIsolated,
                    "peer-a",
                    &method,
                    candidate,
                    |_| None
                ),
                "{method} {candidate}"
            );
        }
    }
}
