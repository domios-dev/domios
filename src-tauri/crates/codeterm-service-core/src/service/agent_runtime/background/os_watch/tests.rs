use super::*;
use crate::service::agent_runtime::process_boundary::SelectedBackgroundChild;
use codeterm_plugin::agent_runtime::validate_background_processes;

fn selected(pid: u32, born: u128, command: &str) -> SelectedBackgroundProcess {
    SelectedBackgroundProcess {
        pid,
        born,
        parent_pid: None,
        command: command.into(),
        cwd: "/work".into(),
        promoted_child: None,
        children: Vec::new(),
    }
}

#[test]
fn idle_surfaces_os_and_bridge_work_active_turn_keeps_tracked_only_and_clears_on_exit() {
    let mut tracked = TrackedOsBackground::default();
    let mut bg_cmd = selected(5000, 100, "cargo nextest run -p codeterm-service-core");
    bg_cmd.children = vec![SelectedBackgroundChild {
        pid: 5002,
        born: 101,
        command: "sccache".into(),
    }];
    let fg_turn2 = selected(5001, 200, "git status");

    // Foreground command during an active turn is never surfaced prematurely.
    let (during_turn1, kept) =
        reconcile_os_entries("root", true, &[bg_cmd.clone()], &[], &mut tracked);
    assert!(during_turn1.is_empty());
    assert!(kept.is_empty());
    assert!(tracked.entries.is_empty());

    // Once the turn settles to idle, surviving OS subprocesses and bridge terminals surface.
    let bridge = vec![(
        "term-1".into(),
        "node watch.mjs".into(),
        "/work".into(),
        6000u32,
    )];
    let (after_turn1, kept) =
        reconcile_os_entries("root", false, &[bg_cmd.clone()], &bridge, &mut tracked);
    assert_eq!(after_turn1.len(), 2);
    assert_eq!(after_turn1[0].thread_id, "root");
    assert_eq!(after_turn1[0].process.process_id, "os:5000:100");
    assert_eq!(after_turn1[0].process.command, bg_cmd.command);
    assert_eq!(after_turn1[0].process.os_pid, Some(5000));
    assert_eq!(
        after_turn1[0].children,
        Some(vec![BackgroundProcessChild {
            command: "sccache".into(),
            os_pid: Some(5002),
        }])
    );
    assert_eq!(after_turn1[1].process.process_id, "bridge:term-1");
    assert_eq!(after_turn1[1].process.command, "node watch.mjs");
    assert!(kept.contains(&(5000, 100)));
    assert!(kept.contains(&(5002, 101)));
    let raw_processes: Vec<_> = after_turn1
        .iter()
        .map(|entry| entry.process.clone())
        .collect();
    validate_background_processes(&raw_processes).expect("entries satisfy protocol schema");

    // A new active turn preserves the previously tracked background task while hiding new foreground commands.
    let (during_turn2, kept) = reconcile_os_entries(
        "root",
        true,
        &[bg_cmd.clone(), fg_turn2.clone()],
        &[],
        &mut tracked,
    );
    assert_eq!(during_turn2.len(), 1);
    assert_eq!(during_turn2[0].process.process_id, "os:5000:100");
    assert_eq!(kept, HashSet::from([(5000, 100), (5002, 101)]));

    // If the root exits mid-turn while a tracked helper lives on, the surviving helper stays visible.
    let surviving_helper = selected(5002, 101, "sccache");
    let (helper_only, kept) = reconcile_os_entries(
        "root",
        true,
        &[surviving_helper, fg_turn2.clone()],
        &[],
        &mut tracked,
    );
    assert_eq!(helper_only.len(), 1);
    assert_eq!(helper_only[0].process.process_id, "os:5002:101");
    assert_eq!(kept, HashSet::from([(5002, 101)]));

    // When the background command exits mid-turn, it disappears immediately.
    let (after_exit_mid_turn, kept) =
        reconcile_os_entries("root", true, &[fg_turn2], &[], &mut tracked);
    assert!(after_exit_mid_turn.is_empty());
    assert!(kept.is_empty());
    assert!(tracked.entries.is_empty());

    // Settling idle with no remaining subprocesses keeps the roster empty.
    let (idle_empty, _) = reconcile_os_entries("root", false, &[], &[], &mut tracked);
    assert!(idle_empty.is_empty());
}

#[test]
fn stop_planning_and_session_rebind_enforce_exact_incarnation_and_retire_exited_promoted_children()
{
    let mut tracked = TrackedOsBackground::default();
    let mut promoted_shell = selected(5000, 100, "cargo test --lib");
    promoted_shell.promoted_child = Some((5010, 101));
    let sibling = selected(6000, 200, "node watch.mjs");

    let (entries, kept) = reconcile_os_entries(
        "thread-a",
        false,
        &[promoted_shell.clone(), sibling.clone()],
        &[],
        &mut tracked,
    );
    assert_eq!(entries.len(), 2);
    // Both the bare shell and its promoted child must be watched so child exit wakes immediately.
    assert!(kept.contains(&(5000, 100)));
    assert!(kept.contains(&(5010, 101)));
    assert!(kept.contains(&(6000, 200)));

    // Stop targets only exact tracked root+promoted identities and protects sibling work.
    let planned = plan_os_stop(&tracked, "thread-a", 5000, 100).expect("owned entry");
    assert_eq!(planned.targets, vec![(5000, 100), (5010, 101)]);
    assert_eq!(planned.others, vec![(6000, 200)]);

    // Untracked/infrastructure PIDs, recycled birth tokens, and foreign threads are refused.
    assert!(plan_os_stop(&tracked, "thread-a", 150, 50).is_none());
    assert!(plan_os_stop(&tracked, "thread-a", 5000, 999).is_none());
    assert!(plan_os_stop(&tracked, "thread-b", 5000, 100).is_none());

    // Rebinding to another thread retires prior tracked rows immediately.
    let (after_rebind, kept) = reconcile_os_entries(
        "thread-b",
        true,
        &[promoted_shell, sibling],
        &[],
        &mut tracked,
    );
    assert!(after_rebind.is_empty());
    assert!(kept.is_empty());
    assert!(tracked.entries.is_empty());
    assert_eq!(tracked.thread_id.as_deref(), Some("thread-b"));
}

#[test]
fn an_agent_that_reports_its_own_background_work_is_the_only_source_for_it() {
    use crate::{multiplexer::state::MultiplexerState, service::test_fixture::ServiceFixture};
    use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    for (id, source) in [
        (
            "reporting-fixture",
            "module.exports={tracksBackgroundWork(){return true;}}",
        ),
        ("silent-fixture", "module.exports={}"),
    ] {
        let manifest = PluginManifest::from_json_str(
            &serde_json::json!({"id":id,"version":"1.0.0","displayName":"Fixture",
                "capabilities":{"agentProvider":true}})
            .to_string(),
        )
        .unwrap();
        let vm = Arc::new(PluginVm::from_source(id, source.into()).unwrap());
        fixture
            .service
            .agent_registry
            .register_provider(Box::new(JsProvider::new(manifest, vm)));
    }
    assert!(!looks_at_processes(&fixture.service, "reporting-fixture"));
    assert!(looks_at_processes(&fixture.service, "silent-fixture"));
}
