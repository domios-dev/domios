use super::*;
use crate::agent::provider::{AgentLaunchParams, AgentProvider, ReadinessStrategy, TaskDelivery};
use crate::multiplexer::{state::MultiplexerState, types::TabBacking};
use crate::service::agent_runtime::{
    engine::test_support,
    model::{ItemCache, LOADED_ROWS_START, REREADABLE_CACHE_ROWS},
};
use crate::service::tab_chat::chatbackend_history::{
    archive_path, runtime_path, ChatBackendHistory,
};
use crate::service::test_fixture::ServiceFixture;
use codeterm_plugin::agent_runtime::AgentRuntimeCapability;
use serde_json::Value;
use std::{collections::HashSet, time::Duration};

#[path = "tests/visit_scope.rs"]
mod visit_scope;

fn msg(id: &str, content: &str) -> ChatMsg {
    ChatMsg {
        id: id.into(),
        kind: "assistant".into(),
        content: content.into(),
        ..Default::default()
    }
}

fn parse_cursor(cursor: &Option<String>) -> Value {
    let raw = cursor.as_deref().expect("items cursor must be present");
    let parsed: Value = serde_json::from_str(raw).expect("items cursor must be valid JSON");
    assert_eq!(parsed["kind"].as_str(), Some("items"));
    parsed
}

fn epoch_of(cursor: &Option<String>) -> String {
    parse_cursor(cursor)["epoch"]
        .as_str()
        .expect("items cursor must carry epoch")
        .to_owned()
}

fn plan_cache(
    cache: &ItemCache,
    older_anchor: Option<(Arc<Session>, u64)>,
    keeps_log: bool,
    before: Option<u64>,
) -> PagePlan {
    plan_from_rows(
        cache.rows(),
        cache.counting_epoch().to_owned(),
        cache.has_evicted(),
        cache.backfill() == HistoryBackfill::Loading,
        older_anchor,
        keeps_log,
        before,
    )
}

fn unwrap_ready(plan: PagePlan) -> (Vec<ChatMsg>, u64, u64, bool, Option<String>) {
    match plan {
        PagePlan::Ready {
            messages,
            start,
            end,
            older_lost,
            cursor,
        } => (messages, start, end, older_lost, cursor),
        PagePlan::Logged { .. } => panic!("expected Ready, got Logged"),
        PagePlan::Older { .. } => panic!("expected Ready, got Older"),
        PagePlan::Err(error) => panic!("expected Ready, got Err({error})"),
    }
}

#[test]
fn evicted_cache_pages_never_repeat_offsets_and_detect_disjoint_jump() {
    let mut cache = ItemCache::default();
    cache.bound_rereadable();
    for n in 0..REREADABLE_CACHE_ROWS {
        cache.reconcile_live(msg(&format!("r{n}"), "body"), n as u64);
    }

    let (p0, s0, e0, lost0, c0) = unwrap_ready(plan_cache(&cache, None, false, None));
    assert!(!lost0);
    assert_eq!(p0.len(), PAGE_ROWS);
    assert_eq!(p0.first().unwrap().id, "r200");
    assert_eq!(p0.last().unwrap().id, "r399");
    assert_eq!((s0, e0), (LOADED_ROWS_START + 200, LOADED_ROWS_START + 400));

    let mut next_id = REREADABLE_CACHE_ROWS;
    let mut prev = (p0, s0, e0);
    for advance in [5usize, 150, 4000] {
        for _ in 0..advance {
            cache.reconcile_live(msg(&format!("r{next_id}"), "body"), next_id as u64);
            next_id += 1;
        }
        let (rows, start, end, lost, cursor) = unwrap_ready(plan_cache(&cache, None, false, None));
        assert!(!lost);
        assert_eq!(epoch_of(&cursor), epoch_of(&c0));
        assert_eq!(rows.len(), PAGE_ROWS);
        assert_eq!(rows.last().unwrap().id, format!("r{}", next_id - 1));
        assert!(start < end && end < SOURCE_END);
        assert_ne!((start, end), (prev.1, prev.2));
        assert!(end > prev.2, "end offset must advance monotonically");

        let prev_ids: HashSet<&str> = prev.0.iter().map(|r| r.id.as_str()).collect();
        let shares_rows = rows.iter().any(|r| prev_ids.contains(r.id.as_str()));
        let overlaps_offsets = start < prev.2 && prev.1 < end;
        assert_eq!(
            shares_rows, overlaps_offsets,
            "advance={advance}: pages may overlap in offsets iff they share rows"
        );
        if advance == 4000 {
            assert!(
                prev.2 < start,
                "4000-row jump must be strictly disjoint (prev_end={} < new_start={start})",
                prev.2
            );
        }
        prev = (rows, start, end);
    }
}

