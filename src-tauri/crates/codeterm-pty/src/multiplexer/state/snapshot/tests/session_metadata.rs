use super::*;

#[test]
fn tab_description_round_trips_through_snapshot() {
    let leaf = SplitNodeSnapshot::Leaf {
        created_at_ms: 0,
        purpose: Default::default(),
        icon: None,
        shell_profile: None,
        utility_created_at: 0,
        close_restore: None,
        tab_id: "p-desc".into(),
        cwd: None,
        title: Some("Worker".into()),
        description: Some("running focused tests".into()),
        title_level: Some("User".into()),
        agent_type: Some("claude".into()),
        agent_type_locked: true,
        agent_session_id: None,
        agent_identity: None,
        role: Some("Worker".into()),
        role_profile: Some("planner".into()),
        team_id: None,
        parent_tab_id: None,
        spawned_by_tab_id: None,
        neighbor_authority: None,
        report_target_tab_id: None,
        report_target_mesh_peer: None,
        ownership: None,
        remote_origin_peer_id: None,
        can_spawn: false,
        depth: 2,
        chat_view: Some(false),
        auto_approve: false,
        permission_auto_confirm: false,
        audience: TabAudience::User,
        agent_session_model: None,
        agent_planned_model: None,
        agent_requested_model: None,
        agent_provider_resolved_model: None,
        model_fallback: None,
        model_identity_mismatch: None,
        chatbackend_plugin_id: None,
        chatbackend_session_id: None,
        surface: None,
        watcher: None,
        pending_delivery: None,
    };
    let mut state = MultiplexerState::from_session_snapshot(&snapshot_with(leaf));
    state.tabs.get_mut("p-desc").unwrap().description_origin =
        crate::multiplexer::types::TabDescriptionOrigin::Task;
    let tab = state.tabs.get("p-desc").expect("Tab restored");
    assert_eq!(tab.description.as_deref(), Some("running focused tests"));
    assert_eq!(
        tab.description_origin,
        crate::multiplexer::types::TabDescriptionOrigin::Task
    );
    assert_eq!(tab.role_profile.as_deref(), Some("planner"));
    assert_eq!(
        state
            .get_tab(&state.workspaces[0].tabs[0])
            .unwrap()
            .description
            .as_deref(),
        Some("running focused tests")
    );

    let round = state.to_session_snapshot();
    let restored = MultiplexerState::from_session_snapshot(&round);
    assert_eq!(
        restored.tabs.get("p-desc").unwrap().description_origin,
        crate::multiplexer::types::TabDescriptionOrigin::Task
    );
    assert_eq!(
        round.workspaces[0].tabs[0].description.as_deref(),
        Some("running focused tests")
    );
    match &round.workspaces[0].tabs[0].split_tree {
        SplitNodeSnapshot::Leaf { description, .. } => {
            assert_eq!(description.as_deref(), Some("running focused tests"));
        }
        _ => panic!("expected a leaf"),
    }
}

#[test]
fn spawned_by_and_report_target_restore_intact_not_none() {
    let leaf = SplitNodeSnapshot::Leaf {
        created_at_ms: 0,
        purpose: Default::default(),
        icon: None,
        shell_profile: None,
        utility_created_at: 0,
        close_restore: None,
        tab_id: "worker-1".into(),
        cwd: None,
        title: Some("Worker".into()),
        description: None,
        title_level: Some("User".into()),
        agent_type: Some("claude".into()),
        agent_type_locked: true,
        agent_session_id: None,
        agent_identity: None,
        role: Some("Worker".into()),
        role_profile: None,
        team_id: None,
        parent_tab_id: Some("orch-1".into()),
        spawned_by_tab_id: Some("spawner-1".into()),
        neighbor_authority: None,
        report_target_tab_id: Some("target-1".into()),
        report_target_mesh_peer: None,
        ownership: None,
        remote_origin_peer_id: None,
        can_spawn: false,
        depth: 2,
        chat_view: Some(false),
        auto_approve: false,
        permission_auto_confirm: false,
        audience: TabAudience::User,
        agent_session_model: None,
        agent_planned_model: None,
        agent_requested_model: None,
        agent_provider_resolved_model: None,
        model_fallback: None,
        model_identity_mismatch: None,
        chatbackend_plugin_id: None,
        chatbackend_session_id: None,
        surface: None,
        watcher: None,
        pending_delivery: None,
    };
    let state = MultiplexerState::from_session_snapshot(&snapshot_with(leaf));
    let tab = state.tabs.get("worker-1").expect("Tab restored");
    assert_eq!(
        tab.spawned_by_tab_id.as_deref(),
        Some("spawner-1"),
        "spawned_by must survive restore, not reset to None"
    );
    assert_eq!(
        tab.report_target_tab_id.as_deref(),
        Some("target-1"),
        "report_target must survive restore, not reset to None"
    );
    assert_eq!(tab.parent_tab_id.as_deref(), Some("orch-1"));
}

