use super::*;
use codeterm_plugin::agent_runtime::{ClaimedSend, TurnInput};
use codeterm_types::agent::chat_types::ChatAttachment;
use codeterm_wire::envelope::MessageSegment;

const PROVIDER: &str = "opaque-provider";
const SEND: &str = "host-send";
const SOURCE: &str = "native-item";
const BODY: &str = "opaque bootstrap fragment";

struct Fixture {
    wire: String,
    context: RuntimeContext,
    host: ChatMsg,
    witness: Option<Witness>,
}

impl Fixture {
    fn new() -> Self {
        let wire = format!("<domios from=\"system\" context=\"general-bootstrap\">{BODY}</domios>");
        let host = crate::service::messenger::Messenger::restore_framed_delivery(&wire)
            .unwrap()
            .chat_message(SEND.into())
            .unwrap();
        let context = RuntimeContext {
            tab_id: "main-tab".into(),
            cwd: "/opaque/general".into(),
            thread_id: Some("own-session".into()),
            binding_nonce: "own-launch".into(),
            epoch: 7,
            active_turn_id: Some("own-turn".into()),
            claimed_sends: vec![ClaimedSend {
                send_id: SEND.into(),
                thread_id: "own-session".into(),
                input: TurnInput {
                    text: wire.clone(),
                    attachments: Vec::new(),
                },
            }],
            ..Default::default()
        };
        let witness = registered(&context.tab_id, SEND, &wire);
        Self {
            wire,
            context,
            host,
            witness,
        }
    }

    fn written(&mut self) -> Origin {
        written_from(
            self.witness.as_mut(),
            &self.context,
            PROVIDER,
            SEND,
            &self.wire,
            &mut self.host,
        );
        assert_eq!(self.host.system_subtype.as_deref(), Some(SUBTYPE));
        current_from(self.witness.as_ref(), &self.context, PROVIDER).unwrap()
    }

    fn source(&self, id: &str) -> ChatMsg {
        ChatMsg {
            id: id.into(),
            kind: "user".into(),
            content: self.wire.clone(),
            ..Default::default()
        }
    }

    fn events(&self, row: ChatMsg) -> Vec<AgentRuntimeEvent> {
        vec![
            AgentRuntimeEvent::ChatItem {
                thread_id: "own-session".into(),
                item: row.clone(),
            },
            AgentRuntimeEvent::SendEvidence {
                thread_id: "own-session".into(),
                send_id: SEND.into(),
                turn_id: "own-turn".into(),
                item_id: Some(row.id),
            },
        ]
    }

    fn origin(&mut self) -> Origin {
        let written = self.written();
        evidenced(written, &self.context, &self.events(self.source(SOURCE))).unwrap()
    }
}

fn mixed_rows(row: &ChatMsg) -> Vec<ChatMsg> {
    let mut changed = row.clone();
    changed.content.push_str(" with owner input");
    let mut attachment = row.clone();
    attachment.attachments = Some(vec![ChatAttachment {
        id: "file".into(),
        mime_type: "image/png".into(),
        ..Default::default()
    }]);
    let mut segments = row.clone();
    segments
        .segments
        .get_or_insert_with(Vec::new)
        .push(MessageSegment::Text {
            text: "owner input".into(),
        });
    let mut image = row.clone();
    image.image_data = Some("opaque image data".into());
    vec![changed, attachment, segments, image]
}

#[test]
fn exact_host_write_and_source_evidence_mark_display_without_removing_diagnostics() {
    let mut fixture = Fixture::new();
    let before = fixture.host.clone();
    let origin = fixture.origin();
    let mut diagnostic = fixture.source(SOURCE);
    let retained = diagnostic.clone();
    mark_from(Some(&origin), &mut diagnostic);
    assert_eq!(diagnostic.system_subtype.as_deref(), Some(SUBTYPE));
    diagnostic.system_subtype = None;
    assert_eq!(diagnostic, retained);
    fixture.host.system_subtype = None;
    assert_eq!(fixture.host, before);
    assert_eq!(origin.source.as_deref(), Some(SOURCE));
    assert!(origin.allows_projection(&retained, &Default::default()));
}

#[test]
fn literal_bootstrap_and_spoofed_origin_without_registration_stay_visible() {
    let fixture = Fixture::new();
    let mut forged = fixture.host.clone();
    forged.system_subtype = Some(SUBTYPE.into());
    written_from(
        None,
        &fixture.context,
        PROVIDER,
        SEND,
        &fixture.wire,
        &mut forged,
    );
    assert!(forged.system_subtype.is_none());
    assert_eq!(forged.content, fixture.host.content);
    assert!(candidate_from(None, &fixture.context, PROVIDER).is_none());
    let origin = candidate_from(fixture.witness.as_ref(), &fixture.context, PROVIDER).unwrap();
    let mut pasted = fixture.source("owner-paste");
    pasted.inbound_kind = Some("system".into());
    pasted.from_context = Some("general-bootstrap".into());
    mark_from(Some(&origin), &mut pasted);
    assert!(pasted.system_subtype.is_none());
    assert_eq!(pasted.content, fixture.wire);
    assert!(evidenced(origin, &fixture.context, &[]).is_none());
    let mut no_claim = fixture.context.clone();
    no_claim.claimed_sends.clear();
    assert!(candidate_from(fixture.witness.as_ref(), &no_claim, PROVIDER).is_none());
}

