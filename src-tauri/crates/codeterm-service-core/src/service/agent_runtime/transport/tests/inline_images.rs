use super::super::{prepare_turn_input, submit_operation, turn_input};
use crate::agent::provider::AgentProvider;
use codeterm_plugin::{
    agent_runtime::*,
    js_runtime::{JsProvider, PluginManifest, PluginVm},
};
use serde_json::json;
use std::{path::Path, sync::Arc};

const THREAD: &str = "image-thread";
const SEND: &str = "image-send";

fn runtime_contexts(cwd: &Path) -> (RuntimeContext, RuntimeContext) {
    let unbound = RuntimeContext {
        epoch: 1,
        tab_id: "image-tab".into(),
        binding_nonce: "image-nonce".into(),
        cwd: cwd.to_string_lossy().into_owned(),
        host_version: "1.25.0".into(),
        provider_settings: json!({}),
        ..Default::default()
    };
    let bound = RuntimeContext {
        thread_id: Some(THREAD.into()),
        ..unbound.clone()
    };
    (unbound, bound)
}

#[tokio::test]
async fn acp_delivers_three_large_images_pdf_and_voice_as_text_tags_only() {
    let dir = tempfile::tempdir().unwrap();
    let mut text = String::from("Inspect");
    for index in 0..3 {
        let path = dir.path().join(format!("shot-{index}.png"));
        std::fs::write(&path, vec![0x89u8; 9 * 1024 * 1024]).unwrap();
        text.push_str(&format!(
            " <domios type=\"attachment\" kind=\"image\" path=\"{}\" label=\"image{}\" />",
            path.display(),
            index + 1
        ));
    }
    let pdf = dir.path().join("spec.pdf");
    let voice = dir.path().join("note.ogg");
    std::fs::write(&pdf, b"%PDF-1.7").unwrap();
    std::fs::write(&voice, b"OggS").unwrap();
    text.push_str(&format!(
        " <domios type=\"attachment\" kind=\"file\" path=\"{}\" /> <domios type=\"attachment\" kind=\"voice\" path=\"{}\" />",
        pdf.display(),
        voice.display()
    ));

    let (unbound, mut context) = runtime_contexts(dir.path());
    let input = prepare_turn_input(turn_input(&text), false).unwrap();
    assert!(input.attachments.is_empty());
    assert_eq!(input.text, text);

    context.claimed_sends.push(ClaimedSend {
        send_id: SEND.into(),
        thread_id: THREAD.into(),
        input: input.clone(),
    });
    let operation = submit_operation(&context, THREAD, SEND, input);
    validate_runtime_size(&(&context, &operation), MAX_RUNTIME_VALUE_BYTES).unwrap();

    for caps in [
        json!({"image": true, "audio": true, "embeddedContext": true}),
        json!({}),
    ] {
        let adapter = open_session_with_caps(&unbound, caps).await;
        let plan = adapter.runtime_plan(&context, &operation).await.unwrap();
        let RuntimeAction::Request { call } = &plan.action else {
            panic!("submit did not produce an ACP request: {:?}", plan.action);
        };
        let prompt = call.params["prompt"].as_array().unwrap();
        assert_eq!(prompt, &[json!({"type": "text", "text": text})]);
    }
}

async fn open_session_with_caps(
    unbound: &RuntimeContext,
    prompt_caps: serde_json::Value,
) -> JsProvider {
    let plugin = crate::test_support::fixture_manifest_dir().join("../../../plugins/provider-acp");
    let manifest = PluginManifest::from_json_str(
        &std::fs::read_to_string(plugin.join("plugin.json")).unwrap(),
    )
    .unwrap();
    let vm = PluginVm::from_source(
        &manifest.id,
        std::fs::read_to_string(plugin.join(&manifest.entry)).unwrap(),
    )
    .unwrap();
    let adapter = JsProvider::new(manifest, Arc::new(vm));
    for (operation, reply) in [
        (
            RuntimeOperation::Initialize,
            json!({"protocolVersion":1,"agentCapabilities":{"promptCapabilities":prompt_caps},"authMethods":[]}),
        ),
        (
            RuntimeOperation::OpenThread {
                instructions: String::new(),
                settings: Default::default(),
            },
            json!({"sessionId":THREAD}),
        ),
    ] {
        let plan = adapter.runtime_plan(unbound, &operation).await.unwrap();
        adapter
            .runtime_response(
                unbound,
                &operation,
                &plan.state,
                &RpcReply::Success { value: reply },
            )
            .await
            .unwrap();
    }
    adapter
}