#[test]
fn byte_cap_eviction_keeps_nonzero_start_and_disjoint_offsets() {
    let mut cache = ItemCache::default();
    cache.bound_rereadable();
    let big = "x".repeat(64 * 1024);
    for n in 0..100 {
        cache.reconcile_live(msg(&format!("b{n}"), &big), n as u64);
    }
    assert!(cache.has_evicted());
    assert!(cache.rows().len() < PAGE_ROWS);

    let (p1, s1, e1, _, _) = unwrap_ready(plan_cache(&cache, None, false, None));
    assert!(
        s1 > 0,
        "evicted cache must never collapse start_offset to 0"
    );
    assert_eq!(s1, seq_to_offset(p1.first().unwrap().seq));
    assert_eq!(e1, seq_to_offset(p1.last().unwrap().seq + 1));

    for n in 100..400 {
        cache.reconcile_live(msg(&format!("b{n}"), &big), n as u64);
    }
    let (_, s2, e2, _, _) = unwrap_ready(plan_cache(&cache, None, false, None));
    assert!(
        e1 < s2 && s2 < e2,
        "subsequent byte-capped snapshot must be disjoint from evicted snapshot"
    );
}

#[test]
fn backfill_from_old_offset_returns_exact_preceding_rows_and_flags_evicted_boundary() {
    let mut cache = ItemCache::default();
    cache.bound_rereadable();
    for n in 0..550 {
        cache.reconcile_live(msg(&format!("r{n}"), "body"), n as u64);
    }
    // Cache retains r150..r549 (150 evicted).
    let (tail, tail_start, tail_end, _, _) = unwrap_ready(plan_cache(&cache, None, false, None));
    assert_eq!(tail.first().unwrap().id, "r350");
    assert_eq!(
        (tail_start, tail_end),
        (LOADED_ROWS_START + 350, LOADED_ROWS_START + 550)
    );

    // Backfill directly before tail returns r150..r349.
    let (older, older_start, older_end, older_lost, _) =
        unwrap_ready(plan_cache(&cache, None, false, Some(tail_start)));
    assert!(!older_lost);
    assert_eq!(older.len(), PAGE_ROWS);
    assert_eq!(older.first().unwrap().id, "r150");
    assert_eq!(older.last().unwrap().id, "r349");
    assert_eq!(older_end, tail_start);
    assert_eq!(older_start, LOADED_ROWS_START + 150);

    // Backfill past oldest kept row with no log/agent marks older_lost and stops at 0.
    let (gone, gone_start, gone_end, gone_lost, _) =
        unwrap_ready(plan_cache(&cache, None, false, Some(older_start)));
    assert!(gone.is_empty());
    assert_eq!((gone_start, gone_end), (0, older_start));
    assert!(gone_lost);

    // SOURCE_END requests the newest page.
    let (newest, ns, ne, _, _) = unwrap_ready(plan_cache(&cache, None, false, Some(SOURCE_END)));
    assert_eq!((newest.len(), ns, ne), (PAGE_ROWS, tail_start, tail_end));

    // Withdrawing a row at the boundary still joins end == before without skipping.
    cache.withdraw("r349");
    let (with_gap, _, gap_end, _, _) =
        unwrap_ready(plan_cache(&cache, None, false, Some(tail_start)));
    assert_eq!(gap_end, tail_start);
    assert_eq!(with_gap.last().unwrap().id, "r348");
    assert_eq!(with_gap.first().unwrap().id, "r150");
}

