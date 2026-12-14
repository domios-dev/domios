use super::*;
use crate::multiplexer::{state::MultiplexerState, types::AgentRole};
use crate::service::test_fixture::ServiceFixture;

#[test]
fn an_agent_answers_only_for_tabs_it_leads_and_approves_only_what_it_may_do_itself() {
    for current_launch in [false, true] {
        for own_tab in [false, true] {
            for leads in [false, true] {
                for asks_nobody in [false, true] {
                    for permission in [false, true] {
                        let allowed = agent_may_answer(AgentFacts {
                            current_launch,
                            own_tab,
                            leads,
                            asks_nobody,
                            permission,
                        })
                        .is_ok();
                        assert_eq!(
                            allowed,
                            current_launch && !own_tab && leads && (asks_nobody || !permission)
                        );
                    }
                }
            }
        }
    }
}

struct Team {
    fixture: ServiceFixture,
    person: String,
    lead: String,
    worker: String,
    sibling: String,
}

fn team(lead_has_full_access: bool) -> Team {
    let (mut mux, person) = MultiplexerState::new();
    let workspace = mux.find_workspace_for_tab(&person).unwrap();
    let lead = mux.create_tab(&workspace).unwrap();
    let worker = mux.create_tab(&workspace).unwrap();
    let sibling = mux.create_tab(&workspace).unwrap();
    mux.set_orchestrator_role(&lead).unwrap();
    mux.resolve_or_mint_team_for_parent(&lead).unwrap();
    for id in [&worker, &sibling] {
        mux.set_tab_role(id, AgentRole::Worker, Some(&lead))
            .unwrap();
    }
    for id in [&lead, &worker, &sibling] {
        let tab = mux.get_tab_mut(id).unwrap();
        tab.agent_type = Some("fixture-provider".into());
        tab.session_binding_nonce = Some("current".into());
        tab.restorable_launch.permission_bypass_requested = lead_has_full_access || id != &lead;
    }
    Team {
        fixture: ServiceFixture::new(mux),
        person,
        lead,
        worker,
        sibling,
    }
}

#[test]
fn only_the_orchestrator_answers_its_worker_and_its_own_mode_bounds_approvals() {
    for full in [false, true] {
        let team = team(full);
        let svc = &team.fixture.service;
        let may = |tab: &str, target: &str, permission: bool| {
            let caller = TabCaller {
                tab_id: tab.into(),
                binding_nonce: "current".into(),
            };
            svc.authorize_prompt_answer(PromptAnswerer::Tab(&caller), target, permission)
                .is_ok()
        };
        assert!(may(&team.lead, &team.worker, false));
        assert_eq!(may(&team.lead, &team.worker, true), full);
        for permission in [false, true] {
            assert!(!may(&team.worker, &team.worker, permission), "itself");
            assert!(!may(&team.sibling, &team.worker, permission), "a sibling");
            assert!(!may(&team.worker, &team.lead, permission), "its leader");
            assert!(
                !may(&team.lead, &team.person, permission),
                "the owner's tab"
            );
        }
        let stale = TabCaller {
            tab_id: team.lead.clone(),
            binding_nonce: "earlier".into(),
        };
        assert!(svc
            .authorize_prompt_answer(PromptAnswerer::Tab(&stale), &team.worker, false)
            .is_err());
    }
}

#[test]
fn the_owner_always_answers_and_a_limited_peer_never_approves() {
    let team = team(true);
    let svc = &team.fixture.service;
    for target in [&team.person, &team.worker] {
        for permission in [false, true] {
            let allowed = |caller| {
                svc.authorize_prompt_answer(caller, target, permission)
                    .is_ok()
            };
            assert!(allowed(PromptAnswerer::Owner));
            assert!(allowed(PromptAnswerer::Peer { full: true }));
            assert_eq!(allowed(PromptAnswerer::Peer { full: false }), !permission);
            assert!(!allowed(PromptAnswerer::PeerAgent { peer: "stranger" }));
        }
    }
}
