use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::agent::chat_types::{MessageBlock, RichMessage, SessionDelta};
use crate::agent::provider::{AgentLaunchParams, AgentProvider, ReadinessStrategy, TaskDelivery};
use crate::multiplexer::state::MultiplexerState;
use crate::service::chat_send_transaction::{
    ChatSendState, MatchedRow, SendLiveBinding, SendRowClaim, SourceRecord, SourceRowRef,
};
use crate::service::pending_delivery_payloads::user_sends::{
    PreparedUserBody, UserSendAuthority, UserSendRecord,
};
use crate::service::tab_chat::registry;
use crate::service::test_fixture::ServiceFixture;

struct SyntheticRestoreProvider;

impl AgentProvider for SyntheticRestoreProvider {
    fn id(&self) -> &str {
        "claude-restore-test"
    }

    fn display_name(&self) -> &str {
        "claude-restore-test"
    }

    fn build_launch_command(&self, _: &AgentLaunchParams) -> String {
        String::new()
    }

    fn readiness_strategy(&self) -> ReadinessStrategy {
        ReadinessStrategy::FixedDelay {
            duration: Duration::ZERO,
        }
    }

    fn task_delivery(&self) -> TaskDelivery {
        TaskDelivery::PtyInput
    }

    fn detect_from_title(&self, _: &str) -> bool {
        false
    }

    fn detect_from_output(&self, _: &str) -> bool {
        false
    }

    fn session_file_path(&self, cwd: &str, session: &str) -> Option<PathBuf> {
        Some(Path::new(cwd).join(format!("{session}.jsonl")))
    }

    fn session_jsonl_path(&self, cwd: &str, session: &str) -> Option<PathBuf> {
        self.session_file_path(cwd, session)
    }

    fn detect_session_id(&self, _: &str, _: &[String], _: Option<Duration>) -> Option<String> {
        None
    }

    fn build_resume_command(&self, _: &str, _: bool) -> Option<String> {
        None
    }

    fn parse_session_delta(&self, path: &Path, from: u64) -> SessionDelta {
        self.parse_session_delta_bounded(
            path,
            from,
            codeterm_plugin::jsonl_window::DELTA_CHUNK_BYTES,
        )
        .unwrap_or(SessionDelta {
            new_offset: from,
            messages: Vec::new(),
        })
    }

    fn parse_session_delta_bounded(
        &self,
        path: &Path,
        from: u64,
        budget: u64,
    ) -> Option<SessionDelta> {
        let chunk =
            codeterm_plugin::jsonl_window::read_records_from(path, from, budget.max(1)).ok()?;
        let mut offset = from;
        let mut messages = Vec::new();
        for line in chunk.bytes.split_inclusive(|byte| *byte == b'\n') {
            let record: serde_json::Value = serde_json::from_slice(line).ok()?;
            messages.push(RichMessage {
                role: record["role"].as_str().unwrap_or("user").into(),
                uuid: record["uuid"].as_str().map(str::to_owned),
                blocks: vec![MessageBlock {
                    kind: "text".into(),
                    data: serde_json::json!({ "text": record["text"] }),
                }],
                record_start: Some(offset),
                record_row: record["record_row"].as_u64().unwrap_or(0) as u32,
                ..Default::default()
            });
            offset += line.len() as u64;
        }
        Some(SessionDelta {
            new_offset: chunk.new_offset,
            messages,
        })
    }
}

fn write_rows(path: &Path, rows: &[(&str, &str, &str)]) -> Vec<u64> {
    let mut body = String::new();
    let mut offsets = Vec::with_capacity(rows.len());
    for (uuid, role, text) in rows {
        offsets.push(body.len() as u64);
        body.push_str(&format!(
            "{}\n",
            serde_json::json!({ "uuid": uuid, "role": role, "text": text })
        ));
    }
    std::fs::write(path, body).unwrap();
    offsets
}

fn make_mux(cwd: &str, session_id: &str) -> (MultiplexerState, String) {
    let (mut mux, tab_id) = MultiplexerState::new();
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_type = Some("claude-restore-test".into());
        tab.agent_session_id = Some(session_id.into());
        tab.session_binding_nonce = Some("nonce-1".into());
        tab.cwd = Some(cwd.into());
    }
    (mux, tab_id)
}