#[test]
fn counting_epoch_rotates_on_restart_reset_backfill_truncate_and_refuses_stale_before() {
    let mut first = ItemCache::default();
    let e_first = first.counting_epoch().to_owned();
    let restarted = ItemCache::default();
    assert_ne!(
        e_first,
        restarted.counting_epoch(),
        "a fresh cache after restart/wake must carry a new counting epoch"
    );

    for n in 0..10 {
        let mut row = msg(&format!("r{n}"), "body");
        row.tool_flow_id = Some(format!("turn-{}", n / 5));
        first.reconcile_live(row, n as u64);
    }

    // Stale `before` past the tail while Loading vs Complete.
    let gen = first.begin_backfill();
    let e_backfill = first.counting_epoch().to_owned();
    assert_ne!(e_backfill, e_first);
    let stale_before = LOADED_ROWS_START + 500;
    match plan_cache(&first, None, false, Some(stale_before)) {
        PagePlan::Err(error) => assert!(error.contains("still loading"), "got {error}"),
        _ => panic!("expected loading error for counted_before during backfill"),
    }
    first.finish_backfill(gen, HistoryBackfill::Complete);
    match plan_cache(&first, None, false, Some(stale_before)) {
        PagePlan::Err(error) => assert!(error.contains("reopened"), "got {error}"),
        _ => panic!("expected reopened error for stale offset past tail"),
    }

    assert!(first.truncate_after_turn("turn-0"));
    let e_truncated = first.counting_epoch().to_owned();
    assert_ne!(e_truncated, e_backfill);

    first.reset();
    let e_reset = first.counting_epoch().to_owned();
    assert_ne!(e_reset, e_truncated);
}

#[test]
fn inactive_a_b_a_visits_have_distinct_epochs_even_when_the_nonce_is_reused() {
    let (mut mux, tab_id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&tab_id).unwrap();
    tab.agent_type = Some("provider".into());
    tab.session_binding_nonce = Some("binding".into());
    tab.agent_session_id = Some("A".into());
    let first = kept_counting_epoch(tab);
    tab.archive_empty_context_epoch("provider", "A");
    tab.agent_session_id = Some("B".into());
    let second = kept_counting_epoch(tab);
    tab.archive_empty_context_epoch("provider", "B");
    tab.agent_session_id = Some("A".into());
    let third = kept_counting_epoch(tab);
    assert_ne!(first, second);
    assert_ne!(second, third);
    assert_ne!(first, third);
}

#[test]
fn provider_history_replay_negative_seqs_and_history_origin_keep_valid_monotonic_offsets() {
    let mut cache = ItemCache::default();
    // A live row arrives at seq 0 before backfill prepends older history with negative seqs.
    cache.reconcile_live(msg("live-0", "live"), 100);
    let e_before = cache.counting_epoch().to_owned();
    let gen = cache.begin_backfill();
    let e_after = cache.counting_epoch().to_owned();
    assert_ne!(e_before, e_after);

    let history: Vec<ChatMsg> = (0..350).map(|n| msg(&format!("h{n}"), "hist")).collect();
    cache.reconcile_backfill(history);
    cache.finish_backfill(gen, HistoryBackfill::Complete);

    assert_eq!(cache.rows().next().unwrap().seq, -350);
    assert_eq!(cache.rows().next_back().unwrap().seq, 0);

    // Snapshot returns the newest 200 rows (-199..=0) with safe positive u64 offsets.
    let (tail, tail_start, tail_end, lost, _) = unwrap_ready(plan_cache(&cache, None, false, None));
    assert!(!lost);
    assert_eq!(tail.len(), PAGE_ROWS);
    assert_eq!(tail.first().unwrap().id, "h151");
    assert_eq!(tail.last().unwrap().id, "live-0");
    assert_eq!(tail_start, LOADED_ROWS_START - 199);
    assert_eq!(tail_end, LOADED_ROWS_START + 1);
    assert!(tail_start > 0 && tail_end < SOURCE_END);

    // Backfill returns -350..=-200 and reaches start=0 when nothing older exists.
    let (head, head_start, head_end, head_lost, _) =
        unwrap_ready(plan_cache(&cache, None, false, Some(tail_start)));
    assert!(!head_lost);
    assert_eq!(head.len(), 151);
    assert_eq!(head.first().unwrap().id, "h0");
    assert_eq!(head.last().unwrap().id, "h150");
    assert_eq!((head_start, head_end), (0, tail_start));

    // before == 0 stops cleanly with an empty page.
    let (zero_rows, zs, ze, z_lost, _) = unwrap_ready(plan_cache(&cache, None, false, Some(0)));
    assert!(zero_rows.is_empty());
    assert_eq!((zs, ze), (0, 0));
    assert!(!z_lost);

    // A second begin_backfill drops history_origin rows and rotates the counting epoch.
    cache.begin_backfill();
    assert_ne!(cache.counting_epoch(), e_after);
    assert_eq!(cache.rows().len(), 1);
    assert_eq!(cache.rows().next().unwrap().id, "live-0");
}

