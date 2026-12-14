use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};

use super::*;
use crate::store::MemItem;

fn hit(id: &str) -> SearchHit {
    SearchHit {
        item: MemItem {
            author: Default::default(),
            id: id.into(),
            uid: "u".into(),
            kind: "fact".into(),
            scope: "global".into(),
            title: id.into(),
            summary: None,
            area: None,
            tags: vec![],
            body: id.into(),
            source: None,
            importance: 3.0,
            created_at: "".into(),
            updated_at: "".into(),
            accessed_at: None,
            access_count: 0,
            recurrence_count: 0,
        },
        score: 1.0,
    }
}

fn ids(hits: &[SearchHit]) -> Vec<&str> {
    hits.iter().map(|h| h.item.id.as_str()).collect()
}

#[test]
fn noop_preserves_order_truncated() {
    let r = NoopReranker;
    let hits = vec![hit("a"), hit("b"), hit("c")];
    let out = r.rerank("q", hits, 2);
    assert_eq!(ids(&out), vec!["a", "b"]);
}

#[test]
fn build_disabled_returns_noop() {
    let cfg = RerankConfig::default();
    let r = build(&cfg);
    let hits = vec![hit("a")];
    assert_eq!(r.rerank("q", hits, 5).len(), 1);
}

#[test]
fn build_haiku_without_key_falls_back() {
    let cfg = RerankConfig {
        enabled: true,
        provider: "haiku".into(),
        api_key_env: Some("DEFINITELY_NOT_SET_KEY_12345".into()),
        model: None,
    };
    let r = build(&cfg);
    let hits = vec![hit("a"), hit("b")];
    let out = r.rerank("q", hits, 5);
    assert_eq!(ids(&out), vec!["a", "b"]);
}

#[test]
fn which_on_path_finds_known_binary() {
    let _env = codeterm_util::test_env::EnvGuard::lock();
    assert!(
        which_on_path("rustc").is_some(),
        "expected rustc to be resolvable on PATH (running test implies it is)"
    );
    assert!(which_on_path("definitely_not_a_real_binary_xyz").is_none());
}

#[test]
fn build_sdk_provider_without_target_falls_back_without_spawning_raw_cli() {
    for provider in ["provider-cli", "provider-sdk"] {
        let cfg = RerankConfig {
            enabled: true,
            provider: provider.into(),
            api_key_env: None,
            model: None,
        };
        let r = build(&cfg);
        let hits = vec![hit("a"), hit("b")];
        assert_eq!(ids(&r.rerank("q", hits, 2)), vec!["a", "b"]);
    }
}

#[test]
fn auto_without_a_configured_key_preserves_input_order() {
    let cfg = RerankConfig {
        enabled: true,
        provider: "".into(),
        api_key_env: Some("DEFINITELY_UNSET_KEY".into()),
        model: None,
    };
    let hits = vec![hit("a"), hit("b")];
    let result = build(&cfg).rerank("q", hits, 1);
    assert_eq!(ids(&result), vec!["a"]);
}

#[test]
fn build_codex_without_key_falls_back() {
    let cfg = RerankConfig {
        enabled: true,
        provider: "codex".into(),
        api_key_env: Some("DEFINITELY_NOT_SET_KEY_67890".into()),
        model: None,
    };
    let r = build(&cfg);
    let hits = vec![hit("a")];
    assert_eq!(r.rerank("q", hits, 5).len(), 1);
}

#[test]
fn unsupported_provider_preserves_input_order_without_loading_weights() {
    let cfg = RerankConfig {
        enabled: true,
        provider: "local".into(),
        api_key_env: None,
        model: Some("jina-v1-turbo-en".into()),
    };
    let result = build(&cfg).rerank("q", vec![hit("a"), hit("b")], 1);
    assert_eq!(result[0].item.id, "a");
}