fn make_fixture(data_dir: &Path, mux: MultiplexerState) -> ServiceFixture {
    let fixture = ServiceFixture::new_at(mux, data_dir);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(SyntheticRestoreProvider));
    fixture
}

fn persist_delivered_send(
    fixture: &ServiceFixture,
    tab_id: &str,
    session_id: &str,
    seq: u64,
    token: &str,
    text: &str,
    keep_body_lease: bool,
    incarnation: &str,
    record_start: u64,
    record_row: u32,
    ordinal: u32,
) -> (String, SendRowClaim) {
    let store = &fixture.service.pending_delivery_payloads.user_sends;
    let authority = UserSendAuthority {
        tab_id: tab_id.into(),
        pty_id: Some("pty-1".into()),
        binding_nonce: "nonce-1".into(),
        pty_session_generation: Some(1),
        provider_id: "claude-restore-test".into(),
        session_id: Some(session_id.into()),
        observed_session_id: Some(session_id.into()),
        prelaunch: false,
    };
    let send_id = uuid::Uuid::new_v4().to_string();
    let reservation = store
        .reserve(authority, Some(token.into()), || (send_id.clone(), seq))
        .unwrap();
    let body = keep_body_lease.then(|| PreparedUserBody {
        returned_path: PathBuf::from(format!("body-{seq}.txt")),
        bytes: text.as_bytes().to_vec(),
    });
    let record: UserSendRecord = store.admit(&reservation, text, text, body).unwrap();
    assert!(store.claim(&record, session_id).unwrap());
    store.finish_handoff(&record, false).unwrap();
    assert!(store.complete(&record).unwrap());
    store
        .record_delivered(tab_id, std::slice::from_ref(&send_id))
        .unwrap();
    let claim = SendRowClaim {
        send_id: send_id.clone(),
        tab_id: tab_id.into(),
        client_token: Some(token.into()),
        ledger_sequence: seq,
        matched_row: MatchedRow {
            source: SourceRowRef {
                source_session_id: session_id.into(),
                record: SourceRecord::Jsonl {
                    incarnation: incarnation.into(),
                    record_start,
                    record_row,
                },
            },
            ordinal,
        },
    };
    store
        .record_source_claims(tab_id, std::slice::from_ref(&claim))
        .unwrap();
    (send_id, claim)
}

#[test]
fn salted_125_claim_reproves_and_stores_durable_id_after_restart() {
    let root = tempfile::tempdir().unwrap();
    let data_dir = root.path().join("data");
    let cwd = root.path().to_string_lossy().into_owned();
    let session_path = root.path().join("sess-1.jsonl");
    let offsets = write_rows(
        &session_path,
        &[
            ("u1", "user", "hello after restart"),
            ("a1", "assistant", "hi"),
        ],
    );
    let durable = registry::durable_file_identity(&session_path)
        .unwrap()
        .into_string();
    let salted_125 = registry::boot_incarnation_for_test(&session_path, "1.25.0-boot")
        .unwrap()
        .into_string();
    assert_ne!(durable, salted_125);

    let (mux, tab_id) = make_mux(&cwd, "sess-1");
    let snapshot = mux.to_session_snapshot();
    let send_id = {
        let fixture = make_fixture(&data_dir, mux);
        let (send_id, _) = persist_delivered_send(
            &fixture,
            &tab_id,
            "sess-1",
            1,
            "tok-1",
            "hello after restart",
            true,
            &salted_125,
            offsets[0],
            0,
            1,
        );
        send_id
    };

    // Restart with a brand-new ServiceContext and a different boot salt.
    registry::with_boot_salt_for_test("after-restart-boot", || {
        let restarted = make_fixture(
            &data_dir,
            MultiplexerState::from_session_snapshot(&snapshot),
        );
        let statuses = restarted
            .service
            .reconcile_user_send_statuses(&tab_id)
            .unwrap();
        let status = statuses.iter().find(|s| s.send_id == send_id).unwrap();
        assert_eq!(status.state, ChatSendState::Sent);
        assert_eq!(
            status.matched_row,
            Some(MatchedRow {
                source: SourceRowRef {
                    source_session_id: "sess-1".into(),
                    record: SourceRecord::Jsonl {
                        incarnation: durable.clone(),
                        record_start: offsets[0],
                        record_row: 0,
                    },
                },
                ordinal: 1,
            })
        );
        // Upgraded durable id is stored on disk.
        let stored = restarted
            .service
            .pending_delivery_payloads
            .user_sends
            .source_claims(&tab_id)
            .unwrap();
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0].matched_row, status.matched_row.clone().unwrap());
        // Physical row stays exclusive: a new send cannot claim the same row.
        let duplicate = restarted
            .service
            .chat_send_ledger
            .try_start_scoped(
                &tab_id,
                "hello after restart",
                None,
                Some(SendLiveBinding {
                    session_id: Some("sess-1".into()),
                    binding_nonce: Some("nonce-1".into()),
                }),
            )
            .unwrap();
        restarted
            .service
            .chat_send_ledger
            .finish(&duplicate.send_id, Ok(()))
            .unwrap();
        assert!(restarted
            .service
            .chat_send_ledger
            .confirm_send_with_row(&duplicate.send_id, Some(&stored[0].matched_row.source))
            .is_none());
    });
}

