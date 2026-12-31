use super::*;
use crate::multiplexer::types::{
    ContextEpochArchive, ContextEpochBoundary, ContextEpochTransport, ProviderSessionVisit,
    TabAudience,
};
use crate::service::tab_chat;
use codeterm_types::agent::delivery::ChatSendState;
use std::{
    io::Write,
    path::{Path, PathBuf},
};

const ROWS: usize = 180;

mod opening;
mod stamp_race;

fn provider_at(root: &Path) -> crate::plugin::js_runtime::JsProvider {
    provider_with_records(root, true)
}

fn provider_with_records(root: &Path, records: bool) -> crate::plugin::js_runtime::JsProvider {
    let plugin =
        crate::test_support::fixture_manifest_dir().join("../../../plugins/provider-claude");
    let mut manifest: Value =
        serde_json::from_slice(&std::fs::read(plugin.join("plugin.json")).unwrap()).unwrap();
    manifest["sessions"]["rootDir"] = serde_json::json!(root.to_string_lossy());
    manifest["sessions"]
        .as_object_mut()
        .unwrap()
        .remove("rootEnvironment");
    if !records {
        manifest["capabilities"]["recordSources"]
            .as_object_mut()
            .unwrap()
            .remove("storedHistory");
    }
    manifest["capabilities"]["agentRuntime"] = serde_json::json!({
        "storedHistory": true, "runtime":"stdio-jsonrpc",
        "command":{"binary":"unused-fixture-runtime","args":[]},
        "requestMethods":{"initialize":["fixture/initialize"]}, "notificationMethods":[]
    });
    let json = serde_json::to_string(&manifest).unwrap();
    let vm = crate::plugin::js_runtime::PluginVm::from_source_with(
        "claude",
        std::fs::read_to_string(plugin.join("plugin.js")).unwrap(),
        Some(json.clone()),
    )
    .unwrap();
    crate::plugin::js_runtime::JsProvider::new(serde_json::from_str(&json).unwrap(), Arc::new(vm))
}

fn path(svc: &crate::service::ServiceContext, root: &Path, cwd: &str, session: &str) -> PathBuf {
    let path = svc
        .agent_registry
        .with_provider("claude", |provider| {
            provider.session_file_path(cwd, session)
        })
        .flatten()
        .unwrap();
    assert!(
        path.starts_with(root),
        "the real parser must use only the fixture store"
    );
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    path
}

fn append_visit(path: &Path, session: &str, first_id: &str, after: Option<&str>) -> Vec<String> {
    let ids: Vec<_> = (0..ROWS)
        .map(|index| {
            if index == 0 {
                first_id.to_owned()
            } else {
                uuid::Uuid::new_v4().to_string()
            }
        })
        .collect();
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .unwrap();
    for (index, id) in ids.iter().enumerate() {
        let parent = index.checked_sub(1).map(|n| ids[n].as_str()).or(after);
        let message = if index % 2 == 0 {
            serde_json::json!({"role":"user","content":"opaque request"})
        } else {
            serde_json::json!({"id":format!("message-{id}"),"role":"assistant","model":"fixture-model",
                "content":[{"type":"text","text":"opaque answer"}],"stop_reason":"end_turn"})
        };
        writeln!(
            file,
            "{}",
            serde_json::json!({
                "type": if index % 2 == 0 {"user"} else {"assistant"},
                "uuid":id,"parentUuid":parent,"sessionId":session,"message":message
            })
        )
        .unwrap();
    }
    ids
}

fn archive(
    svc: &crate::service::ServiceContext,
    tab: &str,
    cwd: &str,
    session: &str,
    visit: &str,
) -> ContextEpochArchive {
    let (mut rows, _, end) =
        tab_chat::provider_visit_window(svc, "claude", cwd, session, None).unwrap();
    tab_chat::stamp_session_incarnation(svc, "claude", cwd, session, &mut rows).unwrap();
    let last = rows.iter().rev().find(|row| row.kind != "system").unwrap();
    let end_at = last
        .source_record
        .clone()
        .or_else(|| {
            last.runtime_source_item_id.as_ref().map(|item| {
                codeterm_types::agent::delivery::SourceRecord::Structured {
                    thread_id: session.into(),
                    item_id: item.clone(),
                }
            })
        })
        .expect("the real stored projector must expose a stable visit cursor");
    let end_digest = tab_chat::session_record_digest(svc, "claude", cwd, session, &end_at).unwrap();
    let identity = match &end_at {
        codeterm_types::agent::delivery::SourceRecord::Structured { thread_id, .. } => {
            assert_eq!(thread_id, session);
            format!("structured:{session}")
        }
        codeterm_types::agent::delivery::SourceRecord::Jsonl { .. } => {
            tab_chat::session_file_identity(svc, "claude", cwd, session)
                .unwrap()
                .into_string()
        }
    };
    ContextEpochArchive {
        provider: "claude".into(),
        cwd: cwd.into(),
        session_id: session.into(),
        transport: ContextEpochTransport::ChatBackend,
        boundary: ContextEpochBoundary::ProviderHandoff,
        visit: Some(ProviderSessionVisit {
            id: visit.into(),
            tab_id: tab.into(),
            account_id: None,
            account_namespace: None,
            launch_profile: None,
            model: None,
            session_name: None,
            last_used_ms: 0,
            start_after: None,
            end_at: Some(end_at),
            end_offset: Some(end),
            start_digest: None,
            end_digest,
            source_identity: Some(identity),
        }),
        empty: false,
        cut_off_user: None,
        cut_off_answer: None,
    }
}

