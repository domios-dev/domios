use super::*;

#[test]
fn changing_respawn_provider_uses_only_a_matching_task_model() {
    let (_dir, store, plan_id, task_id) = super::bound_report_store();
    let source_id = store
        .inspect_task_for_test(&task_id)
        .unwrap()
        .task
        .execution_attempts[0]
        .id
        .clone();
    for (task_model, expected) in [("new:model", Some("model")), ("other:model", None)] {
        store
            .edit_plan_fixture(&plan_id, 4, |plan| {
                let task = plan
                    .tasks
                    .iter_mut()
                    .find(|task| task.id == task_id)
                    .unwrap();
                task.model = Some(task_model.into());
                let source = task
                    .execution_attempts
                    .iter_mut()
                    .find(|attempt| attempt.id == source_id)
                    .unwrap();
                source.provider = Some("old".into());
                source.model = Some("old-model".into());
                Ok(())
            })
            .unwrap();
        let draft = store
            .build_task_respawn_draft(
                &plan_id,
                &task_id,
                task_attempts::TaskRespawnRequest {
                    attempt_id: source_id.clone(),
                    provider: Some("new".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(draft.model.as_deref(), expected);
    }
}