#[test]
fn salted_125_claim_without_payload_or_with_replaced_file_stays_delivered_without_row() {
    let root = tempfile::tempdir().unwrap();
    let data_dir = root.path().join("data");
    let cwd = root.path().to_string_lossy().into_owned();
    let session_path = root.path().join("sess-1.jsonl");
    let offsets = write_rows(
        &session_path,
        &[
            ("u1", "user", "original message"),
            ("u2", "user", "completed text without lease"),
        ],
    );
    let salted_125 = registry::boot_incarnation_for_test(&session_path, "1.25.0-boot")
        .unwrap()
        .into_string();

    let (mux, tab_id) = make_mux(&cwd, "sess-1");
    let snapshot = mux.to_session_snapshot();
    let (send_replaced, send_no_payload) = {
        let fixture = make_fixture(&data_dir, mux);
        let (send_replaced, _) = persist_delivered_send(
            &fixture,
            &tab_id,
            "sess-1",
            1,
            "tok-replaced",
            "original message",
            true,
            &salted_125,
            offsets[0],
            0,
            1,
        );
        let (send_no_payload, _) = persist_delivered_send(
            &fixture,
            &tab_id,
            "sess-1",
            2,
            "tok-no-payload",
            "completed text without lease",
            false,
            &salted_125,
            offsets[1],
            0,
            1,
        );
        (send_replaced, send_no_payload)
    };

    // Truly replace the session file with different content.
    std::fs::rename(&session_path, root.path().join("retired.jsonl")).unwrap();
    let new_offsets = write_rows(&session_path, &[("n1", "user", "brand new session row")]);
    let new_durable = registry::durable_file_identity(&session_path)
        .unwrap()
        .into_string();

    let restarted = make_fixture(
        &data_dir,
        MultiplexerState::from_session_snapshot(&snapshot),
    );
    let statuses = restarted
        .service
        .reconcile_user_send_statuses(&tab_id)
        .unwrap();

    for send_id in [&send_replaced, &send_no_payload] {
        let status = statuses.iter().find(|s| &s.send_id == send_id).unwrap();
        assert_eq!(
            status.state,
            ChatSendState::Sent,
            "unprovable salted receipt must stay delivered, never undelivered"
        );
        assert!(
            status.matched_row.is_none(),
            "unprovable salted receipt must have no matched_row"
        );
    }

    // No delivered send was re-queued for resend.
    assert!(restarted
        .service
        .pending_delivery_payloads
        .user_sends
        .records(&tab_id)
        .unwrap()
        .iter()
        .all(|r| r.state
            != crate::service::pending_delivery_payloads::user_sends::UserSendState::Queued));

    // A fresh send to the replaced file can still claim the new file's row.
    let fresh = restarted
        .service
        .chat_send_ledger
        .try_start_scoped(
            &tab_id,
            "brand new session row",
            None,
            Some(SendLiveBinding {
                session_id: Some("sess-1".into()),
                binding_nonce: Some("nonce-1".into()),
            }),
        )
        .unwrap();
    restarted
        .service
        .chat_send_ledger
        .finish(&fresh.send_id, Ok(()))
        .unwrap();
    let new_source = SourceRowRef {
        source_session_id: "sess-1".into(),
        record: SourceRecord::Jsonl {
            incarnation: new_durable,
            record_start: new_offsets[0],
            record_row: 0,
        },
    };
    let confirmed = restarted
        .service
        .chat_send_ledger
        .confirm_send_with_row(&fresh.send_id, Some(&new_source))
        .unwrap();
    assert_eq!(confirmed.matched_row.unwrap().source, new_source);
}