fn bind_runtime(
    svc: &crate::service::ServiceContext,
    tab: &str,
    cwd: &str,
    session: &str,
    nonce: &str,
) -> test_support::LiveRuntime {
    let snapshot = {
        let mut mux = svc.mux.write();
        let target = mux.get_tab_mut(tab).unwrap();
        target.agent_type = Some("claude".into());
        target.agent_session_id = Some(session.into());
        target.session_binding_nonce = Some(nonce.into());
        target.reported_session_binding_nonce = Some(nonce.into());
        target.cwd = Some(cwd.into());
        target.backing = TabBacking::ChatBackend {
            plugin_id: "claude".into(),
            session_id: session.into(),
        };
        target.clone()
    };
    let runtime =
        test_support::loaded_runtime(&snapshot, svc.agent_registry.provider_arc("claude"));
    let owner = engine::for_tab(tab).unwrap();
    assert!(engine::validate_binding(svc, &owner).is_ok());
    assert!(super::super::super::super::host_prefix::prepare(svc, &owner).unwrap());
    runtime
}

fn all_pages(svc: &crate::service::ServiceContext, tab: &str) -> (String, Vec<ChatMsg>) {
    let HostTranscriptRead::Page { mut page } = host_read(svc, tab, None).unwrap() else {
        panic!("a new reader must receive an authoritative page")
    };
    let epoch = page.epoch.clone();
    let mut chunks = Vec::new();
    let mut ids = HashSet::new();
    let mut last_revision = page.revision;
    for _ in 0..16 {
        assert_eq!(page.epoch, epoch);
        assert!(page.revision >= last_revision);
        last_revision = page.revision;
        for row in &page.rows {
            assert!(
                ids.insert(row.id.clone()),
                "duplicate canonical row {}",
                row.id
            );
        }
        let anchor = page.rows.first().map(|row| row.id.clone());
        let complete = page.older == HostTranscriptOlder::Complete;
        assert_ne!(page.older, HostTranscriptOlder::Lost);
        chunks.push(page.rows);
        if complete {
            let rows: Vec<ChatMsg> = chunks.into_iter().rev().flatten().collect();
            assert!(rows.windows(2).all(|pair| pair[0].seq < pair[1].seq));
            return (epoch, rows);
        }
        let HostTranscriptPageResult::Page { page: older } = host_page_at(
            svc,
            tab,
            &epoch,
            &HostTranscriptTarget::Before {
                id: anchor.expect("available history needs an exact anchor"),
            },
        )
        .unwrap() else {
            panic!("every advertised older visit must be readable")
        };
        page = older;
    }
    panic!("bounded fixture must reach the first visit")
}

fn assert_messages(rows: &[ChatMsg], visits: &[&[String]]) {
    let messages: Vec<_> = rows
        .iter()
        .filter(|row| matches!(row.kind.as_str(), "user" | "assistant"))
        .collect();
    let expected: Vec<_> = visits.iter().flat_map(|ids| ids.iter()).collect();
    assert_eq!(messages.len(), expected.len());
    for (row, native) in messages.iter().zip(expected) {
        assert!(
            row.id.contains(native.as_str()),
            "wrong visit member: {} expected {native}",
            row.id
        );
    }
}

