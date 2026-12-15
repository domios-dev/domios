use super::*;
use crate::service::agent_runtime::engine::sync_fixture;
use futures_util::FutureExt;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

const REQUESTED_AT: u64 = 1_000_000_000;

fn clock(ttl_ms: u64, context_tokens: u64) -> PromptCacheClock {
    PromptCacheClock {
        requested_at_ms: REQUESTED_AT,
        ttl_ms,
        context_tokens,
    }
}

fn after(minutes: u64) -> u64 {
    REQUESTED_AT + minutes * MINUTE_MS
}

#[test]
fn compacts_only_between_ninety_percent_and_the_expiry_margin() {
    let policy = Policy::default();
    let large = clock(ELIGIBLE_TTL_MS, 200_000);
    for (now, expected) in [
        (REQUESTED_AT - 1, Decision::Never),
        (REQUESTED_AT, Decision::WaitUntil(after(54))),
        (after(54) - 1, Decision::WaitUntil(after(54))),
        (after(54), Decision::Compact),
        (after(58) - 1, Decision::Compact),
        (after(58), Decision::Never),
        (after(600), Decision::Never),
    ] {
        assert_eq!(decide(&large, now, &policy), expected, "at {now}");
    }
}

#[test]
fn a_short_cache_or_a_small_context_is_never_compacted() {
    let policy = Policy::default();
    for cache in [
        clock(5 * MINUTE_MS, 900_000),
        clock(ELIGIBLE_TTL_MS, 199_999),
    ] {
        for minutes in [0, 4, 54, 57] {
            assert_eq!(decide(&cache, after(minutes), &policy), Decision::Never);
        }
    }
}

#[test]
fn a_test_clock_cannot_reach_into_the_expiry_margin() {
    let policy = |due_after_ms| Policy {
        min_context_tokens: 0,
        due_after_ms,
    };
    let cache = clock(ELIGIBLE_TTL_MS, 1);
    assert_eq!(
        decide(&cache, REQUESTED_AT + 20_000, &policy(20_000)),
        Decision::Compact
    );
    assert_eq!(
        decide(&cache, after(59), &policy(59 * MINUTE_MS)),
        Decision::Never
    );
}

const CONTROL: &str = r#"
module.exports = {
  runtimePlan(ctx, op) {
    return {action:{kind:'request',call:{method:'fixture/control',params:op}},state:null};
  },
  runtimeResponse() { return {kind:'complete',result:{kind:'done'},events:[]}; },
  runtimeReduce() { return {state:null,events:[]}; }
};
"#;

fn warm(session: &Session, ttl_ms: Option<u64>) -> Option<WarmCache> {
    observe_request(session, REQUESTED_AT, 0, ttl_ms, 300_000);
    session.compaction.lock().idle.cache.clone()
}

#[tokio::test]
async fn an_idle_period_compacts_once_and_open_work_never_does() {
    let (fixture, tab, peer, _cleanup) = sync_fixture::runtime_fixture_with(CONTROL);
    let svc = &fixture.service;
    let session = engine::for_tab(&tab).unwrap();
    session.state.lock().session_capabilities =
        Some(serde_json::from_value(json!({"compact":true})).unwrap());
    let weak = Arc::downgrade(&session);
    let policy = Policy::default();
    let due = || after(55);
    let enable = |on| {
        svc.ext::<crate::config::ConfigState>()
            .lock()
            .agent
            .compact_idle_chats = on
    };
    let mut peer = BufReader::new(peer);

    assert!(!svc.configuration().agent.compact_idle_chats);
    assert_eq!(warm(&session, None), None);
    let cache = warm(&session, Some(ELIGIBLE_TTL_MS)).unwrap();
    attempt(svc, &weak, &cache, &policy, due).await;

    enable(true);
    let edit_tab = |edit: fn(&mut crate::multiplexer::types::Tab)| {
        edit(svc.mux.write().get_tab_mut(&tab).unwrap());
    };
    edit_tab(|tab| tab.frozen = true);
    attempt(svc, &weak, &cache, &policy, due).await;
    edit_tab(|tab| tab.frozen = false);

    edit_tab(|tab| tab.agent_runtime_questions = Some(json!([{"resolved":null}])));
    attempt(svc, &weak, &cache, &policy, due).await;
    edit_tab(|tab| tab.agent_runtime_questions = None);

    session.context.lock().active_turn_id = Some("turn".into());
    attempt(svc, &weak, &cache, &policy, due).await;
    session.context.lock().active_turn_id = None;

    session.context.lock().settings.model = Some("other".into());
    attempt(svc, &weak, &cache, &policy, due).await;
    session.context.lock().settings.model = None;

    // A later request replaced the clock this attempt was armed with.
    observe_request(&session, after(1), 0, Some(ELIGIBLE_TTL_MS), 300_000);
    attempt(svc, &weak, &cache, &policy, due).await;
    let mut line = String::new();
    assert!(peer.read_line(&mut line).now_or_never().is_none());

    let cache = warm(&session, Some(ELIGIBLE_TTL_MS)).unwrap();
    let receive = async {
        peer.read_line(&mut line).await.unwrap();
        let call: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(call["params"]["action"], "compact");
        let response = json!({"jsonrpc":"2.0","id":call["id"],"result":{}}).to_string() + "\n";
        peer.get_mut().write_all(response.as_bytes()).await.unwrap();
    };
    tokio::join!(attempt(svc, &weak, &cache, &policy, due), receive);
    attempt(svc, &weak, &cache, &policy, due).await;
    let mut extra = String::new();
    assert!(peer.read_line(&mut extra).now_or_never().is_none());
}
