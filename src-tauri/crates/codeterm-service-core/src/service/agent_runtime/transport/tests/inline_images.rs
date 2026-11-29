use super::super::{prepare_image_input, submit_operation, turn_input};
use crate::agent::provider::AgentProvider;
use base64::{prelude::BASE64_STANDARD, Engine};
use codeterm_plugin::{
    agent_runtime::*,
    js_runtime::{JsProvider, PluginManifest, PluginVm},
};
use image::{codecs::png::PngEncoder, ExtendedColorType, ImageEncoder, ImageFormat};
use rand::{rngs::StdRng, RngCore, SeedableRng};
use serde_json::json;
use std::{path::Path, sync::Arc};

const THREAD: &str = "image-thread";
const SEND: &str = "image-send";

fn image_marker(path: &Path) -> String {
    format!(
        "<domios type=\"attachment\" kind=\"image\" path=\"{}\" />",
        path.display()
    )
}

fn add_claim(context: &mut RuntimeContext, input: TurnInput) {
    context.claimed_sends.push(ClaimedSend {
        send_id: SEND.into(),
        thread_id: THREAD.into(),
        input,
    });
}

#[tokio::test]
async fn five_inline_images_fit_the_combined_submit_hook_and_reach_acp_as_five_blocks() {
    let dir = tempfile::tempdir().unwrap();
    let mut text = String::from("Compare these screenshots");
    let mut originals = Vec::new();
    let mut rng = StdRng::seed_from_u64(42);
    for index in 0..5 {
        let folder = dir.path().join(index.to_string());
        std::fs::create_dir(&folder).unwrap();
        let path = folder.join("image.png");
        let mut pixels = vec![0; 800 * 700 * 3];
        rng.fill_bytes(&mut pixels);
        let mut png = Vec::new();
        PngEncoder::new(&mut png)
            .write_image(&pixels, 800, 700, ExtendedColorType::Rgb8)
            .unwrap();
        assert!(png.len() > MAX_RUNTIME_VALUE_BYTES * 3 / 8);
        std::fs::write(&path, &png).unwrap();
        text.push(' ');
        text.push_str(&image_marker(&path));
        originals.push((path, png));
    }
    let unbound = RuntimeContext {
        epoch: 1,
        tab_id: "image-tab".into(),
        binding_nonce: "image-nonce".into(),
        cwd: dir.path().to_string_lossy().into_owned(),
        host_version: "1.19.1".into(),
        provider_settings: json!({}),
        ..Default::default()
    };
    let mut context = RuntimeContext {
        thread_id: Some(THREAD.into()),
        ..unbound.clone()
    };
    context.claimed_sends.push(ClaimedSend {
        send_id: "earlier".into(),
        thread_id: THREAD.into(),
        input: TurnInput {
            text: "\\\"".repeat(170_000),
            attachments: Vec::new(),
        },
    });

    let mut original_only = turn_input(&image_marker(&originals[0].0));
    original_only.attachments[0].data = Some(BASE64_STANDARD.encode(&originals[0].1));
    validate_runtime_size(&original_only, MAX_RUNTIME_VALUE_BYTES).unwrap();
    let mut original_context = context.clone();
    add_claim(&mut original_context, original_only.clone());
    let operation = submit_operation(&original_context, THREAD, SEND, original_only);
    assert!(
        validate_runtime_size(&(original_context, operation), MAX_RUNTIME_VALUE_BYTES).is_err()
    );

    let input =
        prepare_image_input(turn_input(&text), false, context.clone(), THREAD, SEND).unwrap();
    assert_eq!(input.text, text);
    assert_eq!(input.attachments.len(), 5);
    let prepared = input.attachments.clone();
    add_claim(&mut context, input.clone());
    let operation = submit_operation(&context, THREAD, SEND, input);
    validate_runtime_size(&(&context, &operation), MAX_RUNTIME_VALUE_BYTES).unwrap();

    let adapter = open_image_session(&unbound).await;
    let plan = adapter.runtime_plan(&context, &operation).await.unwrap();
    let RuntimeAction::Request { call } = &plan.action else {
        panic!("submit did not produce an ACP request: {:?}", plan.action);
    };
    assert_eq!(call.method, "session/prompt");
    let prompt = call.params["prompt"].as_array().unwrap();
    assert_eq!(prompt.len(), 6);
    assert_eq!(prompt[0], json!({"type":"text","text":text}));
    for ((block, attachment), (path, png)) in prompt[1..].iter().zip(&prepared).zip(originals) {
        assert_eq!(attachment.path.as_deref(), path.to_str());
        assert_eq!(std::fs::read(path).unwrap(), png);
        assert_eq!(attachment.mime_type, "image/jpeg");
        assert_eq!(
            *block,
            json!({"type":"image","mimeType":attachment.mime_type,"data":attachment.data})
        );
        let bytes = BASE64_STANDARD
            .decode(block["data"].as_str().unwrap())
            .unwrap();
        image::load_from_memory_with_format(&bytes, ImageFormat::Jpeg).unwrap();
    }

    let response = adapter
        .runtime_response(
            &context,
            &operation,
            &plan.state,
            &RpcReply::Success {
                value: json!({"stopReason":"end_turn"}),
            },
        )
        .await
        .unwrap();
    assert!(matches!(
        response,
        RuntimeStep::Complete { result: RuntimeResult::TurnAccepted { send_id, .. }, .. }
            if send_id == SEND
    ));
}

async fn open_image_session(unbound: &RuntimeContext) -> JsProvider {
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
            json!({"protocolVersion":1,"agentCapabilities":{"promptCapabilities":{"image":true}},"authMethods":[]}),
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
