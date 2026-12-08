use super::*;

#[test]
fn inbound_ports_negotiate_together_and_share_exact_native_js_receipt_identity() {
    use crate::chatbackend_provider::inbound::*;
    let fixture: serde_json::Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../tests/fixtures/chatbackend-inbound.json"
    )))
    .unwrap();
    let identity: InboundBoundaryIdentity =
        serde_json::from_value(fixture["identity"].clone()).unwrap();
    assert!(identity.valid());
    let source = format!(
        r#"
        const identity = {};
        let receipt;
        module.exports.default = {{
            inboundBoundary(session) {{return {{...identity,state:'ready'}};}},
            consumeInboundBoundary(session, request) {{
                if (session !== identity.sessionId || request.bindingNonce !== identity.bindingNonce
                    || request.boundaryId !== identity.boundaryId || request.run !== identity.run
                    || request.round !== identity.round || request.kind !== identity.kind
                    || request.callId !== identity.callId || request.resultId !== identity.resultId) throw new Error('foreign input');
                receipt={{...identity,sendIds:request.claims.map(claim=>claim.sendId),state:request.claims.length?'consumed':'released'}};
                return receipt;
            }},
            inboundBoundaryStatus(session, boundary) {{return receipt;}}
        }};
    "#,
        fixture["identity"]
    );
    let backend = JsChatBackend::new(vm_with(&source), "opaque");
    assert!(backend.supports_inbound_boundary());
    let ready = backend.inbound_boundary("owned-session").unwrap().unwrap();
    assert_eq!(ready.identity, identity);
    assert!(backend.inbound_boundary("foreign-session").is_err());
    let claims: Vec<InboundBoundaryClaim> =
        serde_json::from_value(fixture["claims"].clone()).unwrap();
    let mut empty_claim = claims[0].clone();
    empty_claim.text.clear();
    assert!(
        matches!(backend.consume_inbound_boundary("owned-session", ConsumeInboundBoundary::new(&identity, vec![empty_claim])),
        Err(ChatBackendError::Call(reason)) if reason == "empty inbound claim text")
    );
    let releasing = JsChatBackend::new(vm_with(&source), "opaque-release");
    assert_eq!(
        releasing
            .consume_inbound_boundary(
                "owned-session",
                ConsumeInboundBoundary::new(&identity, vec![])
            )
            .unwrap()
            .state,
        InboundBoundaryState::Released
    );
    let ids = claims
        .iter()
        .map(|claim| claim.send_id.clone())
        .collect::<Vec<_>>();
    let receipt = backend
        .consume_inbound_boundary(
            "owned-session",
            ConsumeInboundBoundary::new(&identity, claims),
        )
        .unwrap();
    assert_eq!(receipt.identity, identity);
    assert_eq!(receipt.send_ids, ids);
    assert_eq!(receipt.state, InboundBoundaryState::Consumed);
    assert_eq!(
        backend
            .inbound_boundary_status("owned-session", "native-boundary")
            .unwrap()
            .send_ids,
        ids
    );
    assert!(backend
        .inbound_boundary_status("owned-session", "foreign-boundary")
        .is_err());
    let partial = JsChatBackend::new(
        vm_with("module.exports.default = {inboundBoundary(){return null;}};"),
        "opaque",
    );
    assert!(!partial.supports_inbound_boundary());
}

#[test]
fn completed_usage_is_optional_exact_session_scoped_and_fallible() {
    let absent = JsChatBackend::new(vm_with("module.exports.default = {};"), "opaque");
    assert!(!absent.supports_completed_usage());
    let backend = JsChatBackend::new(
        vm_with(
            r#"module.exports.default = {
        completedUsage(session) {
            if (session !== 'owned') throw new Error('unknown session');
            return [{response_id:'reply', timestamp:123, model:'actual', tokens:{input:12,uncached_input:8,output:4}}];
        }
    };"#,
        ),
        "opaque",
    );
    assert!(backend.supports_completed_usage());
    let rows = backend.completed_usage("owned").unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].tokens.input, 12);
    assert_eq!(rows[0].model.as_deref(), Some("actual"));
    assert!(backend.completed_usage("foreign").is_err());
    let malformed = JsChatBackend::new(
        vm_with(
            r#"module.exports.default = {
        completedUsage() { return [{response_id:'reply',timestamp:123,tokens:{input:12,output:4}}]; }
    };"#,
        ),
        "opaque",
    );
    assert!(malformed.completed_usage("owned").is_err());
}

#[test]
fn open_and_send_children_receive_host_tab_credential_and_nonce() {
    use crate::host_traits::PluginHostCtx;
    use crate::js_runtime::host_compute::tests::AnalyticsHost;

    let expected = "tab-token|chat-tab|launch-nonce";
    let mut host = AnalyticsHost::default();
    host.process_env = HashMap::from([
        ("CODETERM_API_TOKEN".into(), "tab-token".into()),
        ("CODETERM_TAB_ID".into(), "chat-tab".into()),
        (
            "CODETERM_SESSION_BINDING_NONCE".into(),
            "launch-nonce".into(),
        ),
    ]);
    let host: Arc<dyn PluginHostCtx> = Arc::new(host);
    let vm = vm_with(
        r#"let last = "";
function probe(then) {
    return host.io.run((function* () {
        const opts = host.platform() === "windows"
            ? { bin: "powershell", args: ["-NoProfile", "-Command",
                    "& powershell -NoProfile -Command '[Console]::Out.Write(($env:CODETERM_API_TOKEN, $env:CODETERM_TAB_ID, $env:CODETERM_SESSION_BINDING_NONCE -join [char]124))'"] }
            : { bin: "sh", args: ["-c", "sh -c 'printf %s \"$CODETERM_API_TOKEN|$CODETERM_TAB_ID|$CODETERM_SESSION_BINDING_NONCE\"'"] };
        opts.env = { CODETERM_API_TOKEN: "owner-secret", CODETERM_TAB_ID: "foreign", CODETERM_SESSION_BINDING_NONCE: "stale" };
        return (function (out) {
            if (out.code !== 0)
                throw new Error(JSON.stringify(out));
            return then(out.stdout);
        })((yield* host.io.exec(opts)));
    }).call(this));
}
module.exports.default = {
    openSession() { return probe(function (value) { last = value; return { sessionId: "s1" }; }); },
    sendMessage() { return probe(function (value) { last = value; }); },
    poll() { return [{ id: "1", type: "assistant", content: last }]; }
};
"#,
    );
    assert!(vm.set_service(Arc::downgrade(&host)));
    let backend = JsChatBackend::new(vm, "test-chatbackend");
    let session = backend
        .open_session(json!({"tabId":"chat-tab", "bindingNonce":"launch-nonce"}))
        .unwrap();
    assert_eq!(
        backend.poll(&session, None).unwrap().messages[0].content,
        expected
    );
    backend.send_message(&session, "opaque").unwrap();
    assert_eq!(
        backend.poll(&session, None).unwrap().messages[0].content,
        expected
    );
    assert!(super::super::host_exec::current_host_env().is_empty());
}

