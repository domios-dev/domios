use super::{apply_session_description, engine, publish_events};
use crate::multiplexer::state::MultiplexerState;
use crate::multiplexer::types::{AgentRole, TabDescriptionOrigin, TaskBinding, TitleLevel};
use crate::service::agent_runtime::engine::test_support::runtime_fixture_with;
use crate::service::tab::MAX_TAB_DESCRIPTION_CHARS;
use crate::service::test_fixture::ServiceFixture;
use codeterm_plugin::agent_runtime::AgentRuntimeEvent;

#[test]
fn session_title_event_updates_only_description_on_named_manager_and_plain_agent_tabs() {
    let (fixture, manager_tab, _peer, _cleanup) = runtime_fixture_with("module.exports = {};");
    {
        let mut mux = fixture.service.mux.write();
        mux.rename_tab(&manager_tab, "Ohm").unwrap();
        let tab = mux.get_tab_mut(&manager_tab).unwrap();
        tab.role = Some(AgentRole::Manager);
        tab.role_profile = Some("planner".into());
    }
    let session = engine::for_tab(&manager_tab).unwrap();
    let context = session.context.lock().clone();
    let thread = context.thread_id.clone().unwrap();

    crate::async_runtime::block_on(publish_events(
        &fixture.service,
        &session,
        context.epoch,
        vec![AgentRuntimeEvent::SessionTitle {
            thread_id: thread.clone(),
            title: "Drafting Canvas App Plan Tasks".into(),
        }],
        1_789_000_000_000,
    ))
    .unwrap();
    {
        let mux = fixture.service.mux.read();
        let tab = mux.get_tab(&manager_tab).unwrap();
        assert_eq!(tab.title, "Ohm");
        assert_eq!(tab.title_level, TitleLevel::User);
        assert_eq!(
            tab.description.as_deref(),
            Some("Drafting Canvas App Plan Tasks")
        );
        assert_eq!(tab.description_origin, TabDescriptionOrigin::Session);
    }

    // Subsequent provider session titles refresh an auto-set description without touching title.
    crate::async_runtime::block_on(publish_events(
        &fixture.service,
        &session,
        context.epoch,
        vec![AgentRuntimeEvent::SessionTitle {
            thread_id: thread.clone(),
            title: "Reviewing Canvas App Plan Tasks".into(),
        }],
        1_789_000_001_000,
    ))
    .unwrap();
    {
        let mux = fixture.service.mux.read();
        let tab = mux.get_tab(&manager_tab).unwrap();
        assert_eq!(tab.title, "Ohm");
        assert_eq!(
            tab.description.as_deref(),
            Some("Reviewing Canvas App Plan Tasks")
        );
    }

    // Explicit `tab describe` takes precedence over later provider SessionTitle events.
    fixture
        .service
        .set_tab_description(&manager_tab, "Planning Canvas App v2")
        .unwrap();
    crate::async_runtime::block_on(publish_events(
        &fixture.service,
        &session,
        context.epoch,
        vec![AgentRuntimeEvent::SessionTitle {
            thread_id: thread,
            title: "Later provider summary".into(),
        }],
        1_789_000_002_000,
    ))
    .unwrap();
    {
        let mux = fixture.service.mux.read();
        let tab = mux.get_tab(&manager_tab).unwrap();
        assert_eq!(tab.title, "Ohm");
        assert_eq!(tab.description.as_deref(), Some("Planning Canvas App v2"));
        assert_eq!(tab.description_origin, TabDescriptionOrigin::User);
    }
}

