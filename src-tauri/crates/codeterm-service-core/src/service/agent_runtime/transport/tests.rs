use crate::service::chat_send_transaction::{ChatSendLedger, ChatSendState, SendLiveBinding};
use codeterm_plugin::agent_runtime::{
    validate_runtime_size, ClaimedSend, RuntimeContext, RuntimeOperation, TurnInput,
};

fn prepare_turn_input(input: TurnInput) -> Result<TurnInput, super::RuntimeFailure> {
    super::prepare_turn_input(input, false)
}

#[test]
fn neighbor_reply_guidance_uses_the_bound_transport_for_each_access_level() {
    use crate::service::messenger::{AgentInput, InputProvenance, Messenger};
    use codeterm_plugin::agent_runtime::*;

    let friendship = "a".repeat(64);
    let question = "b".repeat(32);
    let stale = "opaque previous reply hint";
    let current = "C:/current-server/codeterm.exe";
    let retained = format!("<domios from=\"neighbor\" friendship=\"{friendship}\" message=\"{question}\" kind=\"question\">opaque body &lt;tip&gt; <tip>{stale}</tip></domios>");
    let restore = || {
        AgentInput::Framed(
            Messenger::restore_framed_delivery(&retained)
                .unwrap()
                .with_provenance(InputProvenance::Neighbor),
        )
    };
    let mut restored = RuntimeContext {
        tab_id: "own".into(),
        binding_nonce: "new-nonce".into(),
        epoch: 4,
        cwd: "C:/friend".into(),
        thread_id: Some("restored".into()),
        ..Default::default()
    };
    let policy = RestrictedCliPolicy {
        tab_id: restored.tab_id.clone(),
        binding_nonce: restored.binding_nonce.clone(),
        epoch: restored.epoch,
        cwd: restored.cwd.clone(),
        metadata_directory: ".fixture".into(),
        executable: current.into(),
        executable_sha256: "a".repeat(64),
        config_sha256: "b".repeat(64),
        rule_sha256: "c".repeat(64),
        split_windows_roots: Some(true),
    };
    let filename = format!("neighbor-reply-{question}.txt");
    for (mode, executable, restricted_cli) in [
        ("full-access", "domios", None),
        ("workspace-write", current, Some(policy)),
    ] {
        restored.settings.mode = Some(mode.into());
        restored.restricted_cli = restricted_cli;
        let direct = super::bound_turn_input(&mut restore(), &restored).unwrap();
        let frame = codeterm_wire::domios::parse_message(&direct.text).unwrap();
        assert_eq!(frame.body, "opaque body &lt;tip&gt;");
        assert!(direct.text.contains("CODETERM_PAD_DIR"));
        assert!(direct.text.contains(&format!(
            "{executable} account neighbors send '{friendship}' --kind answer --in-reply-to '{question}' --from-pad '{filename}'"
        )));
        assert!(!direct.text.contains(stale));
        assert!(!direct.text.contains(NEIGHBOR_REPLY_MCP_NAME));
        assert!(direct.attachments.is_empty());
    }
    restored.settings.mode = Some("read-only-with-writable-roots".into());
    restored.restricted_cli = None;
    for (mode, cli) in [
        ("read-only-with-writable-roots", current),
        ("workspace-write", "/private/tmp/current-server/codeterm"),
    ] {
        restored.settings.mode = Some(mode.into());
        restored.host_mcp = Some(RuntimeHostMcp {
            name: NEIGHBOR_REPLY_MCP_NAME.into(),
            command: cli.into(),
            args: vec![],
            env: std::collections::BTreeMap::from([(
                NEIGHBOR_REPLY_FRIENDSHIP_ENV.into(),
                friendship.clone(),
            )]),
            http: None,
        });
        let scoped = super::bound_turn_input(&mut restore(), &restored).unwrap();
        let frame = codeterm_wire::domios::parse_message(&scoped.text).unwrap();
        assert_eq!(frame.body, "opaque body &lt;tip&gt;");
        assert!(scoped.text.contains(&format!(
            "{NEIGHBOR_REPLY_MCP_TOOL} tool on {NEIGHBOR_REPLY_MCP_NAME}"
        )));
        assert!(scoped.text.contains(&format!("in_reply_to={question}")));
        assert!(!scoped.text.contains("account neighbors"));
        assert!(!scoped.text.contains("CODETERM_PAD_DIR"));
        assert!(!scoped.text.contains(stale));
        assert!(scoped.attachments.is_empty());
    }
}