#[test]
fn a_b_a_pages_fork_evidence_and_subagent_rows_keep_their_own_scope() {
    let root = tempfile::tempdir().unwrap();
    let (mut mux, parent) = MultiplexerState::new();
    let workspace = mux.find_workspace_for_tab(&parent).unwrap();
    let fork = mux.create_tab(&workspace).unwrap();
    let subagent = mux.create_tab(&workspace).unwrap();
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(provider_at(root.path())));
    let project = root.path().join("project");
    std::fs::create_dir(&project).unwrap();
    let cwd = project.to_string_lossy().into_owned();
    let a = uuid::Uuid::new_v4().to_string();
    let b = uuid::Uuid::new_v4().to_string();
    let child = uuid::Uuid::new_v4().to_string();
    let private = uuid::Uuid::new_v4().to_string();
    let shared_native_id = uuid::Uuid::new_v4().to_string();
    let a_path = path(&fixture.service, root.path(), &cwd, &a);
    let b_path = path(&fixture.service, root.path(), &cwd, &b);
    let first_a = append_visit(&a_path, &a, &shared_native_id, None);
    let visit_b = append_visit(&b_path, &b, &shared_native_id, None);
    let live_a = bind_runtime(&fixture.service, &parent, &cwd, &a, "first-A");
    let (epoch_a, rows) = all_pages(&fixture.service, &parent);
    assert_messages(&rows, &[&first_a]);
    let archived_a = archive(&fixture.service, &parent, &cwd, &a, "first-A-visit");
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&parent)
        .unwrap()
        .context_epoch_archives
        .push(archived_a);
    drop(live_a);

    let live_b = bind_runtime(&fixture.service, &parent, &cwd, &b, "B");
    let (epoch_b, rows) = all_pages(&fixture.service, &parent);
    assert_ne!(epoch_a, epoch_b);
    assert_messages(&rows, &[&first_a, &visit_b]);
    let archived_b = archive(&fixture.service, &parent, &cwd, &b, "B-visit");
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&parent)
        .unwrap()
        .context_epoch_archives
        .push(archived_b);
    drop(live_b);

    let send = fixture
        .service
        .chat_send_ledger
        .try_start(&fork, "opaque request", None)
        .unwrap();
    assert!(fixture.service.chat_send_ledger.bind_rpc_send(
        &send.send_id,
        crate::service::chat_send_transaction::SendLiveBinding {
            session_id: Some(child.clone()),
            binding_nonce: Some("fork-binding".into()),
        }
    ));
    let before = fixture
        .service
        .chat_send_ledger
        .mark_rpc_accepted(&send.send_id)
        .unwrap();
    assert_eq!(before.state, ChatSendState::Written);
    let second_a = append_visit(
        &a_path,
        &a,
        &send.send_id,
        first_a.last().map(String::as_str),
    );
    let private_id = uuid::Uuid::new_v4().to_string();
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&a_path)
        .unwrap();
    writeln!(
        file,
        "{}",
        serde_json::json!({"type":"assistant","uuid":private_id,"sessionId":a,
        "isSidechain":true,"agentId":"private-agent","message":{"role":"assistant",
            "content":[{"type":"text","text":"private transcript row"}]}})
    )
    .unwrap();
    drop(file);
    let private_path = path(&fixture.service, root.path(), &cwd, &private);
    let private_rows = append_visit(
        &private_path,
        &private,
        &uuid::Uuid::new_v4().to_string(),
        None,
    );
    let _live_a_again = bind_runtime(&fixture.service, &parent, &cwd, &a, "second-A");
    let (epoch_a_again, rows) = all_pages(&fixture.service, &parent);
    assert_ne!(epoch_a_again, epoch_b);
    assert_ne!(epoch_a_again, epoch_a);
    assert_messages(&rows, &[&first_a, &visit_b, &second_a]);
    assert!(rows
        .iter()
        .all(|row| !row.id.contains(&private_id)
            && private_rows.iter().all(|id| !row.id.contains(id))));
    assert!(matches!(
        host_page_at(
            &fixture.service,
            &parent,
            &epoch_a,
            &HostTranscriptTarget::Around {
                id: shared_native_id.clone()
            }
        )
        .unwrap(),
        HostTranscriptPageResult::Unavailable {
            reason: HostTranscriptUnavailable::EpochChanged
        }
    ));

    {
        let mut mux = fixture.service.mux.write();
        let target = mux.get_tab_mut(&fork).unwrap();
        target.fork_source_session_id = Some(a.clone());
        target.agent_runtime_config =
            Some(serde_json::json!({"forkCursor":second_a.last().unwrap()}));
        let target = mux.get_tab_mut(&subagent).unwrap();
        target.agent_type = Some("claude".into());
        target.agent_session_id = Some(private.clone());
        target.audience = TabAudience::TranscriptRouter;
        target.hidden = true;
    }
    let _fork_runtime = bind_runtime(&fixture.service, &fork, &cwd, &child, "fork-binding");
    let (_, inherited) = all_pages(&fixture.service, &fork);
    assert_messages(&inherited, &[&first_a, &second_a]);
    assert!(inherited
        .iter()
        .all(
            |row| row.inherited_from_session_id.as_deref() == Some(a.as_str())
                && row.source_session_id.as_deref() == Some(a.as_str())
        ));
    assert!(inherited.iter().any(|row| row.id.contains(&send.send_id)));
    assert!(inherited
        .iter()
        .all(|row| row.id != send.send_id && !row.id.contains(&private_id)));
    let inherited_input = inherited
        .iter()
        .find(|row| row.kind == "user" && row.id.contains(&send.send_id))
        .unwrap();
    assert!(fixture
        .service
        .chat_send_ledger
        .confirm_rpc_send(
            &fork,
            inherited_input.source_session_id.as_deref().unwrap(),
            "fork-binding",
            &send.send_id,
            Some(&inherited_input.id),
        )
        .is_none());
    let after = fixture
        .service
        .chat_send_ledger
        .status(&send.send_id)
        .unwrap();
    assert_eq!(after.state, ChatSendState::Written);
    assert!(after.matched_row.is_none());
    assert_eq!(after.pending_reason, before.pending_reason);
    assert!(host_read(&fixture.service, &subagent, None)
        .unwrap_err()
        .contains("exact owner"));
    assert!(host_page_at(
        &fixture.service,
        &subagent,
        &epoch_a_again,
        &HostTranscriptTarget::Around {
            id: shared_native_id
        }
    )
    .is_err());
    let (_, reread) = all_pages(&fixture.service, &parent);
    assert_messages(&reread, &[&first_a, &visit_b, &second_a]);
    assert_eq!(
        fixture
            .service
            .chat_send_ledger
            .status(&send.send_id)
            .unwrap()
            .state,
        ChatSendState::Written
    );

    let child_path = path(&fixture.service, root.path(), &cwd, &child);
    append_visit(&child_path, &child, &send.send_id, None);
    let (own_rows, _, _) =
        tab_chat::provider_visit_window(&fixture.service, "claude", &cwd, &child, None).unwrap();
    let own_input = own_rows
        .iter()
        .find(|row| row.kind == "user" && row.id.contains(&send.send_id))
        .unwrap();
    assert!(own_input.inherited_from_session_id.is_none());
    let confirmed = fixture
        .service
        .chat_send_ledger
        .confirm_rpc_send(
            &fork,
            &child,
            "fork-binding",
            &send.send_id,
            Some(&own_input.id),
        )
        .expect("the same Written receipt must accept its actual child-session evidence");
    assert_eq!(confirmed.state, ChatSendState::Sent);
    let matched = confirmed.matched_row.unwrap();
    assert_eq!(matched.source.source_session_id, child);
}

