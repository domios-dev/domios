use std::time::{Duration, Instant};

use mockito::Server;

use super::*;

#[test]
fn manual_explicit_send_skips_model_replays_owner_examples_and_meets_latency_budget() {
    // Zero mocks registered: any HTTP call to the local model fails immediately.
    let server = Server::new();
    let (fixture, owner, target) = fixture();
    let svc = &fixture.service;
    svc.mux.write().get_tab_mut(&owner).unwrap().title = "Lovelace".into();
    let owner_writes =
        fixture.bind_recorded_agent_recipient(&owner, "owner-session", "owner-nonce");
    let target_writes =
        fixture.bind_recorded_agent_recipient(&target, "target-session", "target-nonce");
    let store = attach(svc, &owner, &server, TranscriptTrigger::Manual);

    // Owner example 1: rows 1..4 with <unk> token.
    append(&store, &owner, 1_000, "Так, ну и ч<unk>?");
    append(&store, &owner, 2_000, "Начинаем говорить.");
    append(
        &store,
        &owner,
        3_000,
        "Начали мы говорить, и что-то мы там поговорили, и хочу отправить это говно.",
    );
    append(&store, &owner, 4_000, "И че ты отправишь? Давай посмотрим.");

    let started = Instant::now();
    let first_outcome = svc.trigger_live_transcript(&owner).unwrap();
    let first_elapsed = started.elapsed();

    assert!(
        first_elapsed < Duration::from_millis(100),
        "Manual explicit Send took {:?}, expected < 100ms",
        first_elapsed
    );
    assert!(first_outcome.triggered);
    assert!(first_outcome.forwarded);
    assert_eq!(first_outcome.target_tab_id.as_deref(), Some(owner.as_str()));
    assert_eq!(first_outcome.target_title.as_deref(), Some("Lovelace"));
    assert_eq!(store.cursor(&store.binding()).unwrap().acked_seq, 4);
    assert!(target_writes.texts.lock().is_empty());

    let expected_first = "Так, ну и ч? Начинаем говорить. Начали мы говорить, и что-то мы там поговорили, и хочу отправить это говно. И че ты отправишь? Давай посмотрим.";
    assert_eq!(owner_writes.texts.lock().len(), 1);
    assert!(owner_writes.texts.lock()[0].contains(expected_first));
    assert!(!owner_writes.texts.lock()[0].contains("<unk>"));

    let log_after_first = summary(&store);
    assert_eq!(log_after_first["sendCount"], 1);
    assert_eq!(log_after_first["ignoreCount"], 0);
    let sample1 = &log_after_first["recentSamples"][0];
    assert_eq!(sample1["source"], "explicit_send");
    assert!(sample1["model"].is_null());
    assert!(sample1.get("overridden").is_none());
    assert_eq!(sample1["decision"]["action"], "send");
    assert_eq!(sample1["decision"]["targetTabId"], owner);
    assert_eq!(sample1["decision"]["message"], expected_first);
    assert_eq!(
        sample1["decision"]["sourceRange"],
        json!({"fromSeq": 1, "toSeq": 4})
    );
    assert!(sample1["latencyMs"].as_u64().unwrap() < 100);

    // Exactly-once: second Send without new speech returns no_unread_speech.
    let replay = svc.trigger_live_transcript(&owner).unwrap();
    assert!(!replay.triggered);
    assert!(!replay.forwarded);
    assert_eq!(replay.reason.as_deref(), Some("no_unread_speech"));
    assert_eq!(owner_writes.texts.lock().len(), 1);

    // Owner example 2: rows 5..7.
    append(
        &store,
        &owner,
        5_000,
        "В общем, нам надо запечь нашу картинку так, чтобы ну прям, знаешь,",
    );
    append(
        &store,
        &owner,
        6_000,
        "А это было отлично. Это было прям прикольно и круто.",
    );
    append(
        &store,
        &owner,
        7_000,
        "Нужно вот так вот сделать прям очень прикольно и очень крайне круто.",
    );

    let started = Instant::now();
    let second_outcome = svc.trigger_live_transcript(&owner).unwrap();
    let second_elapsed = started.elapsed();

    assert!(
        second_elapsed < Duration::from_millis(100),
        "Second Manual explicit Send took {:?}, expected < 100ms",
        second_elapsed
    );
    assert!(second_outcome.triggered);
    assert!(second_outcome.forwarded);
    assert_eq!(
        second_outcome.target_tab_id.as_deref(),
        Some(owner.as_str())
    );
    assert_eq!(second_outcome.target_title.as_deref(), Some("Lovelace"));
    assert_eq!(store.cursor(&store.binding()).unwrap().acked_seq, 7);

    let expected_second = "В общем, нам надо запечь нашу картинку так, чтобы ну прям, знаешь, А это было отлично. Это было прям прикольно и круто. Нужно вот так вот сделать прям очень прикольно и очень крайне круто.";
    assert_eq!(owner_writes.texts.lock().len(), 2);
    assert!(owner_writes.texts.lock()[1].contains(expected_second));

    let forwards = store.forwards().unwrap();
    assert_eq!(forwards.len(), 2);
    assert_eq!(
        forwards[1].source_range,
        TranscriptRange {
            from_seq: 5,
            to_seq: 7
        }
    );
    let sample2 = &summary(&store)["recentSamples"][0];
    assert_eq!(sample2["source"], "explicit_send");
    assert!(sample2["model"].is_null());
    assert_eq!(
        sample2["decision"]["sourceRange"],
        json!({"fromSeq": 5, "toSeq": 7})
    );
}