fn vm_with(src: &str) -> Arc<PluginVm> {
    Arc::new(PluginVm::from_source("test-chatbackend", src.to_string()).expect("vm"))
}

#[test]
fn open_session_returns_id() {
    let vm = vm_with(
        r#"module.exports.default = {
            openSession(cfg) { return { sessionId: "s-" + (cfg.model || "x") }; }
        }"#,
    );
    let b = JsChatBackend::new(vm, "local-shell");
    let sid = b.open_session(json!({ "model": "qwen" })).unwrap();
    assert_eq!(sid, "s-qwen");
}

#[test]
fn open_session_forwards_ctx_tab_id() {
    // A plugin keying its session on tabId must receive the full `{ tabId, config }` envelope, not bare config.
    let vm = vm_with(
        r#"module.exports.default = {
            openSession(ctx) { return { sessionId: ctx.tabId }; }
        }"#,
    );
    let b = JsChatBackend::new(vm, "local-shell");
    let sid = b
        .open_session(json!({ "tabId": "tab-7", "config": {} }))
        .unwrap();
    assert_eq!(sid, "tab-7");
}

#[test]
fn chatbackend_host_exec_env_includes_tab_identity() {
    let vm = Arc::new(
        PluginVm::from_source(
            "test-chatbackend-env",
            "module.exports.default = {};".into(),
        )
        .unwrap(),
    );
    let env = chatbackend_host_exec_env(
        &vm,
        &json!({
            "tabId": "chat-tab",
            "workspaceId": "ws-1",
            "padDir": "/instance/runtime/agent-pads/chat-tab",
            "config": {}
        }),
    )
    .unwrap();

    assert_eq!(
        env.get("CODETERM_TAB_ID").map(String::as_str),
        Some("chat-tab")
    );
    assert_eq!(
        env.get("CODETERM_WORKSPACE_ID").map(String::as_str),
        Some("ws-1")
    );
    assert_eq!(
        env.get("CODETERM_PAD_DIR").map(String::as_str),
        Some("/instance/runtime/agent-pads/chat-tab")
    );
    assert!(env.contains_key("CODETERM_SOCKET_PATH"));
}

#[test]
fn send_message_host_exec_sees_chatbackend_tab_identity() {
    let vm = vm_with(
        r#"let last = "";
module.exports.default = {
    openSession(ctx) { return { sessionId: "s1" }; },
    sendMessage(sid, text) {
        return host.io.run((function* () {
            const opts = host.platform() === "windows"
                ? { bin: "powershell", args: ["-NoProfile", "-Command", "[Console]::Out.Write($env:CODETERM_TAB_ID)"] }
                : { bin: "sh", args: ["-c", "printf %s \"$CODETERM_TAB_ID\""] };
            const out = JSON.parse(JSON.stringify((yield* host.io.exec(JSON.parse(JSON.stringify(opts))))));
            last = out.stdout || "";
        }).call(this));
    },
    poll() { return [{ id: "1", type: "assistant", content: last }]; }
};
"#,
    );
    let b = JsChatBackend::new(vm, "local-shell");
    let sid = b
        .open_session(json!({ "tabId": "chat-tab", "config": {} }))
        .unwrap();
    b.send_message(&sid, "reply").unwrap();

    let msgs = b.poll(&sid, None).unwrap().messages;

    assert_eq!(msgs[0].content, "chat-tab");
}

#[test]
fn open_session_forwards_open_shell_ctx_fields() {
    let vm = vm_with(
        r#"module.exports.default = {
            openSession(ctx) {
                return {
                    sessionId: [
                        ctx.tabId,
                        ctx.systemPrompt,
                        ctx.preset,
                        ctx.model
                    ].join("|")
                };
            }
        }"#,
    );
    let b = JsChatBackend::new(vm, "local-shell");
    let sid = b
        .open_session(json!({
            "tabId": "tab-7",
            "config": {},
            "systemPrompt": "You are CodeTerm.",
            "preset": "codeterm",
            "model": "qwen"
        }))
        .unwrap();
    assert_eq!(sid, "tab-7|You are CodeTerm.|codeterm|qwen");
}