#[test]
fn live_items_cursor_tracks_item_cache_seq_not_streaming_chunk_sequence() {
    let mut cache = ItemCache::default();
    let mut text = String::new();
    for chunk in 0..25 {
        text.push('a');
        cache.reconcile_live(msg("r0", &text), chunk);
    }
    let last_old_cursor: Value =
        serde_json::from_str(&cache.items_cursor_for(cache.get("r0").unwrap())).unwrap();
    assert_eq!(last_old_cursor["kind"].as_str(), Some("items"));
    assert_eq!(
        last_old_cursor["epoch"].as_str(),
        Some(cache.counting_epoch())
    );
    assert_eq!(last_old_cursor["end"].as_u64(), Some(LOADED_ROWS_START + 1));
    let changes = cache.transcript_changes(cache.counting_epoch(), 0).unwrap();
    assert_eq!(changes.len(), 25);
    assert_eq!(changes[0].upserts[0].seq, 0);
    assert!(changes[1..].iter().all(|change| change.appends[0].seq == 0));
    for n in 1..=10 {
        cache.reconcile_live(msg(&format!("r{n}"), "done"), 100 + n);
    }
    let (_, _, snap_end, _, snap_cursor) = unwrap_ready(plan_cache(&cache, None, false, None));
    assert_eq!(snap_end, LOADED_ROWS_START + 11);
    assert_eq!(
        last_old_cursor["epoch"].as_str(),
        parse_cursor(&snap_cursor)["epoch"].as_str()
    );
    assert!(last_old_cursor["end"].as_u64().unwrap() <= snap_end);
    let newer = cache.reconcile_live(msg("r11", "after"), 200);
    let newer_cursor: Value = serde_json::from_str(&cache.items_cursor_for(&newer)).unwrap();
    assert!(newer_cursor["end"].as_u64().unwrap() > snap_end);
}

struct LoggedFixtureProvider {
    id: String,
}

#[async_trait::async_trait]
impl AgentProvider for LoggedFixtureProvider {
    fn id(&self) -> &str {
        &self.id
    }
    fn display_name(&self) -> &str {
        "Fixture"
    }
    fn build_launch_command(&self, _: &AgentLaunchParams) -> String {
        String::new()
    }
    fn build_resume_command(&self, _: &str, _: bool) -> Option<String> {
        None
    }
    fn readiness_strategy(&self) -> ReadinessStrategy {
        ReadinessStrategy::FixedDelay {
            duration: Duration::ZERO,
        }
    }
    fn task_delivery(&self) -> TaskDelivery {
        TaskDelivery::PtyInput
    }
    fn detect_from_title(&self, _: &str) -> bool {
        false
    }
    fn detect_from_output(&self, _: &str) -> bool {
        false
    }
    fn session_file_path(&self, _: &str, _: &str) -> Option<std::path::PathBuf> {
        None
    }
    fn detect_session_id(&self, _: &str, _: &[String], _: Option<Duration>) -> Option<String> {
        None
    }
    fn agent_runtime(&self) -> Option<AgentRuntimeCapability> {
        Some(
            serde_json::from_value(serde_json::json!({
                "storedHistory": false,
                "runtime": "stdio-jsonrpc",
                "command": { "binary": "fixture-engine", "args": [] },
                "requestMethods": { "initialize": ["fixture/initialize"] },
                "notificationMethods": []
            }))
            .unwrap(),
        )
    }
}

