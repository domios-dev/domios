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