#[test]
fn legacy_tab_title_seeds_default_provider_tab_title() {
    let leaf = SplitNodeSnapshot::Leaf {
        created_at_ms: 0,
        purpose: Default::default(),
        icon: None,
        shell_profile: None,
        utility_created_at: 0,
        close_restore: None,
        tab_id: "legacy-worker".into(),
        cwd: None,
        title: Some("claude".into()),
        description: None,
        title_level: Some("Default".into()),
        agent_type: Some("claude".into()),
        agent_type_locked: true,
        agent_session_id: None,
        agent_identity: None,
        role: Some("Worker".into()),
        role_profile: None,
        team_id: None,
        parent_tab_id: None,
        spawned_by_tab_id: None,
        neighbor_authority: None,
        report_target_tab_id: None,
        report_target_mesh_peer: None,
        ownership: None,
        remote_origin_peer_id: None,
        can_spawn: false,
        depth: 2,
        chat_view: Some(false),
        auto_approve: false,
        permission_auto_confirm: false,
        audience: TabAudience::User,
        agent_session_model: None,
        agent_planned_model: None,
        agent_requested_model: None,
        agent_provider_resolved_model: None,
        model_fallback: None,
        model_identity_mismatch: None,
        chatbackend_plugin_id: None,
        chatbackend_session_id: None,
        surface: None,
        watcher: None,
        pending_delivery: None,
    };
    let mut snap = snapshot_with(leaf);
    snap.workspaces[0].tabs[0].title = "Euler".into();

    let state = MultiplexerState::from_session_snapshot(&snap);
    let tab = state.tabs.get("legacy-worker").expect("Tab restored");
    assert_eq!(tab.title, "Euler");
    assert_eq!(tab.title_level, TitleLevel::Default);
}

#[test]
fn remote_report_target_round_trips_through_snapshot() {
    // restarted worker still relays its reports back across the mesh.
    let (mut state, _root) = MultiplexerState::new();
    let wsid = state.list_workspaces()[0].id.clone();
    let tab_id = state.create_tab(&wsid).unwrap();
    if let Some(p) = state.get_tab_mut(&tab_id) {
        p.report_target_tab_id = Some("main".into());
        p.report_target_mesh_peer = Some("Mac-Air".into());
    }
    let snap = state.to_session_snapshot();
    let restored = MultiplexerState::from_session_snapshot(&snap);
    let tab = restored.tabs.get(&tab_id).expect("Tab restored");
    assert_eq!(tab.report_target_tab_id.as_deref(), Some("main"));
    assert_eq!(
        tab.report_target_mesh_peer.as_deref(),
        Some("Mac-Air"),
        "remote report peer must survive restore"
    );
}

