use super::super::*;
use super::{vm_with, woken};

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