#[test]
fn manual_explicit_send_matches_spoken_tab_deterministically_and_defaults_on_ambiguity() {
    let server = Server::new();
    let (mut mux, _) = MultiplexerState::new();
    let workspace = mux.create_workspace("Local Concierge".into(), None);
    let owner = mux.create_tab(&workspace.id).unwrap();
    mux.get_tab_mut(&owner).unwrap().title = "Lovelace".into();
    let report_target = mux.create_tab(&workspace.id).unwrap();
    mux.get_tab_mut(&report_target).unwrap().title = "Report Target".into();
    let elgar = mux.create_tab(&workspace.id).unwrap();
    mux.get_tab_mut(&elgar).unwrap().title = "Elgar".into();
    let alpha = mux.create_tab(&workspace.id).unwrap();
    mux.get_tab_mut(&alpha).unwrap().title = "Alpha".into();
    let beta = mux.create_tab(&workspace.id).unwrap();
    mux.get_tab_mut(&beta).unwrap().title = "Beta".into();
    let fixture = ServiceFixture::new(mux);
    let svc = &fixture.service;
    let owner_writes =
        fixture.bind_recorded_agent_recipient(&owner, "owner-session", "owner-nonce");
    let report_writes =
        fixture.bind_recorded_agent_recipient(&report_target, "report-session", "report-nonce");
    let elgar_writes =
        fixture.bind_recorded_agent_recipient(&elgar, "elgar-session", "elgar-nonce");
    let _alpha_writes =
        fixture.bind_recorded_agent_recipient(&alpha, "alpha-session", "alpha-nonce");
    let _beta_writes = fixture.bind_recorded_agent_recipient(&beta, "beta-session", "beta-nonce");
    let store = attach(svc, &owner, &server, TranscriptTrigger::Manual);

    // 1. Exact multi-word title match with <unk> dropped.
    append(
        &store,
        &owner,
        1_000,
        "Report Target, deploy the <unk> build",
    );
    let out1 = svc.trigger_live_transcript(&owner).unwrap();
    assert!(out1.forwarded);
    assert_eq!(out1.target_tab_id.as_deref(), Some(report_target.as_str()));
    assert_eq!(out1.target_title.as_deref(), Some("Report Target"));
    assert_eq!(report_writes.texts.lock().len(), 1);
    assert!(report_writes.texts.lock()[0].contains("Report Target, deploy the build"));

    // 2. Cyrillic transliteration + Russian dative inflection ("Элгару" -> "Elgar").
    append(&store, &owner, 2_000, "Передай Элгару проверить билд");
    let out2 = svc.trigger_live_transcript(&owner).unwrap();
    assert!(out2.forwarded);
    assert_eq!(out2.target_tab_id.as_deref(), Some(elgar.as_str()));
    assert_eq!(out2.target_title.as_deref(), Some("Elgar"));
    assert_eq!(elgar_writes.texts.lock().len(), 1);

    // 3. Fuzzy 1-char ASR typo ("Elger" -> "Elgar").
    append(&store, &owner, 3_000, "Send to Elger check the logs");
    let out3 = svc.trigger_live_transcript(&owner).unwrap();
    assert!(out3.forwarded);
    assert_eq!(out3.target_tab_id.as_deref(), Some(elgar.as_str()));
    assert_eq!(elgar_writes.texts.lock().len(), 2);

    // 4. Ambiguous match (two equally-ranked non-owner tabs) falls back to bound owner tab.
    append(&store, &owner, 4_000, "Tell Alpha and Beta to coordinate");
    let out4 = svc.trigger_live_transcript(&owner).unwrap();
    assert!(out4.forwarded);
    assert_eq!(out4.target_tab_id.as_deref(), Some(owner.as_str()));
    assert_eq!(out4.target_title.as_deref(), Some("Lovelace"));
    assert_eq!(owner_writes.texts.lock().len(), 1);
}

