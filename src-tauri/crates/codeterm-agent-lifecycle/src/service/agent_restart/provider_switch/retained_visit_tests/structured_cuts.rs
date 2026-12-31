use super::*;
use codeterm_plugin::provider::AgentProvider;
use codeterm_types::agent::delivery::SourceRecord;
use std::io::Write;

fn provider_at(root: &std::path::Path) -> JsProvider {
    let plugin =
        crate::test_support::fixture_manifest_dir().join("../../../plugins/provider-claude");
    let mut manifest: serde_json::Value =
        serde_json::from_slice(&std::fs::read(plugin.join("plugin.json")).unwrap()).unwrap();
    manifest["sessions"]["rootDir"] = serde_json::json!(root);
    manifest["sessions"]
        .as_object_mut()
        .unwrap()
        .remove("rootEnvironment");
    manifest["capabilities"]["agentRuntime"] = serde_json::json!({"storedHistory":true,"runtime":"stdio-jsonrpc",
        "command":{"binary":"git","args":[]},"requestMethods":{"initialize":["initialize"]},"notificationMethods":[]});
    let json = manifest.to_string();
    let vm = PluginVm::from_source_with(
        "claude",
        std::fs::read_to_string(plugin.join("plugin.js")).unwrap(),
        Some(json.clone()),
    )
    .unwrap();
    JsProvider::new(serde_json::from_str(&json).unwrap(), Arc::new(vm))
}

fn append(path: &std::path::Path, value: serde_json::Value) {
    writeln!(
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .unwrap(),
        "{value}"
    )
    .unwrap();
}

#[test]
fn existing_structured_and_terminal_cuts_keep_chat_capture_structured_on_two_returns() {
    for physical_lower in [false, true] {
        let (mut mux, tab) = MultiplexerState::new();
        let root = tempfile::tempdir().unwrap();
        let cwd = root.path().to_str().unwrap();
        mux.get_tab_mut(&tab).unwrap().cwd = Some(cwd.into());
        let fixture = ServiceFixture::new(mux);
        let provider = provider_at(root.path());
        let provider_id = provider.id().to_owned();
        let session = "same-session";
        let file = provider.session_file_path(cwd, session).unwrap();
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        fixture
            .service
            .agent_registry
            .register_provider(Box::new(provider));
        append(
            &file,
            serde_json::json!({"type":"assistant","uuid":"old-record","sessionId":session,
            "message":{"id":"old-item","role":"assistant","content":[{"type":"text","text":"old answer"}],"stop_reason":"end_turn"}}),
        );
        let old_end = std::fs::metadata(&file).unwrap().len();
        set_active_chat_backend(
            &fixture.service,
            &tab,
            &provider_id,
            session,
            "first-binding",
        );
        let mut old: ContextEpochArchive = serde_json::from_value(serde_json::json!({
            "provider":provider_id,"cwd":cwd,"session_id":session,"transport":"chat_backend",
            "visit":{"id":"saved-bs2","tab_id":tab,"last_used_ms":0,
                "source_identity":"structured:same-session","end_offset":old_end,
                "end_at":{"kind":"structured","thread_id":session,"item_id":"old-item:text:0"}}
        }))
        .unwrap();
        if physical_lower {
            old.transport = ContextEpochTransport::AgentProvider;
            let identity = crate::service::tab_chat::session_file_identity(
                &fixture.service,
                &provider_id,
                cwd,
                session,
            )
            .unwrap()
            .into_string();
            let record = SourceRecord::Jsonl {
                incarnation: identity.clone(),
                record_start: 0,
                record_row: 0,
            };
            let visit = old.visit.as_mut().unwrap();
            visit.source_identity = Some(identity);
            visit.end_digest = crate::service::tab_chat::session_record_digest(
                &fixture.service,
                &provider_id,
                cwd,
                session,
                &record,
            )
            .unwrap();
            visit.end_at = Some(record);
            visit.end_offset = None;
        }
        fixture
            .service
            .mux
            .write()
            .get_tab_mut(&tab)
            .unwrap()
            .context_epoch_archives
            .push(old);
        let mut parent = "old-record".to_owned();
        for round in 0..2 {
            let start = std::fs::metadata(&file).unwrap().len();
            let call = format!("call-{round}");
            let record = format!("call-record-{round}");
            append(
                &file,
                serde_json::json!({"type":"assistant","uuid":record,"parentUuid":parent,"sessionId":session,
                "message":{"id":format!("message-{round}"),"role":"assistant","content":[{"type":"tool_use","id":call,"name":"Read","input":{"file_path":"opaque"}}]}}),
            );
            parent = format!("result-record-{round}");
            append(
                &file,
                serde_json::json!({"type":"user","uuid":parent,"parentUuid":record,"sessionId":session,
                "message":{"role":"user","content":[{"type":"tool_result","tool_use_id":call,"content":"newest completion"}]}}),
            );
            set_active_chat_backend(
                &fixture.service,
                &tab,
                &provider_id,
                session,
                &format!("binding-{round}"),
            );
            let source = fixture.service.mux.read().get_tab(&tab).unwrap().clone();
            let previous = source
                .context_epoch_archives
                .last()
                .unwrap()
                .visit
                .as_ref()
                .unwrap()
                .clone();
            let authority = SwitchSourceAuthority::admitted(&source);
            fixture
                .service
                .finish_provider_switch_source_exit(&authority, false)
                .unwrap();
            fixture
                .service
                .archive_provider_switch_source_for_retirement(&tab, &source, None, true)
                .unwrap();
            let archived = fixture
                .service
                .mux
                .read()
                .get_tab(&tab)
                .unwrap()
                .context_epoch_archives
                .last()
                .unwrap()
                .clone();
            let visit = archived.visit.as_ref().unwrap();
            assert_eq!(visit.start_after, previous.end_at);
            assert_eq!(
                visit.end_at,
                Some(SourceRecord::Structured {
                    thread_id: session.into(),
                    item_id: call.clone()
                })
            );
            assert_eq!(
                visit.source_identity.as_deref(),
                Some("structured:same-session")
            );
            assert_eq!(
                visit.end_offset,
                Some(std::fs::metadata(&file).unwrap().len())
            );
            assert!(visit.end_offset.unwrap() > start);
            let rows = session_segments::archived_session_messages(&fixture.service, &archived);
            assert_eq!(
                rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
                [call.as_str()]
            );
            assert_eq!(rows[0].tool_result.as_deref(), Some("newest completion"));
            assert!(
                matches!(rows[0].source_record.as_ref(),Some(SourceRecord::Jsonl { incarnation,record_start,.. }) if !incarnation.is_empty() && *record_start == start)
            );
        }
    }
}