#[test]
fn two_salted_sends_with_equal_text_prove_distinct_rows_and_never_double_claim_one_row() {
    let root = tempfile::tempdir().unwrap();
    let data_dir = root.path().join("data");
    let cwd = root.path().to_string_lossy().into_owned();
    let session_path = root.path().join("sess-1.jsonl");
    let offsets = write_rows(
        &session_path,
        &[
            ("u1", "user", "ping"),
            ("a1", "assistant", "pong 1"),
            ("u2", "user", "ping"),
            ("u3", "user", "ping\nping"),
            ("u4", "user", "ping"),
        ],
    );
    let durable = registry::durable_file_identity(&session_path)
        .unwrap()
        .into_string();
    let salted_125 = registry::boot_incarnation_for_test(&session_path, "1.25.0-boot")
        .unwrap()
        .into_string();

    let (mux, tab_id) = make_mux(&cwd, "sess-1");
    let snapshot = mux.to_session_snapshot();
    let (s1, s2, m1, m2, c1, c2) = {
        let fixture = make_fixture(&data_dir, mux);
        // Distinct rows with equal text.
        let (s1, _) = persist_delivered_send(
            &fixture,
            &tab_id,
            "sess-1",
            1,
            "tok-1",
            "ping",
            true,
            &salted_125,
            offsets[0],
            0,
            1,
        );
        let (s2, _) = persist_delivered_send(
            &fixture,
            &tab_id,
            "sess-1",
            2,
            "tok-2",
            "ping",
            true,
            &salted_125,
            offsets[2],
            0,
            1,
        );
        // Merged row containing two occurrences of equal text (ordinals 1 and 2).
        let (m1, _) = persist_delivered_send(
            &fixture,
            &tab_id,
            "sess-1",
            3,
            "tok-3",
            "ping",
            true,
            &salted_125,
            offsets[3],
            0,
            1,
        );
        let (m2, _) = persist_delivered_send(
            &fixture,
            &tab_id,
            "sess-1",
            4,
            "tok-4",
            "ping",
            true,
            &salted_125,
            offsets[3],
            0,
            2,
        );
        // Conflict: two sends with equal text pointing to a single-occurrence row (u4 only has one "ping").
        let (c1, _) = persist_delivered_send(
            &fixture,
            &tab_id,
            "sess-1",
            5,
            "tok-5",
            "ping",
            true,
            &salted_125,
            offsets[4],
            0,
            1,
        );
        let (c2, _) = persist_delivered_send(
            &fixture,
            &tab_id,
            "sess-1",
            6,
            "tok-6",
            "ping",
            true,
            &salted_125,
            offsets[4],
            0,
            2,
        );
        (s1, s2, m1, m2, c1, c2)
    };

    let restarted = make_fixture(
        &data_dir,
        MultiplexerState::from_session_snapshot(&snapshot),
    );
    let statuses = restarted
        .service
        .reconcile_user_send_statuses(&tab_id)
        .unwrap();
    let by_id = |id: &str| statuses.iter().find(|s| s.send_id == id).unwrap();

    // Distinct rows each get their own exact offset with durable id.
    assert_eq!(
        by_id(&s1).matched_row,
        Some(MatchedRow {
            source: SourceRowRef {
                source_session_id: "sess-1".into(),
                record: SourceRecord::Jsonl {
                    incarnation: durable.clone(),
                    record_start: offsets[0],
                    record_row: 0,
                },
            },
            ordinal: 1,
        })
    );
    assert_eq!(
        by_id(&s2).matched_row,
        Some(MatchedRow {
            source: SourceRowRef {
                source_session_id: "sess-1".into(),
                record: SourceRecord::Jsonl {
                    incarnation: durable.clone(),
                    record_start: offsets[2],
                    record_row: 0,
                },
            },
            ordinal: 1,
        })
    );

    // Merged row proves both ordinals sequentially.
    assert_eq!(
        by_id(&m1).matched_row,
        Some(MatchedRow {
            source: SourceRowRef {
                source_session_id: "sess-1".into(),
                record: SourceRecord::Jsonl {
                    incarnation: durable.clone(),
                    record_start: offsets[3],
                    record_row: 0,
                },
            },
            ordinal: 1,
        })
    );
    assert_eq!(
        by_id(&m2).matched_row,
        Some(MatchedRow {
            source: SourceRowRef {
                source_session_id: "sess-1".into(),
                record: SourceRecord::Jsonl {
                    incarnation: durable,
                    record_start: offsets[3],
                    record_row: 0,
                },
            },
            ordinal: 2,
        })
    );

    // Single-occurrence row cannot be claimed by two sends: both stay delivered without matched_row.
    assert_eq!(by_id(&c1).state, ChatSendState::Sent);
    assert_eq!(by_id(&c2).state, ChatSendState::Sent);
    assert!(by_id(&c1).matched_row.is_none());
    assert!(by_id(&c2).matched_row.is_none());
}

