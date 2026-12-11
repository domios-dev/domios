use super::*;
use std::io::Write;

mod ownership;

#[test]
fn saved_runtime_thread_is_validated_by_resume_without_filesystem_discovery() {
    assert!(can_resume_saved_session(true, || panic!(
        "runtime thread must use exact resume"
    )));
    assert!(can_resume_saved_session(false, || Some(true)));
    assert!(!can_resume_saved_session(false, || Some(false)));
    assert!(!can_resume_saved_session(false, || None));
}

#[test]
fn provider_switch_preserves_each_providers_recorded_session_id() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("state").join("general-agent-session.json");
    let registry = crate::agent::registry::AgentRegistry::new();
    registry.register_provider(Box::new(
        crate::agent::test_provider::MockProvider::with_session("provider-a", "session-a-1"),
    ));
    registry.register_provider(Box::new(
        crate::agent::test_provider::MockProvider::with_session("provider-b", "session-b-1"),
    ));

    persist_session_id_to(&path, "provider-a", "session-a-1");
    persist_session_id_to(&path, "provider-b", "session-b-1");

    assert!(has_recorded_session_in(dir.path()));
    let first = load_session_record_from(&registry, "provider-a", "cwd", &[], &path)
        .expect("previous provider session must survive switching providers");
    assert_eq!(first.session_id, "session-a-1");
    let second = load_session_record_from(&registry, "provider-b", "cwd", &[], &path)
        .expect("current provider session must load");
    assert_eq!(second.session_id, "session-b-1");
}

#[test]
fn provider_switch_clear_preserves_other_providers_and_roundtrips_chat_to_pty_to_chat() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("state").join("general-agent-session.json");
    let registry = crate::agent::registry::AgentRegistry::new();
    let runtime_provider = crate::agent::test_provider::MockProvider::new("provider-runtime")
        .with_agent_runtime(super::super::provider_choice::test_support::profile_runtime());
    registry.register_provider(Box::new(runtime_provider));
    registry.register_provider(Box::new(
        crate::agent::test_provider::MockProvider::with_session("provider-pty", "pty-session-1"),
    ));

    // Legacy single-provider state from before multi-provider switching.
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(
        &path,
        r#"{"provider":"provider-runtime","session_id":"runtime-session-1"}"#,
    )
    .unwrap();

    // Switching chat -> PTY when the PTY provider has no session yet clears only the PTY entry.
    clear_session_id_for_provider_in(&path, "provider-pty");
    let preserved_runtime =
        load_session_record_from(&registry, "provider-runtime", "cwd", &[], &path)
            .expect("clearing target provider must never erase the outgoing provider's session");
    assert_eq!(preserved_runtime.session_id, "runtime-session-1");

    // PTY provider boots fresh and persists its own hook-bound session.
    persist_session_id_to(&path, "provider-pty", "pty-session-1");

    // Switching back PTY -> chat resumes the original runtime session after ownership/exclusion checks.
    assert!(
        load_session_record_from(
            &registry,
            "provider-runtime",
            "cwd",
            &["runtime-session-1".into()],
            &path
        )
        .is_none(),
        "excluded sessions must still be refused"
    );
    let resumed_runtime =
        load_session_record_from(&registry, "provider-runtime", "cwd", &[], &path).expect(
            "switching back to the original runtime provider must resume its recorded session",
        );
    assert_eq!(resumed_runtime.session_id, "runtime-session-1");

    // Switching again chat -> PTY resumes the recorded PTY session after ownership and existence checks.
    let resumed_pty = load_session_record_from(&registry, "provider-pty", "cwd", &[], &path)
        .expect("switching back to the PTY provider must resume its recorded session");
    assert_eq!(resumed_pty.session_id, "pty-session-1");
    assert!(session_id_is_owned(
        &registry,
        "provider-pty",
        "cwd",
        &resumed_pty.session_id,
        (None, None),
        Some(&resumed_pty),
    ));

    // Clearing one provider removes only that entry; clearing the last removes the state file.
    clear_session_id_for_provider_in(&path, "provider-runtime");
    assert!(load_session_record_from(&registry, "provider-runtime", "cwd", &[], &path).is_none());
    assert_eq!(
        load_session_record_from(&registry, "provider-pty", "cwd", &[], &path)
            .expect("other provider's session survives")
            .session_id,
        "pty-session-1"
    );
    clear_session_id_for_provider_in(&path, "provider-pty");
    assert!(
        !path.exists(),
        "clearing the final provider removes the empty state file"
    );
}