#[test]
fn a_stopped_reader_cannot_block_a_new_launch_or_rebind_it_with_a_late_page() {
    use crate::service::tab_chat::{host_reader, runtime_stored::frozen};

    let root = tempfile::tempdir().unwrap();
    let (mux, tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(provider_at(root.path())));
    let project = root.path().join("project");
    std::fs::create_dir(&project).unwrap();
    let cwd = project.to_string_lossy().into_owned();
    let a = uuid::Uuid::new_v4().to_string();
    let b = uuid::Uuid::new_v4().to_string();
    let a_path = path(&fixture.service, root.path(), &cwd, &a);
    let b_path = path(&fixture.service, root.path(), &cwd, &b);
    append_visit(&a_path, &a, &uuid::Uuid::new_v4().to_string(), None);
    let b_ids = append_visit(&b_path, &b, &uuid::Uuid::new_v4().to_string(), None);
    {
        let mut mux = fixture.service.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.agent_type = Some("claude".into());
        target.agent_session_id = Some(a.clone());
        target.session_binding_nonce = Some("stopped-A".into());
        target.reported_session_binding_nonce = Some("stopped-A".into());
        target.cwd = Some(cwd.clone());
        target.backing = TabBacking::ChatBackend {
            plugin_id: "claude".into(),
            session_id: a.clone(),
        };
    }
    assert!(engine::for_tab(&tab).is_none());
    let HostTranscriptRead::Page { page: stopped } =
        host_reader::read(&fixture.service, &tab, "stopped-reader", false, None).unwrap()
    else {
        panic!("the stopped reader must establish A's disk source")
    };
    assert!(!stopped.rows.is_empty());
    assert!(engine::for_tab(&tab).is_none());
    let adapter = fixture
        .service
        .agent_registry
        .provider_arc("claude")
        .unwrap();
    let stopped_tab = fixture.service.mux.read().get_tab(&tab).unwrap().clone();
    let (old_file, _) = frozen::open(&fixture.service, &stopped_tab, adapter.as_ref(), &cwd, &a)
        .unwrap()
        .unwrap();
    let _runtime = bind_runtime(&fixture.service, &tab, &cwd, &b, "launch-B");
    let (epoch, before_late_reader) = all_pages(&fixture.service, &tab);
    assert_messages(&before_late_reader, &[&b_ids]);

    assert!(old_file.before(adapter.as_ref(), old_file.end).is_err());
    assert!(frozen::open(&fixture.service, &stopped_tab, adapter.as_ref(), &cwd, &a).is_err());
    assert!(
        frozen::open_for_launch(&fixture.service, &stopped_tab, adapter.as_ref(), &cwd, &a,)
            .is_err()
    );
    assert!(matches!(
        host_reader::page(
            &fixture.service,
            &tab,
            &stopped.epoch,
            &HostTranscriptTarget::Around {
                id: stopped.rows[0].id.clone()
            },
        )
        .unwrap(),
        HostTranscriptPageResult::Unavailable {
            reason: HostTranscriptUnavailable::EpochChanged
        }
    ));

    let (after_epoch, after_late_reader) = all_pages(&fixture.service, &tab);
    assert_eq!(after_epoch, epoch);
    assert_eq!(after_late_reader, before_late_reader);
}