#[test]
fn logged_page_after_eviction_and_sleep_wake_keeps_monotonic_offsets_and_rotates_epoch() {
    let cwd = tempfile::tempdir().unwrap();
    let provider = format!("pages-logged-{}", uuid::Uuid::new_v4());
    let thread = format!("thread-{}", uuid::Uuid::new_v4());
    let (mut mux, root) = MultiplexerState::new();
    let workspace = mux.find_workspace_for_tab(&root).unwrap();
    let tab_id = mux.create_tab(&workspace).unwrap();
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_type = Some(provider.clone());
        tab.agent_session_id = Some(thread.clone());
        tab.session_binding_nonce = Some("own-nonce".into());
        tab.reported_session_binding_nonce = Some("own-nonce".into());
        tab.cwd = Some(cwd.path().to_string_lossy().into_owned());
        tab.backing = TabBacking::ChatBackend {
            plugin_id: provider.clone(),
            session_id: thread.clone(),
        };
    }
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(LoggedFixtureProvider {
            id: provider.clone(),
        }));

    // Write 600 rows (seq 0..599) to the host session log and 200..599 to the restart snapshot.
    let all_rows: Vec<ChatMsg> = (0..600)
        .map(|n| ChatMsg {
            id: format!("m{n}"),
            kind: "assistant".into(),
            content: format!("row {n}"),
            seq: n as i64,
            ..Default::default()
        })
        .collect();
    ChatBackendHistory::open_at(archive_path(&provider, &thread))
        .try_upsert(&all_rows)
        .unwrap();
    ChatBackendHistory::runtime_shared(&provider, &thread)
        .lock()
        .snapshot(all_rows[200..].to_vec())
        .unwrap();

    // Live session starts with rows 200..599 (simulating 200 evicted / post-restart cache).
    let tab = fixture.service.mux.read().get_tab(&tab_id).unwrap().clone();
    let adapter = fixture.service.agent_registry.provider_arc(&provider);
    let live = test_support::loaded_runtime(&tab, adapter.clone());
    {
        let session = engine::for_tab(&tab_id).unwrap();
        session
            .cache
            .lock()
            .restore_transcript(all_rows[200..].to_vec());
    }

    let snap = transcript_page(&fixture.service, &tab_id, None).unwrap();
    let live_epoch = epoch_of(&snap.cursor);
    assert_eq!(snap.messages.first().unwrap().id, "m400");
    assert_eq!(snap.messages.last().unwrap().id, "m599");
    assert_eq!(
        (snap.start, snap.end),
        (LOADED_ROWS_START + 400, LOADED_ROWS_START + 600)
    );

    let mid = transcript_page(&fixture.service, &tab_id, Some(snap.start)).unwrap();
    assert_eq!(mid.messages.first().unwrap().id, "m200");
    assert_eq!(mid.messages.last().unwrap().id, "m399");
    assert_eq!((mid.start, mid.end), (LOADED_ROWS_START + 200, snap.start));

    // Scrolling past cache_first (LOADED_ROWS_START + 200) enters logged_page with skip = 0.
    let disk = transcript_page(&fixture.service, &tab_id, Some(mid.start)).unwrap();
    assert_eq!(disk.messages.len(), 200);
    assert_eq!(disk.messages.first().unwrap().id, "m0");
    assert_eq!(disk.messages.last().unwrap().id, "m199");
    assert_eq!((disk.start, disk.end), (0, mid.start));
    assert!(!disk.older_lost);

    // Sleep: drop live runtime and mark degraded/stopped so attach serves Rows::Kept.
    drop(live);
    let stopped = test_support::stopped_unloaded_runtime(&tab);
    let kept_snap = transcript_page(&fixture.service, &tab_id, None).unwrap();
    let kept_epoch = epoch_of(&kept_snap.cursor);
    assert_ne!(kept_epoch, live_epoch);
    assert_eq!(
        (kept_snap.start, kept_snap.end),
        (LOADED_ROWS_START + 400, LOADED_ROWS_START + 600)
    );
    let kept_mid = transcript_page(&fixture.service, &tab_id, Some(kept_snap.start)).unwrap();
    assert_eq!(kept_mid.start, LOADED_ROWS_START + 200);
    let kept_disk = transcript_page(&fixture.service, &tab_id, Some(kept_mid.start)).unwrap();
    assert_eq!(kept_disk.messages.first().unwrap().id, "m0");
    assert_eq!((kept_disk.start, kept_disk.end), (0, kept_mid.start));

    // Wake: new live runtime gets a fresh counting epoch distinct from both kept and prior live.
    drop(stopped);
    let _woken = test_support::loaded_runtime(&tab, adapter);
    {
        let session = engine::for_tab(&tab_id).unwrap();
        session
            .cache
            .lock()
            .restore_transcript(all_rows[200..].to_vec());
    }
    let woken_snap = transcript_page(&fixture.service, &tab_id, None).unwrap();
    let woken_epoch = epoch_of(&woken_snap.cursor);
    assert_ne!(woken_epoch, kept_epoch);
    assert_ne!(woken_epoch, live_epoch);

    // Clean up test session log files.
    ChatBackendHistory::release_runtime(&provider, &thread);
    let _ = std::fs::remove_file(archive_path(&provider, &thread));
    let _ = std::fs::remove_file(runtime_path(&provider, &thread));
}