#[test]
fn open_session_error_propagates() {
    let vm =
        vm_with(r#"module.exports.default = { openSession() { return { error: "no server" }; } }"#);
    let b = JsChatBackend::new(vm, "local-shell");
    assert!(matches!(
        b.open_session(json!({})),
        Err(ChatBackendError::Call(_))
    ));
}

#[test]
fn poll_maps_normalized_messages_type_to_kind() {
    // Plugin returns `{ id, type, content }`; serde maps `type` → ChatMsg.kind.
    let vm = vm_with(
        r#"module.exports.default = {
            poll(sid) { return [
                { id: "1", type: "user", content: "hi" },
                { id: "2", type: "assistant", content: "yo" }
            ]; }
        }"#,
    );
    let b = JsChatBackend::new(vm, "local-shell");
    let msgs = b.poll("s1", None).unwrap().messages;
    assert_eq!(msgs.len(), 2);
    assert_eq!(msgs[0].kind, "user");
    assert_eq!(msgs[0].content, "hi");
    assert_eq!(msgs[1].kind, "assistant");
}

#[test]
fn plugin_icon_svg_poll_replaces_plugin_supplied_icon_with_host_asset() {
    let vm = vm_with(
        r#"module.exports.default = {
            poll() { return [{
                id: "1", type: "user", content: "hello",
                inboundKind: "plugin", fromPlugin: "other",
                pluginIconSvg: "<svg><script>alert(1)</script></svg>"
            }]; }
        }"#,
    );
    let mut b = JsChatBackend::new(vm, "pebble");
    b.icon_svg =
        Some("<svg viewBox=\"0 0 1 1\" fill=\"currentColor\"><path d=\"M0 0\"/></svg>".into());

    let mut messages = b.poll("s1", None).unwrap().messages;
    let message = messages.remove(0);

    assert_eq!(message.inbound_kind.as_deref(), Some("plugin"));
    assert_eq!(message.from_plugin.as_deref(), Some("pebble"));
    assert_eq!(message.plugin_icon_svg.as_deref(), b.icon_svg.as_deref(),);
}

#[test]
fn poll_accepts_wrapped_messages_shape() {
    let vm = vm_with(
        r#"module.exports.default = {
            poll() { return { messages: [{ id: "1", type: "assistant", content: "ok" }] }; }
        }"#,
    );
    let b = JsChatBackend::new(vm, "local-shell");
    let msgs = b.poll("s1", None).unwrap().messages;
    assert_eq!(msgs.len(), 1);
    assert_eq!(msgs[0].content, "ok");
}

#[test]
fn poll_forwards_cursor_and_returns_delta_plus_next_cursor() {
    // Contract: poll(sessionId, cursor) -> { messages, cursor } returns only the delta after the cursor, not the whole transcript every tick.
    let vm = vm_with(
        r#"module.exports.default = {
            poll(sid, cursor) {
                if (cursor === "c1") { return { messages: [], cursor: "c1" }; }
                return {
                    messages: [{ id: "1", type: "assistant", content: cursor || "fresh" }],
                    cursor: "c1"
                };
            }
        }"#,
    );
    let b = JsChatBackend::new(vm, "local-shell");

    // First poll: no cursor ⇒ full delta + seeded cursor.
    let first = b.poll("s1", None).unwrap();
    assert_eq!(first.messages.len(), 1);
    assert_eq!(first.messages[0].content, "fresh");
    assert_eq!(first.cursor.as_deref(), Some("c1"));

    // Next poll passes that cursor ⇒ empty delta (nothing new), cursor held.
    let second = b.poll("s1", Some("c1")).unwrap();
    assert!(second.messages.is_empty(), "idle poll yields no delta");
    assert_eq!(second.cursor.as_deref(), Some("c1"));
}

#[test]
fn poll_bare_list_has_no_cursor() {
    // cursor None (the loop keeps its prior cursor).
    let vm = vm_with(
        r#"module.exports.default = {
            poll(sid, cursor) { return [{ id: "1", type: "assistant", content: "x" }]; }
        }"#,
    );
    let b = JsChatBackend::new(vm, "local-shell");
    let out = b.poll("s1", None).unwrap();
    assert_eq!(out.messages.len(), 1);
    assert_eq!(out.cursor, None);
}

#[test]
fn list_models_maps_camel_display_name() {
    let vm = vm_with(
        r#"module.exports.default = {
            listModels() { return [
                { id: "qwen", displayName: "Qwen 2.5", description: "local", available: false },
                { id: "bare" }
            ]; }
        }"#,
    );
    let b = JsChatBackend::new(vm, "local-shell");
    let models = b.list_models().unwrap();
    assert_eq!(models[0].id, "qwen");
    assert_eq!(models[0].display_name, "Qwen 2.5");
    assert_eq!(models[0].description.as_deref(), Some("local"));
    assert_eq!(models[0].available, Some(false));
    // Missing displayName falls back to the id.
    assert_eq!(models[1].display_name, "bare");
}

#[test]
fn list_models_missing_export_returns_empty_list() {
    let vm = vm_with(r#"module.exports.default = { poll() { return []; } }"#);
    let b = JsChatBackend::new(vm, "local-shell");
    assert!(b.list_models().unwrap().is_empty());
}

#[test]
fn list_presets_maps_optional_export() {
    let vm = vm_with(
        r#"module.exports.default = {
            listPresets() { return [
                { id: "codeterm", name: "CodeTerm", description: "default shell" },
                { id: "rhymes", name: "Rhymes" }
            ]; }
        }"#,
    );
    let b = JsChatBackend::new(vm, "local-shell");
    let presets = b.list_presets().unwrap();
    assert_eq!(presets[0].id, "codeterm");
    assert_eq!(presets[0].name, "CodeTerm");
    assert_eq!(presets[0].description.as_deref(), Some("default shell"));
    assert_eq!(presets[1].id, "rhymes");
    assert_eq!(presets[1].name, "Rhymes");
    assert_eq!(presets[1].description, None);
}