fn select_source(
    svc: &crate::service::ServiceContext,
    tab: &str,
    cwd: &str,
    session: &str,
    nonce: &str,
    runtime: bool,
) {
    let mut mux = svc.mux.write();
    let target = mux.get_tab_mut(tab).unwrap();
    target.agent_type = Some("claude".into());
    target.agent_session_id = Some(session.into());
    target.session_binding_nonce = Some(nonce.into());
    target.reported_session_binding_nonce = Some(nonce.into());
    target.cwd = Some(cwd.into());
    target.backing = if runtime {
        TabBacking::ChatBackend {
            plugin_id: "claude".into(),
            session_id: session.into(),
        }
    } else {
        TabBacking::Pty
    };
    target.restorable_launch.session_store = Some(
        serde_json::from_value(serde_json::json!({
            "provider":"claude", "entries":[{"variable":"CLAUDE_CONFIG_DIR","value":null}]
        }))
        .unwrap(),
    );
}

#[test]
fn a_new_session_file_is_readable_after_runtime_stop_or_failure_before_prepare() {
    use crate::service::tab_chat::host_reader;

    for prepared in [true, false] {
        let root = tempfile::tempdir().unwrap();
        let (mux, tab) = MultiplexerState::new();
        let fixture = ServiceFixture::new(mux);
        fixture
            .service
            .agent_registry
            .register_provider(Box::new(provider_at(root.path())));
        let project = root.path().join("project");
        std::fs::create_dir(&project).unwrap();
        let cwd = project.to_string_lossy().into_owned();
        let a = uuid::Uuid::new_v4().to_string();
        let b = uuid::Uuid::new_v4().to_string();
        let a_path = path(&fixture.service, root.path(), &cwd, &a);
        let b_path = path(&fixture.service, root.path(), &cwd, &b);
        append_visit(&a_path, &a, &uuid::Uuid::new_v4().to_string(), None);
        select_source(&fixture.service, &tab, &cwd, &a, "stopped-A", true);
        let HostTranscriptRead::Page { page: previous } =
            host_reader::read(&fixture.service, &tab, "reader-A", false, None).unwrap()
        else {
            panic!("A must be readable before replacement")
        };
        select_source(&fixture.service, &tab, &cwd, &b, "new-B", true);
        assert!(!b_path.exists());
        let runtime = prepared.then(|| bind_runtime(&fixture.service, &tab, &cwd, &b, "new-B"));
        assert!(!b_path.exists());
        let ids = append_visit(&b_path, &b, &uuid::Uuid::new_v4().to_string(), None);
        drop(runtime);
        assert!(engine::for_tab(&tab).is_none());
        let HostTranscriptRead::Page { page } =
            host_reader::read(&fixture.service, &tab, "reader-B", false, None).unwrap()
        else {
            panic!("the current B file must open after stop or failed launch")
        };
        assert_ne!(page.epoch, previous.epoch);
        assert_messages(&page.rows, &[&ids]);
        assert_eq!(page.older, HostTranscriptOlder::Complete);
    }
}