#[test]
fn evicted_span_above_older_anchor_flags_older_lost_without_jumping() {
    let cwd = tempfile::tempdir().unwrap();
    let provider = format!("pages-anchor-{}", uuid::Uuid::new_v4());
    let (mut mux, root) = MultiplexerState::new();
    let workspace = mux.find_workspace_for_tab(&root).unwrap();
    let tab_id = mux.create_tab(&workspace).unwrap();
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_type = Some(provider.clone());
        tab.agent_session_id = Some("own-thread".into());
        tab.session_binding_nonce = Some("own-nonce".into());
        tab.reported_session_binding_nonce = Some("own-nonce".into());
        tab.cwd = Some(cwd.path().to_string_lossy().into_owned());
    }
    let fixture = ServiceFixture::new(mux);
    let tab = fixture.service.mux.read().get_tab(&tab_id).unwrap().clone();
    let _live = test_support::loaded_runtime(&tab, None);
    let session = engine::for_tab(&tab_id).unwrap();

    // Cache holds seq 50..100 while older_anchor was recorded at seq 0 (50 rows evicted in between).
    let mut cache = ItemCache::default();
    cache.bound_rereadable();
    for n in 0..450 {
        cache.reconcile_live(msg(&format!("r{n}"), "body"), n as u64);
    }
    let anchor = LOADED_ROWS_START;
    let cache_first = LOADED_ROWS_START + 50;
    let (rows, start, end, lost, _) = unwrap_ready(plan_cache(
        &cache,
        Some((session.clone(), anchor)),
        false,
        Some(cache_first),
    ));
    assert!(rows.is_empty());
    assert_eq!((start, end), (anchor, cache_first));
    assert!(lost);

    // Asking at or below older_anchor hands off to PagePlan::Older.
    assert!(matches!(
        plan_cache(&cache, Some((session, anchor)), false, Some(anchor)),
        PagePlan::Older { before, .. } if before == anchor
    ));
}

