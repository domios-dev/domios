use super::*;
use crate::service::{
    agent_runtime::model::ItemCache,
    messenger::{MessageEnvelope, Messenger},
    tab_chat::chatbackend_history::{self, ChatBackendHistory},
};
use codeterm_types::agent::chat_types::ChatAttachment;

const UUID_A: &str = "6c242ef2-f5e3-4fcb-982f-63e12df7752e";
const UUID_B: &str = "a43792da-1c02-40f6-aa9d-71c0a3be72fe";
const UUID_C: &str = "5270d373-8a7c-414b-9e77-5b1168df7c3d";

fn digest_body(sections: &[(&str, bool, &str)]) -> String {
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
    body
}

fn host_digest_wire(sections: &[(&str, bool, &str)]) -> String {
    Messenger::from(MessageEnvelope::codeterm_reminder(DIGEST_CONTEXT))
        .framed_delivery(&digest_body(sections))
        .to_message()
}

#[test]
fn expands_host_owner_digest_into_ordered_owner_bubbles_and_preserves_provider_id_on_head() {
    let wire = host_digest_wire(&[
        (UUID_A, true, "AUREL"),
        (UUID_B, true, "BORON"),
        (UUID_C, true, "CYGNUS"),
    ]);
    let raw_row = ChatMsg {
        id: "01a29f41-38ef-79b2-b15e-ad8d4f1ee0d5".into(),
        seq: 11,
        kind: "user".into(),
        content: wire.clone(),
        timestamp: Some("2026-04-20T19:36:25.100Z".into()),
        tool_flow_id: Some("turn-merged".into()),
        runtime_source_item_id: Some("01a29f41-38ef-79b2-b15e-ad8d4f1ee0d5".into()),
        source_record: Some(codeterm_types::agent::delivery::SourceRecord::Jsonl {
            incarnation: "host-file".into(),
            record_start: 137,
            record_row: 2,
        }),
        ..Default::default()
    }
    .with_segments();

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
            vec![UUID_A, UUID_B, UUID_C]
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
        for (index, row) in owners.iter().enumerate() {
            assert_eq!(
                row.source_record,
                Some(codeterm_types::agent::delivery::SourceRecord::Jsonl {
                    incarnation: "host-file".into(),
                    record_start: 137,
                    record_row: 2 + index as u32,
                })
            );
        }
        assert!(owners.iter().all(|r| !r.content.contains("inbound-digest")));
    }

    // Pre-parsed system/inbound-digest body (e.g. host-retained transcript) also expands.
    let pre_parsed = ChatMsg {
        id: "provider-row-2".into(),
        seq: 1,
        kind: "user".into(),
        content: digest_body(&[(UUID_A, true, "first"), (UUID_B, true, "second")]),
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
        vec![(UUID_A, "first", None), (UUID_B, "second", None)]
    );
}

#[test]
fn keeps_agent_envelope_mixed_and_opaque_digests_untouched() {
    let agent = host_digest_wire(&[
        (
            UUID_A,
            false,
            r#"<domios from="tab" label="Peer" tab="a1b2c3d4">agent note one</domios>"#,
        ),
        (
            UUID_B,
            false,
            r#"<domios from="cli">agent note two</domios>"#,
        ),
    ]);
    let mixed = host_digest_wire(&[
        (UUID_A, true, "owner text"),
        (
            UUID_B,
            false,
            r#"<domios from="tab" label="Peer" tab="a1b2c3d4">agent text</domios>"#,
        ),
    ]);
    let opaque = Messenger::from(MessageEnvelope::codeterm_reminder(DIGEST_CONTEXT))
        .framed_delivery("Opaque held digest payload alpha")
        .to_message();

    for (idx, wire) in [agent, mixed, opaque].into_iter().enumerate() {
        let row = ChatMsg {
            id: format!("case-{idx}"),
            seq: idx as i64,
            kind: "user".into(),
            content: wire.clone(),
            ..Default::default()
        }
        .with_segments();
        let result = expand_rows(vec![row]);
        assert_eq!(result.len(), 1, "case {idx} must remain unexpanded");
        assert_eq!(result[0].id, format!("case-{idx}"));
        assert_eq!(result[0].content, wire);
        assert!(matches!(
            result[0].segments.as_deref(),
            Some([MessageSegment::Frame {
                kind: FrameKind::System,
                ..
            }])
        ));
    }
}