#[test]
fn terminal_current_binding_pages_an_existing_session_without_a_send() {
    use crate::service::tab_chat::host_reader;

    let root = tempfile::tempdir().unwrap();
    let (mux, tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(provider_at(root.path())));
    let project = root.path().join("project");
    std::fs::create_dir(&project).unwrap();
    let cwd = project.to_string_lossy().into_owned();
    let a = uuid::Uuid::new_v4().to_string();
    let b = uuid::Uuid::new_v4().to_string();
    let a_path = path(&fixture.service, root.path(), &cwd, &a);
    let b_path = path(&fixture.service, root.path(), &cwd, &b);
    append_visit(&a_path, &a, &uuid::Uuid::new_v4().to_string(), None);
    let mut ids = Vec::new();
    for _ in 0..3 {
        let rows = append_visit(
            &b_path,
            &b,
            &uuid::Uuid::new_v4().to_string(),
            ids.last().map(String::as_str),
        );
        ids.extend(rows);
    }
    select_source(&fixture.service, &tab, &cwd, &a, "terminal-A", false);
    assert!(matches!(
        host_reader::read(&fixture.service, &tab, "reader-A", false, None).unwrap(),
        HostTranscriptRead::Page { .. }
    ));
    select_source(&fixture.service, &tab, &cwd, &b, "terminal-B", false);
    let HostTranscriptRead::Page { mut page } =
        host_reader::read(&fixture.service, &tab, "reader-B", false, None).unwrap()
    else {
        panic!("terminal B must open without a send")
    };
    let epoch = page.epoch.clone();
    assert_eq!(page.older, HostTranscriptOlder::Available);
    let mut chunks = Vec::new();
    let mut seen = HashSet::new();
    for _ in 0..8 {
        assert_eq!(page.epoch, epoch);
        assert_ne!(page.older, HostTranscriptOlder::Lost);
        for row in &page.rows {
            assert!(seen.insert(row.id.clone()));
        }
        let anchor = page.rows.first().unwrap().id.clone();
        let complete = page.older == HostTranscriptOlder::Complete;
        chunks.push(page.rows);
        if complete {
            let rows: Vec<ChatMsg> = chunks.into_iter().rev().flatten().collect();
            assert_messages(&rows, &[&ids]);
            assert!(engine::for_tab(&tab).is_none());
            assert!(!fixture.service.chat_send_ledger.has_records_for_tab(&tab));
            return;
        }
        let HostTranscriptPageResult::Page { page: older } = host_reader::page(
            &fixture.service,
            &tab,
            &epoch,
            &HostTranscriptTarget::Before { id: anchor },
        )
        .unwrap() else {
            panic!("every advertised current terminal page must be readable")
        };
        page = older;
    }
    panic!("the bounded terminal fixture must reach the first row");
}

fn public_pages(
    svc: &crate::service::ServiceContext,
    tab: &str,
    mut page: codeterm_types::host_transcript::HostTranscriptPage,
) -> Vec<ChatMsg> {
    let epoch = page.epoch.clone();
    let mut chunks = Vec::new();
    let mut ids = HashSet::new();
    for _ in 0..16 {
        assert_eq!(page.epoch, epoch);
        assert_ne!(page.older, HostTranscriptOlder::Lost);
        for row in &page.rows {
            assert!(ids.insert(row.id.clone()));
        }
        let anchor = page.rows.first().unwrap().id.clone();
        let complete = page.older == HostTranscriptOlder::Complete;
        chunks.push(page.rows);
        if complete {
            let rows: Vec<ChatMsg> = chunks.into_iter().rev().flatten().collect();
            assert!(rows.windows(2).all(|pair| pair[0].seq < pair[1].seq));
            return rows;
        }
        let HostTranscriptPageResult::Page { page: older } = tab_chat::host_reader::page(
            svc,
            tab,
            &epoch,
            &HostTranscriptTarget::Before { id: anchor },
        )
        .unwrap() else {
            panic!("the advertised older page must be readable")
        };
        page = older;
    }
    panic!("the fixture must reach its first row")
}