#[test]
fn host_read_replays_mutations_and_pages_without_waking_runtime() {
    let cwd = tempfile::tempdir().unwrap();
    let provider = format!("pages-start-{}", uuid::Uuid::new_v4());
    let (mut mux, root) = MultiplexerState::new();
    let workspace = mux.find_workspace_for_tab(&root).unwrap();
    let tab_id = mux.create_tab(&workspace).unwrap();
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_type = Some(provider.clone());
        tab.agent_session_id = Some("own-thread".into());
        tab.session_binding_nonce = Some("own-nonce".into());
        tab.reported_session_binding_nonce = Some("own-nonce".into());
        tab.cwd = Some(cwd.path().to_string_lossy().into_owned());
    }
    let fixture = ServiceFixture::new(mux);
    let tab = fixture.service.mux.read().get_tab(&tab_id).unwrap().clone();
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(LoggedFixtureProvider {
            id: provider.clone(),
        }));
    let adapter = fixture.service.agent_registry.provider_arc(&provider);
    let _live = test_support::loaded_runtime(&tab, adapter);
    {
        let session = engine::for_tab(&tab_id).unwrap();
        let mut cache = session.cache.lock();
        for n in 0..250usize {
            cache.reconcile_live(msg(&format!("m{n}"), &format!("row {n}")), n as u64);
        }
    }

    let session = engine::for_tab(&tab_id).unwrap();
    session
        .thread_loaded
        .store(false, std::sync::atomic::Ordering::Release);
    let HostTranscriptRead::Page { page: first } =
        host_read(&fixture.service, &tab_id, None).unwrap()
    else {
        panic!("initial host read must return a page")
    };
    assert_eq!(first.rows.len(), INITIAL_PAGE_ROWS);
    assert_eq!(first.rows.first().unwrap().id, "m170");
    assert_eq!(first.rows.last().unwrap().id, "m249");
    let revision = first.revision;
    assert_eq!(first.epoch, session.cache.lock().counting_epoch());
    let known = HostTranscriptCut {
        epoch: first.epoch.clone(),
        revision,
    };
    match host_read(&fixture.service, &tab_id, Some(&known)).unwrap() {
        HostTranscriptRead::Changes {
            revision: cut,
            changes,
            ..
        } => {
            assert_eq!(cut, revision);
            assert!(changes.is_empty());
        }
        _ => panic!("the retained exact cut must be caught up"),
    }

    // An in-place amendment keeps the order key but must advance the replay cut.
    {
        let session = engine::for_tab(&tab_id).unwrap();
        session
            .cache
            .lock()
            .reconcile_live(msg("m249", "amended body"), 999);
    }
    let HostTranscriptRead::Page { page: amended } =
        host_read(&fixture.service, &tab_id, None).unwrap()
    else {
        panic!("full host read must return a page")
    };
    assert_ne!(amended.revision, revision);
    assert_eq!(amended.end, first.end);
    assert_eq!(amended.rows.len(), INITIAL_PAGE_ROWS);
    assert_eq!(amended.rows.last().unwrap().content, "amended body");
    match host_read(&fixture.service, &tab_id, Some(&known)).unwrap() {
        HostTranscriptRead::Changes {
            revision: cut,
            changes,
            ..
        } => {
            assert_eq!(cut, amended.revision);
            assert_eq!(changes.len(), 1);
            assert_eq!(changes[0].upserts[0].id, "m249");
            assert_eq!(changes[0].upserts[0].seq, 249);
            assert_eq!(changes[0].upserts[0].content, "amended body");
        }
        _ => panic!("the retained cut must replay the amended row"),
    }

    // Backfill directly before the initial tail returns m0..m169 with zero gaps or duplicates.
    let target = HostTranscriptTarget::Before {
        id: first.rows[0].id.clone(),
    };
    let HostTranscriptPageResult::Page { page: older } =
        host_page_at(&fixture.service, &tab_id, &known.epoch, &target).unwrap()
    else {
        panic!("exact adjacent read must return a page")
    };
    assert_eq!(older.epoch, known.epoch);
    assert_eq!(older.revision, amended.revision);
    assert_eq!(older.older, HostTranscriptOlder::Complete);
    assert_eq!(older.end, first.start);
    assert_eq!(older.rows.len(), 170);
    assert_eq!(older.rows.first().unwrap().id, "m0");
    assert_eq!(older.rows.last().unwrap().id, "m169");
    assert!(!session
        .thread_loaded
        .load(std::sync::atomic::Ordering::Acquire));
    assert!(Arc::ptr_eq(&session, &engine::for_tab(&tab_id).unwrap()));
}

#[test]
fn host_before_serves_the_partial_resident_boundary_when_the_log_cannot_read_it() {
    let provider = format!("pages-resident-boundary-{}", uuid::Uuid::new_v4());
    let (mut mux, tab_id) = MultiplexerState::new();
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_type = Some(provider.clone());
        tab.agent_session_id = Some("own-thread".into());
        tab.session_binding_nonce = Some("own-nonce".into());
        tab.reported_session_binding_nonce = Some("own-nonce".into());
    }
    let fixture = ServiceFixture::new(mux);
    let tab = fixture.service.mux.read().get_tab(&tab_id).unwrap().clone();
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(LoggedFixtureProvider {
            id: provider.clone(),
        }));
    let adapter = fixture.service.agent_registry.provider_arc(&provider);
    let _live = test_support::loaded_runtime(&tab, adapter);
    let session = engine::for_tab(&tab_id).unwrap();
    assert!(engine::validate_binding(&fixture.service, &session).is_ok());
    {
        let mut cache = session.cache.lock();
        cache.bound_rereadable();
        for n in 1..=2000usize {
            cache.reconcile_live(msg(&format!("text:{n}"), "body"), n as u64);
        }
    }
    let HostTranscriptRead::Page { page: tail } =
        host_read(&fixture.service, &tab_id, None).unwrap()
    else {
        panic!("expected resident tail")
    };
    assert_eq!(tail.rows.len(), 80);
    assert_eq!(tail.rows[0].id, "text:1921");
    let HostTranscriptPageResult::Page { page: older } = host_page_at(
        &fixture.service,
        &tab_id,
        &tail.epoch,
        &HostTranscriptTarget::Before {
            id: tail.rows[0].id.clone(),
        },
    )
    .unwrap() else {
        panic!("expected first resident older page")
    };
    assert_eq!(older.rows.len(), 200);
    assert_eq!(older.rows[0].id, "text:1721");
    assert!(
        transcript::session_page_at_id(
            &session,
            &HostTranscriptTarget::Before {
                id: "text:1721".into()
            }
        )
        .map_or(true, |page| page.is_none()),
        "the fixture cannot obtain this interval from a log"
    );
    let HostTranscriptPageResult::Page { page: boundary } = host_page_at(
        &fixture.service,
        &tab_id,
        &tail.epoch,
        &HostTranscriptTarget::Before {
            id: older.rows[0].id.clone(),
        },
    )
    .unwrap() else {
        panic!("a lost archive cannot veto resident rows at index zero")
    };
    assert_eq!(boundary.epoch, tail.epoch);
    assert_eq!(boundary.revision, tail.revision);
    assert_eq!(
        boundary
            .rows
            .iter()
            .map(|row| row.id.clone())
            .collect::<Vec<_>>(),
        (1601..=1720)
            .map(|n| format!("text:{n}"))
            .collect::<Vec<_>>()
    );
    assert_eq!(session.cache.lock().rows().next().unwrap().id, "text:1601");
}