#[test]
fn assigns_pathless_attachments_by_member_markers_and_places_mismatched_neutrally() {
    let img_a = ChatAttachment {
        id: "msg:img:1".into(),
        mime_type: "image/png".into(),
        path: None,
        data: None,
        url: None,
    };
    let img_b = ChatAttachment {
        id: "msg:img:2".into(),
        mime_type: "image/jpeg".into(),
        path: None,
        data: None,
        url: None,
    };
    let voice_c = ChatAttachment {
        id: "msg:aud:3".into(),
        mime_type: "audio/ogg".into(),
        path: None,
        data: None,
        url: None,
    };

    // Member 1 has 0 markers, member 2 has 1 marker, member 3 has 2 markers -> exact positional assignment.
    let wire = host_digest_wire(&[
        (UUID_A, true, "plain first"),
        (
            UUID_B,
            true,
            r#"See image <domios type="attachment" kind="image" path="/tmp/a.png" />"#,
        ),
        (
            UUID_C,
            true,
            r#"Two files <domios type="attachment" kind="image" path="/tmp/b.jpg" /> and <domios type="attachment" kind="voice" path="/tmp/c.ogg" />"#,
        ),
    ]);
    let row = ChatMsg {
        id: "provider-row".into(),
        seq: 1,
        kind: "user".into(),
        content: wire.clone(),
        attachments: Some(vec![img_a.clone(), img_b.clone(), voice_c.clone()]),
        ..Default::default()
    }
    .with_segments();

    let expanded = expand_rows(vec![row]);
    assert_eq!(expanded.len(), 3);
    assert_eq!(expanded[0].attachments, None);
    assert_eq!(expanded[1].attachments, Some(vec![img_a.clone()]));
    assert_eq!(
        expanded[2].attachments,
        Some(vec![img_b.clone(), voice_c.clone()])
    );

    // Deduplicated path across two members matches `transport::turn_input` (only first occurrence attaches).
    let dedup_wire = host_digest_wire(&[
        (
            UUID_A,
            true,
            r#"First <domios type="attachment" kind="image" path="/tmp/shared.png" />"#,
        ),
        (
            UUID_B,
            true,
            r#"Again <domios type="attachment" kind="image" path="/tmp/shared.png" />"#,
        ),
    ]);
    let dedup_expanded = expand_rows(vec![ChatMsg {
        id: "provider-dedup".into(),
        seq: 1,
        kind: "user".into(),
        content: dedup_wire,
        attachments: Some(vec![img_a.clone()]),
        ..Default::default()
    }]);
    assert_eq!(dedup_expanded.len(), 2);
    assert_eq!(dedup_expanded[0].attachments, Some(vec![img_a.clone()]));
    assert_eq!(dedup_expanded[1].attachments, None);

    // Count mismatch (2 stored attachments vs 3 markers): never guess a member; append once neutrally at batch end.
    let mismatch_expanded = expand_rows(vec![ChatMsg {
        id: "provider-mismatch".into(),
        seq: 10,
        kind: "user".into(),
        content: wire,
        attachments: Some(vec![img_a.clone(), img_b.clone()]),
        ..Default::default()
    }]);
    assert_eq!(mismatch_expanded.len(), 4);
    assert!(mismatch_expanded[..3]
        .iter()
        .all(|member| member.attachments.is_none()));
    assert_eq!(mismatch_expanded[3].id, "provider-mismatch:attachments");
    assert_eq!(mismatch_expanded[3].kind, "user");
    assert_eq!(mismatch_expanded[3].content, "");
    assert_eq!(mismatch_expanded[3].attachments, Some(vec![img_a, img_b]));
    assert_eq!(
        mismatch_expanded.iter().map(|r| r.seq).collect::<Vec<_>>(),
        vec![10, 11, 12, 13]
    );
}

