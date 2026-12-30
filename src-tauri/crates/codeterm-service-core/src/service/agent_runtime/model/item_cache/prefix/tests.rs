use super::*;

fn tool() -> ChatMsg {
    ChatMsg {
        id: "cut-tool".into(),
        seq: -2,
        kind: "tool_call".into(),
        tool_status: Some("running".into()),
        ..Default::default()
    }
}

#[test]
fn a_prefix_read_uses_current_completion_and_withdrawal_at_its_cut() {
    let mut cache = ItemCache::default();
    let frozen = tool();
    cache.seed_prefix(vec![frozen.clone()]).unwrap();
    let deferred = vec![frozen.clone()];
    cache
        .show_live(
            ChatMsg {
                tool_status: Some("completed".into()),
                tool_result: Some("opaque result".into()),
                ..frozen.clone()
            },
            50,
        )
        .unwrap();
    let page = cache.canonical_prefix_page(deferred).unwrap();
    assert_eq!(page[0].tool_status.as_deref(), Some("completed"));
    assert_eq!(page[0].tool_result.as_deref(), Some("opaque result"));
    assert_eq!(
        cache.canonical_prefix_page(vec![frozen.clone()]).unwrap(),
        page
    );
    cache.withdraw(&frozen.id);
    assert!(cache
        .canonical_prefix_page(vec![frozen])
        .unwrap()
        .is_empty());
}

#[test]
fn an_evicted_prefix_override_is_unavailable_instead_of_stale_after_journal_rollover() {
    let mut cache = ItemCache::default();
    let frozen = tool();
    cache.seed_prefix(vec![frozen.clone()]).unwrap();
    cache
        .show_live(
            ChatMsg {
                tool_status: Some("completed".into()),
                ..frozen.clone()
            },
            50,
        )
        .unwrap();
    cache.bound_rereadable();
    for index in 0..1000 {
        cache.reconcile(ChatMsg {
            id: format!("live-{index}"),
            kind: "assistant".into(),
            content: "opaque".into(),
            ..Default::default()
        });
    }
    assert!(cache.get(&frozen.id).is_none());
    assert!(cache.canonical_prefix_page(vec![frozen.clone()]).is_err());
    cache.withdraw(&frozen.id);
    assert!(cache
        .canonical_prefix_page(vec![frozen])
        .unwrap()
        .is_empty());
}