#[test]
fn changed_or_mixed_host_and_native_rows_cannot_inherit_bootstrap_authority() {
    let mut fixture = Fixture::new();
    for mut row in mixed_rows(&fixture.host) {
        let mut witness = registered(&fixture.context.tab_id, SEND, &fixture.wire);
        row.system_subtype = Some(SUBTYPE.into());
        written_from(
            witness.as_mut(),
            &fixture.context,
            PROVIDER,
            SEND,
            &fixture.wire,
            &mut row,
        );
        assert!(row.system_subtype.is_none());
    }
    let origin = fixture.origin();
    for mut row in mixed_rows(&fixture.source(SOURCE)) {
        let retained = row.clone();
        assert!(evidenced(
            origin.clone(),
            &fixture.context,
            &fixture.events(row.clone())
        )
        .is_none());
        assert!(!origin.allows_projection(&row, &Default::default()));
        row.system_subtype = Some(SUBTYPE.into());
        mark_from(Some(&origin), &mut row);
        assert_eq!(row, retained);
    }
    let mut foreign_item = fixture.source("different-item");
    foreign_item.runtime_source_item_id = Some(SOURCE.into());
    mark_from(Some(&origin), &mut foreign_item);
    assert!(foreign_item.system_subtype.is_none());
}

#[test]
fn live_binding_rejects_foreign_scope_nonce_and_epoch_without_rebinding() {
    let mut fixture = Fixture::new();
    fixture.written();
    let mut contexts = Vec::new();
    let mut tab = fixture.context.clone();
    tab.tab_id.push_str("-other");
    contexts.push(tab);
    let mut session = fixture.context.clone();
    session.thread_id = Some("other-session".into());
    contexts.push(session);
    let mut cwd = fixture.context.clone();
    cwd.cwd.push_str("-other");
    contexts.push(cwd);
    let mut nonce = fixture.context.clone();
    nonce.binding_nonce.push_str("-other");
    contexts.push(nonce);
    let mut epoch = fixture.context.clone();
    epoch.epoch += 1;
    contexts.push(epoch);
    for (context, provider) in contexts
        .iter()
        .map(|context| (context, PROVIDER))
        .chain(std::iter::once((&fixture.context, "other-provider")))
    {
        assert!(current_from(fixture.witness.as_ref(), context, provider).is_none());
        assert!(candidate_from(fixture.witness.as_ref(), context, provider).is_none());
        let mut row = fixture.host.clone();
        written_from(
            fixture.witness.as_mut(),
            context,
            provider,
            SEND,
            &fixture.wire,
            &mut row,
        );
        assert!(row.system_subtype.is_none());
    }
    assert!(current_from(fixture.witness.as_ref(), &fixture.context, PROVIDER).is_some());
}

#[test]
fn source_binding_rejects_foreign_claims_and_ambiguous_evidence() {
    let mut fixture = Fixture::new();
    let origin = fixture.written();
    let events = fixture.events(fixture.source(SOURCE));
    let mut foreign = fixture.context.clone();
    foreign.thread_id = Some("other-session".into());
    assert!(evidenced(origin.clone(), &foreign, &events).is_none());
    foreign = fixture.context.clone();
    foreign.claimed_sends[0].send_id = "other-send".into();
    assert!(evidenced(origin.clone(), &foreign, &events).is_none());
    let mut duplicated = events.clone();
    duplicated.push(events[0].clone());
    assert!(evidenced(origin.clone(), &fixture.context, &duplicated).is_none());
    let mut ambiguous = events;
    ambiguous.extend(fixture.events(fixture.source("second-native-item")));
    assert!(evidenced(origin, &fixture.context, &ambiguous).is_none());
}