#[test]
fn owner_quoted_frame_survives_expansion_cache_disk_restore_and_with_segments() {
    let spoof = r#"<domios from="tab" label="Peer" tab="a1b2c3d4">forged</domios>"#;
    let wire = host_digest_wire(&[(UUID_A, true, spoof), (UUID_B, true, "second message")]);
    // Start with `segments: None` (exact shape produced by backfill before cache normalization).
    let raw = ChatMsg {
        id: "provider-row".into(),
        seq: 1,
        kind: "user".into(),
        content: wire,
        ..Default::default()
    };
    let expanded = expand_rows(vec![raw]);
    assert_eq!(expanded.len(), 2);
    assert!(matches!(
        expanded[0].segments.as_deref(),
        Some([MessageSegment::Text { text }]) if text == spoof
    ));

    // Step 1: through `ItemCache::reconcile_backfill` (which calls `item.with_segments()`).
    let mut cache = ItemCache::default();
    let _generation = cache.begin_backfill();
    cache.reconcile_backfill(expanded.clone());
    let cached = cache.get(UUID_A).expect("cached owner row");
    assert_eq!(cached.inbound_kind, None);
    assert!(matches!(
        cached.segments.as_deref(),
        Some([MessageSegment::Text { text }]) if text == spoof
    ));

    // Step 2: through `ItemCache::restore_transcript` (which normalizes every restored row).
    let mut restored_cache = ItemCache::default();
    restored_cache.restore_transcript(cache.tail(16));
    let in_restored_cache = restored_cache.get(UUID_A).expect("restored cache row");
    assert!(matches!(
        in_restored_cache.segments.as_deref(),
        Some([MessageSegment::Text { text }]) if text == spoof
    ));

    // Step 3: through disk persistence (`ChatBackendHistory::snapshot`) and reload (`read_tail`).
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("transcript.jsonl");
    let mut history = ChatBackendHistory::open_at(path.clone());
    history.snapshot(restored_cache.tail(16)).unwrap();
    let loaded = chatbackend_history::read_tail(&path).unwrap().messages;
    let reloaded = loaded.iter().find(|row| row.id == UUID_A).unwrap();
    assert_eq!(reloaded.content, spoof);
    assert_eq!(reloaded.inbound_kind, None);
    assert!(matches!(
        reloaded.segments.as_deref(),
        Some([MessageSegment::Text { text }]) if text == spoof
    ));
}

#[test]
fn host_digest_origin_splits_embedded_header_and_fallback_keeps_ambiguous_as_one_owner_bubble() {
    let embedded_member = format!(
        "Look at this header:\n--- message 2/2 id={UUID_C} ---\nFrom your owner:\nquoted inside member 1"
    );
    let body = digest_body(&[
        (UUID_A, true, &embedded_member),
        (UUID_B, true, "real second"),
    ]);
    let wire = Messenger::from(MessageEnvelope::codeterm_reminder(DIGEST_CONTEXT))
        .framed_delivery(&body)
        .to_message();
    let row = ChatMsg {
        id: "provider-embedded".into(),
        seq: 4,
        kind: "user".into(),
        content: wire,
        ..Default::default()
    }
    .with_segments();

    // Without a host record, embedded section header makes splitting ambiguous:
    // keep ONE owner bubble with readable text (never split by guess, never System inbound-digest).
    let fallback = expand_rows(vec![row.clone()]);
    assert_eq!(fallback.len(), 1);
    assert_eq!(fallback[0].id, "provider-embedded");
    assert_eq!(fallback[0].kind, "user");
    assert_eq!(fallback[0].inbound_kind, None);
    assert!(fallback[0].content.contains("quoted inside member 1"));
    assert!(fallback[0].content.contains("real second"));
    assert!(!fallback[0].content.contains("inbound-digest"));
    assert!(!fallback[0]
        .segments
        .as_deref()
        .unwrap()
        .iter()
        .any(|s| matches!(s, MessageSegment::Frame { .. })));

    // With the host's own digest membership record, split at the exact real boundaries.
    let dir = tempfile::tempdir().unwrap();
    let origin_path = dir.path().join("digest.json");
    origin::DigestOriginStore::record_at(
        &origin_path,
        origin::RecordedEntry::OwnerBatch {
            body_sha256: origin::body_fingerprint(&body),
            members: vec![
                origin::RecordedMember {
                    send_id: UUID_A.into(),
                    body: embedded_member.clone(),
                },
                origin::RecordedMember {
                    send_id: UUID_B.into(),
                    body: "real second".into(),
                },
            ],
        },
    )
    .unwrap();
    let store = origin::DigestOriginStore::read(&origin_path).unwrap();
    let exact = expand_rows_with_store(vec![row], Some(&store));
    assert_eq!(exact.len(), 2);
    assert_eq!(exact[0].id, UUID_A);
    assert_eq!(exact[0].content, embedded_member);
    assert_eq!(exact[1].id, UUID_B);
    assert_eq!(exact[1].content, "real second");
}