#[test]
fn model_explicit_trigger_extracts_unread_speech_and_overrides_wait() {
    let mut server = Server::new();
    let first = mock_trigger_decision(
        &mut server,
        &json!({
            "rationale": "Extracted actionable request after chatter",
            "action": "send",
            "targetTabId": null,
            "message": "check the deploy logs",
            "sourceRange": {"fromSeq": 2, "toSeq": 2},
        })
        .to_string(),
    );
    let (fixture, owner, _) = fixture();
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&owner)
        .unwrap()
        .title = "Lovelace".into();
    let writes = fixture.bind_recorded_agent_recipient(&owner, "owner-session", "owner-nonce");
    let store = attach(
        &fixture.service,
        &owner,
        &server,
        TranscriptTrigger::DirectBatch,
    );
    append(&store, &owner, 1_000, "hmm let me think");
    append(&store, &owner, 2_000, "check the deploy logs send this");

    let outcome = fixture.service.trigger_live_transcript(&owner).unwrap();
    first.assert();
    assert!(outcome.triggered);
    assert!(outcome.forwarded);
    assert_eq!(outcome.target_tab_id.as_deref(), Some(owner.as_str()));
    assert_eq!(outcome.target_title.as_deref(), Some("Lovelace"));
    assert_eq!(store.cursor(&store.binding()).unwrap().acked_seq, 2);
    let forwards = store.forwards().unwrap();
    assert_eq!(forwards.len(), 1);
    assert_eq!(
        forwards[0].source_range,
        TranscriptRange {
            from_seq: 2,
            to_seq: 2
        }
    );
    assert_eq!(forwards[0].sent_text, "check the deploy logs");
    assert_eq!(writes.texts.lock().len(), 1);
    assert!(writes.texts.lock()[0].contains("check the deploy logs"));
    let first_sample = &summary(&store)["recentSamples"][0];
    assert!(first_sample.get("overridden").is_none());
    assert!(first_sample.get("originalDecision").is_none());

    let empty = fixture.service.trigger_live_transcript(&owner).unwrap();
    assert!(!empty.triggered);
    assert!(!empty.forwarded);
    assert_eq!(empty.reason.as_deref(), Some("no_unread_speech"));

    let wait_mock = mock_trigger_decision(
        &mut server,
        &json!({
            "rationale": "Still thinking",
            "action": "wait",
            "targetTabId": null,
            "message": null,
            "sourceRange": null,
        })
        .to_string(),
    );
    append(&store, &owner, 3_000, "just noise");
    let forced = fixture.service.trigger_live_transcript(&owner).unwrap();
    wait_mock.assert();
    assert!(forced.triggered);
    assert!(forced.forwarded);
    assert_eq!(forced.target_tab_id.as_deref(), Some(owner.as_str()));
    assert_eq!(forced.target_title.as_deref(), Some("Lovelace"));
    assert_eq!(store.cursor(&store.binding()).unwrap().acked_seq, 3);
    assert_eq!(writes.texts.lock().len(), 2);
    assert!(writes.texts.lock()[1].contains("just noise"));
    let wait_sample = &summary(&store)["recentSamples"][0];
    assert_eq!(wait_sample["overridden"], true);
    assert_eq!(wait_sample["decision"]["action"], "send");
    assert_eq!(wait_sample["originalDecision"]["action"], "wait");
    assert_eq!(
        wait_sample["originalDecision"]["rationale"],
        "Still thinking"
    );
}

