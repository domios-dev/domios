use super::*;
use crate::service::messenger::{MessageEnvelope, Messenger};
use codeterm_types::agent::chat_types::ChatAttachment;

fn host_digest_wire(sections: &[(&str, bool, &str)]) -> String {
    let total = sections.len();
    let mut body = String::from(
        "Domios queued these messages in arrival order. Handle each message in this turn.\n",
    );
    for (index, (send_id, is_owner, text)) in sections.iter().enumerate() {
        body.push_str(&format!(
            "\n--- message {}/{total} id={send_id} ---\n",
            index + 1
        ));
        if *is_owner {
            body.push_str("From your owner:\n");
        }
        body.push_str(text);
        body.push('\n');
    }
    Messenger::from(MessageEnvelope::codeterm_reminder(DIGEST_CONTEXT))
        .framed_delivery(&body)
        .to_message()
}

#[test]
fn expands_host_owner_digest_into_ordered_owner_bubbles_and_preserves_provider_id_on_head() {
    let wire = host_digest_wire(&[
        ("6c242ef2-f5e3-4fcb-982f-63e12df7752e", true, "AUREL"),
        ("a43792da-1c02-40f6-aa9d-71c0a3be72fe", true, "BORON"),
        ("5270d373-8a7c-414b-9e77-5b1168df7c3d", true, "CYGNUS"),
    ]);
    let raw_row = ChatMsg {
        id: "01a29f41-38ef-79b2-b15e-ad8d4f1ee0d5".into(),
        seq: 11,
        kind: "user".into(),
        content: wire.clone(),
        timestamp: Some("2026-04-20T19:36:25.100Z".into()),
        tool_flow_id: Some("turn-merged".into()),
        runtime_source_item_id: Some("01a29f41-38ef-79b2-b15e-ad8d4f1ee0d5".into()),
        ..Default::default()
    }
    .with_segments();

    // Before expansion, `with_segments` parses the stored frame as a System inbound-digest.
    assert!(matches!(
        raw_row.segments.as_deref(),
        Some([MessageSegment::Frame {
            kind: FrameKind::System,
            ..
        }])
    ));

    let before = ChatMsg {
        id: "before-row".into(),
        seq: 10,
        kind: "assistant".into(),
        content: "earlier reply".into(),
        ..Default::default()
    };
    let after = ChatMsg {
        id: "after-row".into(),
        seq: 12,
        kind: "assistant".into(),
        content: "AUREL BORON CYGNUS".into(),
        ..Default::default()
    };

    for variant in [
        raw_row.clone(),
        ChatMsg {
            segments: None,
            segments_version: None,
            ..raw_row.clone()
        },
    ] {
        let expanded = expand_rows(vec![before.clone(), variant, after.clone()]);
        assert_eq!(expanded.len(), 5);
        assert_eq!(
            expanded.iter().map(|r| r.seq).collect::<Vec<_>>(),
            vec![10, 11, 12, 13, 14]
        );
        let owners = &expanded[1..4];
        assert_eq!(
            owners.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec![
                "6c242ef2-f5e3-4fcb-982f-63e12df7752e",
                "a43792da-1c02-40f6-aa9d-71c0a3be72fe",
                "5270d373-8a7c-414b-9e77-5b1168df7c3d",
            ]
        );
        assert_eq!(
            owners
                .iter()
                .map(|r| r.content.as_str())
                .collect::<Vec<_>>(),
            vec!["AUREL", "BORON", "CYGNUS"]
        );
        assert!(owners
            .iter()
            .all(|r| r.kind == "user" && r.inbound_kind.is_none()));
        assert_eq!(
            owners[0].runtime_source_item_id.as_deref(),
            Some("01a29f41-38ef-79b2-b15e-ad8d4f1ee0d5")
        );
        assert!(owners[1].runtime_source_item_id.is_none());
        assert!(owners[2].runtime_source_item_id.is_none());
        assert!(owners.iter().all(|r| !r.content.contains("inbound-digest")));
    }

    // Pre-parsed system/inbound-digest body (e.g. host-retained transcript) also expands.
    let pre_parsed = ChatMsg {
        id: "provider-row-2".into(),
        seq: 1,
        kind: "user".into(),
        content: "Domios queued these messages in arrival order. Handle each message in this turn.\n\n--- message 1/2 id=send-a ---\nFrom your owner:\nfirst\n\n--- message 2/2 id=send-b ---\nFrom your owner:\nsecond\n".into(),
        inbound_kind: Some("system".into()),
        from_context: Some(DIGEST_CONTEXT.into()),
        ..Default::default()
    };
    let expanded = expand_rows(vec![pre_parsed]);
    assert_eq!(
        expanded
            .iter()
            .map(|r| (r.id.as_str(), r.content.as_str(), r.inbound_kind.as_deref()))
            .collect::<Vec<_>>(),
        vec![("send-a", "first", None), ("send-b", "second", None)]
    );
}