#[test]
fn list_presets_missing_export_returns_empty_list() {
    let vm = vm_with(r#"module.exports.default = { poll() { return []; } }"#);
    let b = JsChatBackend::new(vm, "local-shell");
    assert!(b.list_presets().unwrap().is_empty());
}

#[test]
fn send_message_dispatches_without_error() {
    let vm = vm_with(
        r#"module.exports.default = {
            sendMessage(sid, text) { globalThis.__last = sid + ":" + text; }
        }"#,
    );
    let b = JsChatBackend::new(vm, "local-shell");
    assert!(b.send_message("s1", "hello").is_ok());
}

#[test]
fn watcher_tick_forwards_session_and_input() {
    let vm = vm_with(
        r#"let last = "";
           module.exports.default = {
             watcherTick(sid, input) { last = JSON.stringify({ sid, input }); },
             poll() { return [{ id: "1", type: "assistant", content: last }]; }
           }"#,
    );
    let b = JsChatBackend::new(vm, "local-shell");
    let input = json!({
        "tick": 3,
        "nowMs": 123456,
        "state": { "round": 2 },
        "observations": { "tabs": ["orch", "worker"] }
    });

    b.watcher_tick("watch-1", input.clone()).unwrap();
    let msgs = b.poll("watch-1", None).unwrap().messages;
    let forwarded: serde_json::Value = serde_json::from_str(&msgs[0].content).unwrap();

    assert_eq!(forwarded, json!({ "sid": "watch-1", "input": input }));
}

#[test]
fn watcher_tick_missing_export_errors_unsupported() {
    let vm = vm_with(r#"module.exports.default = { poll() { return []; } }"#);
    let b = JsChatBackend::new(vm, "local-shell");
    let err = b.watcher_tick("s1", json!({ "tick": 1 })).unwrap_err();

    assert!(err
        .to_string()
        .contains("this chatBackend does not support watcher mode"));
}

#[test]
fn send_turn_forwards_session_and_composed_turn() {
    let vm = vm_with(
        r#"let last = "";
           module.exports.default = {
             sendTurn(sid, turn) { last = JSON.stringify({ sid, turn }); },
             poll() { return [{ id: "1", type: "assistant", content: last }]; }
           }"#,
    );
    let b = JsChatBackend::new(vm, "local-shell");
    let turn = HostTurn {
        system: "role brief".into(),
        groups: vec![crate::chatbackend_provider::TurnGroup {
            entries: vec![ChatMsg {
                id: "entry-1".into(),
                kind: "user".into(),
                content: "hello".into(),
                ..ChatMsg::default()
            }],
        }],
    };

    b.send_turn("turn-1", turn.clone()).unwrap();
    let msgs = b.poll("turn-1", None).unwrap().messages;
    let forwarded: serde_json::Value = serde_json::from_str(&msgs[0].content).unwrap();

    assert_eq!(
        forwarded,
        json!({ "sid": "turn-1", "turn": serde_json::to_value(&turn).unwrap() }),
        "the adapter must hand the composed turn over unmodified"
    );
}

#[test]
fn send_turn_missing_export_errors_unsupported() {
    let vm = vm_with(r#"module.exports.default = { poll() { return []; } }"#);
    let b = JsChatBackend::new(vm, "local-shell");
    let err = b.send_turn("s1", HostTurn::default()).unwrap_err();

    assert!(err.to_string().contains(CONTEXT_OWNER_UNSUPPORTED));
}

#[test]
fn context_owner_comes_from_manifest_key() {
    let manifest: PluginManifest = serde_json::from_str(
        r#"{
            "id": "context-owner-fixture",
            "version": "0.1.0",
            "hostIoJobs":true,"displayName": "Context Owner Fixture",
            "capabilities": { "chatBackend": { "contextOwner": "host" } }
        }"#,
    )
    .unwrap();
    let b = JsChatBackend::from_manifest(vm_with("module.exports.default = {}"), &manifest);

    assert_eq!(b.context_owner(), ContextOwner::Host);
    assert_eq!(b.describe().context_owner, ContextOwner::Host);
}

#[test]
fn context_owner_absent_manifest_key_is_plugin() {
    let manifest: PluginManifest = serde_json::from_str(
        r#"{
            "id": "context-owner-absent-fixture",
            "version": "0.1.0",
            "hostIoJobs":true,"displayName": "Context Owner Absent Fixture",
            "capabilities": { "chatBackend": { "spawnable": true } }
        }"#,
    )
    .unwrap();
    let b = JsChatBackend::from_manifest(vm_with("module.exports.default = {}"), &manifest);

    assert_eq!(b.context_owner(), ContextOwner::Plugin);
}

#[test]
fn watcher_capable_comes_from_manifest_flag() {
    let manifest: PluginManifest = serde_json::from_str(
        r#"{
            "id": "lmstudio",
            "version": "0.1.0",
            "hostIoJobs":true,"displayName": "LM Studio",
            "capabilities": { "chatBackend": { "spawnable": true, "watcher": true } }
        }"#,
    )
    .unwrap();
    let b = JsChatBackend::from_manifest(vm_with("module.exports.default = {}"), &manifest);

    assert!(b.spawnable());
    assert!(b.watcher_capable());
}

#[test]
fn pump_advances_state_that_poll_then_surfaces() {
    // pump() runs each tick before poll(); an async plugin advances work in pump, poll surfaces it.
    let vm = vm_with(
        r#"let pumped = 0;
           module.exports.default = {
             pump(sid) { pumped++; },
             poll(sid) { return pumped > 0
                 ? [{ id: "1", type: "assistant", content: "advanced" }]
                 : []; }
           }"#,
    );
    let b = JsChatBackend::new(vm, "npc");
    assert!(
        b.poll("s", None).unwrap().messages.is_empty(),
        "no messages before pump"
    );
    b.pump("s").unwrap();
    let msgs = b.poll("s", None).unwrap().messages;
    assert_eq!(msgs.len(), 1, "pump advanced state poll surfaces");
    assert_eq!(msgs[0].content, "advanced");
}