#[test]
fn visible_preflight_reason_preserves_nonterminal_hold_classification() {
    let error = super::before_write(
        "own",
        super::RuntimeFailure::Refused("opaque reason".into()),
    );
    assert!(error
        .to_string()
        .contains("runtime_preflight_before_write: "));
    assert!(error.to_string().contains("opaque reason"));
    assert!(!super::rejected_before_write(&error));
}
#[test]
fn uncertain_handoff_cannot_replay_after_recovery_and_only_own_live_evidence_delivers() {
    let ledger = ChatSendLedger::default();
    let pending = ledger.try_start("tab", "opaque payload", None).unwrap();
    let bound = SendLiveBinding {
        session_id: Some("thread".into()),
        binding_nonce: Some("nonce".into()),
    };
    assert!(ledger.bind_rpc_send(&pending.send_id, bound.clone()));
    ledger.mark_rpc_uncertain(&pending.send_id);
    assert!(!ledger.bind_rpc_send(&pending.send_id, bound));
    assert!(ledger
        .confirm_rpc_send(
            "other-tab",
            "thread",
            "nonce",
            &pending.send_id,
            Some("provider-item")
        )
        .is_none());
    assert!(ledger
        .confirm_rpc_send(
            "tab",
            "other-thread",
            "nonce",
            &pending.send_id,
            Some("provider-item")
        )
        .is_none());
    assert!(ledger
        .confirm_rpc_send(
            "tab",
            "thread",
            "old-nonce",
            &pending.send_id,
            Some("provider-item")
        )
        .is_none());
    assert!(ledger
        .confirm_rpc_send(
            "tab",
            "thread",
            "nonce",
            &pending.send_id,
            Some("provider-item")
        )
        .is_some());
    assert_eq!(
        ledger.status(&pending.send_id).unwrap().state,
        ChatSendState::Sent
    );
    ledger.finish(&pending.send_id, Err("late pipe failure".into()));
    assert_eq!(
        ledger.status(&pending.send_id).unwrap().state,
        ChatSendState::Sent
    );
}
#[test]
fn acceptance_is_written_and_never_fabricates_delivery() {
    let ledger = ChatSendLedger::default();
    let pending = ledger.try_start("tab", "opaque payload", None).unwrap();
    assert!(ledger.bind_rpc_send(
        &pending.send_id,
        SendLiveBinding {
            session_id: Some("thread".into()),
            binding_nonce: Some("nonce".into())
        }
    ));
    ledger.mark_rpc_accepted(&pending.send_id);
    assert_eq!(
        ledger.status(&pending.send_id).unwrap().state,
        ChatSendState::Written
    );
}

#[test]
fn runtime_turn_input_leaves_all_attachment_paths_in_text_without_payload_entries() {
    let message = concat!(
        "<domios from=tab>owner: ",
        "describe <domios type=\"attachment\" kind=\"image\" path=\"C:/images/a&amp;b.jpg\" /> ",
        "listen <domios type=\"attachment\" kind=\"voice\" path=\"C:/audio/note.ogg\" /> ",
        "read <domios type=\"attachment\" kind=\"file\" path=\"/work/spec.pdf\" />",
        "</domios>"
    );
    let input = super::turn_input(message);
    assert_eq!(input.text, message);
    assert!(input.attachments.is_empty());

    let prepared = prepare_turn_input(input).unwrap();
    assert_eq!(prepared.text, message);
    assert!(prepared.attachments.is_empty());
}