#[test]
fn model_explicit_trigger_overrides_ignore_and_replays_both_owner_examples() {
    let mut server = Server::new();
    let (fixture, owner, target) = fixture();
    let svc = &fixture.service;
    svc.mux.write().get_tab_mut(&owner).unwrap().title = "Lovelace".into();
    let owner_writes =
        fixture.bind_recorded_agent_recipient(&owner, "owner-session", "owner-nonce");
    let target_writes =
        fixture.bind_recorded_agent_recipient(&target, "target-session", "target-nonce");
    let store = attach(svc, &owner, &server, TranscriptTrigger::DirectBatch);

    // Owner example 1: rows 1..4 with <unk> token; model returns ignore.
    append(&store, &owner, 1_000, "Так, ну и ч<unk>?");
    append(&store, &owner, 2_000, "Начинаем говорить.");
    append(
        &store,
        &owner,
        3_000,
        "Начали мы говорить, и что-то мы там поговорили, и хочу отправить это говно.",
    );
    append(&store, &owner, 4_000, "И че ты отправишь? Давай посмотрим.");

    let first_ignore = mock_trigger_decision(
        &mut server,
        &json!({
            "rationale": "user is expressing frustration and not requesting an action",
            "action": "ignore",
            "targetTabId": null,
            "message": null,
            "sourceRange": null,
        })
        .to_string(),
    );

    let first_outcome = svc.trigger_live_transcript(&owner).unwrap();
    first_ignore.assert();
    assert!(first_outcome.triggered);
    assert!(first_outcome.forwarded);
    assert_eq!(first_outcome.target_tab_id.as_deref(), Some(owner.as_str()));
    assert_eq!(first_outcome.target_title.as_deref(), Some("Lovelace"));
    assert_eq!(store.cursor(&store.binding()).unwrap().acked_seq, 4);
    assert!(target_writes.texts.lock().is_empty());

    let expected_first = "Так, ну и ч? Начинаем говорить. Начали мы говорить, и что-то мы там поговорили, и хочу отправить это говно. И че ты отправишь? Давай посмотрим.";
    assert_eq!(owner_writes.texts.lock().len(), 1);
    assert!(owner_writes.texts.lock()[0].contains(expected_first));
    assert!(!owner_writes.texts.lock()[0].contains("<unk>"));

    let forwards = store.forwards().unwrap();
    assert_eq!(forwards.len(), 1);
    assert_eq!(
        forwards[0].source_range,
        TranscriptRange {
            from_seq: 1,
            to_seq: 4
        }
    );
    assert_eq!(forwards[0].sent_text, expected_first);
    assert_eq!(
        forwards[0].rationale.as_deref(),
        Some("Model wanted to ignore; sent anyway because you pressed Send")
    );

    let log_after_first = summary(&store);
    assert_eq!(log_after_first["sendCount"], 1);
    assert_eq!(log_after_first["ignoreCount"], 0);
    let sample1 = &log_after_first["recentSamples"][0];
    assert_eq!(sample1["overridden"], true);
    assert_eq!(sample1["decision"]["action"], "send");
    assert_eq!(
        sample1["decision"]["rationale"],
        "Model wanted to ignore; sent anyway because you pressed Send"
    );
    assert_eq!(sample1["decision"]["targetTabId"], owner);
    assert_eq!(sample1["decision"]["message"], expected_first);
    assert_eq!(
        sample1["decision"]["sourceRange"],
        json!({"fromSeq": 1, "toSeq": 4})
    );
    assert_eq!(sample1["originalDecision"]["action"], "ignore");
    assert_eq!(
        sample1["originalDecision"]["rationale"],
        "user is expressing frustration and not requesting an action"
    );

    // Owner example 2: rows 5..7; model returns ignore with wrong rationale range "rows 1..7".
    append(
        &store,
        &owner,
        5_000,
        "В общем, нам надо запечь нашу картинку так, чтобы ну прям, знаешь,",
    );
    append(
        &store,
        &owner,
        6_000,
        "А это было отлично. Это было прям прикольно и круто.",
    );
    append(
        &store,
        &owner,
        7_000,
        "Нужно вот так вот сделать прям очень прикольно и очень крайне круто.",
    );

    let second_ignore = mock_trigger_decision(
        &mut server,
        &json!({
            "rationale": "rows 1..7 are all empty or contain only filler words",
            "action": "ignore",
            "targetTabId": null,
            "message": null,
            "sourceRange": null,
        })
        .to_string(),
    );

    let second_outcome = svc.trigger_live_transcript(&owner).unwrap();
    second_ignore.assert();
    assert!(second_outcome.triggered);
    assert!(second_outcome.forwarded);
    assert_eq!(
        second_outcome.target_tab_id.as_deref(),
        Some(owner.as_str())
    );
    assert_eq!(second_outcome.target_title.as_deref(), Some("Lovelace"));
    assert_eq!(store.cursor(&store.binding()).unwrap().acked_seq, 7);

    let expected_second = "В общем, нам надо запечь нашу картинку так, чтобы ну прям, знаешь, А это было отлично. Это было прям прикольно и круто. Нужно вот так вот сделать прям очень прикольно и очень крайне круто.";
    assert_eq!(owner_writes.texts.lock().len(), 2);
    assert!(owner_writes.texts.lock()[1].contains(expected_second));

    let forwards = store.forwards().unwrap();
    assert_eq!(forwards.len(), 2);
    assert_eq!(
        forwards[1].source_range,
        TranscriptRange {
            from_seq: 5,
            to_seq: 7
        }
    );
    assert_eq!(forwards[1].sent_text, expected_second);

    let sample2 = &summary(&store)["recentSamples"][0];
    assert_eq!(sample2["overridden"], true);
    assert_eq!(sample2["decision"]["action"], "send");
    assert_eq!(
        sample2["decision"]["rationale"],
        "Model wanted to ignore; sent anyway because you pressed Send"
    );
    assert_eq!(
        sample2["decision"]["sourceRange"],
        json!({"fromSeq": 5, "toSeq": 7})
    );
    assert_eq!(sample2["originalDecision"]["action"], "ignore");
    assert_eq!(
        sample2["originalDecision"]["rationale"],
        "rows 1..7 are all empty or contain only filler words"
    );
}

