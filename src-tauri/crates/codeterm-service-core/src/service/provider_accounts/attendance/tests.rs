use super::*;

fn decided(params: SpawnAgentParams) -> WhenSignedOut {
    decide(&params, |id| match id {
        "agent" => Some(true),
        "shell" => Some(false),
        _ => None,
    })
}

#[test]
fn owner_opened_tabs_open_for_sign_in() {
    let owner = SpawnAgentParams::default();
    let from_shell = SpawnAgentParams {
        spawned_by_tab_id: Some("shell".into()),
        creator_tab_id: Some("shell".into()),
        ..Default::default()
    };
    let owner_pair = SpawnAgentParams {
        user_created: true,
        spawned_by_tab_id: Some("agent".into()),
        ..Default::default()
    };
    for params in [owner, from_shell, owner_pair] {
        assert_eq!(decided(params), WhenSignedOut::OpenTab);
    }
}

#[test]
fn only_a_chat_a_person_opens_is_personal() {
    use crate::service::spawn::AgentSpawnSpec;
    let (mut mux, shell) = crate::multiplexer::state::MultiplexerState::new();
    let workspace = mux.find_workspace_for_tab(&shell).unwrap();
    let agent = mux.create_tab(&workspace).unwrap();
    mux.get_tab_mut(&agent).unwrap().agent_type = Some("fixture".into());
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    for (role, launcher, purpose, personal) in [
        (None, None, LaunchPurpose::Agent, true),
        (Some("Manager"), Some(&shell), LaunchPurpose::Agent, true),
        (Some("Worker"), None, LaunchPurpose::Agent, false),
        (Some("Manager"), Some(&agent), LaunchPurpose::Agent, false),
        (None, None, LaunchPurpose::AiHelper, false),
        (None, None, LaunchPurpose::CronRun, false),
    ] {
        let spec = SpawnTabSpec {
            command: TabCommand::Agent(AgentSpawnSpec {
                role: role.map(str::to_owned),
                spawned_by_tab_id: launcher.cloned(),
                launch_purpose: purpose,
                ..Default::default()
            }),
            ..Default::default()
        };
        assert_eq!(
            spec_opens_personal_chat(&fixture.service, &spec),
            personal,
            "{role:?} {purpose:?}"
        );
        let hidden = SpawnTabSpec {
            visibility: TabVisibility::Hidden,
            ..spec
        };
        assert!(!spec_opens_personal_chat(&fixture.service, &hidden));
    }
}

#[test]
fn launches_nobody_watches_are_refused() {
    let cases = [
        SpawnAgentParams {
            audience: TabAudience::Automation,
            ..Default::default()
        },
        SpawnAgentParams {
            audience: TabAudience::UserOwnedAutomation,
            ..Default::default()
        },
        SpawnAgentParams {
            plan_task: Some("task".into()),
            ..Default::default()
        },
        SpawnAgentParams {
            task_id: Some("task".into()),
            user_created: true,
            ..Default::default()
        },
        SpawnAgentParams {
            spawned_by_tab_id: Some("agent".into()),
            ..Default::default()
        },
        SpawnAgentParams {
            spawned_by_tab_id: Some("on-another-machine".into()),
            ..Default::default()
        },
    ];
    for params in cases {
        assert_eq!(decided(params), WhenSignedOut::Refuse);
    }
}