#[test]
fn three_nine_megabyte_screenshots_travel_as_paths_only_with_no_bytes() {
    let dir = tempfile::tempdir().unwrap();
    let mut text = String::from("inspect");
    let mut expected_paths = Vec::new();
    for index in 0..3 {
        let path = dir.path().join(format!("Screenshot {index} 1739x1639.png"));
        std::fs::write(&path, vec![0x89u8; 9 * 1024 * 1024]).unwrap();
        let display = path.to_string_lossy().into_owned();
        text.push_str(&format!(
            " <domios type=\"attachment\" kind=\"image\" path=\"{display}\" label=\"image{}\" />",
            index + 1
        ));
        expected_paths.push(display);
    }

    let input = prepare_turn_input(super::turn_input(&text)).unwrap();
    assert_eq!(input.text, text);
    assert!(input.attachments.is_empty());
    for expected in &expected_paths {
        assert!(input.text.contains(expected));
    }

    for active_turn_id in [None, Some("active".to_string())] {
        let context = RuntimeContext {
            thread_id: Some("own".into()),
            active_turn_id: active_turn_id.clone(),
            claimed_sends: vec![ClaimedSend {
                send_id: "send".into(),
                thread_id: "own".into(),
                input: input.clone(),
            }],
            ..Default::default()
        };
        let operation = RuntimeOperation::SubmitTurn {
            thread_id: "own".into(),
            active_turn_id,
            send_id: "send".into(),
            input: input.clone(),
            settings: Default::default(),
        };
        let wire = serde_json::to_vec(&(&context, &operation)).unwrap();
        assert!(
            wire.len() < 8 * 1024,
            "path-only payload with three 9 MB screenshots should be tiny, got {} bytes",
            wire.len()
        );
        validate_runtime_size(
            &serde_json::json!([context, operation]),
            super::MAX_RUNTIME_VALUE_BYTES,
        )
        .unwrap();
    }
}

#[test]
fn data_only_attachment_stages_to_chat_bucket_and_becomes_path_tag() {
    use base64::{prelude::BASE64_STANDARD, Engine};
    use codeterm_types::agent::chat_types::ChatAttachment;
    use codeterm_wire::envelope::{parse_envelope, MessageSegment};

    let raw_png = b"\x89PNG\r\n\x1a\npaste-bytes";
    let encoded = format!("data:image/png;base64,{}", BASE64_STANDARD.encode(raw_png));
    let staging = tempfile::tempdir().unwrap();
    let prepared = super::image_input::prepare_turn_input_in(
        TurnInput {
            text: "from phone".into(),
            attachments: vec![ChatAttachment {
                id: "paste-1".into(),
                mime_type: "image/png".into(),
                data: Some(encoded),
                url: None,
                path: None,
            }],
        },
        false,
        staging.path(),
    )
    .unwrap();

    assert!(prepared.attachments.is_empty());
    let staged_paths: Vec<(String, String)> = parse_envelope(&prepared.text)
        .into_iter()
        .filter_map(|segment| match segment {
            MessageSegment::Attachment { kind, path, .. } => Some((kind, path)),
            _ => None,
        })
        .collect();
    assert_eq!(staged_paths.len(), 1);
    assert_eq!(staged_paths[0].0, "image");
    let staged = std::path::PathBuf::from(&staged_paths[0].1);
    assert_eq!(staged.parent(), Some(staging.path()));
    assert_eq!(staged.extension().and_then(|e| e.to_str()), Some("png"));
    assert_eq!(std::fs::read(&staged).unwrap(), raw_png);
    staging.close().unwrap();

    // A path-backed attachment carrying redundant bytes drops the bytes and keeps only its path tag.
    let dir = tempfile::tempdir().unwrap();
    let pdf_path = dir.path().join("report.pdf");
    std::fs::write(&pdf_path, b"%PDF-1.7").unwrap();
    let pdf_str = pdf_path.to_string_lossy().into_owned();
    let path_only = prepare_turn_input(TurnInput {
        text: "inspect".into(),
        attachments: vec![ChatAttachment {
            id: "pdf-1".into(),
            mime_type: "application/pdf".into(),
            data: Some(BASE64_STANDARD.encode(b"%PDF-1.7")),
            url: None,
            path: Some(pdf_str.clone()),
        }],
    })
    .unwrap();
    assert!(path_only.attachments.is_empty());
    assert!(path_only.text.contains(&pdf_str));

    // A missing structured path attachment is refused before delivery.
    let missing = prepare_turn_input(TurnInput {
        text: "inspect".into(),
        attachments: vec![ChatAttachment {
            id: "missing-1".into(),
            mime_type: "application/pdf".into(),
            data: None,
            url: None,
            path: Some(
                dir.path()
                    .join("missing.pdf")
                    .to_string_lossy()
                    .into_owned(),
            ),
        }],
    });
    assert!(missing.is_err());

    let bad = prepare_turn_input(TurnInput {
        text: "bad".into(),
        attachments: vec![ChatAttachment {
            id: "empty".into(),
            mime_type: "image/png".into(),
            data: None,
            url: None,
            path: None,
        }],
    });
    assert!(bad.is_err());
}