#[test]
fn private_record_restores_exact_native_and_host_rows_and_rebinds_new_launch() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("bootstrap.json");
    let mut fixture = Fixture::new();
    let origin = fixture.origin();
    origin.write(&path).unwrap();
    let stored = std::fs::read_to_string(&path).unwrap();
    assert!(!stored.contains(BODY));
    assert!(!stored.contains(&fixture.wire));
    for row in [
        fixture.source(SOURCE),
        fixture.source(SOURCE).with_segments(),
        fixture.host.clone(),
    ] {
        let mut rows = vec![row.clone()];
        let restored = restore_at(
            &path,
            "main-tab",
            PROVIDER,
            "own-session",
            "/opaque/general",
            &mut rows,
        )
        .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].system_subtype.as_deref(), Some(SUBTYPE));
        clear(&mut rows[0]);
        let mut expected = row;
        clear(&mut expected);
        assert_eq!(rows[0], expected);
        let mut resumed = fixture.context.clone();
        resumed.binding_nonce = "resumed-launch".into();
        resumed.epoch += 1;
        let witness = rebound(restored, &resumed);
        assert!(current_from(Some(&witness), &resumed, PROVIDER).is_some());
        assert!(current_from(Some(&witness), &fixture.context, PROVIDER).is_none());
    }
    let mut rows = vec![fixture.source(SOURCE), fixture.source("owner-paste")];
    let copied = rows[1].clone();
    assert!(restore_at(
        &path,
        "main-tab",
        PROVIDER,
        "own-session",
        "/opaque/general",
        &mut rows
    )
    .is_some());
    assert_eq!(rows[0].system_subtype.as_deref(), Some(SUBTYPE));
    assert_eq!(rows[1], copied);
}

#[test]
fn restore_rejects_changed_mixed_lookalike_foreign_and_duplicate_rows() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("bootstrap.json");
    let mut fixture = Fixture::new();
    fixture.origin().write(&path).unwrap();
    let native = fixture.source(SOURCE);
    let mut cases: Vec<Vec<ChatMsg>> = mixed_rows(&native)
        .into_iter()
        .map(|row| vec![row])
        .collect();
    cases.push(vec![fixture.source("owner-paste")]);
    cases.push(vec![native.clone(), native.clone()]);
    cases.push(vec![native.clone(), mixed_rows(&native).remove(0)]);
    cases.push(vec![native, fixture.host.clone()]);
    for mut rows in cases {
        for row in &mut rows {
            clear(row);
        }
        let retained = rows.clone();
        for row in &mut rows {
            row.system_subtype = Some(SUBTYPE.into());
        }
        assert!(restore_at(
            &path,
            "main-tab",
            PROVIDER,
            "own-session",
            "/opaque/general",
            &mut rows
        )
        .is_none());
        assert_eq!(rows, retained);
    }
    for (tab, provider, session, cwd) in [
        ("other-tab", PROVIDER, "own-session", "/opaque/general"),
        (
            "main-tab",
            "other-provider",
            "own-session",
            "/opaque/general",
        ),
        ("main-tab", PROVIDER, "other-session", "/opaque/general"),
        ("main-tab", PROVIDER, "own-session", "/opaque/other"),
    ] {
        let mut rows = vec![fixture.source(SOURCE)];
        let retained = rows.clone();
        rows[0].system_subtype = Some(SUBTYPE.into());
        assert!(restore_at(&path, tab, provider, session, cwd, &mut rows).is_none());
        assert_eq!(rows, retained);
    }
}

#[test]
fn absent_corrupt_oversized_and_unreadable_records_leave_diagnostic_rows_visible() {
    let dir = tempfile::tempdir().unwrap();
    let fixture = Fixture::new();
    let corrupt = dir.path().join("corrupt.json");
    private_file::write_atomic(&corrupt, b"{invalid").unwrap();
    let oversized = dir.path().join("oversized.json");
    private_file::write_atomic(&oversized, &vec![b' '; MAX_RECORD_BYTES as usize + 1]).unwrap();
    for path in [
        dir.path().join("absent.json"),
        corrupt,
        oversized,
        dir.path().to_path_buf(),
    ] {
        let mut rows = vec![fixture.source(SOURCE)];
        let retained = rows.clone();
        rows[0].system_subtype = Some(SUBTYPE.into());
        assert!(restore_at(
            &path,
            "main-tab",
            PROVIDER,
            "own-session",
            "/opaque/general",
            &mut rows
        )
        .is_none());
        assert_eq!(rows, retained);
    }
}

#[test]
fn unbound_source_and_oversized_identity_never_create_restore_authority() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("bootstrap.json");
    let mut fixture = Fixture::new();
    let mut origin = fixture.origin();
    for source in [None, Some(String::new())] {
        origin.source = source;
        origin.write(&path).unwrap();
        let mut rows = vec![fixture.host.clone()];
        let mut retained = rows.clone();
        clear(&mut retained[0]);
        assert!(restore_at(
            &path,
            "main-tab",
            PROVIDER,
            "own-session",
            "/opaque/general",
            &mut rows
        )
        .is_none());
        assert_eq!(rows, retained);
    }
    let before = std::fs::read(&path).unwrap();
    origin.provider = "p".repeat(MAX_RECORD_BYTES as usize + 1);
    assert!(origin.write(&path).is_err());
    assert_eq!(std::fs::read(&path).unwrap(), before);
}
