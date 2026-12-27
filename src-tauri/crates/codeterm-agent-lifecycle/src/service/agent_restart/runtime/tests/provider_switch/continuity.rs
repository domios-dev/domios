use super::*;

#[test]
fn completed_worker_successive_switches_and_resume_keep_history_and_exact_session_continuity() {
    let (fixture, task_id, _) = switch_worker_fixture();
    let (parent, owner, recipient) = {
        let mut mux = fixture.service.mux.write();
        let workspace = mux.find_workspace_for_tab(&fixture.tab).unwrap();
        let parent = mux.create_tab(&workspace).unwrap();
        let owner = mux.create_tab(&workspace).unwrap();
        let recipient = mux.create_tab(&workspace).unwrap();
        let worker = mux.get_tab_mut(&fixture.tab).unwrap();
        worker.parent_tab_id = Some(parent.clone());
        worker.report_target_tab_id = Some(parent.clone());
        worker.restorable_launch.explicit_report_target = Some(recipient.clone());
        (parent, owner, recipient)
    };
    let plan_id = fixture
        .service
        .plan_store
        .inspect_task_for_test(&task_id)
        .unwrap()
        .plan_id;
    fixture
        .service
        .plan_store
        .edit_plan_fixture(&plan_id, 5, |plan| {
            plan.owner = OrchestratorRef::from_tab(&owner);
            Ok(())
        })
        .unwrap();
    register_completed_switch_runtime(&fixture, "next-runtime");
    complete_switch_task(&fixture, &task_id);
    let original = fixture
        .service
        .plan_store
        .inspect_task_for_test(&task_id)
        .unwrap();
    let strides = fixture
        .service
        .plan_store
        .get(&original.plan_id)
        .unwrap()
        .strides
        .len();
    let binding = fixture
        .service
        .mux
        .read()
        .get_tab(&fixture.tab)
        .unwrap()
        .task_binding
        .clone();
    let mut threads = Vec::new();
    let mut nonces = Vec::new();
    let assert_report_recipient = || {
        use crate::service::report_target::{
            resolve_report_target, select_report_delivery_target, ReportTarget,
        };
        let mux = fixture.service.mux.read();
        let worker = mux.get_tab(&fixture.tab).unwrap();
        assert_eq!(worker.parent_tab_id.as_deref(), Some(parent.as_str()));
        assert_eq!(
            worker.report_target_tab_id.as_deref(),
            Some(parent.as_str())
        );
        assert_eq!(
            worker.restorable_launch.explicit_report_target.as_deref(),
            Some(recipient.as_str())
        );
        let resolved = resolve_report_target(&mux, &fixture.tab).unwrap().1;
        let selected = select_report_delivery_target(
            &mux,
            &fixture.tab,
            Some(ReportTarget::Local(owner.clone())),
            resolved,
        );
        assert_eq!(selected, Some(ReportTarget::Local(recipient.clone())));
    };
    for provider in [PROVIDER, "next-runtime"] {
        clear_switch_cooldown(&fixture);
        let outcome = fixture
            .service
            .switch_provider_in_place(
                &fixture.tab,
                provider,
                Some("supplied-model".into()),
                None,
                None,
                true,
            )
            .unwrap();
        assert!(outcome.binding_restored && outcome.handoff_delivered);
        threads.push(outcome.session_id);
        let current = fixture
            .service
            .mux
            .read()
            .get_tab(&fixture.tab)
            .cloned()
            .unwrap();
        assert_eq!(current.agent_type.as_deref(), Some(provider));
        assert_report_recipient();
        assert_eq!(current.task_binding, binding);
        nonces.push(current.session_binding_nonce.clone().unwrap());
        assert_eq!(
            current.reported_session_binding_nonce,
            current.session_binding_nonce
        );
        assert!(agent_runtime::engine::has_live_bound_session(&current));
        assert_eq!(
            fixture
                .service
                .plan_store
                .inspect_task_for_test(&task_id)
                .unwrap()
                .task,
            original.task
        );
        assert!(!fixture
            .service
            .restart_carries_worker_interruption(&fixture.tab));
        assert_completed_session_has_no_task_authority(&fixture, &task_id);
        let requests = fixture.requests();
        let sends = requests
            .iter()
            .filter(|frame| frame["method"] == "submitTurn")
            .collect::<Vec<_>>();
        assert_eq!(sends.len(), threads.len());
        assert_eq!(
            sends.last().unwrap()["params"]["threadId"],
            *threads.last().unwrap()
        );
    }
    assert_ne!(threads[0], threads[1]);
    assert_ne!(nonces[0], nonces[1]);
    clear_switch_cooldown(&fixture);
    let resumed = fixture
        .service
        .agent_restart_observed(&fixture.tab, true, 0)
        .unwrap();
    assert!(resumed.agent_ready && resumed.binding_restored);
    let current = fixture
        .service
        .mux
        .read()
        .get_tab(&fixture.tab)
        .cloned()
        .unwrap();
    assert_eq!(current.agent_session_id.as_ref(), threads.last());
    assert_report_recipient();
    assert_ne!(current.session_binding_nonce.as_ref(), nonces.last());
    assert_eq!(
        current.reported_session_binding_nonce,
        current.session_binding_nonce
    );
    assert_eq!(current.task_binding, binding);
    assert!(agent_runtime::engine::has_live_bound_session(&current));
    assert!(current.boot_failure_reason.is_none());
    assert!(fixture
        .service
        .report_runtime_worker_session_finalization(
            &fixture.tab,
            current.agent_session_id.as_deref().unwrap(),
            current.session_binding_nonce.as_deref().unwrap(),
        )
        .is_none());
    assert_eq!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&fixture.tab)
            .unwrap()
            .task_binding,
        binding
    );
    assert_eq!(
        fixture
            .service
            .plan_store
            .get(&original.plan_id)
            .unwrap()
            .strides
            .len(),
        strides
    );
    assert_eq!(
        fixture
            .service
            .plan_store
            .inspect_task_for_test(&task_id)
            .unwrap()
            .task,
        original.task
    );
    assert!(!fixture
        .service
        .restart_carries_worker_interruption(&fixture.tab));
    assert_completed_session_has_no_task_authority(&fixture, &task_id);
    let requests = fixture.requests();
    assert_eq!(
        requests
            .iter()
            .filter(|frame| frame["method"] == "submitTurn")
            .count(),
        2
    );
    let resume = requests
        .iter()
        .rev()
        .find(|frame| frame["method"] == "resumeThread")
        .unwrap();
    assert_eq!(resume["params"]["threadId"], threads[1]);
}