#[test]
fn salted_claim_cannot_claim_physical_row_already_claimed_by_durable_or_foreign_session() {
    let root = tempfile::tempdir().unwrap();
    let data_dir = root.path().join("data");
    let cwd = root.path().to_string_lossy().into_owned();
    let session_path = root.path().join("sess-1.jsonl");
    let foreign_path = root.path().join("foreign-sess.jsonl");
    let offsets = write_rows(&session_path, &[("u1", "user", "same text")]);
    let foreign_offsets = write_rows(&foreign_path, &[("f1", "user", "foreign text")]);
    let durable = registry::durable_file_identity(&session_path)
        .unwrap()
        .into_string();
    let salted_125 = registry::boot_incarnation_for_test(&session_path, "1.25.0-boot")
        .unwrap()
        .into_string();
    let foreign_salted = registry::boot_incarnation_for_test(&foreign_path, "1.25.0-boot")
        .unwrap()
        .into_string();

    let (mux, tab_id) = make_mux(&cwd, "sess-1");
    let snapshot = mux.to_session_snapshot();
    let (durable_send, salted_send, foreign_send) = {
        let fixture = make_fixture(&data_dir, mux);
        let (durable_send, _) = persist_delivered_send(
            &fixture,
            &tab_id,
            "sess-1",
            1,
            "tok-d",
            "same text",
            true,
            &durable,
            offsets[0],
            0,
            1,
        );
        let (salted_send, _) = persist_delivered_send(
            &fixture,
            &tab_id,
            "sess-1",
            2,
            "tok-s",
            "same text",
            true,
            &salted_125,
            offsets[0],
            0,
            1,
        );
        let (foreign_send, _) = persist_delivered_send(
            &fixture,
            &tab_id,
            "foreign-sess",
            3,
            "tok-f",
            "foreign text",
            true,
            &foreign_salted,
            foreign_offsets[0],
            0,
            1,
        );
        (durable_send, salted_send, foreign_send)
    };

    let restarted = make_fixture(
        &data_dir,
        MultiplexerState::from_session_snapshot(&snapshot),
    );
    let statuses = restarted
        .service
        .reconcile_user_send_statuses(&tab_id)
        .unwrap();
    let d_status = statuses.iter().find(|s| s.send_id == durable_send).unwrap();
    let s_status = statuses.iter().find(|s| s.send_id == salted_send).unwrap();
    let f_status = statuses.iter().find(|s| s.send_id == foreign_send).unwrap();
    assert_eq!(d_status.state, ChatSendState::Sent);
    assert!(d_status.matched_row.is_some());
    assert_eq!(s_status.state, ChatSendState::Sent);
    assert!(
        s_status.matched_row.is_none(),
        "salted send must never steal or duplicate a physical row already claimed durably"
    );
    assert_eq!(f_status.state, ChatSendState::Sent);
    assert!(
        f_status.matched_row.is_none(),
        "salted send for a session not owned by the tab must never be upgraded"
    );
}