#[test]
fn launch_profile_sessions_stay_isolated_per_profile_and_from_non_profile_providers() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("state").join("general-agent-session.json");
    let registry = crate::agent::registry::AgentRegistry::new();
    let runtime_provider = crate::agent::test_provider::MockProvider::new("provider-runtime")
        .with_agent_runtime(super::super::provider_choice::test_support::profile_runtime());
    registry.register_provider(Box::new(runtime_provider));
    registry.register_provider(Box::new(
        crate::agent::test_provider::MockProvider::with_session("provider-pty", "pty-session-1"),
    ));

    persist_session_id_for_profile_to(&path, "provider-runtime", Some("alpha"), "alpha-session");
    persist_session_id_for_profile_to(&path, "provider-runtime", Some("beta"), "beta-session");
    persist_session_id_to(&path, "provider-pty", "pty-session-1");

    assert_eq!(
        load_session_record_for_profile_from(
            &registry,
            "provider-runtime",
            Some("alpha"),
            "cwd",
            &[],
            &path
        )
        .expect("alpha session must survive switching to beta and PTY")
        .session_id,
        "alpha-session"
    );
    assert_eq!(
        load_session_record_for_profile_from(
            &registry,
            "provider-runtime",
            Some("beta"),
            "cwd",
            &[],
            &path
        )
        .expect("beta session must stay isolated from alpha")
        .session_id,
        "beta-session"
    );
    assert!(load_session_record_from(&registry, "provider-runtime", "cwd", &[], &path).is_none());

    clear_session_id_for_profile_in(&path, "provider-runtime", Some("alpha"));
    assert!(load_session_record_for_profile_from(
        &registry,
        "provider-runtime",
        Some("alpha"),
        "cwd",
        &[],
        &path
    )
    .is_none());
    assert_eq!(
        load_session_record_for_profile_from(
            &registry,
            "provider-runtime",
            Some("beta"),
            "cwd",
            &[],
            &path
        )
        .expect("clearing alpha must preserve beta")
        .session_id,
        "beta-session"
    );
}

#[test]
fn first_seen_is_durable_and_never_moves() {
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(first_seen_at(dir.path(), 100).unwrap(), 100);
    assert_eq!(first_seen_at(dir.path(), 200).unwrap(), 100);
    assert_eq!(first_seen_at(dir.path(), 50).unwrap(), 100);
    assert_eq!(
        std::fs::read_to_string(dir.path().join("state/first-seen")).unwrap(),
        "100"
    );
}

#[test]
fn existing_first_seen_marker_is_reused_without_rewriting() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("state")).unwrap();
    let path = dir.path().join("state/first-seen");
    std::fs::write(&path, "000100").unwrap();
    assert_eq!(first_seen_at(dir.path(), 200).unwrap(), 100);
    assert_eq!(std::fs::read_to_string(path).unwrap(), "000100");
}

#[test]
fn invalid_existing_marker_is_not_reset() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("state")).unwrap();
    std::fs::write(dir.path().join("state/first-seen"), "invalid").unwrap();
    assert!(first_seen_at(dir.path(), 200).is_err());
    assert_eq!(
        std::fs::read_to_string(dir.path().join("state/first-seen")).unwrap(),
        "invalid"
    );
}

#[test]
fn shared_general_prompt_cannot_discover_main_after_independent_sessions() {
    let mut searches = 0;
    let selected = discover_main_session(true, || {
        searches += 1;
        Some("newest-sibling-session".into())
    });
    assert_eq!(selected, None);
    assert_eq!(searches, 0);
    assert_eq!(
        discover_main_session(false, || Some("main-session".into())),
        Some("main-session".into())
    );
}