#[test]
fn parse_id_array_works_on_pure_json() {
    let r = parse_id_array(r#"["a", "b", "c"]"#).unwrap();
    assert_eq!(r, vec!["a", "b", "c"]);
}

#[test]
fn parse_id_array_extracts_from_prose() {
    let r = parse_id_array("Sure, here are the ranked ids: [\"x\", \"y\"] in best order.").unwrap();
    assert_eq!(r, vec!["x", "y"]);
}

#[test]
fn apply_order_deduplicates_ignores_foreign_and_preserves_local_order_for_omitted() {
    let hits = vec![hit("h1"), hit("h2"), hit("h3"), hit("h4")];
    let out = apply_order(
        hits,
        vec![
            "foreign".into(),
            "h3".into(),
            "h3".into(),
            "h1".into(),
            "other".into(),
        ],
        4,
    );
    assert_eq!(ids(&out), vec!["h3", "h1", "h2", "h4"]);
}

#[test]
fn sdk_reranker_enforces_zero_top_k_candidate_cap_and_single_invocation() {
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_ref = calls.clone();
    let reranker = SdkReranker::with_runner("haiku", move |prompt, model| {
        calls_ref.fetch_add(1, Ordering::SeqCst);
        assert_eq!(model, "haiku");
        assert!(prompt.contains("id=id-00"));
        assert!(!prompt.contains("id=id-20"));
        Ok(r#"["id-05","id-05","foreign-99","id-01"]"#.into())
    });

    let zero = reranker.rerank("q", vec![hit("a"), hit("b")], 0);
    assert!(zero.is_empty());
    assert_eq!(calls.load(Ordering::SeqCst), 0);

    let candidates: Vec<SearchHit> = (0..25).map(|i| hit(&format!("id-{i:02}"))).collect();
    let ranked = reranker.rerank("q", candidates, 5);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        ids(&ranked),
        vec!["id-05", "id-01", "id-00", "id-02", "id-03"]
    );
}

#[test]
fn sdk_reranker_malformed_timeout_and_auth_failures_fallback_once_without_retry() {
    for outcome in [
        Ok("not valid json".to_string()),
        Ok("[1, 2, 3]".to_string()),
        Err("sdk rerank timed out after 20000ms".to_string()),
        Err("Account selected Subscription mode; refusing silent paid API billing".to_string()),
    ] {
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_ref = calls.clone();
        let reranker = SdkReranker::with_runner("haiku", move |_prompt, _model| {
            calls_ref.fetch_add(1, Ordering::SeqCst);
            outcome.clone()
        });
        let out = reranker.rerank("q", vec![hit("a"), hit("b"), hit("c")], 2);
        assert_eq!(
            calls.load(Ordering::SeqCst),
            1,
            "must never retry on failure"
        );
        assert_eq!(ids(&out), vec!["a", "b"]);
    }
}

#[test]
fn prepare_sdk_command_clears_inherited_authority_and_injects_only_verified_scope() {
    let mut env = codeterm_util::test_env::EnvGuard::lock();
    env.set("CODETERM_TAB_ID", "leaked-tab");
    env.set("CODETERM_API_TOKEN", "leaked-token");
    env.set("FORCE_CODE_TERMINAL", "1");
    env.set("DOMIOS_RUNTIME_BILLING_METHOD", "api");
    env.set("DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE", "owner");
    env.set("DOMIOS_SDK_VENDOR_SHA256", "forged-sha");
    env.set("DOMIOS_PROVIDER_EXECUTABLE", "/ambient/foreign-cli");
    env.set("PROVIDER_CONFIG_DIR", "/ambient/foreign-home");
    env.set("PROVIDER_OAUTH_TOKEN", "oauth-ambient-leak");
    env.set("PROVIDER_RUNTIME_MARKER", "1");
    env.set("ANTHROPIC_API_KEY", "sk-ant-ambient-leak");
    env.set("ANTHROPIC_AUTH_TOKEN", "auth-ambient-leak");

    // 1. Absent optional scope removes inherited billing/config/secret/API overrides instead of leaking them.
    let minimal = SdkRerankTarget {
        node_binary: PathBuf::from("/usr/bin/node"),
        rerank_script: PathBuf::from("/plugins/provider/sdk-host/rerank.mjs"),
        executable_path: PathBuf::from("/usr/bin/provider-cli"),
        executable_env: "DOMIOS_PROVIDER_EXECUTABLE".into(),
        sdk_package: "@fixture/provider-sdk".into(),
        sdk_version: "0.3.321".into(),
        host_runtime_version: None,
        vendor_sha256: None,
        scoped_env: BTreeMap::from([
            ("PROVIDER_CONFIG_DIR".into(), None),
            ("PROVIDER_OAUTH_TOKEN".into(), None),
            ("PROVIDER_RUNTIME_MARKER".into(), None),
            (
                "DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE".into(),
                Some("owner".into()),
            ),
        ]),
        account_id: None,
        installation_id: None,
        billing_method: None,
        billing_binding: None,
        subscription_scope: None,
        timeout_ms: 15_000,
    };
    let cmd_minimal = prepare_sdk_command(&minimal);
    let min_map: HashMap<String, Option<String>> = cmd_minimal
        .get_envs()
        .map(|(k, v)| {
            (
                k.to_string_lossy().into_owned(),
                v.map(|val| val.to_string_lossy().into_owned()),
            )
        })
        .collect();
    assert_eq!(min_map.get("CODETERM_TAB_ID"), Some(&None));
    assert_eq!(min_map.get("CODETERM_API_TOKEN"), Some(&None));
    assert_eq!(min_map.get("FORCE_CODE_TERMINAL"), Some(&None));
    assert_eq!(min_map.get("DOMIOS_RUNTIME_BILLING_METHOD"), Some(&None));
    assert_eq!(min_map.get("DOMIOS_SDK_VENDOR_SHA256"), Some(&None));
    assert_eq!(min_map.get("PROVIDER_CONFIG_DIR"), Some(&None));
    assert_eq!(min_map.get("PROVIDER_OAUTH_TOKEN"), Some(&None));
    assert_eq!(min_map.get("PROVIDER_RUNTIME_MARKER"), Some(&None));
    assert_eq!(min_map.get("ANTHROPIC_API_KEY"), Some(&None));
    assert_eq!(min_map.get("ANTHROPIC_AUTH_TOKEN"), Some(&None));
    assert_eq!(
        min_map.get("DOMIOS_PROVIDER_EXECUTABLE"),
        Some(&Some("/usr/bin/provider-cli".into()))
    );
    assert_eq!(
        min_map.get("DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE"),
        Some(&None)
    );
    assert_eq!(
        cmd_minimal.get_current_dir(),
        Some(std::env::temp_dir().as_path())
    );

    // 2. Absent billing_method fails closed to NoopReranker without spawning any process.
    let cfg = RerankConfig {
        enabled: true,
        provider: "provider-sdk".into(),
        api_key_env: None,
        model: Some("haiku".into()),
    };
    let fallback = build_with_sdk_target(&cfg, Some(minimal));
    assert_eq!(
        ids(&fallback.rerank("q", vec![hit("a"), hit("b")], 2)),
        vec!["a", "b"]
    );

    // 3. Verified account/overlay/billing values are injected cleanly and subscription strips API keys.
    let scoped = SdkRerankTarget {
        node_binary: PathBuf::from("/usr/bin/node"),
        rerank_script: PathBuf::from("/plugins/provider/sdk-host/rerank.mjs"),
        executable_path: PathBuf::from("/usr/bin/provider-cli"),
        executable_env: "DOMIOS_PROVIDER_EXECUTABLE".into(),
        sdk_package: "@fixture/provider-sdk".into(),
        sdk_version: "0.3.321".into(),
        host_runtime_version: Some("22.14.0".into()),
        vendor_sha256: Some("abc123".into()),
        scoped_env: BTreeMap::from([
            (
                "PROVIDER_CONFIG_DIR".into(),
                Some("/isolated/work-account".into()),
            ),
            ("PROVIDER_OAUTH_TOKEN".into(), None),
            ("PROVIDER_RUNTIME_MARKER".into(), None),
            (
                "ANTHROPIC_API_KEY".into(),
                Some("must-not-leak-in-subscription".into()),
            ),
        ]),
        account_id: Some("work".into()),
        installation_id: Some("inst-1".into()),
        billing_method: Some("subscription".into()),
        billing_binding: None,
        subscription_scope: Some("owner".into()),
        timeout_ms: 15_000,
    };
    let cmd_scoped = prepare_sdk_command(&scoped);
    let scoped_map: HashMap<String, Option<String>> = cmd_scoped
        .get_envs()
        .map(|(k, v)| {
            (
                k.to_string_lossy().into_owned(),
                v.map(|val| val.to_string_lossy().into_owned()),
            )
        })
        .collect();
    assert_eq!(
        scoped_map.get("PROVIDER_CONFIG_DIR"),
        Some(&Some("/isolated/work-account".into()))
    );
    assert_eq!(
        scoped_map.get("DOMIOS_RUNTIME_BILLING_METHOD"),
        Some(&Some("subscription".into()))
    );
    assert_eq!(
        scoped_map.get("DOMIOS_RUNTIME_SUBSCRIPTION_SCOPE"),
        Some(&Some("owner".into()))
    );
    assert_eq!(
        scoped_map.get("DOMIOS_RUNTIME_ACCOUNT_ID"),
        Some(&Some("work".into()))
    );
    assert_eq!(
        scoped_map.get("DOMIOS_RUNTIME_INSTALLATION_ID"),
        Some(&Some("inst-1".into()))
    );
    assert_eq!(
        scoped_map.get("DOMIOS_SDK_HOST_RUNTIME_VERSION"),
        Some(&Some("22.14.0".into()))
    );
    assert_eq!(
        scoped_map.get("DOMIOS_SDK_VENDOR_SHA256"),
        Some(&Some("abc123".into()))
    );
    assert_eq!(scoped_map.get("PROVIDER_OAUTH_TOKEN"), Some(&None));
    assert_eq!(scoped_map.get("PROVIDER_RUNTIME_MARKER"), Some(&None));
    assert_eq!(scoped_map.get("ANTHROPIC_API_KEY"), Some(&None));
    assert_eq!(scoped_map.get("ANTHROPIC_AUTH_TOKEN"), Some(&None));

    // 4. API billing without a verified scoped credential still strips ambient inherited API keys.
    let api_unscoped = SdkRerankTarget {
        billing_method: Some("api".into()),
        billing_binding: None,
        scoped_env: BTreeMap::from([
            (
                "PROVIDER_CONFIG_DIR".into(),
                Some("/isolated/api-account".into()),
            ),
            ("PROVIDER_OAUTH_TOKEN".into(), None),
        ]),
        ..scoped.clone()
    };
    let api_unscoped_map: HashMap<String, Option<String>> = prepare_sdk_command(&api_unscoped)
        .get_envs()
        .map(|(k, v)| {
            (
                k.to_string_lossy().into_owned(),
                v.map(|val| val.to_string_lossy().into_owned()),
            )
        })
        .collect();
    assert_eq!(
        api_unscoped_map.get("DOMIOS_RUNTIME_BILLING_METHOD"),
        Some(&Some("api".into()))
    );
    assert_eq!(
        api_unscoped_map.get("PROVIDER_CONFIG_DIR"),
        Some(&Some("/isolated/api-account".into()))
    );
    assert_eq!(api_unscoped_map.get("ANTHROPIC_API_KEY"), Some(&None));
    assert_eq!(api_unscoped_map.get("ANTHROPIC_AUTH_TOKEN"), Some(&None));
    assert_eq!(api_unscoped_map.get("PROVIDER_OAUTH_TOKEN"), Some(&None));

    // 5. API billing with an explicit verified scoped credential injects only that verified value.
    let api_verified = SdkRerankTarget {
        billing_method: Some("api".into()),
        billing_binding: None,
        scoped_env: BTreeMap::from([
            (
                "PROVIDER_CONFIG_DIR".into(),
                Some("/isolated/api-account".into()),
            ),
            ("PROVIDER_OAUTH_TOKEN".into(), None),
            (
                "ANTHROPIC_API_KEY".into(),
                Some("verified-scoped-api-key".into()),
            ),
        ]),
        ..scoped
    };
    let api_verified_map: HashMap<String, Option<String>> = prepare_sdk_command(&api_verified)
        .get_envs()
        .map(|(k, v)| {
            (
                k.to_string_lossy().into_owned(),
                v.map(|val| val.to_string_lossy().into_owned()),
            )
        })
        .collect();
    assert_eq!(
        api_verified_map.get("ANTHROPIC_API_KEY"),
        Some(&Some("verified-scoped-api-key".into()))
    );
    assert_eq!(api_verified_map.get("ANTHROPIC_AUTH_TOKEN"), Some(&None));
    assert_eq!(api_verified_map.get("PROVIDER_OAUTH_TOKEN"), Some(&None));
}

#[test]
fn run_scoped_process_with_stdin_terminates_hung_child_without_blocking_writer() {
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", "ping -n 30 127.0.0.1 >nul"]);
        c
    };
    #[cfg(unix)]
    let mut cmd = {
        let mut c = Command::new("sh");
        c.args(["-c", "sleep 30 & wait"]);
        c
    };
    codeterm_util::process_util::no_window_std(&mut cmd);
    let started = Instant::now();
    let payload = "x".repeat(64 * 1024);
    let err = run_scoped_process_with_stdin(cmd, &payload, Duration::from_millis(250))
        .expect_err("hung child must time out");
    assert!(
        err.contains("timed out"),
        "expected timeout error, got: {err}"
    );
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "timeout cleanup must not hang on stuck writer or descendant"
    );
}