#[test]
fn remote_ownership_round_trips_through_snapshot() {
    let (mut state, _root) = MultiplexerState::new();
    let wsid = state.list_workspaces()[0].id.clone();
    let tab_id = state.create_tab(&wsid).unwrap();
    let ownership = codeterm_types::pty::RemoteOwnership {
        controller_title: "Puccini".into(),
        controller_tab_id: Some("af5919cb".into()),
        peer_id: "peer-mac".into(),
        peer_name: "Mac-Air".into(),
        team: Some(codeterm_types::pty::RemoteOwnershipTeam {
            id: "team-remote".into(),
            title: Some("Remote Tab Portal".into()),
        }),
    };
    state.get_tab_mut(&tab_id).unwrap().ownership = Some(ownership.clone());

    let restored = MultiplexerState::from_session_snapshot(&state.to_session_snapshot());
    assert_eq!(
        restored.get_tab(&tab_id).unwrap().ownership,
        Some(ownership)
    );
}

#[test]
fn session_snapshot_no_longer_carries_closed_history() {
    // session snapshot must stay lean and not round-trip it.
    let (mut state, _root) = MultiplexerState::new();
    let wsid = state.list_workspaces()[0].id.clone();
    let tab_a = state.create_tab(&wsid).unwrap();
    state.close_tab(&tab_a).unwrap();
    assert_eq!(
        state.list_recently_closed(&wsid).len(),
        1,
        "recorded in sqlite"
    );

    let snap = state.to_session_snapshot();
    let json = serde_json::to_value(&snap).unwrap();
    assert!(
        json["workspaces"][0].get("recently_closed").is_none(),
        "session snapshot must not carry the closed-history ring"
    );
}

/// A chatBackend tab stays chatBackend after a save + restore cycle.
/// `tab_chat_backing` returning `Some` is what gates the send path into the
/// plugin route instead of the PTY route — this invariant must hold after
/// /new triggers a snapshot re-save (simulated as a full round-trip here).
#[test]
fn spawned_by_round_trips_through_snapshot() {
    // state → snapshot → state preserves the hierarchy linkage fields.
    let leaf = SplitNodeSnapshot::Leaf {
        created_at_ms: 0,
        purpose: Default::default(),
        icon: None,
        shell_profile: None,
        utility_created_at: 0,
        close_restore: None,
        tab_id: "w".into(),
        cwd: None,
        title: Some("Worker".into()),
        description: None,
        title_level: Some("User".into()),
        agent_type: Some("claude".into()),
        agent_type_locked: true,
        agent_session_id: None,
        agent_identity: None,
        role: Some("Worker".into()),
        role_profile: None,
        team_id: None,
        parent_tab_id: Some("orch".into()),
        spawned_by_tab_id: Some("spawner".into()),
        neighbor_authority: None,
        report_target_tab_id: None,
        report_target_mesh_peer: None,
        ownership: None,
        remote_origin_peer_id: None,
        can_spawn: false,
        depth: 2,
        chat_view: Some(false),
        auto_approve: false,
        permission_auto_confirm: false,
        audience: TabAudience::User,
        agent_session_model: None,
        agent_planned_model: None,
        agent_requested_model: None,
        agent_provider_resolved_model: None,
        model_fallback: None,
        model_identity_mismatch: None,
        chatbackend_plugin_id: None,
        chatbackend_session_id: None,
        surface: None,
        watcher: None,
        pending_delivery: None,
    };
    let state = MultiplexerState::from_session_snapshot(&snapshot_with(leaf));
    let round = state.to_session_snapshot();
    match &round.workspaces[0].tabs[0].split_tree {
        SplitNodeSnapshot::Leaf {
            spawned_by_tab_id,
            report_target_tab_id,
            ..
        } => {
            assert_eq!(spawned_by_tab_id.as_deref(), Some("spawner"));
            assert_eq!(report_target_tab_id.as_deref(), None);
        }
        _ => panic!("expected a leaf"),
    }
}