#[test]
fn model_explicit_trigger_overrides_invalid_range_empty_message_and_rationale_mismatch() {
    let mut server = Server::new();
    let (fixture, owner, target) = fixture();
    let svc = &fixture.service;
    svc.mux.write().get_tab_mut(&owner).unwrap().title = "Lovelace".into();
    let owner_writes =
        fixture.bind_recorded_agent_recipient(&owner, "owner-session", "owner-nonce");
    let target_writes =
        fixture.bind_recorded_agent_recipient(&target, "target-session", "target-nonce");
    let store = attach(svc, &owner, &server, TranscriptTrigger::DirectBatch);

    append(&store, &owner, 1_000, "earlier context line");
    store.ack(&store.binding(), 1).unwrap();

    // Case 1: sourceRange reaches before unread rows (1..3 when unread is 2..3).
    append(&store, &owner, 2_000, "first unread <unk> sentence");
    append(&store, &owner, 3_000, "second unread sentence");
    let out_of_bounds = mock_trigger_decision(
        &mut server,
        &json!({
            "rationale": "Rows 1..3: included earlier row.",
            "action": "send",
            "targetTabId": target,
            "message": "truncated only second",
            "sourceRange": {"fromSeq": 1, "toSeq": 3},
        })
        .to_string(),
    );
    let outcome1 = svc.trigger_live_transcript(&owner).unwrap();
    out_of_bounds.assert();
    assert!(outcome1.forwarded);
    assert_eq!(outcome1.target_tab_id.as_deref(), Some(owner.as_str()));
    assert!(target_writes.texts.lock().is_empty());
    assert_eq!(
        store.forwards().unwrap()[0].source_range,
        TranscriptRange {
            from_seq: 2,
            to_seq: 3
        }
    );
    assert_eq!(
        store.forwards().unwrap()[0].sent_text,
        "first unread sentence second unread sentence"
    );
    let s1 = &summary(&store)["recentSamples"][0];
    assert_eq!(s1["overridden"], true);
    assert_eq!(
        s1["originalDecision"]["sourceRange"],
        json!({"fromSeq": 1, "toSeq": 3})
    );

    // Case 2: sourceRange within unread (4..5), but rationale claims wrong range "Rows 1..5".
    append(&store, &owner, 4_000, "keep row four");
    append(&store, &owner, 5_000, "and keep row five");
    let bad_rationale = mock_trigger_decision(
        &mut server,
        &json!({
            "rationale": "Rows 1..5: mismatch range.",
            "action": "send",
            "targetTabId": null,
            "message": "only row five",
            "sourceRange": {"fromSeq": 4, "toSeq": 5},
        })
        .to_string(),
    );
    let outcome2 = svc.trigger_live_transcript(&owner).unwrap();
    bad_rationale.assert();
    assert!(outcome2.forwarded);
    assert_eq!(
        store.forwards().unwrap()[1].sent_text,
        "keep row four and keep row five"
    );
    let s2 = &summary(&store)["recentSamples"][0];
    assert_eq!(s2["overridden"], true);
    assert_eq!(
        s2["originalDecision"]["rationale"],
        "Rows 1..5: mismatch range."
    );

    // Case 3: model returns send with blank / <unk>-only message -> delivers all unread rows.
    append(&store, &owner, 6_000, "real request <UNK> here");
    let blank_msg = mock_trigger_decision(
        &mut server,
        &json!({
            "rationale": "Rows 6..6: empty output.",
            "action": "send",
            "targetTabId": null,
            "message": "  <unk>  ",
            "sourceRange": {"fromSeq": 6, "toSeq": 6},
        })
        .to_string(),
    );
    let outcome3 = svc.trigger_live_transcript(&owner).unwrap();
    blank_msg.assert();
    assert!(outcome3.forwarded);
    assert_eq!(store.forwards().unwrap()[2].sent_text, "real request here");
    assert_eq!(owner_writes.texts.lock().len(), 3);
    let s3 = &summary(&store)["recentSamples"][0];
    assert_eq!(s3["overridden"], true);
    assert_eq!(s3["originalDecision"]["action"], "send");
}