#[test]
fn a_hand_adopted_live_terminal_follows_rows_and_reopens_without_a_runtime() {
    use crate::service::tab_chat::{host_pty_transcript, host_reader, snapshot_source};
    use std::sync::mpsc;

    let root = tempfile::tempdir().unwrap();
    let (mux, tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(provider_at(root.path())));
    let project = root.path().join("project");
    std::fs::create_dir(&project).unwrap();
    let cwd = project.to_string_lossy().into_owned();
    let session = uuid::Uuid::new_v4().to_string();
    let source_path = path(&fixture.service, root.path(), &cwd, &session);
    let mut ids = Vec::new();
    for _ in 0..3 {
        let rows = append_visit(
            &source_path,
            &session,
            &uuid::Uuid::new_v4().to_string(),
            ids.last().map(String::as_str),
        );
        ids.extend(rows);
    }
    select_source(
        &fixture.service,
        &tab,
        &cwd,
        &session,
        "manual-terminal",
        false,
    );
    let gate = fixture.service.pty.lock().spawn_gate();
    let built = crate::pty::manager::build_session(
        gate,
        None,
        Some(cwd.clone()),
        80,
        24,
        Default::default(),
    )
    .unwrap();
    let (pty, child) = fixture.service.pty.lock().register_session(None, built);
    assert!(child.child_exit_code().is_none());
    let target = {
        let mut mux = fixture.service.mux.write();
        let current = mux.get_tab_mut(&tab).unwrap();
        current.pty_id = Some(pty);
        current.clone()
    };
    assert!(target.restorable_launch.execution_mode.is_none());
    assert!(snapshot_source::runtime_backing_provider(&fixture.service, &target).is_none());
    assert!(crate::service::agent_runtime::requested_for_tab(
        &fixture.service,
        &tab
    ));
    for mode in ["sleeping", "waking", "stopped", "chat"] {
        let mut kept = target.clone();
        match mode {
            "sleeping" => kept.slept_at_ms = Some(1),
            "waking" => kept.agent_booting = true,
            "stopped" => kept.frozen = true,
            _ => {
                kept.backing = TabBacking::ChatBackend {
                    plugin_id: "claude".into(),
                    session_id: session.clone(),
                }
            }
        }
        assert!(snapshot_source::runtime_backing_provider(&fixture.service, &kept).is_some());
    }
    {
        let _owned = test_support::loaded_runtime(
            &target,
            fixture.service.agent_registry.provider_arc("claude"),
        );
        assert!(snapshot_source::runtime_backing_provider(&fixture.service, &target).is_some());
        let owner = engine::for_tab(&tab).unwrap();
        owner
            .thread_loaded
            .store(false, std::sync::atomic::Ordering::Release);
        for phase in [
            crate::service::agent_runtime::model::RuntimePhase::Loading,
            crate::service::agent_runtime::model::RuntimePhase::Degraded {
                reason: "recoverable fixture".into(),
            },
            crate::service::agent_runtime::model::RuntimePhase::Unloaded { reason: None },
        ] {
            owner.state.lock().phase = phase;
            assert!(!engine::has_live_bound_session(&target));
            assert!(snapshot_source::runtime_backing_provider(&fixture.service, &target).is_some());
        }
        let epoch = owner.context.lock().epoch;
        assert!(owner
            .state
            .lock()
            .set_recovering(epoch, 1, 3, "fixture recovery"));
        assert!(snapshot_source::runtime_backing_provider(&fixture.service, &target).is_some());
        let mut foreign = target.clone();
        foreign.session_binding_nonce = Some("other-binding".into());
        assert!(snapshot_source::runtime_backing_provider(&fixture.service, &foreign).is_none());
        foreign = target.clone();
        foreign.agent_session_id = Some("other-session".into());
        assert!(snapshot_source::runtime_backing_provider(&fixture.service, &foreign).is_none());
    }

    let fresh = uuid::Uuid::new_v4().to_string();
    let watch_id = fresh.clone();
    let (published, observed) = mpsc::channel();
    let listener = fixture
        .ui
        .listen(&format!("tab-chat-msg-{tab}"), move |value| {
            if value["transcript_change"]["upserts"]
                .as_array()
                .is_some_and(|rows| {
                    rows.iter()
                        .any(|row| row["id"].as_str().is_some_and(|id| id.contains(&watch_id)))
                })
            {
                let _ = published.send(());
            }
        });
    let HostTranscriptRead::Page { page: first } =
        host_reader::read(&fixture.service, &tab, "manual-reader", true, None).unwrap()
    else {
        panic!("the manual terminal must attach")
    };
    assert_eq!(first.older, HostTranscriptOlder::Available);
    assert!(fixture.service.chat_registry.is_running(&tab));
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&source_path)
        .unwrap();
    writeln!(
        file,
        "{}",
        serde_json::json!({"type":"assistant","uuid":fresh,
        "parentUuid":ids.last().unwrap(),"sessionId":session,"message":{"role":"assistant",
        "content":[{"type":"text","text":"after manual attach"}]}})
    )
    .unwrap();
    file.flush().unwrap();
    drop(file);
    observed.recv_timeout(Duration::from_secs(30)).unwrap();
    let Some(HostTranscriptRead::Page { page: live }) = host_pty_transcript::reader::read(
        &fixture.service,
        &tab,
        &session,
        Some("manual-terminal"),
        None,
    )
    .unwrap() else {
        panic!("the follower must commit a canonical row before its event")
    };
    assert_eq!(live.epoch, first.epoch);
    assert!(live
        .rows
        .iter()
        .any(|row| row.id.contains(&fresh) && row.content == "after manual attach"));
    fixture.service.chat_registry.stop(&tab, "manual-reader");
    let HostTranscriptRead::Page { page: reopened } =
        host_reader::read(&fixture.service, &tab, "manual-reopened", true, None).unwrap()
    else {
        panic!("the manual terminal must reopen")
    };
    assert_eq!(reopened.epoch, live.epoch);
    assert_eq!(reopened.rows, live.rows);
    ids.push(fresh);
    assert_messages(&public_pages(&fixture.service, &tab, reopened), &[&ids]);
    assert!(engine::for_tab(&tab).is_none());
    assert!(!fixture.service.chat_send_ledger.has_records_for_tab(&tab));
    fixture.ui.unlisten(listener);
    fixture.service.chat_registry.shutdown_tab(&tab);
}

