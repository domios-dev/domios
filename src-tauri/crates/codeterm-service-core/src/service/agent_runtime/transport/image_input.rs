use super::{submit_operation, RuntimeFailure};
use crate::attachments::{read_complete_file, validate_complete_file, CHAT_UPLOAD_CACHE_BYTES};
use crate::service::image_attachments::{fit_inline_jpeg, MAX_SOURCE_BYTES};
use base64::{prelude::BASE64_STANDARD, Engine};
use codeterm_plugin::agent_runtime::{
    validate_runtime_size, ClaimedSend, RuntimeContext, TurnInput, MAX_RUNTIME_STATE_BYTES,
    MAX_RUNTIME_VALUE_BYTES,
};
use std::path::Path;

const JPEG_MIME: &str = "image/jpeg";
// The response hook also takes plan state and an RPC reply.
const RESPONSE_HEADROOM: usize = MAX_RUNTIME_STATE_BYTES + 64 * 1024;

fn inline_limit() -> RuntimeFailure {
    RuntimeFailure::Refused(
        "Images are too large for this agent's inline input limit. Send fewer or smaller images."
            .into(),
    )
}

pub(super) fn prepare_image_input(
    mut input: TurnInput,
    local_paths: bool,
    context: RuntimeContext,
    thread: &str,
    send_id: &str,
) -> Result<TurnInput, RuntimeFailure> {
    let mut remaining = if local_paths {
        CHAT_UPLOAD_CACHE_BYTES
    } else {
        MAX_RUNTIME_VALUE_BYTES as u64
    };
    let mut image_source_bytes = MAX_SOURCE_BYTES;
    let mut images = Vec::new();
    for (index, attachment) in input.attachments.iter_mut().enumerate() {
        let image = attachment.mime_type.starts_with("image/");
        let audio = attachment.mime_type.starts_with("audio/");
        if attachment.data.is_some() || !(image || audio) {
            continue;
        }
        let label = if audio { "Audio" } else { "Image" };
        let path = attachment.path.as_deref().map(Path::new).ok_or_else(|| {
            RuntimeFailure::Refused(format!("{label} attachment path is unavailable"))
        })?;
        let fail = |reason| RuntimeFailure::Refused(format!("{label} was not sent: {reason}"));
        if local_paths {
            remaining -= validate_complete_file(path, remaining).map_err(fail)?;
        } else if audio {
            let bytes = read_complete_file(path, remaining).map_err(fail)?;
            remaining -= bytes.len() as u64;
            attachment.data = Some(BASE64_STANDARD.encode(bytes));
        } else {
            let bytes = read_complete_file(path, image_source_bytes).map_err(fail)?;
            image_source_bytes -= bytes.len() as u64;
            images.push((index, bytes));
        }
    }
    if !images.is_empty() {
        let budget = image_budget(&input, &images, context, thread, send_id)?;
        encode_images(&mut input, images, budget)?;
    }
    validate_runtime_size(&input, MAX_RUNTIME_VALUE_BYTES).map_err(|_| inline_limit())?;
    Ok(input)
}

fn image_budget(
    input: &TurnInput,
    images: &[(usize, Vec<u8>)],
    mut context: RuntimeContext,
    thread: &str,
    send_id: &str,
) -> Result<usize, RuntimeFailure> {
    let mut baseline = input.clone();
    for (index, _) in images {
        let attachment = &mut baseline.attachments[*index];
        attachment.data = Some(String::new());
        if attachment.mime_type.len() < JPEG_MIME.len() {
            attachment.mime_type = JPEG_MIME.into();
        }
    }
    let operation = submit_operation(&context, thread, send_id, baseline.clone());
    context.claimed_sends.push(ClaimedSend {
        send_id: send_id.into(),
        thread_id: thread.into(),
        input: baseline,
    });
    let size = serde_json::to_vec(&(context, operation))
        .map_err(|_| inline_limit())?
        .len();
    // Each base64 string appears in both the claim and the submit operation.
    MAX_RUNTIME_VALUE_BYTES
        .checked_sub(RESPONSE_HEADROOM + size)
        .map(|remaining| remaining / 2)
        .filter(|budget| *budget > 0)
        .ok_or_else(inline_limit)
}

fn encode_images(
    input: &mut TurnInput,
    mut images: Vec<(usize, Vec<u8>)>,
    mut budget: usize,
) -> Result<(), RuntimeFailure> {
    // Give unused space from smaller originals to the larger images.
    images.sort_unstable_by_key(|(_, bytes)| bytes.len());
    let count = images.len();
    for (position, (index, bytes)) in images.into_iter().enumerate() {
        let attachment = &mut input.attachments[index];
        let raw_budget = budget / (count - position) / 4 * 3;
        let bytes = if bytes.len() > raw_budget {
            let jpeg = fit_inline_jpeg(&bytes, raw_budget)
                .map_err(|reason| RuntimeFailure::Refused(format!("Image was not sent: {reason}")))?
                .ok_or_else(inline_limit)?;
            attachment.mime_type = JPEG_MIME.into();
            jpeg
        } else {
            bytes
        };
        let encoded = BASE64_STANDARD.encode(bytes);
        budget -= encoded.len();
        attachment.data = Some(encoded);
    }
    Ok(())
}