#[test]
fn model_explicit_trigger_normal_send_preserves_named_target_and_strips_unk() {
    let mut server = Server::new();
    let (fixture, owner, target) = fixture();
    let svc = &fixture.service;
    let owner_writes =
        fixture.bind_recorded_agent_recipient(&owner, "owner-session", "owner-nonce");
    let target_writes =
        fixture.bind_recorded_agent_recipient(&target, "target-session", "target-nonce");
    let store = attach(svc, &owner, &server, TranscriptTrigger::DirectBatch);

    append(
        &store,
        &owner,
        1_000,
        "Report Target, deploy the <unk> build",
    );
    let send_mock = mock_trigger_decision(
        &mut server,
        &json!({
            "rationale": "Rows 1..1: explicit target tab named.",
            "action": "send",
            "targetTabId": target,
            "message": "deploy the <unk> build",
            "sourceRange": {"fromSeq": 1, "toSeq": 1},
        })
        .to_string(),
    );
    let outcome = svc.trigger_live_transcript(&owner).unwrap();
    send_mock.assert();
    assert!(outcome.triggered);
    assert!(outcome.forwarded);
    assert_eq!(outcome.target_tab_id.as_deref(), Some(target.as_str()));
    assert_eq!(outcome.target_title.as_deref(), Some("Report Target"));
    assert!(owner_writes.texts.lock().is_empty());
    assert_eq!(target_writes.texts.lock().len(), 1);
    assert!(target_writes.texts.lock()[0].contains("deploy the build"));
    assert!(!target_writes.texts.lock()[0].contains("<unk>"));
    let sample = &summary(&store)["recentSamples"][0];
    assert!(sample.get("overridden").is_none());
    assert!(sample.get("originalDecision").is_none());
}

#[test]
fn auto_mode_keeps_ignore_and_wait_judgement_unchanged() {
    let mut server = Server::new();
    let (fixture, owner, _) = fixture();
    let svc = &fixture.service;
    let writes = fixture.bind_recorded_agent_recipient(&owner, "owner-session", "owner-nonce");
    let store = attach(svc, &owner, &server, TranscriptTrigger::DirectBatch);

    append(
        &store,
        &owner,
        1_000,
        "just chatting with someone in the room",
    );
    let ignore_mock = mock_decision(
        &mut server,
        &json!({
            "rationale": "Side conversation with another human.",
            "action": "ignore",
            "targetTabId": null,
            "message": null,
            "sourceRange": null,
        })
        .to_string(),
    );
    assert!(process(
        svc,
        &store,
        &owner,
        TranscriptRange {
            from_seq: 1,
            to_seq: 1
        }
    )
    .unwrap());
    ignore_mock.assert();
    assert!(writes.texts.lock().is_empty());
    assert!(store.forwards().unwrap().is_empty());
    assert_eq!(store.cursor(&store.binding()).unwrap().acked_seq, 1);
    let log = summary(&store);
    assert_eq!(log["ignoreCount"], 1);
    assert_eq!(log["sendCount"], 0);
    assert!(log["recentSamples"][0].get("overridden").is_none());
}
