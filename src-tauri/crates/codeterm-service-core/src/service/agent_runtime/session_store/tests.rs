use super::*;
use codeterm_plugin::agent_runtime::{
    AgentRuntimeCapability, AgentRuntimeCommand, AgentRuntimeProtocol,
    RuntimeStoreEnvironmentEntry, RuntimeStorePathKind,
};
use parking_lot::Mutex;

struct FakeEnv {
    vars: Mutex<BTreeMap<String, String>>,
    home: PathBuf,
}

impl FakeEnv {
    fn new(home: PathBuf, vars: BTreeMap<String, String>) -> Self {
        Self {
            vars: Mutex::new(vars),
            home,
        }
    }

    fn set(&self, key: &str, value: Option<&str>) {
        let mut vars = self.vars.lock();
        match value {
            Some(v) => {
                vars.insert(key.into(), v.into());
            }
            None => {
                vars.remove(key);
            }
        }
    }
}

impl StoreEnvPort for FakeEnv {
    fn env_var(&self, name: &str) -> Option<String> {
        self.vars.lock().get(name).cloned()
    }

    fn home_dir(&self) -> Option<PathBuf> {
        Some(self.home.clone())
    }
}

fn opencode_like_entries() -> Vec<RuntimeStoreEnvironmentEntry> {
    vec![
        RuntimeStoreEnvironmentEntry {
            variable: "OPENCODE_DB".into(),
            default_path: None,
            subdir: None,
            kind: Some(RuntimeStorePathKind::File),
            required: false,
        },
        RuntimeStoreEnvironmentEntry {
            variable: "XDG_DATA_HOME".into(),
            default_path: Some("~/.local/share".into()),
            subdir: Some("opencode".into()),
            kind: Some(RuntimeStorePathKind::Directory),
            required: true,
        },
        RuntimeStoreEnvironmentEntry {
            variable: "XDG_CONFIG_HOME".into(),
            default_path: Some("~/.config".into()),
            subdir: Some("opencode".into()),
            kind: Some(RuntimeStorePathKind::Directory),
            required: false,
        },
    ]
}

fn acp_like_entries() -> Vec<RuntimeStoreEnvironmentEntry> {
    vec![
        RuntimeStoreEnvironmentEntry {
            variable: "XDG_DATA_HOME".into(),
            default_path: None,
            subdir: None,
            kind: Some(RuntimeStorePathKind::Directory),
            required: false,
        },
        RuntimeStoreEnvironmentEntry {
            variable: "CLAUDE_CONFIG_DIR".into(),
            default_path: None,
            subdir: None,
            kind: Some(RuntimeStorePathKind::Directory),
            required: false,
        },
    ]
}

fn capability_with(entries: Vec<RuntimeStoreEnvironmentEntry>) -> AgentRuntimeCapability {
    AgentRuntimeCapability {
        http_sse: None,
        local_image_paths: false,
        host_mcp: None,
        envelope: None,
        interrupt: None,
        client_bridges: None,
        launch_profiles: None,
        registry_defaults: Default::default(),
        restricted_cli: None,
        runtime_modes: Vec::new(),
        host_approvals: false,
        service_tiers: Vec::new(),
        background_processes: false,
        goals: None,
        thread_history: None,
        stored_history: false,
        usage: false,
        reset_credits_min_version: None,
        runtime: AgentRuntimeProtocol::StdioJsonrpc,
        command: AgentRuntimeCommand {
            binary: "fixture-runtime".into(),
            args: Vec::new(),
        },
        inherited_environment_exclusions: Vec::new(),
        store_environment: entries,
        login: None,
        turn_scoped_requests: Vec::new(),
        request_methods: BTreeMap::from([("initialize".into(), vec!["init".into()])]),
        notification_methods: Vec::new(),
    }
}