#[test]
fn transcript_start_page_expands_past_initial_row_limit_when_tail_folds_into_command_runs() {
    let cwd = tempfile::tempdir().unwrap();
    let provider = format!("pages-folded-{}", uuid::Uuid::new_v4());
    let (mut mux, root) = MultiplexerState::new();
    let workspace = mux.find_workspace_for_tab(&root).unwrap();
    let tab_id = mux.create_tab(&workspace).unwrap();
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_type = Some(provider.clone());
        tab.agent_session_id = Some("folded-thread".into());
        tab.session_binding_nonce = Some("folded-nonce".into());
        tab.reported_session_binding_nonce = Some("folded-nonce".into());
        tab.cwd = Some(cwd.path().to_string_lossy().into_owned());
    }
    let fixture = ServiceFixture::new(mux);
    let tab = fixture.service.mux.read().get_tab(&tab_id).unwrap().clone();
    let _live = test_support::loaded_runtime(&tab, None);
    {
        let session = engine::for_tab(&tab_id).unwrap();
        let mut cache = session.cache.lock();
        let mut seq = 0u64;
        for n in 0..60usize {
            cache.reconcile_live(msg(&format!("m{n}"), &format!("row {n}")), seq);
            seq += 1;
        }
        // Last 81 raw rows: 40 tool_call + 40 tool_result (fold into 1 group) + 1 final assistant = 2 visible rows.
        for c in 0..40usize {
            cache.reconcile_live(
                ChatMsg {
                    id: format!("cmd-{c}"),
                    kind: "tool_call".into(),
                    tool_kind: Some("command".into()),
                    tool_id: Some(format!("cmd-{c}")),
                    ..Default::default()
                },
                seq,
            );
            seq += 1;
            cache.reconcile_live(
                ChatMsg {
                    id: format!("cmd-{c}:out"),
                    kind: "tool_result".into(),
                    tool_id: Some(format!("cmd-{c}")),
                    ..Default::default()
                },
                seq,
            );
            seq += 1;
        }
        cache.reconcile_live(msg("final", "summary"), seq);
    }

    let first = transcript_start_page(&fixture.service, &tab_id, None).unwrap();
    assert_eq!(first.kind, ChatStartKind::Snapshot);
    assert!(
        first.page.messages.len() > INITIAL_PAGE_ROWS && first.page.messages.len() <= PAGE_ROWS
    );
    assert!(
        crate::service::tab_chat::visible_rows::visible_row_count(&first.page.messages)
            >= INITIAL_MIN_ROWS
    );
    assert_eq!(first.page.messages.last().unwrap().id, "final");

    // Backfill joins cleanly with zero gaps or duplicates.
    let older = transcript_page(&fixture.service, &tab_id, Some(first.page.start)).unwrap();
    assert_eq!(older.start, 0);
    assert_eq!(older.end, first.page.start);
    assert_eq!(older.messages.len() + first.page.messages.len(), 141);
}