#[test]
fn session_description_preserves_titles_explicit_descriptions_and_task_descriptions() {
    let (mut mux, _initial_tab) = MultiplexerState::new();
    let workspace_id = mux.list_workspaces()[0].id.clone();

    // Plain agent tab with default generated name (TitleLevel::Default).
    let plain_tab = mux.create_tab(&workspace_id).unwrap();
    let plain_initial_title = mux.get_tab(&plain_tab).unwrap().title.clone();

    // Orchestrator tab with default generated name (TitleLevel::Default).
    let orchestrator_tab = mux.create_tab(&workspace_id).unwrap();
    let orchestrator_title = mux.get_tab(&orchestrator_tab).unwrap().title.clone();
    mux.set_orchestrator_role(&orchestrator_tab).unwrap();

    // Tab spawned with an explicit `--description`.
    let explicit_tab = mux.create_tab(&workspace_id).unwrap();
    mux.rename_tab(&explicit_tab, "Scout").unwrap();
    mux.set_tab_description(&explicit_tab, Some("Monitoring warehouse stock".into()))
        .unwrap();

    // Task-bound worker tab with task-derived description.
    let task_tab = mux.create_tab(&workspace_id).unwrap();
    mux.rename_tab_at_level(&task_tab, "Beacon", TitleLevel::Agent)
        .unwrap();
    mux.set_task_tab_description(&task_tab, Some("Fix login redirect".into()))
        .unwrap();
    mux.set_task_binding_once(
        &task_tab,
        TaskBinding {
            plan_id: Some("pl_test".into()),
            task_id: Some("task_test".into()),
            ..Default::default()
        },
    )
    .unwrap();

    let fixture = ServiceFixture::new(mux);

    // Plain agent tab: cleaned and bounded into description; title never changes.
    apply_session_description(&fixture.service, &plain_tab, "  Fix\tauth\u{0007} bug  ");
    {
        let mux = fixture.service.mux.read();
        let tab = mux.get_tab(&plain_tab).unwrap();
        assert_eq!(tab.title, plain_initial_title);
        assert_eq!(tab.title_level, TitleLevel::Default);
        assert_eq!(tab.description.as_deref(), Some("Fix auth bug"));
        assert_eq!(tab.description_origin, TabDescriptionOrigin::Session);
    }

    // Control-only input is ignored; overlong input is bounded to MAX_TAB_DESCRIPTION_CHARS.
    apply_session_description(&fixture.service, &plain_tab, " \t\u{0007}\u{2028} ");
    assert_eq!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&plain_tab)
            .unwrap()
            .description
            .as_deref(),
        Some("Fix auth bug")
    );
    let overlong = "a".repeat(MAX_TAB_DESCRIPTION_CHARS + 40);
    apply_session_description(&fixture.service, &plain_tab, &overlong);
    assert_eq!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&plain_tab)
            .unwrap()
            .description
            .as_deref()
            .map(|text| text.chars().count()),
        Some(MAX_TAB_DESCRIPTION_CHARS)
    );

    // Orchestrator tab keeps its generated one-word name even at TitleLevel::Default.
    apply_session_description(
        &fixture.service,
        &orchestrator_tab,
        "Build Video Editing Studio Workspace App",
    );
    {
        let mux = fixture.service.mux.read();
        let tab = mux.get_tab(&orchestrator_tab).unwrap();
        assert_eq!(tab.title, orchestrator_title);
        assert_eq!(tab.title_level, TitleLevel::Default);
        assert_eq!(
            tab.description.as_deref(),
            Some("Build Video Editing Studio Workspace App")
        );
    }

    // Explicit `--description` is never overwritten by provider session titles.
    apply_session_description(&fixture.service, &explicit_tab, "Checking API logs");
    {
        let mux = fixture.service.mux.read();
        let tab = mux.get_tab(&explicit_tab).unwrap();
        assert_eq!(tab.title, "Scout");
        assert_eq!(
            tab.description.as_deref(),
            Some("Monitoring warehouse stock")
        );
        assert_eq!(tab.description_origin, TabDescriptionOrigin::User);
    }

    // Task-bound worker tab keeps both its executor name and its task-derived description.
    apply_session_description(&fixture.service, &task_tab, "Reading auth module");
    {
        let mux = fixture.service.mux.read();
        let tab = mux.get_tab(&task_tab).unwrap();
        assert_eq!(tab.title, "Beacon");
        assert_eq!(tab.description.as_deref(), Some("Fix login redirect"));
        assert_eq!(tab.description_origin, TabDescriptionOrigin::Task);
    }
}