#[test]
fn launch_in_env_a_restores_against_store_a_when_daemon_moves_to_env_b() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    let store_a = temp.path().join("store-a");
    let store_b = temp.path().join("store-b");
    std::fs::create_dir_all(store_a.join("opencode")).unwrap();
    std::fs::create_dir_all(store_b.join("opencode")).unwrap();

    let fake_env = Arc::new(FakeEnv::new(
        home.clone(),
        BTreeMap::from([(
            "XDG_DATA_HOME".into(),
            store_a.to_string_lossy().into_owned(),
        )]),
    ));
    let (mut mux, root_tab) = crate::multiplexer::state::MultiplexerState::new();
    let ws = mux.find_workspace_for_tab(&root_tab).unwrap();
    let tab_id = mux.create_tab(&ws).unwrap();
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_type = Some("fixture-runtime".into());
        tab.session_binding_nonce = Some("nonce-1".into());
    }
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let svc = &fixture.service;
    let _ = svc.set_ext(TestStoreEnv(fake_env.clone()));
    let launch = ResolvedLaunch::unprofiled("fixture-runtime", capability_with(opencode_like_entries()));

    // Step 1: Launch in env A -> records store A.
    let prepared_a = prepare_launch(svc, &tab_id, "fixture-runtime", "nonce-1", &launch, None).unwrap();
    let mut env_a = HashMap::new();
    prepared_a.apply_to_env(&mut env_a);
    assert_eq!(
        env_a.get("XDG_DATA_HOME").map(String::as_str),
        Some(store_a.to_string_lossy().as_ref())
    );
    assert!(prepared_a.removals().contains(&"OPENCODE_DB".to_string()));

    // Bind session, serialize through a real session snapshot, and restore under env B.
    let snapshot = {
        let mut mux = svc.mux.write();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_session_id = Some("ses_fixture_1".into());
        refresh_bound_tab(tab);
        mux.to_session_snapshot()
    };
    let mut restored_mux = crate::multiplexer::state::MultiplexerState::from_session_snapshot(&snapshot);
    restored_mux.get_tab_mut(&tab_id).unwrap().session_binding_nonce = Some("nonce-2".into());
    let restored_fixture = crate::service::test_fixture::ServiceFixture::new(restored_mux);
    let restored_svc = &restored_fixture.service;
    fake_env.set("XDG_DATA_HOME", Some(&store_b.to_string_lossy()));
    fake_env.set("OPENCODE_DB", Some("/foreign/ambient.db"));
    let _ = restored_svc.set_ext(TestStoreEnv(fake_env.clone()));

    // Step 2: Restore under env B -> still injects store A and strips ambient OPENCODE_DB!
    let prepared_restore =
        prepare_launch(restored_svc, &tab_id, "fixture-runtime", "nonce-2", &launch, None).unwrap();
    let mut env_restore = HashMap::from([
        ("XDG_DATA_HOME".into(), store_b.to_string_lossy().into_owned()),
        ("OPENCODE_DB".into(), "/foreign/ambient.db".into()),
    ]);
    prepared_restore.apply_to_env(&mut env_restore);
    assert_eq!(
        env_restore.get("XDG_DATA_HOME").map(String::as_str),
        Some(store_a.to_string_lossy().as_ref())
    );
    assert!(!env_restore.contains_key("OPENCODE_DB"));
    assert!(prepared_restore.removals().contains(&"OPENCODE_DB".to_string()));

    // Step 3: Remove store A -> restore fails closed with typed SessionStoreUnavailable naming expected vs actual.
    std::fs::remove_dir_all(&store_a).unwrap();
    let err = prepare_launch(restored_svc, &tab_id, "fixture-runtime", "nonce-2", &launch, None)
        .expect_err("missing recorded store must refuse launch");
    match err {
        RuntimeFailure::SessionStoreUnavailable {
            variable,
            expected,
            actual,
            reason,
        } => {
            assert_eq!(variable, "XDG_DATA_HOME");
            assert!(expected.contains("store-a"), "expected={expected}");
            assert!(actual.contains("store-b"), "actual={actual}");
            assert!(!reason.is_empty());
        }
        other => panic!("expected SessionStoreUnavailable, got {other:?}"),
    }
}

