use super::*;

#[test]
fn item_cache_preserves_valid_fork_cursor_and_drops_stale_or_ineligible_cursors() {
    use crate::service::agent_runtime::model::ItemCache;

    const UUID_A: &str = "11111111-1111-4111-8111-111111111111";
    const UUID_B: &str = "22222222-2222-4222-8222-222222222222";
    let mut cache = ItemCache::default();

    // Backfill preserves valid complete assistant fork_cursor and strips ineligible user/empty cursors.
    cache.reconcile_backfill(vec![
        ChatMsg {
            id: "u-a".into(),
            kind: "user".into(),
            content: "Prompt A".into(),
            fork_cursor: Some(UUID_A.into()),
            ..Default::default()
        },
        ChatMsg {
            id: "a-b".into(),
            kind: "assistant".into(),
            content: "Reply B".into(),
            fork_cursor: Some(UUID_B.into()),
            ..Default::default()
        },
        ChatMsg {
            id: "a-empty".into(),
            kind: "assistant".into(),
            content: String::new(),
            fork_cursor: Some(UUID_A.into()),
            ..Default::default()
        },
    ]);
    assert_eq!(cache.get("u-a").unwrap().fork_cursor, None);
    assert_eq!(cache.get("a-empty").unwrap().fork_cursor, None);
    assert_eq!(
        cache.get("a-b").unwrap().fork_cursor.as_deref(),
        Some(UUID_B)
    );

    // Replacing a row with changed content and no cursor never lets the prior cursor survive.
    cache.reconcile_live(
        ChatMsg {
            id: "a-b".into(),
            kind: "assistant".into(),
            content: "Reply B revised".into(),
            fork_cursor: None,
            ..Default::default()
        },
        100,
    );
    assert_eq!(cache.get("a-b").unwrap().fork_cursor, None);
}

#[test]
fn thread_history_scope_and_cursor_guards_reject_mismatched_identity_and_ambiguous_or_display_cursors(
) {
    use crate::service::agent_runtime::thread_history::{
        has_unique_complete_assistant_cursor, verify_fork_scope, LiveForkScope,
        ThreadHistoryBinding,
    };

    const UUID_B: &str = "22222222-2222-4222-8222-222222222222";
    let current = ThreadHistoryBinding {
        thread_id: "sess-1".into(),
        binding_nonce: "nonce-1".into(),
        epoch: 7,
        account_id: None,
        launch_profile: None,
        installation_id: None,
    };
    let live = LiveForkScope {
        provider: "runtime-fixture".into(),
        account_id: "acct-1".into(),
        tab_account_id: Some("acct-1".into()),
        launch_profile: Some("work".into()),
        installation_id: Some("inst-1".into()),
        store_provider: Some("runtime-fixture".into()),
        store_profile: Some("work".into()),
    };
    let exact_request = ThreadHistoryBinding {
        account_id: Some("acct-1".into()),
        launch_profile: Some("work".into()),
        installation_id: Some("inst-1".into()),
        ..current.clone()
    };

    assert!(verify_fork_scope(&exact_request, &current, &live, true).is_ok());
    // Non-assistant-cursor callers omit optional scope fields and still pass when live state is consistent.
    assert!(verify_fork_scope(&current, &current, &live, false).is_ok());

    // Assistant-cursor callers MUST provide explicit matching account, profile, and installation bindings.
    assert!(verify_fork_scope(&current, &current, &live, true)
        .unwrap_err()
        .starts_with("account_mismatch:"));
    assert!(verify_fork_scope(
        &ThreadHistoryBinding {
            launch_profile: None,
            ..exact_request.clone()
        },
        &current,
        &live,
        true,
    )
    .unwrap_err()
    .starts_with("profile_mismatch:"));
    assert!(verify_fork_scope(
        &ThreadHistoryBinding {
            installation_id: None,
            ..exact_request.clone()
        },
        &current,
        &live,
        true,
    )
    .unwrap_err()
    .starts_with("installation_mismatch:"));

    // Mismatched thread, nonce, epoch, account, profile, installation, or drifted tab/store state all fail closed.
    for (bad_req, bad_live) in [
        (
            ThreadHistoryBinding {
                thread_id: "sess-other".into(),
                ..exact_request.clone()
            },
            live.clone(),
        ),
        (
            ThreadHistoryBinding {
                binding_nonce: "nonce-stale".into(),
                ..exact_request.clone()
            },
            live.clone(),
        ),
        (
            ThreadHistoryBinding {
                epoch: 8,
                ..exact_request.clone()
            },
            live.clone(),
        ),
        (
            ThreadHistoryBinding {
                account_id: Some("acct-other".into()),
                ..exact_request.clone()
            },
            live.clone(),
        ),
        (
            ThreadHistoryBinding {
                launch_profile: Some("personal".into()),
                ..exact_request.clone()
            },
            live.clone(),
        ),
        (
            ThreadHistoryBinding {
                installation_id: Some("inst-other".into()),
                ..exact_request.clone()
            },
            live.clone(),
        ),
        (
            exact_request.clone(),
            LiveForkScope {
                tab_account_id: Some("acct-drifted".into()),
                ..live.clone()
            },
        ),
        (
            exact_request.clone(),
            LiveForkScope {
                store_provider: Some("foreign-provider".into()),
                ..live.clone()
            },
        ),
        (
            exact_request.clone(),
            LiveForkScope {
                store_profile: Some("drifted-profile".into()),
                ..live.clone()
            },
        ),
    ] {
        assert!(verify_fork_scope(&bad_req, &current, &bad_live, true).is_err());
    }

    let assistant_b = ChatMsg {
        id: "msg_b:text:0".into(),
        kind: "assistant".into(),
        content: "Answer B".into(),
        tool_flow_id: Some("sess-1:turn:send-2".into()),
        fork_cursor: Some(UUID_B.into()),
        ..Default::default()
    };
    assert!(has_unique_complete_assistant_cursor(
        &[assistant_b.clone()],
        UUID_B,
    ));
    // Display id / tool_flow_id / "latest" / ambiguous / unverified all fail closed.
    assert!(!has_unique_complete_assistant_cursor(
        &[ChatMsg {
            id: UUID_B.into(),
            tool_flow_id: Some(UUID_B.into()),
            fork_cursor: None,
            ..assistant_b.clone()
        }],
        UUID_B,
    ));
    assert!(!has_unique_complete_assistant_cursor(
        &[ChatMsg {
            fork_cursor: Some("latest".into()),
            ..assistant_b.clone()
        }],
        "latest",
    ));
    assert!(!has_unique_complete_assistant_cursor(
        &[assistant_b.clone(), assistant_b],
        UUID_B,
    ));
}