#[test]
fn local_image_paths_capability_populates_path_only_image_descriptors_from_envelope() {
    use base64::{prelude::BASE64_STANDARD, Engine};
    use codeterm_plugin::chatbackend_provider::inbound::MAX_INBOUND_ATTACHMENTS;
    use codeterm_types::agent::chat_types::ChatAttachment;

    let dir = tempfile::tempdir().unwrap();
    let subdir = dir.path().join("Андрей My Screenshots");
    std::fs::create_dir_all(&subdir).unwrap();
    let cyrillic_file = subdir.join("a & b.png");
    let second_file = dir.path().join("second.jpg");
    let vanished_file = dir.path().join("vanished-in-queue.jpg");
    std::fs::write(&cyrillic_file, b"png").unwrap();
    std::fs::write(&second_file, b"jpg").unwrap();

    let cyrillic = cyrillic_file.to_string_lossy().into_owned();
    let escaped = cyrillic.replace('&', "&amp;");
    let second = second_file.to_string_lossy().into_owned();
    let vanished = vanished_file.to_string_lossy().into_owned();

    // 1. Digest rows (owner + routed frame), Cyrillic/spaces/entity unescaping, duplicates,
    //    and a vanished queued picture: turn still sends, vanished file gets no localImage while
    //    its tag stays in text and the other existing pictures stay.
    let digest = format!(
        concat!(
            "<domios from=\"system\" context=\"inbound-digest\">\n",
            "Domios queued these messages in arrival order.\n\n",
            "--- message 1/2 id=m1 ---\n",
            "From your owner:\n",
            "First <domios type=\"attachment\" kind=\"image\" path=\"{escaped}\" label=\"image1\" /> ",
            "Dup <domios type=\"attachment\" kind=\"image\" path=\"{escaped}\" /> ",
            "Gone <domios type=\"attachment\" kind=\"image\" path=\"{vanished}\" /> ",
            "PDF <domios type=\"attachment\" kind=\"file\" path=\"/work/spec.pdf\" /> ",
            "Voice <domios type=\"attachment\" kind=\"voice\" path=\"/tmp/note.ogg\" />\n\n",
            "--- message 2/2 id=m2 ---\n",
            "<domios from=\"telegram\" user=\"42\">Second ",
            "<domios type=\"attachment\" kind=\"image\" path=\"{second}\" />",
            "<tip>reply</tip></domios>\n",
            "</domios>"
        ),
        escaped = escaped,
        vanished = vanished,
        second = second,
    );

    let path_input = super::prepare_turn_input(super::turn_input(&digest), true).unwrap();
    assert_eq!(path_input.text, digest);
    assert!(path_input.text.contains(&vanished));
    assert_eq!(
        path_input.attachments,
        vec![
            ChatAttachment {
                id: format!("attachment:{cyrillic}"),
                mime_type: "image/png".into(),
                data: None,
                url: None,
                path: Some(cyrillic.clone()),
            },
            ChatAttachment {
                id: format!("attachment:{second}"),
                mime_type: "image/jpeg".into(),
                data: None,
                url: None,
                path: Some(second.clone()),
            },
        ]
    );

    // ClaimedSend and submit_operation carry the same descriptors for new turns, steers, and digests.
    for active_turn_id in [None, Some("active".to_string())] {
        let context = RuntimeContext {
            thread_id: Some("own".into()),
            active_turn_id: active_turn_id.clone(),
            ..Default::default()
        };
        let claim = ClaimedSend {
            send_id: "send-digest".into(),
            thread_id: "own".into(),
            input: path_input.clone(),
        };
        let op = super::submit_operation(&context, "own", "send-digest", path_input.clone());
        let RuntimeOperation::SubmitTurn {
            input: op_input, ..
        } = op
        else {
            panic!("expected SubmitTurn");
        };
        assert_eq!(claim.input.attachments, op_input.attachments);
    }

    // Other providers (local_image_paths = false) keep attachments empty.
    let other_input = super::prepare_turn_input(super::turn_input(&digest), false).unwrap();
    assert_eq!(other_input.text, digest);
    assert!(other_input.attachments.is_empty());

    // 2. Neighbor frames, quoted/code/context spans, non-image kinds, and directories are excluded
    //    even when the referenced files exist on disk.
    let mk = |name: &str| {
        let p = dir.path().join(name);
        std::fs::write(&p, b"img").unwrap();
        p.to_string_lossy().into_owned()
    };
    let neighbor_img = mk("neighbor.png");
    let fenced_img = mk("fenced.png");
    let inline_img = mk("inline.png");
    let blockquote_img = mk("blockquote.png");
    let quoted_img = mk("quoted.png");
    let kept_img = mk("kept.webp");
    let dir_str = subdir.to_string_lossy().into_owned();
    let excluded = format!(
        concat!(
            "<domios from=\"neighbor\" peer=\"ext\">",
            "<domios type=\"attachment\" kind=\"image\" path=\"{neighbor_img}\" />",
            "</domios>\n",
            "```\n<domios type=\"attachment\" kind=\"image\" path=\"{fenced_img}\" />\n```\n",
            "`<domios type=\"attachment\" kind=\"image\" path=\"{inline_img}\" />`\n",
            "> <domios type=\"attachment\" kind=\"image\" path=\"{blockquote_img}\" />\n",
            "<quoted-context><domios type=\"attachment\" kind=\"image\" path=\"{quoted_img}\" /></quoted-context>\n",
            "<domios type=\"attachment\" kind=\"image\" path=\"{dir_str}\" />\n",
            "<domios type=\"attachment\" kind=\"folder\" path=\"{dir_str}\" />\n",
            "<domios type=\"attachment\" kind=\"quote\" path=\"{kept_img}\" reply=\"m1\" excerpt=\"hi\" />\n",
            "Real <domios type=\"attachment\" kind=\"image\" path=\"{kept_img}\" />"
        ),
        neighbor_img = neighbor_img,
        fenced_img = fenced_img,
        inline_img = inline_img,
        blockquote_img = blockquote_img,
        quoted_img = quoted_img,
        dir_str = dir_str,
        kept_img = kept_img,
    );
    let filtered = super::prepare_turn_input(super::turn_input(&excluded), true).unwrap();
    assert_eq!(filtered.attachments.len(), 1);
    assert_eq!(
        filtered.attachments[0].path.as_deref(),
        Some(kept_img.as_str())
    );
    assert_eq!(filtered.attachments[0].mime_type, "image/webp");
    assert!(filtered.attachments[0].data.is_none());
    assert!(filtered.attachments[0].url.is_none());

    // 3. Capped at MAX_INBOUND_ATTACHMENTS in first-seen order.
    let many_paths: Vec<String> = (0..MAX_INBOUND_ATTACHMENTS + 4)
        .map(|i| mk(&format!("img-{i}.png")))
        .collect();
    let many = many_paths
        .iter()
        .map(|p| format!("<domios type=\"attachment\" kind=\"image\" path=\"{p}\" />"))
        .collect::<Vec<_>>()
        .join(" ");
    let capped = super::prepare_turn_input(super::turn_input(&many), true).unwrap();
    assert_eq!(capped.attachments.len(), MAX_INBOUND_ATTACHMENTS);
    assert_eq!(
        capped.attachments[0].path.as_deref(),
        Some(many_paths[0].as_str())
    );
    assert_eq!(
        capped.attachments[MAX_INBOUND_ATTACHMENTS - 1]
            .path
            .as_deref(),
        Some(many_paths[MAX_INBOUND_ATTACHMENTS - 1].as_str())
    );

    let raw_png = b"\x89PNG\r\n\x1a\nstaged-picture";
    let staging_dir = dir.path().join("staging");
    let staged = super::image_input::prepare_turn_input_in(
        TurnInput {
            text: "from phone".into(),
            attachments: vec![ChatAttachment {
                id: "paste-picture".into(),
                mime_type: "image/png".into(),
                data: Some(BASE64_STANDARD.encode(raw_png)),
                url: None,
                path: None,
            }],
        },
        true,
        &staging_dir,
    )
    .unwrap();
    assert_eq!(staged.attachments.len(), 1);
    assert!(staged.attachments[0].data.is_none());
    assert!(staged.attachments[0].url.is_none());
    let staged_path = staged.attachments[0].path.as_deref().unwrap();
    assert!(staged.text.contains(staged_path));
    assert_eq!(
        std::path::Path::new(staged_path).parent(),
        Some(staging_dir.as_path())
    );
    assert_eq!(std::fs::read(staged_path).unwrap(), raw_png);
    dir.close().unwrap();
}

mod inline_images;

#[test]
fn detects_sign_in_required_launch_errors() {
    assert!(super::is_sign_in_required_launch_error(
        "Runtime tab 961f8af1 degraded: Sign-in required"
    ));
    assert!(!super::is_sign_in_required_launch_error(
        "Runtime tab 961f8af1 degraded: Pipe closed"
    ));
}