#[test]
fn requested_and_actual_model_identity_round_trips_through_snapshot() {
    let (mut state, _root) = MultiplexerState::new();
    let wsid = state.list_workspaces()[0].id.clone();
    let tab_id = state.create_tab(&wsid).unwrap();
    let mismatch = crate::multiplexer::types::ModelIdentityMismatch {
        planned_model: Some("codex/gpt-5.6-luna".into()),
        requested_model: "gpt-5.6-luna".into(),
        provider_resolved_model: Some("gpt-5.6-luna".into()),
        actual_model: "gpt-5.6-terra".into(),
        reason: "runtime_session_model_mismatch".into(),
    };
    let fallback = crate::multiplexer::types::ModelFallbackNotice {
        planned_model: Some("codex/gpt-5.6-luna".into()),
        requested_model: "gpt-5.6-luna".into(),
        provider_resolved_model: "gpt-5.6-luna".into(),
        actual_model: Some("gpt-5.6-terra".into()),
        reason: "runtime_session_model_mismatch".into(),
    };
    {
        let tab = state.get_tab_mut(&tab_id).unwrap();
        tab.agent_type = Some("codex".into());
        tab.agent_session_model = Some("gpt-5.6-terra".into());
        tab.agent_planned_model = Some("codex/gpt-5.6-luna".into());
        tab.agent_requested_model = Some("gpt-5.6-luna".into());
        tab.agent_provider_resolved_model = Some("gpt-5.6-luna".into());
        tab.model_fallback = Some(fallback.clone());
        tab.model_identity_mismatch = Some(mismatch.clone());
    }

    let snap = state.to_session_snapshot();
    let restored = MultiplexerState::from_session_snapshot(&snap);
    let tab = restored.tabs.get(&tab_id).expect("Tab restored");

    assert_eq!(tab.agent_session_model.as_deref(), Some("gpt-5.6-terra"));
    assert_eq!(
        tab.agent_planned_model.as_deref(),
        Some("codex/gpt-5.6-luna")
    );
    assert_eq!(tab.agent_requested_model.as_deref(), Some("gpt-5.6-luna"));
    assert_eq!(
        tab.agent_provider_resolved_model.as_deref(),
        Some("gpt-5.6-luna")
    );
    assert_eq!(tab.model_fallback, Some(fallback));
    assert_eq!(tab.model_identity_mismatch, Some(mismatch));
}

#[test]
fn restorable_launch_parameters_round_trip_in_snapshot() {
    let (mut state, tab_id) = MultiplexerState::new();
    let launch = crate::multiplexer::types::RestorableLaunchParameters {
        explicit_report_target: Some("explicit-recipient".into()),
        account_id: Some("account-snapshot".into()),
        execution_mode: Some("fixture-cloud".into()),
        execution_sandbox: Some(codeterm_types::plan::ExecutionSandboxPolicy {
            intent: codeterm_types::plan::ExecutionIntent::ReadOnly,
            cwd: "/opaque-lane".into(),
            launch_args: vec!["opaque-read".into()],
            runtime_mode: Some("opaque-read-mode".into()),
            writable_roots: Vec::new(),
            environment: Default::default(),
        }),
        failed_provider: Some("failed-provider-fixture".into()),
        captured: true,
        requested_model: Some("gpt-6-luna".into()),
        model: Some("gpt-6-luna".into()),
        requested_reasoning_effort: Some("xhigh".into()),
        resolved_reasoning_effort: Some("xhigh".into()),
        args: Some(vec!["--opaque-option".into(), "opaque-value".into()]),
        agent_name: Some("agent-label".into()),
        identity_instructions: Some("opaque-instruction-fragment".into()),
        permission_bypass_requested: true,
        host_approval_choice: Some(crate::multiplexer::types::HostApprovalChoice::Ask),
        selected_session_mode: Some("opaque-session-mode".into()),
        structured_runtime_mode: Some("auto".into()),
        session_store: Some(crate::multiplexer::types::SessionStoreBinding {
            provider: "fixture".into(),
            profile: None,
            entries: vec![
                crate::multiplexer::types::SessionStoreEntry {
                    variable: "XDG_DATA_HOME".into(),
                    role: crate::multiplexer::types::SessionStoreRootRole::Data,
                    value: Some("/tmp/store-a".into()),
                    resolved_path: Some("/tmp/store-a/fixture".into()),
                    existed_at_bind: true,
                    required: true,
                    is_file: false,
                },
                crate::multiplexer::types::SessionStoreEntry {
                    variable: "XDG_CONFIG_HOME".into(),
                    role: crate::multiplexer::types::SessionStoreRootRole::Config,
                    value: Some("/tmp/store-a-cfg".into()),
                    resolved_path: Some("/tmp/store-a-cfg/fixture".into()),
                    existed_at_bind: true,
                    required: true,
                    is_file: false,
                },
            ],
        }),
        ..Default::default()
    };
    state.get_tab_mut(&tab_id).unwrap().restorable_launch = launch.clone();

    let encoded = serde_json::to_string(&state.to_session_snapshot()).unwrap();
    let snapshot: SessionSnapshot = serde_json::from_str(&encoded).unwrap();
    let restored = MultiplexerState::from_session_snapshot(&snapshot);
    let tab = restored.tabs.get(&tab_id).expect("Tab restored");

    assert_eq!(tab.restorable_launch, launch);
    assert_eq!(
        tab.reasoning_effort_identity.requested.as_deref(),
        Some("xhigh")
    );
    assert_eq!(
        tab.reasoning_effort_identity.resolved.as_deref(),
        Some("xhigh")
    );
    assert_eq!(tab.reasoning_effort_identity.actual, None);
}

