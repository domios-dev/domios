use super::*;

#[test]
fn evidence_receipt_keeps_the_written_input_placement() {
    let ledger = ChatSendLedger::default();
    let pending = ledger
        .try_start_scoped("tab", "opaque", None, None)
        .unwrap();
    ledger
        .attach_system_send(&pending.send_id, "opaque", 1000)
        .unwrap();
    let row = codeterm_types::agent::chat_types::ChatMsg {
        tool_flow_id: Some("opaque-flow".into()),
        input_mid_turn: Some(true),
        input_after_id: Some("before".into()),
        runtime_source_item_id: Some("disk-uuid".into()),
        ..Default::default()
    };
    ledger.attach_input_placement("wrong-tab", "session", &pending.send_id, &row);
    ledger.attach_input_placement("tab", "session", &pending.send_id, &row);
    let status = ledger
        .finish(&pending.send_id, Err("submit_unconfirmed: fixture".into()))
        .unwrap();
    let system = status.system_send.unwrap();
    let restored: SystemSend =
        serde_json::from_slice(&serde_json::to_vec(&system).unwrap()).unwrap();
    assert_eq!(restored, system);
    assert_eq!(
        restored.runtime_source_item_id.as_deref(),
        Some("disk-uuid")
    );
    let placement = restored.placement.unwrap();
    assert_eq!(placement.source_session_id, "session");
    assert_eq!(placement.tool_flow_id, "opaque-flow");
    assert!(placement.input_mid_turn);
    assert_eq!(placement.input_after_id.as_deref(), Some("before"));
}