#[test]
fn picks_ga_marked_session_over_newer_worker_session() {
    let dir = tempfile::tempdir().unwrap();
    let ga = dir.path().join("ga.jsonl");
    let worker = dir.path().join("worker.jsonl");
    write_jsonl(
        &ga,
        r##"{"type":"system","message":{"content":"# CodeTerm General Agent (v1)\nYou are the General Agent - the always-on system brain."}}"##,
    );
    write_jsonl(
        &worker,
        r#"{"type":"user","message":{"content":"domios agent report haiku facts done\nGPU facts"}}"#,
    );

    let mut candidates = vec![
        SessionCandidate {
            session_id: "ga-session".into(),
            file_path: ga.to_string_lossy().to_string(),
            sort_ts: 10,
        },
        SessionCandidate {
            session_id: "worker-session".into(),
            file_path: worker.to_string_lossy().to_string(),
            sort_ts: 20,
        },
    ];

    assert_eq!(
        pick_general_agent_session(&mut candidates).as_deref(),
        Some("ga-session")
    );
}

#[test]
fn rejects_worker_only_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let worker = dir.path().join("worker.jsonl");
    write_jsonl(
        &worker,
        r#"{"type":"user","message":{"content":"domios agent report haiku facts done\nGPU facts"}}"#,
    );

    let mut candidates = vec![SessionCandidate {
        session_id: "worker-session".into(),
        file_path: worker.to_string_lossy().to_string(),
        sort_ts: 20,
    }];

    assert_eq!(pick_general_agent_session(&mut candidates), None);
}

#[test]
fn scans_oversized_session_with_multibyte_text_at_the_limit() {
    let dir = tempfile::tempdir().unwrap();
    let ga = dir.path().join("ga.jsonl");

    // Pad so a Cyrillic codepoint straddles MARKER_SCAN_LIMIT, leaving a
    // UTF-8 continuation byte at the limit — what used to panic startup.
    let mut line =
        String::from(r##"{"type":"system","message":{"content":"# CodeTerm General Agent"}}"##);
    line.push_str(&"a".repeat(MARKER_SCAN_LIMIT - line.len() - 1));
    line.push('я');
    line.push_str(&"b".repeat(1024));
    assert!(line.len() > MARKER_SCAN_LIMIT);
    assert!(!line.is_char_boundary(MARKER_SCAN_LIMIT));
    write_jsonl(&ga, &line);

    let mut candidates = vec![SessionCandidate {
        session_id: "ga-session".into(),
        file_path: ga.to_string_lossy().to_string(),
        sort_ts: 10,
    }];

    assert_eq!(
        pick_general_agent_session(&mut candidates).as_deref(),
        Some("ga-session")
    );
}

#[test]
fn general_agent_marker_scan_reads_at_most_limit() {
    let mut bytes = vec![b'x'; 3 * 1024 * 1024];
    bytes.extend_from_slice(b"# CodeTerm General Agent");
    let mut reader = std::io::Cursor::new(bytes);
    assert!(!session_file_has_ga_marker(&mut reader));
    assert_eq!(reader.position(), MARKER_SCAN_LIMIT as u64);
}

#[test]
fn general_agent_scan_skips_sqlite_and_repeated_paths() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("shared.db");
    let mut file = std::fs::File::create(&path).unwrap();
    file.write_all(b"SQLite format 3\0# CodeTerm General Agent")
        .unwrap();
    let mut candidates: Vec<_> = (0..5)
        .map(|index| SessionCandidate {
            session_id: format!("session-{index}"),
            file_path: path.to_string_lossy().into_owned(),
            sort_ts: 5 - index,
        })
        .collect();
    let mut scans = 0;
    let selected = pick_general_agent_session_with(&mut candidates, |candidate_path| {
        scans += 1;
        is_general_agent_session_file(candidate_path)
    });
    assert_eq!(selected, None);
    assert_eq!(scans, 1);
}

fn write_jsonl(path: &Path, line: &str) {
    let mut file = std::fs::File::create(path).unwrap();
    writeln!(file, "{line}").unwrap();
}