#[test]
fn a_grown_stopped_source_refreezes_on_fresh_attach_without_changing_old_pages() {
    use crate::service::tab_chat::host_reader;

    let root = tempfile::tempdir().unwrap();
    let (mux, tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(provider_at(root.path())));
    let project = root.path().join("project");
    std::fs::create_dir(&project).unwrap();
    let cwd = project.to_string_lossy().into_owned();
    let session = uuid::Uuid::new_v4().to_string();
    let source_path = path(&fixture.service, root.path(), &cwd, &session);
    let first_ids = append_visit(
        &source_path,
        &session,
        &uuid::Uuid::new_v4().to_string(),
        None,
    );
    select_source(
        &fixture.service,
        &tab,
        &cwd,
        &session,
        "stopped-source",
        true,
    );
    let HostTranscriptRead::Page { page: first } =
        host_reader::read(&fixture.service, &tab, "stopped-reader", false, None).unwrap()
    else {
        panic!("the stopped source must attach")
    };
    assert_messages(&first.rows, &[&first_ids]);
    let old_last = first.rows.last().unwrap().id.clone();
    let later_ids = append_visit(
        &source_path,
        &session,
        &uuid::Uuid::new_v4().to_string(),
        first_ids.last().map(String::as_str),
    );
    let HostTranscriptPageResult::Page { page: old_tail } = host_reader::page(
        &fixture.service,
        &tab,
        &first.epoch,
        &HostTranscriptTarget::After {
            id: old_last.clone(),
        },
    )
    .unwrap() else {
        panic!("an existing read must retain its captured source cut")
    };
    assert!(old_tail.rows.is_empty());
    let HostTranscriptRead::Page { page: fresh } =
        host_reader::read(&fixture.service, &tab, "fresh-reader", false, None).unwrap()
    else {
        panic!("a fresh attach must refreeze the grown source")
    };
    assert_ne!(fresh.epoch, first.epoch);
    assert_messages(
        &public_pages(&fixture.service, &tab, fresh.clone()),
        &[&first_ids, &later_ids],
    );
    let HostTranscriptRead::Page { page: repeated } =
        host_reader::read(&fixture.service, &tab, "repeat-reader", false, None).unwrap()
    else {
        panic!("an unchanged source must remain readable")
    };
    assert_eq!(repeated.epoch, fresh.epoch);
    assert_eq!(repeated.rows, fresh.rows);
    let metadata = std::fs::metadata(&source_path).unwrap();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&source_path)
        .unwrap()
        .set_times(
            std::fs::FileTimes::new()
                .set_modified(metadata.modified().unwrap() + Duration::from_secs(2)),
        )
        .unwrap();
    assert_eq!(
        std::fs::metadata(&source_path).unwrap().len(),
        metadata.len()
    );
    let HostTranscriptRead::Page {
        page: changed_stamp,
    } = host_reader::read(&fixture.service, &tab, "mtime-reader", false, None).unwrap()
    else {
        panic!("a changed stopped file stamp must also refreeze")
    };
    assert_ne!(changed_stamp.epoch, repeated.epoch);
    assert_eq!(changed_stamp.rows, repeated.rows);
    assert!(matches!(
        host_reader::page(
            &fixture.service,
            &tab,
            &first.epoch,
            &HostTranscriptTarget::Around { id: old_last },
        )
        .unwrap(),
        HostTranscriptPageResult::Unavailable {
            reason: HostTranscriptUnavailable::EpochChanged
        }
    ));
}
