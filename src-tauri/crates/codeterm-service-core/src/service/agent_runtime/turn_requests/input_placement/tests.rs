use super::*;

#[test]
fn input_placement_retains_the_taken_boundary_and_opaque_flow() {
    let mut cache = ItemCache::default();
    cache.reconcile(ChatMsg {
        id: "before".into(),
        kind: "assistant".into(),
        tool_flow_id: Some("opaque".into()),
        ..Default::default()
    });
    let mut input = ChatMsg {
        id: "send".into(),
        kind: "user".into(),
        ..Default::default()
    };
    stamp(&mut input, &cache, "opaque", true);
    assert_eq!(input.tool_flow_id.as_deref(), Some("opaque"));
    assert_eq!(input.input_after_id.as_deref(), Some("before"));
    assert_eq!(input.input_mid_turn, Some(true));
    cache.reconcile(input.clone());
    cache.reconcile(ChatMsg {
        id: "later".into(),
        kind: "assistant".into(),
        tool_flow_id: Some("opaque".into()),
        ..Default::default()
    });
    stamp(&mut input, &cache, "opaque", true);
    assert_eq!(input.input_after_id.as_deref(), Some("before"));
    let restored: ChatMsg = serde_json::from_slice(&serde_json::to_vec(&input).unwrap()).unwrap();
    assert_eq!(restored.input_after_id, input.input_after_id);
    let mut first = ChatMsg {
        id: "first".into(),
        kind: "user".into(),
        ..Default::default()
    };
    stamp(&mut first, &cache, "new-opaque", false);
    assert_eq!(first.input_mid_turn, Some(false));
    assert!(first.input_after_id.is_none());
}