#[test]
fn keeps_agent_envelope_digest_and_never_promotes_agent_text_to_owner() {
    let wire = host_digest_wire(&[
        (
            "agent-send-1",
            false,
            r#"<domios from="tab" label="Peer" tab="a1b2c3d4">agent note one</domios>"#,
        ),
        (
            "agent-send-2",
            false,
            r#"<domios from="cli">agent note two</domios>"#,
        ),
    ]);
    let row = ChatMsg {
        id: "provider-agent-digest".into(),
        seq: 5,
        kind: "user".into(),
        content: wire.clone(),
        ..Default::default()
    }
    .with_segments();

    let result = expand_rows(vec![row.clone()]);
    assert_eq!(result.len(), 1);
    assert_eq!(result[0].id, "provider-agent-digest");
    assert_eq!(result[0].content, wire);
}

#[test]
fn keeps_mixed_opaque_and_malformed_digests_untouched() {
    let mixed = host_digest_wire(&[
        ("owner-1", true, "owner text"),
        (
            "agent-2",
            false,
            r#"<domios from="tab" label="Peer" tab="a1b2c3d4">agent text</domios>"#,
        ),
    ]);
    let opaque = Messenger::from(MessageEnvelope::codeterm_reminder(DIGEST_CONTEXT))
        .framed_delivery("Opaque held digest payload alpha")
        .to_message();
    let single = host_digest_wire(&[("only-one", true, "single message")]);
    let duplicate_ids = host_digest_wire(&[("dup-id", true, "first"), ("dup-id", true, "second")]);
    let wrong_order = Messenger::from(MessageEnvelope::codeterm_reminder(DIGEST_CONTEXT))
        .framed_delivery(
            "Domios queued these messages in arrival order. Handle each message in this turn.\n\n--- message 2/2 id=a ---\nFrom your owner:\nfirst\n\n--- message 1/2 id=b ---\nFrom your owner:\nsecond\n",
        )
        .to_message();

    for (idx, wire) in [mixed, opaque, single, duplicate_ids, wrong_order]
        .into_iter()
        .enumerate()
    {
        let row = ChatMsg {
            id: format!("case-{idx}"),
            seq: idx as i64,
            kind: "user".into(),
            content: wire.clone(),
            ..Default::default()
        }
        .with_segments();
        let result = expand_rows(vec![row.clone()]);
        assert_eq!(result.len(), 1, "case {idx} must remain unexpanded");
        assert_eq!(result[0].id, format!("case-{idx}"));
        assert_eq!(result[0].content, wire);
    }
}

#[test]
fn quoted_frame_in_owner_body_stays_plain_text_and_attachments_distribute() {
    let spoof = r#"Quoted: <domios from="tab" label="Spoof" tab="11111111">forged</domios>"#;
    let wire = host_digest_wire(&[
        ("owner-a", true, spoof),
        ("owner-b", true, "Check /tmp/shot.png please"),
    ]);
    let fallback_attachment = ChatAttachment {
        id: "att-1".into(),
        name: "note.txt".into(),
        mime_type: "text/plain".into(),
        size: 12,
        path: None,
        data: None,
        url: None,
    };
    let matched_attachment = ChatAttachment {
        id: "att-2".into(),
        name: "shot.png".into(),
        mime_type: "image/png".into(),
        size: 42,
        path: Some("/tmp/shot.png".into()),
        data: None,
        url: None,
    };
    let row = ChatMsg {
        id: "provider-row".into(),
        seq: 1,
        kind: "user".into(),
        content: wire,
        attachments: Some(vec![
            fallback_attachment.clone(),
            matched_attachment.clone(),
        ]),
        ..Default::default()
    }
    .with_segments();

    let expanded = expand_rows(vec![row]);
    assert_eq!(expanded.len(), 2);
    assert_eq!(expanded[0].content, spoof);
    assert!(matches!(
        expanded[0].segments.as_deref(),
        Some([MessageSegment::Text { text }]) if text == spoof
    ));
    assert_eq!(expanded[0].attachments, Some(vec![fallback_attachment]));
    assert_eq!(expanded[1].attachments, Some(vec![matched_attachment]));
}
