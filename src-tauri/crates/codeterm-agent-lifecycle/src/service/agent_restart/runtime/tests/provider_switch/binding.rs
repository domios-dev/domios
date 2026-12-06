use super::*;

#[test]
fn current_worker_switch_refuses_changed_nonce_owner_foreign_and_ambiguous_attempts() {
    for invalid in [
        "nonce",
        "unverified",
        "session",
        "provider",
        "owner",
        "epoch",
        "foreign",
        "ambiguous",
    ] {
        let (fixture, task_id, _) = switch_worker_fixture();
        let store = &fixture.service.plan_store;
        let detail = store.inspect_task_for_test(&task_id).unwrap();
        store
            .edit_plan_fixture(&detail.plan_id, 5, |plan| {
                let task = plan
                    .tasks
                    .iter_mut()
                    .find(|entry| entry.id == task_id)
                    .unwrap();
                let attempt = &mut task.execution_attempts[0];
                match invalid {
                    "nonce" => attempt.session_binding_nonce = Some("earlier-launch-nonce".into()),
                    "session" => attempt.session_id = Some("foreign-thread".into()),
                    "provider" => attempt.provider = Some("foreign-provider".into()),
                    "foreign" => attempt.executor_tab_id = "foreign-tab".into(),
                    "owner" => task.interruption.owner_tab_id = Some("foreign-tab".into()),
                    "epoch" => task.interruption.owner_epoch = 0,
                    "ambiguous" => {
                        let mut duplicate = attempt.clone();
                        duplicate.id = "another-open-attempt".into();
                        task.execution_attempts.push(duplicate);
                    }
                    _ => {}
                }
                Ok(())
            })
            .unwrap();
        {
            let mut mux = fixture.service.mux.write();
            let tab = mux.get_tab_mut(&fixture.tab).unwrap();
            tab.task_binding.as_mut().unwrap().attempt_id = None;
            if invalid == "unverified" {
                tab.reported_session_binding_nonce = None;
            }
        }
        let source = fixture
            .service
            .mux
            .read()
            .get_tab(&fixture.tab)
            .unwrap()
            .clone();
        let before = store.inspect_task_for_test(&task_id).unwrap().task;
        let error = fixture
            .service
            .authorize_provider_switch_binding(
                &fixture.tab,
                "source-provider",
                PROVIDER,
                "source-nonce",
            )
            .err()
            .expect("invalid attempt must refuse before source retirement");
        assert!(
            error.starts_with("provider_switch_binding_refused:"),
            "{invalid}: {error}"
        );
        if invalid == "nonce" {
            assert!(error
                .contains("no unique open task attempt matches this session and binding nonce"));
        }
        assert_eq!(
            store.inspect_task_for_test(&task_id).unwrap().task,
            before,
            "{invalid}"
        );
        let after = fixture
            .service
            .mux
            .read()
            .get_tab(&fixture.tab)
            .unwrap()
            .clone();
        assert_eq!(after.task_binding, source.task_binding, "{invalid}");
        assert_eq!(after.agent_type, source.agent_type, "{invalid}");
        assert_eq!(after.agent_session_id, source.agent_session_id, "{invalid}");
        assert_eq!(
            after.session_binding_nonce, source.session_binding_nonce,
            "{invalid}"
        );
        assert_eq!(after.pty_id, source.pty_id, "{invalid}");
        assert!(fixture.requests().is_empty(), "{invalid}");
    }
}