#[test]
fn pump_missing_export_is_ok() {
    let vm = vm_with(r#"module.exports.default = { poll() { return []; } }"#);
    let b = JsChatBackend::new(vm, "npc");
    assert!(b.pump("s").is_ok(), "a plugin without pump is unaffected");
}

#[test]
fn close_session_missing_export_is_ok() {
    let vm = vm_with(r#"module.exports.default = { poll() { return []; } }"#);
    let b = JsChatBackend::new(vm, "local-shell");
    assert!(b.close_session("s1").is_ok());
}

#[test]
fn set_model_then_session_info_round_trips_via_exports() {
    // switch_model routes to `setModel`; session_info reads the live model back via `sessionInfo`.
    let vm = vm_with(
        r#"let model = "init";
           module.exports.default = {
             setModel(sid, m) { model = m; },
             sessionInfo(sid) { return { model }; }
           }"#,
    );
    let b = JsChatBackend::new(vm, "local-shell");
    assert_eq!(b.session_info("s").unwrap().model.as_deref(), Some("init"));
    b.set_model("s", "qwen-2.5").unwrap();
    assert_eq!(
        b.session_info("s").unwrap().model.as_deref(),
        Some("qwen-2.5"),
        "setModel must update the model session_info surfaces"
    );
}

#[test]
fn session_info_missing_export_is_empty() {
    // A bare backend with no `sessionInfo` export reports no model, never an error.
    let vm = vm_with(r#"module.exports.default = { poll() { return []; } }"#);
    let b = JsChatBackend::new(vm, "local-shell");
    assert!(b.session_info("s").unwrap().model.is_none());
}

#[test]
fn session_info_context_round_trips_and_filters_invalid_context() {
    let vm = vm_with(
        r#"module.exports.default = {
             sessionInfo(sid) {
               if (sid === "valid") {
                 return {
                   model: "qwen-35b",
                   context: { used_tokens: 12000, window_tokens: 131072, compaction_threshold_tokens: 114688, cost_usd: null, source: "rotterdom" }
                 };
               }
               if (sid === "bad-threshold") {
                 return {
                   model: "qwen-35b",
                   context: { used_tokens: 12000, window_tokens: 131072, compaction_threshold_tokens: 0, cost_usd: null, source: "rotterdom" }
                 };
               }
               return {
                 model: "qwen-35b",
                 context: { used_tokens: 10000001, window_tokens: 131072, cost_usd: null, source: "rotterdom" }
               };
             }
           }"#,
    );
    let b = JsChatBackend::new(vm, "rotterdom");
    let valid = b.session_info("valid").unwrap();
    assert_eq!(valid.model.as_deref(), Some("qwen-35b"));
    let ctx = valid.context.expect("valid context must round-trip");
    assert_eq!(ctx.used_tokens, 12_000);
    assert_eq!(ctx.window_tokens, 131_072);
    assert_eq!(ctx.compaction_threshold_tokens, Some(114_688));
    assert_eq!(ctx.source, "rotterdom");

    for invalid_sid in ["bad-threshold", "bad-used"] {
        let info = b.session_info(invalid_sid).unwrap();
        assert_eq!(info.model.as_deref(), Some("qwen-35b"));
        assert!(
            info.context.is_none(),
            "invalid context for {invalid_sid} must be filtered out"
        );
    }
}

#[test]
fn set_model_missing_export_errors() {
    // A backend that cannot switch surfaces an error (command reports "unsupported").
    let vm = vm_with(r#"module.exports.default = { poll() { return []; } }"#);
    let b = JsChatBackend::new(vm, "local-shell");
    assert!(b.set_model("s", "m").is_err());
}

#[test]
fn host_environment_failure_refuses_session_before_plugin_code_runs() {
    use crate::host_traits::PluginHostCtx;
    use crate::js_runtime::host_compute::tests::AnalyticsHost;
    let mut host = AnalyticsHost::default();
    host.process_env_error = Some("storage unavailable".into());
    let host: Arc<dyn PluginHostCtx> = Arc::new(host);
    assert_eq!(
        host.tab_process_env("tab", "nonce"),
        Err("storage unavailable".into())
    );
    let vm = vm_with(
        "module.exports.default = { openSession() { throw new Error('plugin must not run'); } };",
    );
    assert!(vm.set_service(Arc::downgrade(&host)));
    let backend = JsChatBackend::new(vm, "test-chatbackend");
    let error = backend
        .open_session(json!({"tabId":"tab","bindingNonce":"nonce"}))
        .unwrap_err();
    assert!(matches!(error, ChatBackendError::Call(ref reason) if reason == "storage unavailable"));
}

#[test]
fn model_switch_mode_reflects_set_model_export_and_routes_to_plugin() {
    use crate::provider::ModelSwitchMode;

    let switchable = JsChatBackend::new(
        vm_with(
            r#"let active = "model-a";
               module.exports.default = {
                 setModel(sid, model) {
                   if (sid !== "s1") throw new Error("unknown session");
                   active = model;
                 },
                 sessionInfo(sid) {
                   return { model: active };
                 }
               };"#,
        ),
        "switchable-backend",
    );
    assert_eq!(switchable.model_switch(), ModelSwitchMode::Live);
    assert_eq!(switchable.describe().model_switch, ModelSwitchMode::Live);
    switchable.set_model("s1", "model-b").unwrap();
    assert_eq!(
        switchable.session_info("s1").unwrap().model.as_deref(),
        Some("model-b")
    );

    let fixed = JsChatBackend::new(
        vm_with(r#"module.exports.default = { poll() { return []; } };"#),
        "fixed-backend",
    );
    assert_eq!(fixed.model_switch(), ModelSwitchMode::Unsupported);
    assert_eq!(fixed.describe().model_switch, ModelSwitchMode::Unsupported);
    assert!(fixed.set_model("s1", "model-b").is_err());
}

#[test]
fn open_session_grants_host_workspace_read_and_conditional_write() {
    use crate::js_runtime::host_api::PluginSandbox;

    let tmp = tempfile::tempdir().unwrap();
    let ws = tmp.path().join("project-ws");
    std::fs::create_dir_all(&ws).unwrap();
    let existing = ws.join("note.txt");
    std::fs::write(&existing, "workspace-content").unwrap();
    let output = ws.join("written.txt");

    let src = r#"module.exports.default = {
        openSession(ctx) {
            return host.io.run((function* () {
                const cwd = ctx.identity.cwd;
                const read = yield { op: "readFile", path: ctx.config.existing };
                const allowed = yield { op: "projectWriteAllowed", root: cwd };
                const wrote = yield { op: "writeFileAtomic", path: ctx.config.output, contents: "ok" };
                return { sessionId: `${read}|${allowed}|${wrote}` };
            }).call(this));
        }
    };"#;

    for write_grant in [false, true] {
        let _ = std::fs::remove_file(&output);
        let sandbox = Arc::new(
            PluginSandbox::restricted(Vec::new(), Vec::new())
                .with_identity("workspace-probe")
                .with_project_roots(Vec::new(), Vec::new(), tmp.path().join("grants.yaml"))
                .with_project_write_grant(write_grant),
        );
        let vm = Arc::new(
            PluginVm::from_source_sandboxed("workspace-probe", src.to_string(), None, sandbox)
                .unwrap(),
        );
        let backend = JsChatBackend::new(vm, "workspace-probe");
        let session_id = backend
            .open_session(json!({
                "tabId": "tab-1",
                "identity": { "tabId": "tab-1", "cwd": ws.to_string_lossy() },
                "config": {
                    "existing": existing.to_string_lossy(),
                    "output": output.to_string_lossy()
                }
            }))
            .unwrap();
        assert_eq!(
            session_id,
            format!("workspace-content|{write_grant}|{write_grant}")
        );
        assert_eq!(output.exists(), write_grant);
    }
}

#[test]
fn session_calls_regrant_an_evicted_workspace_root() {
    use crate::js_runtime::host_api::PluginSandbox;

    let tmp = tempfile::tempdir().unwrap();
    let ws = tmp.path().join("project-ws");
    std::fs::create_dir_all(&ws).unwrap();
    let note = ws.join("note.txt");
    std::fs::write(&note, "workspace-content").unwrap();

    let src = r#"let notePath = "";
    module.exports.default = {
        openSession(ctx) { notePath = ctx.config.note; return { sessionId: "s1" }; },
        poll() {
            return host.io.run((function* () {
                const read = yield { op: "readFile", path: notePath };
                return { messages: [], cursor: String(read) };
            }).call(this));
        }
    };"#;
    let sandbox = Arc::new(
        PluginSandbox::restricted(Vec::new(), Vec::new())
            .with_identity("workspace-regrant")
            .with_project_roots(Vec::new(), Vec::new(), tmp.path().join("grants.yaml")),
    );
    let vm = Arc::new(
        PluginVm::from_source_sandboxed("workspace-regrant", src.to_string(), None, sandbox)
            .unwrap(),
    );
    let backend = JsChatBackend::new(vm.clone(), "workspace-regrant");
    backend
        .open_session(json!({
            "identity": { "tabId": "tab-1", "cwd": ws.to_string_lossy() },
            "config": { "note": note.to_string_lossy() }
        }))
        .unwrap();
    assert_eq!(
        backend.poll("s1", None).unwrap().cursor.as_deref(),
        Some("workspace-content")
    );

    for index in 0..40 {
        let other = tmp.path().join(format!("other-{index}"));
        std::fs::create_dir_all(&other).unwrap();
        vm.grant_tab_workspace(&other);
    }
    assert_eq!(
        backend.poll("s1", None).unwrap().cursor.as_deref(),
        Some("workspace-content"),
        "a session call must re-grant its cwd after other tabs evicted it"
    );
}

fn woken(wake: &tokio::sync::Notify) -> bool {
    tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap()
        .block_on(async {
            tokio::time::timeout(std::time::Duration::from_secs(5), wake.notified()).await
        })
        .is_ok()
}

#[test]
fn session_vms_isolate_each_session_and_close_only_their_own() {
    let vm = vm_with(
        r#"const sessions = {};
        module.exports.default = {
            openSession(ctx) { sessions[ctx.tabId] = []; return { sessionId: ctx.tabId }; },
            sendMessage(id, text) { sessions[id].push(text); return null; },
            poll(id) { return { messages: [], cursor: Object.keys(sessions).join(",") + ":" + sessions[id].length }; },
            closeSession(id) { delete sessions[id]; return null; }
        };"#,
    );
    let backend = JsChatBackend::new(vm.clone(), "isolated").with_session_vms();
    let a = backend.open_session(json!({ "tabId": "a" })).unwrap();
    let b = backend.open_session(json!({ "tabId": "b" })).unwrap();
    let vm_a = backend.session_runtime_identity(&a).unwrap();
    let vm_b = backend.session_runtime_identity(&b).unwrap();
    assert_ne!(vm_a, vm_b);
    assert!(vm_a != vm.runtime_identity() && vm_b != vm.runtime_identity());

    backend.send_message(&b, "hello").unwrap();
    assert!(
        woken(&backend.session_wake(&b).unwrap()),
        "a send wakes its session"
    );
    let cursor = |id: &str| backend.poll(id, None).unwrap().cursor.unwrap();
    assert_eq!(cursor(&a), "a:0", "each VM holds only its own session");
    assert_eq!(cursor(&b), "b:1");

    backend.close_session(&a).unwrap();
    assert!(backend.session_runtime_identity(&a).is_none());
    assert!(backend.session_wake(&a).is_none());
    assert_eq!(
        cursor(&b),
        "b:1",
        "closing a leaves b's VM and state intact"
    );
    assert_eq!(backend.session_runtime_identity(&b).unwrap(), vm_b);
}

#[test]
fn a_session_vm_refuses_a_session_id_another_session_owns() {
    let vm = vm_with(
        r#"module.exports.default = { openSession() { return { sessionId: "fixed" }; } };"#,
    );
    let backend = JsChatBackend::new(vm, "fixed-id").with_session_vms();
    let first = backend.open_session(json!({})).unwrap();
    let owner = backend.session_runtime_identity(&first).unwrap();
    assert!(backend.open_session(json!({})).is_err());
    assert_eq!(backend.session_runtime_identity(&first).unwrap(), owner);
}

#[test]
fn host_work_started_by_a_session_wakes_that_session() {
    let wake = Arc::new(tokio::sync::Notify::new());
    let (release, gate) = std::sync::mpsc::channel::<()>();
    let job = {
        let _scope = session::enter(None, wake.clone());
        super::super::host_exec::start_gated_job("session-wake", move || {
            let _ = gate.recv();
        })
    };
    release.send(()).unwrap();
    assert!(
        woken(&wake),
        "job completion must wake the session that started it"
    );
    let _ = super::super::host_exec::poll("session-wake", &job);
}

#[test]
fn cancel_turn_runs_on_the_owning_session_vm_and_wakes_its_poll_loop() {
    let vm = vm_with(
        r#"const running = {};
        module.exports.default = {
            openSession(ctx) { running[ctx.tabId] = true; return { sessionId: ctx.tabId }; },
            cancelTurn(id) { const was = running[id] === true; running[id] = false; return { cancelled: was }; },
            poll(id) { return { messages: [], cursor: String(running[id]) }; }
        };"#,
    );
    let backend = JsChatBackend::new(vm, "cancelling").with_session_vms();
    let a = backend.open_session(json!({ "tabId": "a" })).unwrap();
    let b = backend.open_session(json!({ "tabId": "b" })).unwrap();

    assert!(backend.cancel_turn(&a).unwrap());
    assert!(
        woken(&backend.session_wake(&a).unwrap()),
        "a cancel wakes its session poll loop"
    );
    let cursor = |id: &str| backend.poll(id, None).unwrap().cursor.unwrap();
    assert_eq!(cursor(&a), "false");
    assert_eq!(
        cursor(&b),
        "true",
        "cancel reaches only the owning session VM"
    );
    assert!(
        !backend.cancel_turn(&a).unwrap(),
        "an idle session reports nothing cancelled"
    );
}

#[test]
fn cancel_turn_without_export_reports_not_cancelled() {
    let backend = JsChatBackend::new(
        vm_with(r#"module.exports.default = { openSession() { return { sessionId: "s" }; } };"#),
        "no-cancel",
    );
    let session = backend.open_session(json!({})).unwrap();
    assert!(!backend.cancel_turn(&session).unwrap());
}

#[test]
fn cancel_turn_accepts_boolean_and_empty_results() {
    let refused = JsChatBackend::new(
        vm_with(r#"module.exports.default = { cancelTurn() { return false; } };"#),
        "cancel-flag",
    );
    assert!(!refused.cancel_turn("s").unwrap());
    let requested = JsChatBackend::new(
        vm_with(r#"module.exports.default = { cancelTurn() {} };"#),
        "cancel-unit",
    );
    assert!(requested.cancel_turn("s").unwrap());
    let failing = JsChatBackend::new(
        vm_with(r#"module.exports.default = { cancelTurn() { throw new Error("opaque"); } };"#),
        "cancel-error",
    );
    assert!(failing.cancel_turn("s").is_err());
}

#[test]
fn send_message_and_inbound_claims_forward_structured_attachments() {
    use crate::chatbackend_provider::inbound::*;
    let vm = vm_with(
        r#"const log = [];
        module.exports.default = {
            openSession() { return { sessionId: "s1" }; },
            sendMessage(id, text, attachments) {
                log.push({ kind: "send", argc: arguments.length, id, text, attachments: attachments ?? null });
            },
            inboundBoundary(id) {
                return { sessionId: id, bindingNonce: "n", boundaryId: "b1", run: 1, round: 0, kind: "idle", state: "ready" };
            },
            consumeInboundBoundary(id, req) {
                log.push({ kind: "inbound", id, claims: req.claims });
                return { sessionId: id, bindingNonce: req.bindingNonce, boundaryId: req.boundaryId, run: req.run, round: req.round, kind: req.kind, sendIds: req.claims.map(c => c.sendId), state: "consumed" };
            },
            inboundBoundaryStatus() { return null; },
            poll() { return { messages: [{ id: "1", type: "assistant", content: JSON.stringify(log) }], cursor: "1", done: true }; }
        };"#,
    );
    let backend = JsChatBackend::new(vm, "attach-bridge");
    let session = backend.open_session(json!({})).unwrap();
    let img = ChatAttachment {
        id: "attachment:/pad/inbox/pic.png".into(),
        mime_type: "image/png".into(),
        data: Some("cGl4ZWxz".into()),
        url: None,
        path: Some("/pad/inbox/pic.png".into()),
    };
    backend
        .send_message_with_attachments(&session, "plain", &[])
        .unwrap();
    backend
        .send_message_with_attachments(&session, "look", std::slice::from_ref(&img))
        .unwrap();
    let identity = backend
        .inbound_boundary(&session)
        .unwrap()
        .unwrap()
        .identity;
    backend
        .consume_inbound_boundary(
            &session,
            ConsumeInboundBoundary::new(
                &identity,
                vec![
                    InboundBoundaryClaim {
                        send_id: "u1".into(),
                        text: "no-attach".into(),
                        attachments: Vec::new(),
                    },
                    InboundBoundaryClaim {
                        send_id: "u2".into(),
                        text: "with-image".into(),
                        attachments: vec![img.clone()],
                    },
                ],
            ),
        )
        .unwrap();
    let polled = backend.poll(&session, None).unwrap();
    let log: serde_json::Value = serde_json::from_str(&polled.messages[0].content).unwrap();
    assert_eq!(log[0]["argc"], 2);
    assert!(log[0]["attachments"].is_null());
    assert_eq!(log[1]["argc"], 3);
    assert_eq!(log[1]["attachments"][0]["mimeType"], "image/png");
    assert_eq!(log[1]["attachments"][0]["data"], "cGl4ZWxz");
    assert_eq!(log[1]["attachments"][0]["path"], "/pad/inbox/pic.png");
    assert!(log[2]["claims"][0].get("attachments").is_none());
    assert_eq!(log[2]["claims"][1]["attachments"][0]["data"], "cGl4ZWxz");

    let oversized = ChatAttachment {
        data: Some("a".repeat(MAX_INBOUND_ATTACHMENT_BYTES + 1)),
        ..img
    };
    assert!(backend
        .send_message_with_attachments(&session, "too-big", &[oversized])
        .is_err());
}

#[test]
fn compact_session_bridges_manifest_capability_receipt_and_instructions() {
    let manifest: PluginManifest = serde_json::from_value(json!({
        "id": "compact-js",
        "version": "0.1.0",
        "hostIoJobs": true,
        "displayName": "Compact JS",
        "capabilities": { "chatBackend": { "spawnable": true, "compact": true } }
    }))
    .unwrap();
    let vm = vm_with(
        r#"const calls = [];
        module.exports.default = {
            openSession(ctx) { return { sessionId: ctx.tabId }; },
            compactSession(id, instructions) {
                calls.push({ id, argc: arguments.length, instructions: instructions ?? null });
                if (id === "foreign") return { sessionId: "other", compacted: true };
                if (id === "noop") return { sessionId: id, compacted: false };
                return { sessionId: id, compacted: true, summaryTokens: 420 };
            },
            poll() { return { messages: [{ id: "1", type: "assistant", content: JSON.stringify(calls) }], cursor: "1", done: true }; }
        };"#,
    );
    let backend = JsChatBackend::from_manifest(vm, &manifest).with_session_vms();
    assert!(backend.supports_compact());
    assert_eq!(
        backend.describe().compact_command.as_deref(),
        Some("/compact")
    );

    let session = backend.open_session(json!({ "tabId": "s1" })).unwrap();
    let receipt = backend.compact_session(&session, None).unwrap();
    assert_eq!(
        receipt,
        ChatBackendCompactReceipt {
            session_id: "s1".into(),
            compacted: true,
            summary_tokens: Some(420),
        }
    );
    assert!(woken(&backend.session_wake(&session).unwrap()));
    let with_note = backend
        .compact_session(&session, Some("keep decisions"))
        .unwrap();
    assert!(with_note.compacted);
    let noop = backend.compact_session("noop", None).unwrap();
    assert_eq!(
        noop,
        ChatBackendCompactReceipt {
            session_id: "noop".into(),
            compacted: false,
            summary_tokens: None,
        }
    );
    assert!(backend.compact_session("foreign", None).is_err());

    let polled = backend.poll(&session, None).unwrap();
    let calls: serde_json::Value = serde_json::from_str(&polled.messages[0].content).unwrap();
    assert_eq!(calls[0]["argc"], 1);
    assert_eq!(calls[1]["argc"], 2);
    assert_eq!(calls[1]["instructions"], "keep decisions");

    let missing_export =
        JsChatBackend::from_manifest(vm_with("module.exports.default = {};"), &manifest);
    assert!(!missing_export.supports_compact());
    assert_eq!(missing_export.describe().compact_command, None);
    assert!(missing_export.compact_session("s1", None).is_err());
}

#[test]
fn close_session_confirmed_reports_raw_reply_and_retire_session_drops_vm_without_reinvoking() {
    let source = r#"let calls = 0;
        module.exports.default = {
            openSession(ctx) { return { sessionId: ctx.tabId }; },
            closeSession() { calls += 1; },
            poll() { return { messages: [{ id: "1", type: "assistant", content: String(calls) }], cursor: "1", done: true }; }
        };"#;
    let shared = JsChatBackend::new(vm_with(source), "void-close-shared");
    let session = shared.open_session(json!({ "tabId": "s-void" })).unwrap();
    let err = shared
        .close_session_confirmed(
            &session,
            std::time::Instant::now() + std::time::Duration::from_secs(5),
        )
        .unwrap_err();
    assert!(err.to_string().contains("raw: null"), "{err}");
    shared.retire_session(&session);
    assert_eq!(
        shared.poll(&session, None).unwrap().messages[0].content,
        "1",
        "retire_session must not invoke closeSession a second time"
    );

    let isolated = JsChatBackend::new(vm_with(source), "void-close-isolated").with_session_vms();
    let iso_session = isolated.open_session(json!({ "tabId": "s-iso" })).unwrap();
    assert!(isolated.session_runtime_identity(&iso_session).is_some());
    assert!(isolated
        .close_session_confirmed(
            &iso_session,
            std::time::Instant::now() + std::time::Duration::from_secs(5),
        )
        .is_err());
    isolated.retire_session(&iso_session);
    assert!(isolated.session_runtime_identity(&iso_session).is_none());
}
