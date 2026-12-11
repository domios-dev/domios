use std::sync::Arc;
use std::time::Duration;

use super::*;
use crate::js_runtime::host_api::PluginSandbox;
use crate::titlebar_tray::TrayTone;

fn meta(id: &str) -> TitlebarTrayMeta {
    TitlebarTrayMeta {
        plugin_id: id.to_owned(),
        display_name: "Demo Plugin".to_owned(),
        icon: Some("cpu".to_owned()),
        icon_svg: None,
        icon_color: None,
        label: Some("Demo".to_owned()),
        refresh_ms: 5_000,
    }
}

fn provider_with(id: &str, src: &str) -> JsTitlebarTrayProvider {
    let vm = Arc::new(PluginVm::from_source(id, src.to_string()).expect("vm"));
    JsTitlebarTrayProvider::new(vm, meta(id))
}

#[tokio::test]
async fn sync_tray_status_and_action_round_trip() {
    let provider = provider_with(
        "sync-tray",
        r#"
        let running = true;
        module.exports.default = {
            trayStatus() {
                return {
                    visible: true,
                    badge: running ? "14G" : "idle",
                    tone: running ? "active" : "idle",
                    title: "Local Models",
                    subtitle: running ? "1 loaded" : "No models loaded",
                    metrics: [{ label: "VRAM", value: running ? "14 GB" : "0 GB" }],
                    items: [{
                        id: "m1",
                        title: "Qwen3",
                        detail: running ? "Loaded" : "Stopped",
                        tone: running ? "active" : "idle",
                        actions: [{ id: running ? "unload" : "load", label: running ? "Unload" : "Load" }]
                    }],
                    actions: [{ id: "toggle", label: "Toggle" }]
                };
            },
            trayAction(actionId, itemId) {
                if (actionId === "unload" && itemId === "m1") {
                    running = false;
                    return { ok: true };
                }
                if (actionId === "toggle") {
                    running = !running;
                    return { ok: true };
                }
                return { ok: false, error: "unknown action: " + actionId };
            }
        };
        "#,
    );

    let initial = provider.status().await.expect("initial status");
    assert!(initial.visible);
    assert_eq!(initial.badge.as_deref(), Some("14G"));
    assert_eq!(initial.tone, TrayTone::Active);
    assert_eq!(initial.items[0].id, "m1");

    let after = provider
        .action("unload", Some("m1"))
        .await
        .expect("action refreshes status");
    assert_eq!(after.badge.as_deref(), Some("idle"));
    assert_eq!(after.tone, TrayTone::Idle);
    assert_eq!(after.metrics[0].value, "0 GB");

    let refused = provider.action("nope", None).await.expect_err("refused");
    assert!(matches!(refused, TrayError::Execution(msg) if msg.contains("unknown action")));
}

#[tokio::test]
async fn generator_tray_status_and_action_respect_existing_sandbox_grants() {
    let allowed = tempfile::tempdir().expect("allowed dir");
    let forbidden = tempfile::tempdir().expect("forbidden dir");
    let state_path = allowed.path().join("state.txt");
    let secret_path = forbidden.path().join("secret.txt");
    std::fs::write(&state_path, "active").expect("write allowed state");
    std::fs::write(&secret_path, "top-secret").expect("write secret");

    let sandbox = Arc::new(
        PluginSandbox::restricted(
            vec![allowed.path().to_path_buf()],
            vec![allowed.path().to_path_buf()],
        )
        .with_identity("confined-tray"),
    );
    let state_json = serde_json::to_string(&state_path.to_string_lossy().to_string()).unwrap();
    let secret_json = serde_json::to_string(&secret_path.to_string_lossy().to_string()).unwrap();
    let src = format!(
        r#"
        const STATE_PATH = {state_json};
        const SECRET_PATH = {secret_json};
        module.exports.default = {{
            *trayStatus() {{
                const state = (yield* host.io.fs.readFile(STATE_PATH)) || "idle";
                const leaked = yield* host.io.fs.readFile(SECRET_PATH);
                return {{
                    visible: true,
                    badge: state.trim(),
                    tone: state.trim() === "active" ? "active" : "idle",
                    subtitle: leaked === null ? "confined" : "leaked:" + leaked
                }};
            }},
            *trayAction(actionId) {{
                if (actionId === "pause") {{
                    yield* host.io.fs.writeFile(STATE_PATH, "paused");
                    return {{ ok: true }};
                }}
                return {{ ok: false, error: "bad action" }};
            }}
        }};
        "#
    );

    let vm =
        Arc::new(PluginVm::from_source_sandboxed("confined-tray", src, None, sandbox).expect("vm"));
    let provider = JsTitlebarTrayProvider::new(vm, meta("confined-tray"));

    let initial = provider.status().await.expect("generator status");
    assert_eq!(initial.badge.as_deref(), Some("active"));
    assert_eq!(initial.subtitle.as_deref(), Some("confined"));

    let after = provider
        .action("pause", None)
        .await
        .expect("generator action");
    assert_eq!(after.badge.as_deref(), Some("paused"));
    assert_eq!(after.subtitle.as_deref(), Some("confined"));
}

#[tokio::test]
async fn malformed_return_and_timeout_fail_closed() {
    let malformed = provider_with(
        "bad-tray",
        r#"module.exports.default = { trayStatus() { return { tone: "bogus" }; } };"#,
    );
    assert!(matches!(
        malformed.status().await,
        Err(TrayError::Malformed(_))
    ));

    let hung = provider_with(
        "slow-tray",
        r#"module.exports.default = { trayStatus() { while (true) {} } };"#,
    )
    .with_timeouts(Duration::from_millis(80), Duration::from_millis(80));
    assert!(matches!(hung.status().await, Err(TrayError::TimedOut)));
}

#[tokio::test]
async fn optional_exports_behave_cleanly() {
    let provider = provider_with("minimal-tray", r#"module.exports.default = {};"#);
    let snapshot = provider.status().await.expect("default snapshot");
    assert!(snapshot.visible);
    assert_eq!(snapshot.title.as_deref(), Some("Demo"));
    assert!(matches!(
        provider.action("refresh", None).await,
        Err(TrayError::ActionUnsupported)
    ));
}

#[tokio::test]
async fn tray_action_returning_snapshot_skips_redundant_tray_status_call() {
    let provider = provider_with(
        "direct-snapshot-tray",
        r#"
        let statusCalls = 0;
        module.exports.default = {
            trayStatus() {
                statusCalls += 1;
                return { visible: true, badge: "s:" + statusCalls, tone: "idle" };
            },
            trayAction(actionId) {
                return {
                    visible: true,
                    badge: actionId + ":" + statusCalls,
                    tone: "ok",
                    title: "Direct"
                };
            }
        };
        "#,
    );

    let initial = provider.status().await.expect("initial status");
    assert_eq!(initial.badge.as_deref(), Some("s:1"));

    let updated = provider
        .action("reload", None)
        .await
        .expect("direct snapshot");
    assert_eq!(updated.badge.as_deref(), Some("reload:1"));
    assert_eq!(updated.tone, TrayTone::Active);
    assert_eq!(updated.title.as_deref(), Some("Direct"));

    let next = provider.status().await.expect("next status");
    assert_eq!(next.badge.as_deref(), Some("s:2"));
}
