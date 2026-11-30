use super::super::{prepare_image_input, submit_operation, turn_input};
use crate::agent::provider::AgentProvider;
use base64::{prelude::BASE64_STANDARD, Engine};
use codeterm_plugin::{
    agent_runtime::*,
    js_runtime::{JsProvider, PluginManifest, PluginVm},
};
use codeterm_wire::envelope::{parse_envelope, MessageSegment};
use image::{codecs::png::PngEncoder, ExtendedColorType, ImageEncoder};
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

fn image_marker_with_label(path: &Path, label: &str) -> String {
    format!(
        "<domios type=\"attachment\" kind=\"image\" path=\"{}\" label=\"{label}\" />",
        path.display()
    )
}

fn make_png(width: u32, height: u32, seed: u64) -> Vec<u8> {
    let mut rng = StdRng::seed_from_u64(seed);
    let mut pixels = vec![0; (width * height * 3) as usize];
    rng.fill_bytes(&mut pixels);
    let mut png = Vec::new();
    PngEncoder::new(&mut png)
        .write_image(&pixels, width, height, ExtendedColorType::Rgb8)
        .unwrap();
    png
}

fn assert_in_inbox(staged_path: &str, inbox: &Path) {
    assert!(!staged_path.starts_with(r"\\?\"));
    assert_eq!(
        Path::new(staged_path)
            .parent()
            .unwrap()
            .canonicalize()
            .unwrap(),
        inbox.canonicalize().unwrap()
    );
}

fn add_claim(context: &mut RuntimeContext, input: TurnInput) {
    context.claimed_sends.push(ClaimedSend {
        send_id: SEND.into(),
        thread_id: THREAD.into(),
        input,
    });
}

fn runtime_contexts(cwd: &Path) -> (RuntimeContext, RuntimeContext) {
    let unbound = RuntimeContext {
        epoch: 1,
        tab_id: "image-tab".into(),
        binding_nonce: "image-nonce".into(),
        cwd: cwd.to_string_lossy().into_owned(),
        host_version: "1.19.1".into(),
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
async fn small_png_is_inlined_losslessly_without_jpeg_conversion() {
    let dir = tempfile::tempdir().unwrap();
    let inbox = dir.path().join("pad").join("inbox");
    let path = dir.path().join("small.png");
    let png = make_png(120, 120, 7);
    assert!(png.len() <= 512 * 1024);
    std::fs::write(&path, &png).unwrap();

    let text = format!("Inspect {}", image_marker(&path));
    let (unbound, mut context) = runtime_contexts(dir.path());
    let input = prepare_image_input(
        turn_input(&text),
        false,
        context.clone(),
        THREAD,
        SEND,
        Some(&inbox),
    )
    .unwrap();

    assert_eq!(input.text, text);
    assert_eq!(input.attachments.len(), 1);
    let attachment = &input.attachments[0];
    assert_eq!(attachment.mime_type, "image/png");
    assert_eq!(attachment.path.as_deref(), path.to_str());
    let decoded = BASE64_STANDARD
        .decode(attachment.data.as_deref().unwrap())
        .unwrap();
    assert_eq!(decoded, png);
    assert!(
        !inbox.exists(),
        "small inlined PNG must not stage into inbox"
    );

    add_claim(&mut context, input.clone());
    let operation = submit_operation(&context, THREAD, SEND, input.clone());
    validate_runtime_size(&(&context, &operation), MAX_RUNTIME_VALUE_BYTES).unwrap();

    let adapter = open_image_session(&unbound).await;
    let plan = adapter.runtime_plan(&context, &operation).await.unwrap();
    let RuntimeAction::Request { call } = &plan.action else {
        panic!("submit did not produce an ACP request: {:?}", plan.action);
    };
    let prompt = call.params["prompt"].as_array().unwrap();
    assert_eq!(prompt.len(), 2);
    assert_eq!(prompt[0], json!({"type":"text","text":text}));
    assert_eq!(
        prompt[1],
        json!({"type":"image","mimeType":"image/png","data":input.attachments[0].data})
    );
}

#[tokio::test]
async fn large_png_stages_losslessly_into_pad_inbox_and_reaches_acp_as_resource_link() {
    let dir = tempfile::tempdir().unwrap();
    let inbox = dir.path().join("pad").join("inbox");
    let source = dir.path().join("diagram large.png");
    let png = make_png(800, 700, 11);
    assert!(png.len() > 1_500_000);
    std::fs::write(&source, &png).unwrap();

    let quoted = format!("`{}`", image_marker(&source));
    let text = format!(
        "Analyze {} and keep {quoted}",
        image_marker_with_label(&source, "diagram")
    );
    let (unbound, mut context) = runtime_contexts(dir.path());
    let input = prepare_image_input(
        turn_input(&text),
        false,
        context.clone(),
        THREAD,
        SEND,
        Some(&inbox),
    )
    .unwrap();

    assert_eq!(input.attachments.len(), 1);
    let attachment = &input.attachments[0];
    assert!(attachment.data.is_none());
    assert_eq!(attachment.mime_type, "image/png");
    let staged_path = attachment.path.as_deref().unwrap();
    assert_in_inbox(staged_path, &inbox);
    assert_ne!(staged_path, source.to_str().unwrap());
    assert!(staged_path.ends_with(".png"));
    assert_eq!(std::fs::read(staged_path).unwrap(), png);
    assert_eq!(std::fs::read(&source).unwrap(), png);
    assert!(
        input.text.contains(&quoted),
        "quoted example must stay intact"
    );

    let segments = parse_envelope(&input.text);
    let found: Vec<_> = segments
        .into_iter()
        .filter_map(|segment| match segment {
            MessageSegment::Attachment {
                kind, path, label, ..
            } => Some((kind, path, label)),
            _ => None,
        })
        .collect();
    assert_eq!(
        found,
        vec![("image".into(), staged_path.into(), Some("diagram".into()))]
    );

    add_claim(&mut context, input.clone());
    let operation = submit_operation(&context, THREAD, SEND, input.clone());
    validate_runtime_size(&(&context, &operation), MAX_RUNTIME_VALUE_BYTES).unwrap();

    let adapter = open_image_session(&unbound).await;
    let plan = adapter.runtime_plan(&context, &operation).await.unwrap();
    let RuntimeAction::Request { call } = &plan.action else {
        panic!("submit did not produce an ACP request: {:?}", plan.action);
    };
    assert_eq!(call.method, "session/prompt");
    let prompt = call.params["prompt"].as_array().unwrap();
    assert_eq!(prompt.len(), 2);
    assert_eq!(prompt[0], json!({"type":"text","text":input.text}));
    let block = &prompt[1];
    assert_eq!(block["type"], "resource_link");
    assert_eq!(block["mimeType"], "image/png");
    let uri = block["uri"].as_str().unwrap();
    assert!(uri.starts_with("file:///"), "unexpected URI: {uri}");
    assert!(uri.contains("/inbox/"), "URI must target inbox: {uri}");
    assert_eq!(
        block["name"].as_str().unwrap(),
        Path::new(staged_path)
            .file_name()
            .unwrap()
            .to_str()
            .unwrap()
    );

    // Pre-populated oversized base64 data also drops bytes and stages cleanly instead of refusing.
    let mut pre_populated = turn_input(&image_marker(&source));
    pre_populated.attachments[0].data = Some(BASE64_STANDARD.encode(&png));
    let staged_again = prepare_image_input(
        pre_populated,
        false,
        context.clone(),
        THREAD,
        SEND,
        Some(&inbox),
    )
    .unwrap();
    assert!(staged_again.attachments[0].data.is_none());
    let second_staged = staged_again.attachments[0].path.as_deref().unwrap();
    assert_in_inbox(second_staged, &inbox);
    assert_eq!(std::fs::read(second_staged).unwrap(), png);
}

#[tokio::test]
async fn mixed_batch_with_heavy_claimed_sends_stays_within_budget_and_reaches_acp() {
    let dir = tempfile::tempdir().unwrap();
    let inbox = dir.path().join("pad").join("inbox");
    let mut text = String::from("Compare these screenshots");

    let small_path = dir.path().join("small.png");
    let small_png = make_png(120, 120, 21);
    assert!(small_png.len() <= 512 * 1024);
    std::fs::write(&small_path, &small_png).unwrap();
    text.push(' ');
    text.push_str(&image_marker(&small_path));

    let mut large_originals = Vec::new();
    for index in 0..4 {
        let folder = dir.path().join(index.to_string());
        std::fs::create_dir(&folder).unwrap();
        let path = folder.join("image.png");
        let png = make_png(800, 700, 42 + index as u64);
        assert!(png.len() > MAX_RUNTIME_VALUE_BYTES * 3 / 8);
        std::fs::write(&path, &png).unwrap();
        text.push(' ');
        text.push_str(&image_marker(&path));
        large_originals.push((path, png));
    }

    let (unbound, mut context) = runtime_contexts(dir.path());
    context.claimed_sends.push(ClaimedSend {
        send_id: "earlier".into(),
        thread_id: THREAD.into(),
        input: TurnInput {
            text: "\\\"".repeat(170_000),
            attachments: Vec::new(),
        },
    });

    let input = prepare_image_input(
        turn_input(&text),
        false,
        context.clone(),
        THREAD,
        SEND,
        Some(&inbox),
    )
    .unwrap();
    assert_eq!(input.attachments.len(), 5);
    assert_eq!(input.attachments[0].mime_type, "image/png");
    assert_eq!(
        BASE64_STANDARD
            .decode(input.attachments[0].data.as_deref().unwrap())
            .unwrap(),
        small_png
    );
    for (attachment, (original_path, original_png)) in
        input.attachments[1..].iter().zip(&large_originals)
    {
        assert!(attachment.data.is_none());
        assert_eq!(attachment.mime_type, "image/png");
        let staged = attachment.path.as_deref().unwrap();
        assert_in_inbox(staged, &inbox);
        assert_eq!(std::fs::read(staged).unwrap(), *original_png);
        assert_eq!(std::fs::read(original_path).unwrap(), *original_png);
    }

    let prepared = input.attachments.clone();
    add_claim(&mut context, input.clone());
    let operation = submit_operation(&context, THREAD, SEND, input.clone());
    validate_runtime_size(&(&context, &operation), MAX_RUNTIME_VALUE_BYTES).unwrap();

    let adapter = open_image_session(&unbound).await;
    let plan = adapter.runtime_plan(&context, &operation).await.unwrap();
    let RuntimeAction::Request { call } = &plan.action else {
        panic!("submit did not produce an ACP request: {:?}", plan.action);
    };
    assert_eq!(call.method, "session/prompt");
    let prompt = call.params["prompt"].as_array().unwrap();
    assert_eq!(prompt.len(), 6);
    assert_eq!(prompt[0], json!({"type":"text","text":input.text}));
    assert_eq!(
        prompt[1],
        json!({"type":"image","mimeType":"image/png","data":prepared[0].data})
    );
    for (block, attachment) in prompt[2..].iter().zip(&prepared[1..]) {
        assert_eq!(block["type"], "resource_link");
        assert_eq!(block["mimeType"], "image/png");
        assert!(block["uri"].as_str().unwrap().contains("/inbox/"));
        assert_eq!(
            block["name"].as_str().unwrap(),
            Path::new(attachment.path.as_deref().unwrap())
                .file_name()
                .unwrap()
                .to_str()
                .unwrap()
        );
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

    // When heavy claimed_sends exhaust the dynamic inline budget, even <=512 KiB PNGs overflow cleanly to pad staging.
    let mut tight_context = RuntimeContext {
        thread_id: Some(THREAD.into()),
        ..unbound.clone()
    };
    tight_context.claimed_sends.push(ClaimedSend {
        send_id: "heavy".into(),
        thread_id: THREAD.into(),
        input: TurnInput {
            text: "x".repeat(MAX_RUNTIME_VALUE_BYTES - 700_000),
            attachments: Vec::new(),
        },
    });
    let medium_path = dir.path().join("medium.png");
    let medium_png = make_png(380, 380, 99);
    assert!(medium_png.len() <= 512 * 1024 && medium_png.len() > 250_000);
    std::fs::write(&medium_path, &medium_png).unwrap();
    let overflow_text = format!("Tight budget {}", image_marker(&medium_path));
    let overflow_input = prepare_image_input(
        turn_input(&overflow_text),
        false,
        tight_context.clone(),
        THREAD,
        SEND,
        Some(&inbox),
    )
    .unwrap();
    assert!(overflow_input.attachments[0].data.is_none());
    let overflow_staged = overflow_input.attachments[0].path.as_deref().unwrap();
    assert_in_inbox(overflow_staged, &inbox);
    assert_eq!(std::fs::read(overflow_staged).unwrap(), medium_png);
    add_claim(&mut tight_context, overflow_input.clone());
    let overflow_op = submit_operation(&tight_context, THREAD, SEND, overflow_input);
    validate_runtime_size(&(&tight_context, &overflow_op), MAX_RUNTIME_VALUE_BYTES).unwrap();
}

#[test]
fn already_in_pad_inbox_image_is_reused_without_duplicating() {
    let dir = tempfile::tempdir().unwrap();
    let inbox = dir.path().join("pad").join("inbox");
    std::fs::create_dir_all(&inbox).unwrap();
    let existing = inbox.join("already-staged.png");
    let png = make_png(700, 600, 33);
    assert!(png.len() > 512 * 1024);
    std::fs::write(&existing, &png).unwrap();

    let text = format!("Reuse {}", image_marker(&existing));
    let (_, context) = runtime_contexts(dir.path());
    let input = prepare_image_input(
        turn_input(&text),
        false,
        context,
        THREAD,
        SEND,
        Some(&inbox),
    )
    .unwrap();

    assert!(input.attachments[0].data.is_none());
    let entries: Vec<_> = std::fs::read_dir(&inbox)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();
    assert_eq!(
        entries.len(),
        1,
        "inbox file must be reused without duplicating"
    );
    assert_eq!(
        Path::new(input.attachments[0].path.as_deref().unwrap())
            .canonicalize()
            .unwrap(),
        existing.canonicalize().unwrap()
    );
    assert_eq!(std::fs::read(&existing).unwrap(), png);
}

#[tokio::test]
async fn missing_pad_inbox_falls_back_cleanly_to_original_path() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("fallback.png");
    let png = make_png(700, 600, 55);
    assert!(png.len() > 512 * 1024);
    std::fs::write(&source, &png).unwrap();

    let text = format!("Fallback {}", image_marker(&source));
    let (unbound, mut context) = runtime_contexts(dir.path());
    let input = prepare_image_input(
        turn_input(&text),
        false,
        context.clone(),
        THREAD,
        SEND,
        None,
    )
    .unwrap();

    assert!(input.attachments[0].data.is_none());
    assert_eq!(input.attachments[0].path.as_deref(), source.to_str());
    assert_eq!(input.text, text);

    add_claim(&mut context, input.clone());
    let operation = submit_operation(&context, THREAD, SEND, input.clone());
    let adapter = open_image_session(&unbound).await;
    let plan = adapter.runtime_plan(&context, &operation).await.unwrap();
    let RuntimeAction::Request { call } = &plan.action else {
        panic!("submit did not produce an ACP request: {:?}", plan.action);
    };
    let prompt = call.params["prompt"].as_array().unwrap();
    assert_eq!(prompt.len(), 2);
    assert_eq!(prompt[1]["type"], "resource_link");
    assert_eq!(prompt[1]["name"], "fallback.png");
    assert_eq!(prompt[1]["mimeType"], "image/png");
}

#[tokio::test]
async fn mesh_ingested_large_png_stages_into_target_pad_and_reaches_acp_as_resource_link() {
    let dir = tempfile::tempdir().unwrap();
    let mesh_uploads = dir.path().join("mesh-uploads");
    let target_inbox = dir.path().join("target-pad").join("inbox");
    std::fs::create_dir_all(&mesh_uploads).unwrap();

    let mesh_source = mesh_uploads.join("remote-capture.png");
    let png = make_png(800, 700, 77);
    assert!(png.len() > 1_500_000);
    std::fs::write(&mesh_source, &png).unwrap();

    let text = format!(
        "<domios from=\"mesh\" peer=\"peer-remote\">Check remote image {} <tip>reply</tip></domios>",
        image_marker_with_label(&mesh_source, "mesh-photo")
    );
    let (unbound, mut context) = runtime_contexts(dir.path());
    let input = prepare_image_input(
        turn_input(&text),
        false,
        context.clone(),
        THREAD,
        SEND,
        Some(&target_inbox),
    )
    .unwrap();

    assert_eq!(input.attachments.len(), 1);
    let attachment = &input.attachments[0];
    assert!(attachment.data.is_none());
    let staged_path = attachment.path.as_deref().unwrap();
    assert_in_inbox(staged_path, &target_inbox);
    assert_eq!(std::fs::read(staged_path).unwrap(), png);
    assert!(input.text.contains("<tip>reply</tip>"));
    assert!(input.text.contains("label=\"mesh-photo\""));

    let segments = parse_envelope(&input.text);
    let MessageSegment::Frame {
        segments: inner, ..
    } = &segments[0]
    else {
        panic!("expected outer mesh frame, got {:?}", segments);
    };
    assert!(inner.iter().any(|segment| matches!(
        segment,
        MessageSegment::Attachment { kind, path, label, .. }
            if kind == "image" && path == staged_path && label.as_deref() == Some("mesh-photo")
    )));

    add_claim(&mut context, input.clone());
    let operation = submit_operation(&context, THREAD, SEND, input.clone());
    validate_runtime_size(&(&context, &operation), MAX_RUNTIME_VALUE_BYTES).unwrap();

    let adapter = open_image_session(&unbound).await;
    let plan = adapter.runtime_plan(&context, &operation).await.unwrap();
    let RuntimeAction::Request { call } = &plan.action else {
        panic!("submit did not produce an ACP request: {:?}", plan.action);
    };
    let prompt = call.params["prompt"].as_array().unwrap();
    assert_eq!(prompt.len(), 2);
    assert_eq!(prompt[0], json!({"type":"text","text":input.text}));
    assert_eq!(prompt[1]["type"], "resource_link");
    assert_eq!(prompt[1]["mimeType"], "image/png");
    assert!(prompt[1]["uri"].as_str().unwrap().contains("/inbox/"));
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