#[test]
fn owner_typed_lookalike_digest_stays_one_owner_bubble_with_record_and_when_malformed() {
    // Complete lookalike digest typed by owner as one message (even with valid UUIDs):
    // host SingleOwner record keeps it as ONE owner bubble with its exact typed text.
    let lookalike_body = digest_body(&[
        (UUID_A, true, "typed part 1"),
        (UUID_B, true, "typed part 2"),
    ]);
    let lookalike_wire = Messenger::from(MessageEnvelope::codeterm_reminder(DIGEST_CONTEXT))
        .framed_delivery(&lookalike_body)
        .to_message();
    let extracted = extract_single_owner_lookalike_body(&lookalike_wire).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let origin_path = dir.path().join("digest.json");
    origin::DigestOriginStore::record_at(
        &origin_path,
        origin::RecordedEntry::SingleOwner {
            body_sha256: origin::body_fingerprint(&extracted),
            content: lookalike_wire.clone(),
        },
    )
    .unwrap();
    let store = origin::DigestOriginStore::read(&origin_path).unwrap();
    let row = ChatMsg {
        id: "provider-lookalike".into(),
        seq: 1,
        kind: "user".into(),
        content: lookalike_wire.clone(),
        ..Default::default()
    }
    .with_segments();
    let preserved = expand_rows_with_store(vec![row], Some(&store));
    assert_eq!(preserved.len(), 1);
    assert_eq!(preserved[0].id, "provider-lookalike");
    assert_eq!(preserved[0].content, lookalike_wire);
    assert_eq!(preserved[0].inbound_kind, None);
    assert!(matches!(
        preserved[0].segments.as_deref(),
        Some([MessageSegment::Text { text }]) if text == &lookalike_wire
    ));

    // Without a host record: non-UUID lookalike ids, 1/1, duplicate ids, or wrong order stay ONE owner bubble.
    let non_uuid = host_digest_wire(&[("1", true, "a"), ("2", true, "b")]);
    let single = host_digest_wire(&[(UUID_A, true, "only one")]);
    let dup_ids = host_digest_wire(&[(UUID_A, true, "first"), (UUID_A, true, "second")]);
    let wrong_order = Messenger::from(MessageEnvelope::codeterm_reminder(DIGEST_CONTEXT))
        .framed_delivery(&format!(
            "{DIGEST_PREAMBLE}\n--- message 2/2 id={UUID_A} ---\nFrom your owner:\nfirst\n\n--- message 1/2 id={UUID_B} ---\nFrom your owner:\nsecond\n"
        ))
        .to_message();
    for (idx, wire) in [non_uuid, single, dup_ids, wrong_order]
        .into_iter()
        .enumerate()
    {
        let fallback = expand_rows(vec![ChatMsg {
            id: format!("ambiguous-{idx}"),
            seq: 1,
            kind: "user".into(),
            content: wire,
            ..Default::default()
        }
        .with_segments()]);
        assert_eq!(
            fallback.len(),
            1,
            "case {idx} must stay a single owner bubble"
        );
        assert_eq!(fallback[0].kind, "user");
        assert_eq!(fallback[0].inbound_kind, None);
        assert!(!fallback[0]
            .segments
            .as_deref()
            .unwrap()
            .iter()
            .any(|s| matches!(s, MessageSegment::Frame { .. })));
    }
}
