use super::*;
use crate::multiplexer::{state::MultiplexerState, types::AgentRole};
use crate::service::test_fixture::ServiceFixture;

const EVERYTHING: [AskedFor; 3] = [AskedFor::Answer, AskedFor::Permission, AskedFor::Secret];

#[test]
fn an_agent_answers_only_for_tabs_it_leads_and_approves_only_what_it_may_do_itself() {
    for current_launch in [false, true] {
        for own_tab in [false, true] {
            for leads in [false, true] {
                for asks_nobody in [false, true] {
                    for asked in EVERYTHING {
                        let allowed = agent_may_answer(AgentFacts {
                            current_launch,
                            own_tab,
                            leads,
                            asks_nobody,
                            asked,
                        })
                        .is_ok();
                        let may_give = match asked {
                            AskedFor::Answer => true,
                            AskedFor::Permission => asks_nobody,
                            AskedFor::Secret => false,
                        };
                        assert_eq!(allowed, current_launch && !own_tab && leads && may_give);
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
        let may = |tab: &str, target: &str, asked: AskedFor| {
            let caller = TabCaller {
                tab_id: tab.into(),
                binding_nonce: "current".into(),
            };
            svc.authorize_prompt_answer(PromptAnswerer::Tab(&caller), target, asked)
                .is_ok()
        };
        assert!(may(&team.lead, &team.worker, AskedFor::Answer));
        assert_eq!(may(&team.lead, &team.worker, AskedFor::Permission), full);
        assert!(!may(&team.lead, &team.worker, AskedFor::Secret));
        for asked in EVERYTHING {
            assert!(!may(&team.worker, &team.worker, asked), "itself");
            assert!(!may(&team.sibling, &team.worker, asked), "a sibling");
            assert!(!may(&team.worker, &team.lead, asked), "its leader");
            assert!(!may(&team.lead, &team.person, asked), "the owner's tab");
        }
        let stale = TabCaller {
            tab_id: team.lead.clone(),
            binding_nonce: "earlier".into(),
        };
        assert!(svc
            .authorize_prompt_answer(PromptAnswerer::Tab(&stale), &team.worker, AskedFor::Answer)
            .is_err());
    }
}

#[test]
fn the_owner_always_answers_and_a_limited_peer_only_questions_of_its_own_tabs() {
    let team = team(true);
    let svc = &team.fixture.service;
    svc.mux.write().get_tab_mut(&team.worker).unwrap().ownership =
        Some(codeterm_types::pty::RemoteOwnership {
            controller_title: "Lead".into(),
            controller_tab_id: None,
            peer_id: "started-it".into(),
            peer_name: "Laptop".into(),
            team: None,
        });
    for target in [&team.person, &team.worker] {
        for asked in EVERYTHING {
            let allowed = |caller| svc.authorize_prompt_answer(caller, target, asked).is_ok();
            let plain_in_its_tab = target == &team.worker && asked == AskedFor::Answer;
            assert!(allowed(PromptAnswerer::Owner));
            for peer in ["started-it", "stranger", ""] {
                let expected = plain_in_its_tab && peer == "started-it";
                assert_eq!(allowed(PromptAnswerer::LimitedPeer { peer }), expected);
                assert_eq!(allowed(PromptAnswerer::PeerAgent { peer }), expected);
            }
        }
    }
}