#[test]
fn provisioned_cwd_round_trips_through_snapshot() {
    let (mut state, _root) = MultiplexerState::new();
    let wsid = state.list_workspaces()[0].id.clone();
    let tab_id = state.create_tab(&wsid).unwrap();
    // `create_tab` mints a cwd-less record; the provisioning step is what
    // assigns one, so the fixture has to perform it before asserting.
    let cwd = "/srv/provisioned".to_string();
    {
        let tab = state.get_tab_mut(&tab_id).unwrap();
        tab.cwd = Some(cwd.clone());
        tab.provisioned_cwd = Some(cwd.clone());
    }

    let restored = MultiplexerState::from_session_snapshot(&state.to_session_snapshot());
    let tab = restored.get_tab(&tab_id).expect("Tab restored");

    assert_eq!(tab.cwd.as_deref(), Some(cwd.as_str()));
    assert_eq!(tab.provisioned_cwd.as_deref(), Some(cwd.as_str()));
}

#[test]
fn workspace_provisioned_cwd_round_trips_through_snapshot() {
    let (mut state, _root) = MultiplexerState::new();
    let dir = "/srv/provisioned-workspaces/bench-1".to_string();
    let provisioned = state.create_provisioned_workspace("bench".into(), dir.clone());
    let plain = state.create_workspace("plain".into(), Some("/home/user/project".into()));

    let restored = MultiplexerState::from_session_snapshot(&state.to_session_snapshot());

    let ws = restored
        .get_workspace(&provisioned.id)
        .expect("provisioned workspace");
    assert_eq!(ws.provisioned_cwd.as_deref(), Some(dir.as_str()));
    let listed = restored
        .list_workspaces()
        .into_iter()
        .find(|info| info.id == provisioned.id)
        .expect("listed");
    assert!(listed.provisioned);
    let plain_ws = restored.get_workspace(&plain.id).expect("plain workspace");
    assert!(plain_ws.provisioned_cwd.is_none());
}

// ── Ghost-tab repro harness ───────────────────────────────────────────────

#[test]
fn activity_timestamp_survives_snapshot_restore() {
    let (mut mux, tab_id) = MultiplexerState::new();
    mux.get_tab_mut(&tab_id).unwrap().last_active_at_ms = Some(12345);
    let snapshot = mux.to_session_snapshot();
    let serialized = serde_json::to_string(&snapshot).unwrap();
    let decoded = serde_json::from_str(&serialized).unwrap();
    let restored = MultiplexerState::from_session_snapshot(&decoded);
    assert_eq!(
        restored.get_tab(&tab_id).unwrap().last_active_at_ms,
        Some(12345)
    );
}
