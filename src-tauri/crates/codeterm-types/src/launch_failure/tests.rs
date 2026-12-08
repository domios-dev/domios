use super::*;

fn respawn(params: Value) -> LaunchLedger {
    LaunchLedger::new(LaunchOperation::respawn_from_params(Some(&params)))
}

#[test]
fn incompatible_model_after_provider_change_refuses_without_an_attempt() {
    let ledger = respawn(json!({
        "plan_id": "pl_1", "task_id": "task_1", "attempt_id": "attempt_1",
        "provider": "provider-a", "model": "model-other",
    }));
    let data = json!({
        "type": "invalid_model", "provider": "provider-a",
        "valid_model_ids": ["model-a"], "ambiguous_providers": [],
    });
    let failure = ledger.failure("model not available", Some(&data));
    assert_eq!(failure.attempt, AttemptState::NotCreated);
    assert_eq!(
        failure.recovery,
        "domios plan task respawn pl_1 task_1 --attempt attempt_1 --provider provider-a --model model-a"
    );
    assert!(failure.cause.ends_with("model not available"));
}

#[test]
fn rollback_outcome_decides_retired_or_uncertain() {
    let mut ledger = LaunchLedger::new(LaunchOperation::dispatch_from_params(Some(&json!({
        "plan_id": "pl_1", "task_id": "task_1", "execution_intent": "mutating",
    }))));
    ledger.rolled_back("attempt_2", "tab_1", &Ok(()));
    let retired = ledger.failure("spawn refused", None);
    assert_eq!(retired.attempt.to_string(), "retired attempt_2");
    assert_eq!(
        retired.recovery,
        "domios plan task dispatch pl_1 task_1 --execution-intent mutating"
    );

    let failed = Err(format!("{TASK_RESTORE_FAILURE_PREFIX}store closed"));
    ledger.rolled_back("attempt_2", "tab_1", &failed);
    let uncertain = ledger.failure("spawn refused", None);
    assert_eq!(uncertain.attempt.to_string(), "uncertain attempt_2");
    assert_eq!(
        uncertain.recovery,
        "domios plan task attempt pl_1 task_1 attempt_2"
    );

    ledger.rolled_back("attempt_2", "tab_1", &Err("Tab close failed: busy".into()));
    assert_eq!(
        ledger.failure("spawn refused", None).recovery,
        "domios tab close --tab tab_1"
    );
}

#[test]
fn remote_uncertain_outcome_recovers_by_respawning_that_attempt() {
    let mut ledger = LaunchLedger::new(LaunchOperation::dispatch_from_params(Some(&json!({
        "plan_id": "pl_1", "task_id": "task_1", "mesh_peer": "rog",
    }))));
    ledger.remote(AttemptState::Uncertain("attempt_3".into()));
    let failure = ledger.failure("relay lost", None);
    assert_eq!(failure.attempt.to_string(), "uncertain attempt_3");
    assert_eq!(
        failure.recovery,
        "domios plan task respawn pl_1 task_1 --attempt attempt_3"
    );
}

#[test]
fn contract_survives_error_data_and_renders_as_text() {
    let mut data = Some(json!({"type": "dispatch_in_flight"}));
    let ledger = respawn(json!({"plan_id": "p", "task_id": "t", "attempt_id": "a"}));
    let failure = ledger.failure("already starting", data.as_ref());
    assert_eq!(failure.recovery, "domios plan task attempts p t");
    failure.attach(&mut data);
    let data = data.unwrap();
    assert_eq!(data["type"], "dispatch_in_flight");
    let rendered = render_launch_failure(&data).unwrap();
    assert_eq!(
        render_launch_failure(&json!({"error": data})),
        Some(rendered.clone())
    );
    assert!(rendered.contains("attempt: not_created"));
    assert!(rendered.contains(&failure.recovery));
}
