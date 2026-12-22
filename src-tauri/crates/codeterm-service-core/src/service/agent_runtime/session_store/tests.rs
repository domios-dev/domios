use super::*;
use crate::service::agent_runtime::model::{RuntimeRestoreState, RuntimeState};
use codeterm_plugin::agent_runtime::{
    AgentRuntimeCapability, AgentRuntimeCommand, AgentRuntimeProtocol,
    RuntimeStoreEnvironmentEntry, RuntimeStorePathKind,
    RuntimeStoreRootRole as PluginStoreRootRole,
};
use parking_lot::Mutex;

struct FakeEnv {
    vars: Mutex<BTreeMap<String, String>>,
    home: PathBuf,
    is_dev: bool,
    instance_data: PathBuf,
}

impl FakeEnv {
    fn new(home: PathBuf, vars: BTreeMap<String, String>) -> Self {
        let instance_data = home.join(".domios");
        Self {
            vars: Mutex::new(vars),
            home,
            is_dev: false,
            instance_data,
        }
    }

    fn with_instance(
        home: PathBuf,
        is_dev: bool,
        instance_data: PathBuf,
        vars: BTreeMap<String, String>,
    ) -> Self {
        Self {
            vars: Mutex::new(vars),
            home,
            is_dev,
            instance_data,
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

    fn is_dev_instance(&self) -> bool {
        self.is_dev
    }

    fn instance_data_dir(&self) -> PathBuf {
        self.instance_data.clone()
    }
}

fn opencode_like_entries() -> Vec<RuntimeStoreEnvironmentEntry> {
    vec![
        RuntimeStoreEnvironmentEntry {
            variable: "OPENCODE_DB".into(),
            role: Some(PluginStoreRootRole::Data),
            default_path: None,
            instance_subdir: None,
            subdir: None,
            kind: Some(RuntimeStorePathKind::File),
            required: false,
        },
        RuntimeStoreEnvironmentEntry {
            variable: "XDG_DATA_HOME".into(),
            role: Some(PluginStoreRootRole::Data),
            default_path: Some("~/.local/share".into()),
            instance_subdir: None,
            subdir: Some("opencode".into()),
            kind: Some(RuntimeStorePathKind::Directory),
            required: true,
        },
        RuntimeStoreEnvironmentEntry {
            variable: "XDG_CONFIG_HOME".into(),
            role: Some(PluginStoreRootRole::Config),
            default_path: Some("~/.config".into()),
            instance_subdir: None,
            subdir: Some("opencode".into()),
            kind: Some(RuntimeStorePathKind::Directory),
            required: true,
        },
    ]
}

fn instance_managed_entries() -> Vec<RuntimeStoreEnvironmentEntry> {
    vec![
        RuntimeStoreEnvironmentEntry {
            variable: "OPENCODE_DB".into(),
            role: Some(PluginStoreRootRole::Data),
            default_path: None,
            instance_subdir: None,
            subdir: None,
            kind: Some(RuntimeStorePathKind::File),
            required: false,
        },
        RuntimeStoreEnvironmentEntry {
            variable: "XDG_DATA_HOME".into(),
            role: Some(PluginStoreRootRole::Data),
            default_path: Some("~/.local/share".into()),
            instance_subdir: Some("data".into()),
            subdir: Some("opencode".into()),
            kind: Some(RuntimeStorePathKind::Directory),
            required: true,
        },
        RuntimeStoreEnvironmentEntry {
            variable: "XDG_CONFIG_HOME".into(),
            role: Some(PluginStoreRootRole::Config),
            default_path: Some("~/.config".into()),
            instance_subdir: Some("config".into()),
            subdir: Some("opencode".into()),
            kind: Some(RuntimeStorePathKind::Directory),
            required: true,
        },
        RuntimeStoreEnvironmentEntry {
            variable: "OPENCODE_CONFIG_DIR".into(),
            role: Some(PluginStoreRootRole::Config),
            default_path: None,
            instance_subdir: None,
            subdir: None,
            kind: Some(RuntimeStorePathKind::Directory),
            required: false,
        },
    ]
}

fn acp_like_entries() -> Vec<RuntimeStoreEnvironmentEntry> {
    vec![
        RuntimeStoreEnvironmentEntry {
            variable: "XDG_DATA_HOME".into(),
            role: Some(PluginStoreRootRole::Data),
            default_path: None,
            instance_subdir: None,
            subdir: None,
            kind: Some(RuntimeStorePathKind::Directory),
            required: false,
        },
        RuntimeStoreEnvironmentEntry {
            variable: "CLAUDE_CONFIG_DIR".into(),
            role: Some(PluginStoreRootRole::Config),
            default_path: None,
            instance_subdir: None,
            subdir: None,
            kind: Some(RuntimeStorePathKind::Directory),
            required: false,
        },
    ]
}

fn capability_with(entries: Vec<RuntimeStoreEnvironmentEntry>) -> AgentRuntimeCapability {
    AgentRuntimeCapability {
        sdk_runtime: None,
        http_sse: None,
        local_image_paths: false,
        mcp_config: false,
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
        infrastructure_processes: Vec::new(),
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
        holds_busy_sends: false,
        tool_boundary: false,
        mid_turn_input: false,
        mid_turn_reply: Default::default(),
        proves_withdrawal: false,
        async_compaction: false,
        unwritten_refusal_codes: Vec::new(),
        max_message_bytes: None,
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
    let config_a = temp.path().join("config-a");
    let config_b = temp.path().join("config-b");
    std::fs::create_dir_all(store_a.join("opencode")).unwrap();
    std::fs::create_dir_all(store_b.join("opencode")).unwrap();
    std::fs::create_dir_all(config_a.join("opencode")).unwrap();
    std::fs::create_dir_all(config_b.join("opencode")).unwrap();

    let fake_env = Arc::new(FakeEnv::new(
        home.clone(),
        BTreeMap::from([
            (
                "XDG_DATA_HOME".into(),
                store_a.to_string_lossy().into_owned(),
            ),
            (
                "XDG_CONFIG_HOME".into(),
                config_a.to_string_lossy().into_owned(),
            ),
        ]),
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
    assert!(svc.set_ext(TestStoreEnv(fake_env.clone())).is_ok());
    let launch =
        ResolvedLaunch::unprofiled("fixture-runtime", capability_with(opencode_like_entries()));

    // Step 1: Launch in env A -> records both data (store A) and config (config A).
    let prepared_a =
        prepare_launch(svc, &tab_id, "fixture-runtime", "nonce-1", &launch, None).unwrap();
    let mut env_a = HashMap::new();
    prepared_a.apply_to_env(&mut env_a);
    assert_eq!(
        env_a.get("XDG_DATA_HOME").map(String::as_str),
        Some(store_a.to_string_lossy().as_ref())
    );
    assert_eq!(
        env_a.get("XDG_CONFIG_HOME").map(String::as_str),
        Some(config_a.to_string_lossy().as_ref())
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
    let mut restored_mux =
        crate::multiplexer::state::MultiplexerState::from_session_snapshot(&snapshot);
    restored_mux
        .get_tab_mut(&tab_id)
        .unwrap()
        .session_binding_nonce = Some("nonce-2".into());
    let restored_fixture = crate::service::test_fixture::ServiceFixture::new(restored_mux);
    let restored_svc = &restored_fixture.service;
    fake_env.set("XDG_DATA_HOME", Some(&store_b.to_string_lossy()));
    fake_env.set("XDG_CONFIG_HOME", Some(&config_b.to_string_lossy()));
    fake_env.set("OPENCODE_DB", Some("/foreign/ambient.db"));
    assert!(restored_svc.set_ext(TestStoreEnv(fake_env.clone())).is_ok());

    // Step 2: Restore under env B -> still injects store A + config A and strips ambient OPENCODE_DB!
    let prepared_restore = prepare_launch(
        restored_svc,
        &tab_id,
        "fixture-runtime",
        "nonce-2",
        &launch,
        None,
    )
    .unwrap();
    let mut env_restore = HashMap::from([
        (
            "XDG_DATA_HOME".into(),
            store_b.to_string_lossy().into_owned(),
        ),
        (
            "XDG_CONFIG_HOME".into(),
            config_b.to_string_lossy().into_owned(),
        ),
        ("OPENCODE_DB".into(), "/foreign/ambient.db".into()),
    ]);
    prepared_restore.apply_to_env(&mut env_restore);
    assert_eq!(
        env_restore.get("XDG_DATA_HOME").map(String::as_str),
        Some(store_a.to_string_lossy().as_ref())
    );
    assert_eq!(
        env_restore.get("XDG_CONFIG_HOME").map(String::as_str),
        Some(config_a.to_string_lossy().as_ref())
    );
    assert!(!env_restore.contains_key("OPENCODE_DB"));
    assert!(prepared_restore
        .removals()
        .contains(&"OPENCODE_DB".to_string()));

    // Step 3: Remove BOTH store A and config A -> restore fails closed naming BOTH data & config mismatches!
    std::fs::remove_dir_all(&store_a).unwrap();
    std::fs::remove_dir_all(&config_a).unwrap();
    let err = prepare_launch(
        restored_svc,
        &tab_id,
        "fixture-runtime",
        "nonce-2",
        &launch,
        None,
    )
    .expect_err("missing recorded store must refuse launch");
    match err {
        RuntimeFailure::SessionStoreUnavailable {
            variable,
            expected,
            actual,
            mismatches,
            ..
        } => {
            assert_eq!(variable, "XDG_DATA_HOME");
            assert!(expected.contains("store-a"), "expected={expected}");
            assert!(actual.contains("store-b"), "actual={actual}");
            assert_eq!(
                mismatches.len(),
                2,
                "must report both data and config root mismatches"
            );
            assert_eq!(mismatches[0].role, RuntimeStoreRootRole::Data);
            assert_eq!(mismatches[1].role, RuntimeStoreRootRole::Config);
            assert_eq!(mismatches[1].variable, "XDG_CONFIG_HOME");
            assert!(mismatches[1].expected.contains("config-a"));
            assert!(mismatches[1].actual.contains("config-b"));
        }
        other => panic!("expected SessionStoreUnavailable, got {other:?}"),
    }
}

#[test]
fn deterministic_instance_roots_isolate_dev_and_prod_and_ignore_ambient_shell_env() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    let dev_root = temp.path().join("domios-dev");
    let ambient_data = temp.path().join("ambient-shell-data");
    let ambient_cfg = temp.path().join("ambient-shell-config");
    let declared = instance_managed_entries();

    // DEV instance ignores ambient shell XDG_DATA_HOME / XDG_CONFIG_HOME / OPENCODE_DB / OPENCODE_CONFIG_DIR
    // and pins deterministic roots under <dev_root>/provider-stores/opencode/{data,config}.
    let dev_env = FakeEnv::with_instance(
        home.clone(),
        true,
        dev_root.clone(),
        BTreeMap::from([
            (
                "XDG_DATA_HOME".into(),
                ambient_data.to_string_lossy().into_owned(),
            ),
            (
                "XDG_CONFIG_HOME".into(),
                ambient_cfg.to_string_lossy().into_owned(),
            ),
            ("OPENCODE_DB".into(), "/ambient/opencode.db".into()),
            ("OPENCODE_CONFIG_DIR".into(), "/ambient/config".into()),
        ]),
    );
    let dev_binding = capture_binding_with_policy(
        "opencode",
        None,
        &declared,
        &dev_env,
        &BTreeMap::new(),
        None,
        true,
    )
    .expect("dev binding");
    let dev_prepared = build_prepared(&dev_binding, None);
    let mut env = HashMap::new();
    dev_prepared.apply_to_env(&mut env);
    assert!(env["XDG_DATA_HOME"].contains("provider-stores"));
    assert!(env["XDG_DATA_HOME"].ends_with("data"));
    assert!(env["XDG_CONFIG_HOME"].contains("provider-stores"));
    assert!(env["XDG_CONFIG_HOME"].ends_with("config"));
    assert!(dev_prepared.removals().contains(&"OPENCODE_DB".to_string()));
    assert!(dev_prepared
        .removals()
        .contains(&"OPENCODE_CONFIG_DIR".to_string()));

    // PROD instance also ignores ambient shell env and pins deterministic ~/.local/share and ~/.config.
    let prod_env = FakeEnv::with_instance(
        home.clone(),
        false,
        home.join(".domios"),
        BTreeMap::from([
            (
                "XDG_DATA_HOME".into(),
                ambient_data.to_string_lossy().into_owned(),
            ),
            (
                "XDG_CONFIG_HOME".into(),
                ambient_cfg.to_string_lossy().into_owned(),
            ),
        ]),
    );
    let prod_binding = capture_binding_with_policy(
        "opencode",
        None,
        &declared,
        &prod_env,
        &BTreeMap::new(),
        None,
        false,
    )
    .expect("prod binding");
    let prod_data = prod_binding
        .entries
        .iter()
        .find(|e| e.variable == "XDG_DATA_HOME")
        .unwrap();
    let prod_cfg = prod_binding
        .entries
        .iter()
        .find(|e| e.variable == "XDG_CONFIG_HOME")
        .unwrap();
    assert_ne!(
        prod_data.value,
        dev_binding
            .entries
            .iter()
            .find(|e| e.variable == "XDG_DATA_HOME")
            .unwrap()
            .value
    );
    assert!(prod_data
        .resolved_path
        .as_deref()
        .unwrap()
        .contains(".local"));
    assert!(prod_cfg
        .resolved_path
        .as_deref()
        .unwrap()
        .contains(".config"));

    // Explicit recorded Domios setting (store_overrides) overrides the deterministic default.
    let explicit_cfg = temp.path().join("recorded-domios-cfg");
    let overrides = BTreeMap::from([(
        "XDG_CONFIG_HOME".into(),
        explicit_cfg.to_string_lossy().into_owned(),
    )]);
    let overridden = capture_binding_with_policy(
        "opencode", None, &declared, &dev_env, &overrides, None, false,
    )
    .expect("overridden binding");
    let cfg_entry = overridden
        .entries
        .iter()
        .find(|e| e.variable == "XDG_CONFIG_HOME")
        .unwrap();
    assert_eq!(
        cfg_entry.value.as_deref(),
        Some(explicit_cfg.to_string_lossy().as_ref())
    );
}

#[test]
fn launch_with_default_store_strips_new_ambient_override_on_restore() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    let default_store = home.join(".local").join("share").join("opencode");
    let default_cfg = home.join(".config").join("opencode");
    let foreign_store = temp.path().join("foreign-xdg");
    std::fs::create_dir_all(&default_store).unwrap();
    std::fs::create_dir_all(&default_cfg).unwrap();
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
    assert!(svc.set_ext(TestStoreEnv(fake_env.clone())).is_ok());
    let launch =
        ResolvedLaunch::unprofiled("fixture-runtime", capability_with(opencode_like_entries()));
    let _ = prepare_launch(
        svc,
        &tab_id,
        "fixture-runtime",
        "nonce-default",
        &launch,
        None,
    )
    .unwrap();
    {
        let mut mux = svc.mux.write();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_session_id = Some("ses_default_1".into());
        tab.restored_from_snapshot = true;
        refresh_bound_tab(tab);
    }

    // Daemon restarts with ambient XDG_DATA_HOME pointing elsewhere.
    fake_env.set("XDG_DATA_HOME", Some(&foreign_store.to_string_lossy()));
    let prepared = prepare_launch(
        svc,
        &tab_id,
        "fixture-runtime",
        "nonce-default",
        &launch,
        None,
    )
    .unwrap();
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
    let binding = capture_binding(
        "acp",
        Some("claude-acp"),
        &declared,
        fake_env.as_ref(),
        None,
    )
    .expect("binding captured");

    // Moving ambient CLAUDE_CONFIG_DIR to claude_b still validates and restores claude_a,
    // while unset XDG_DATA_HOME does not cause a false failure.
    fake_env.set("CLAUDE_CONFIG_DIR", Some(&claude_b.to_string_lossy()));
    validate_recorded_binding(
        &binding,
        &declared,
        fake_env.as_ref(),
        &BTreeMap::new(),
        None,
    )
    .unwrap();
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
    let err = validate_recorded_binding(
        &binding,
        &declared,
        fake_env.as_ref(),
        &BTreeMap::new(),
        None,
    )
    .unwrap_err();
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
            role: Some(PluginStoreRootRole::Data),
            default_path: Some("~/.codex".into()),
            instance_subdir: None,
            subdir: None,
            kind: Some(RuntimeStorePathKind::Directory),
            required: true,
        },
        RuntimeStoreEnvironmentEntry {
            variable: "CODEX_SQLITE_HOME".into(),
            role: Some(PluginStoreRootRole::Data),
            default_path: None,
            instance_subdir: None,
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

#[test]
fn restore_state_contract_serializes_recovering_store_mismatch_gone_and_budget_exhausted() {
    let mut state = RuntimeState::unloaded(Some("ses_owned".into()));
    let epoch = state.begin();
    assert!(state.set_recovering(epoch, 1, 2, "runtime_start"));
    let recovering = serde_json::to_value(state.snapshot()).unwrap();
    assert_eq!(recovering["state"], "loading");
    assert_eq!(recovering["restoreState"]["kind"], "recovering");
    assert_eq!(recovering["restoreState"]["attempt"], 1);
    assert_eq!(recovering["restoreState"]["limit"], 2);
    assert_eq!(recovering["restoreState"]["trigger"], "runtime_start");
    // A fresh begin() clears any prior restore_state (active recovery is overlaid by recovery::overlay_snapshot).
    let next_epoch = state.begin();
    assert!(next_epoch > epoch);
    assert!(serde_json::to_value(state.snapshot())
        .unwrap()
        .get("restoreState")
        .is_none());

    let mismatch = RuntimeStoreMismatch {
        variable: "XDG_CONFIG_HOME".into(),
        role: RuntimeStoreRootRole::Config,
        expected: "/private/config/opencode".into(),
        actual: "/default/config/opencode".into(),
        reason: "recorded config directory is missing".into(),
    };
    assert!(state.degrade(
        next_epoch,
        &RuntimeFailure::SessionStoreUnavailable {
            variable: mismatch.variable.clone(),
            role: mismatch.role,
            expected: mismatch.expected.clone(),
            actual: mismatch.actual.clone(),
            reason: mismatch.reason.clone(),
            mismatches: vec![mismatch],
            missing_model: Some("qa-blackstar/qwen4-35b-a3b".into()),
        },
    ));
    let store_json = serde_json::to_value(state.snapshot()).unwrap();
    assert_eq!(store_json["restoreState"]["kind"], "store_mismatch");
    assert_eq!(
        store_json["restoreState"]["missingModel"],
        "qa-blackstar/qwen4-35b-a3b"
    );
    assert_eq!(
        store_json["restoreState"]["mismatches"][0]["role"],
        "config"
    );
    assert_eq!(store_json["storeMismatch"]["role"], "config");

    assert!(state.degrade(next_epoch, &RuntimeFailure::ConversationMissing));
    let gone_json = serde_json::to_value(state.snapshot()).unwrap();
    assert_eq!(gone_json["restoreState"]["kind"], "gone");

    assert!(state.degrade_budget_exhausted(next_epoch, 2, 2, &RuntimeFailure::Deadline));
    let exhausted_json = serde_json::to_value(state.snapshot()).unwrap();
    assert_eq!(exhausted_json["restoreState"]["kind"], "budget_exhausted");
    assert_eq!(exhausted_json["restoreState"]["attempts"], 2);
    assert_eq!(exhausted_json["restoreState"]["limit"], 2);
    assert_eq!(exhausted_json["failureCode"], "deadline");

    assert!(state.load(next_epoch, "ses_owned"));
    let ready_json = serde_json::to_value(state.snapshot()).unwrap();
    assert_eq!(ready_json["state"], "loaded");
    assert!(ready_json.get("restoreState").is_none());
    assert!(ready_json.get("storeMismatch").is_none());
    assert!(ready_json.get("failureCode").is_none());
    assert!(matches!(
        RuntimeRestoreState::Gone { reason: "x".into() },
        RuntimeRestoreState::Gone { .. }
    ));
}

#[test]
fn legacy_existing_session_defers_store_persistence_and_dev_dirs_until_finalize_bound_tab() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    let dev_root = temp.path().join("domios-dev");
    let dev_env = Arc::new(FakeEnv::with_instance(
        home,
        true,
        dev_root.clone(),
        BTreeMap::new(),
    ));
    let (mut mux, root_tab) = crate::multiplexer::state::MultiplexerState::new();
    let ws = mux.find_workspace_for_tab(&root_tab).unwrap();
    let tab_id = mux.create_tab(&ws).unwrap();
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_type = Some("opencode".into());
        tab.agent_session_id = Some("ses_legacy_v2".into());
        tab.restored_from_snapshot = true;
        tab.session_binding_nonce = Some("nonce-legacy".into());
    }
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let svc = &fixture.service;
    assert!(svc.set_ext(TestStoreEnv(dev_env)).is_ok());
    let launch =
        ResolvedLaunch::unprofiled("opencode", capability_with(instance_managed_entries()));

    let mut prepared =
        prepare_launch(svc, &tab_id, "opencode", "nonce-legacy", &launch, None).unwrap();
    let pending = prepared.take_pending_binding();
    assert!(
        pending.is_some(),
        "legacy existing session must defer binding"
    );
    assert!(
        svc.mux
            .read()
            .get_tab(&tab_id)
            .unwrap()
            .restorable_launch
            .session_store
            .is_none(),
        "must not persist session_store before resume succeeds"
    );
    assert!(
        !dev_root.join("provider-stores").exists(),
        "must not create empty DEV store dir for an unverified legacy session"
    );

    // Once resume succeeds and dirs exist, finalize_bound_tab persists & marks existed_at_bind.
    let dev_data = dev_root
        .join("provider-stores")
        .join("opencode")
        .join("data")
        .join("opencode");
    std::fs::create_dir_all(&dev_data).unwrap();
    finalize_bound_tab(svc, &tab_id, "nonce-legacy", pending);
    let saved = svc
        .mux
        .read()
        .get_tab(&tab_id)
        .unwrap()
        .restorable_launch
        .session_store
        .clone()
        .expect("binding committed after resume");
    let data_entry = saved
        .entries
        .iter()
        .find(|e| e.variable == "XDG_DATA_HOME")
        .unwrap();
    assert!(data_entry.existed_at_bind);
}
