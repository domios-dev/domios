use super::*;

pub(super) fn build_chatbackend_inbound(
    envelope: &MessageEnvelope,
    body: &str,
    message_id: String,
) -> (crate::agent::chat_types::ChatMsg, String) {
    let marked = inbound_model_context(envelope, body);
    let inbound_kind = envelope_inbound_kind(envelope);
    let mut msg = crate::agent::chat_types::ChatMsg {
        id: message_id,
        kind: "user".into(),
        content: body.to_string(),
        timestamp: Some(chrono::Utc::now().to_rfc3339()),
        from_label: Some(clean_name(&envelope.from_label)).filter(|s| !s.is_empty()),
        from_tab: Some(short_id(&envelope.from_tab).to_string()).filter(|s| !s.is_empty()),
        from_model: envelope.from_model.clone(),
        from_purpose: envelope.purpose.clone(),
        from_context: envelope.context.clone(),
        from_mesh: envelope.from_mesh.clone().or(envelope.peer.clone()),
        from_plugin: envelope.from_plugin.clone(),
        plugin_icon_svg: envelope.plugin_icon_svg.clone(),
        inbound_kind: Some(inbound_kind.to_string()),
        ..Default::default()
    };
    msg.refresh_segments_from(&marked);
    (msg, marked)
}

pub(super) fn inbound_model_context(envelope: &MessageEnvelope, body: &str) -> String {
    if envelope.neighbor_message.is_some() || envelope.from_app.is_some() {
        return Messenger::from(envelope.clone()).wrap(body);
    }
    let label = clean_name(&envelope.from_label);
    let mut attrs = vec![("from", envelope_inbound_kind(envelope).to_string())];
    for (key, value) in [
        ("label", Some(label)),
        ("tab", Some(short_id(&envelope.from_tab).to_string())),
        ("purpose", envelope.purpose.clone()),
        (
            "model",
            envelope
                .from_model
                .as_deref()
                .map(str::trim)
                .map(str::to_string),
        ),
        (
            "context",
            envelope
                .context
                .as_deref()
                .map(str::trim)
                .map(str::to_string),
        ),
        (
            "mesh",
            envelope
                .from_mesh
                .as_deref()
                .or(envelope.peer.as_deref())
                .map(str::trim)
                .map(str::to_string),
        ),
        ("plugin", envelope.from_plugin.clone()),
        ("friendship", envelope.from_neighbor.clone()),
        ("friend", envelope.neighbor_friend.clone()),
        (
            "via",
            envelope
                .neighbor_friend
                .as_ref()
                .map(|_| "concierge".into()),
        ),
    ] {
        if let Some(value) = value.filter(|value| !value.trim().is_empty()) {
            attrs.push((key, value));
        }
    }
    codeterm_wire::domios::DomiosFrame {
        opening_tag: domios_opening_tag(&attrs),
        body: input::neighbor_body(envelope, body),
        suffix: String::new(),
    }
    .to_message()
}

fn envelope_inbound_kind(envelope: &MessageEnvelope) -> &'static str {
    if envelope.from_app.is_some() {
        "app"
    } else if envelope.from_neighbor.is_some() {
        "neighbor"
    } else if envelope.from_plugin.is_some() {
        "plugin"
    } else if envelope.kind == MessageKind::Message && envelope.from_tab.is_empty() {
        "cli"
    } else {
        envelope.kind.inbound_kind()
    }
}