#[test]
fn launch_with_default_store_strips_new_ambient_override_on_restore() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    let default_store = home.join(".local").join("share").join("opencode");
    let foreign_store = temp.path().join("foreign-xdg");
    std::fs::create_dir_all(&default_store).unwrap();
    std::fs::create_dir_all(foreign_store.join("opencode")).unwrap();

    let fake_env = Arc::new(FakeEnv::new(home.clone(), BTreeMap::new()));
    let (mut mux, root_tab) = crate::multiplexer::state::MultiplexerState::new();
    let ws = mux.find_workspace_for_tab(&root_tab).unwrap();
    let tab_id = mux.create_tab(&ws).unwrap();
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_type = Some("fixture-runtime".into());
        tab.session_binding_nonce = Some("nonce-default".into());
    }
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let svc = &fixture.service;
    let _ = svc.set_ext(TestStoreEnv(fake_env.clone()));
    let launch = ResolvedLaunch::unprofiled("fixture-runtime", capability_with(opencode_like_entries()));
    let _ = prepare_launch(svc, &tab_id, "fixture-runtime", "nonce-default", &launch, None).unwrap();
    {
        let mut mux = svc.mux.write();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_session_id = Some("ses_default_1".into());
        tab.restored_from_snapshot = true;
        refresh_bound_tab(tab);
    }

    // Daemon restarts with ambient XDG_DATA_HOME pointing elsewhere.
    fake_env.set("XDG_DATA_HOME", Some(&foreign_store.to_string_lossy()));
    let prepared =
        prepare_launch(svc, &tab_id, "fixture-runtime", "nonce-default", &launch, None).unwrap();
    assert!(prepared.removals().contains(&"XDG_DATA_HOME".to_string()));
    let mut env = HashMap::from([(
        "XDG_DATA_HOME".into(),
        foreign_store.to_string_lossy().into_owned(),
    )]);
    prepared.apply_to_env(&mut env);
    assert!(!env.contains_key("XDG_DATA_HOME"));
}

#[test]
fn shared_mechanism_covers_acp_optional_store_vars_without_false_failures() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    let claude_a = temp.path().join("claude-a");
    let claude_b = temp.path().join("claude-b");
    std::fs::create_dir_all(&claude_a).unwrap();
    std::fs::create_dir_all(&claude_b).unwrap();

    let fake_env = Arc::new(FakeEnv::new(
        home,
        BTreeMap::from([(
            "CLAUDE_CONFIG_DIR".into(),
            claude_a.to_string_lossy().into_owned(),
        )]),
    ));
    let declared = acp_like_entries();
    let binding = capture_binding("acp", Some("claude-acp"), &declared, fake_env.as_ref(), None)
        .expect("binding captured");

    // Moving ambient CLAUDE_CONFIG_DIR to claude_b still validates and restores claude_a,
    // while unset XDG_DATA_HOME does not cause a false failure.
    fake_env.set("CLAUDE_CONFIG_DIR", Some(&claude_b.to_string_lossy()));
    validate_recorded_binding(&binding, &declared, fake_env.as_ref(), None).unwrap();
    let prepared = build_prepared(&binding, None);
    let mut env = HashMap::new();
    prepared.apply_to_env(&mut env);
    assert_eq!(
        env.get("CLAUDE_CONFIG_DIR").map(String::as_str),
        Some(claude_a.to_string_lossy().as_ref())
    );
    assert!(prepared.removals().contains(&"XDG_DATA_HOME".to_string()));

    // Removing claude_a fails closed with expected vs actual.
    std::fs::remove_dir_all(&claude_a).unwrap();
    let err = validate_recorded_binding(&binding, &declared, fake_env.as_ref(), None).unwrap_err();
    assert!(matches!(
        err,
        RuntimeFailure::SessionStoreUnavailable { ref variable, .. } if variable == "CLAUDE_CONFIG_DIR"
    ));
}

#[test]
fn invocation_context_takes_precedence_over_store_binding() {
    let temp = tempfile::tempdir().unwrap();
    let acct_home = temp.path().join("acct-codex");
    std::fs::create_dir_all(&acct_home).unwrap();
    let invocation = InvocationContext::new(
        "codex".into(),
        "work".into(),
        BTreeMap::from([(
            "CODEX_HOME".into(),
            Some(acct_home.to_string_lossy().into_owned()),
        )]),
        vec![acct_home.clone()],
        vec![],
    )
    .unwrap();
    let declared = vec![
        RuntimeStoreEnvironmentEntry {
            variable: "CODEX_HOME".into(),
            default_path: Some("~/.codex".into()),
            subdir: None,
            kind: Some(RuntimeStorePathKind::Directory),
            required: true,
        },
        RuntimeStoreEnvironmentEntry {
            variable: "CODEX_SQLITE_HOME".into(),
            default_path: None,
            subdir: None,
            kind: Some(RuntimeStorePathKind::Directory),
            required: false,
        },
    ];
    let fake_env = FakeEnv::new(temp.path().to_path_buf(), BTreeMap::new());
    let binding = capture_binding("codex", None, &declared, &fake_env, Some(&invocation))
        .expect("non-account store var still recorded");
    assert!(!binding.entries.iter().any(|e| e.variable == "CODEX_HOME"));
    assert!(binding
        .entries
        .iter()
        .any(|e| e.variable == "CODEX_SQLITE_HOME"));
}
