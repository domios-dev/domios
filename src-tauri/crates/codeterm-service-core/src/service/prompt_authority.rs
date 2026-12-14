//! Who may answer what an agent asks. The owner always may. An agent answers
//! only for tabs it leads, and approves only what it could do itself unasked.

use super::agent_runtime::prompt_answers;
use super::tab_conditions::{condition_owner, ConditionOwner};
use super::tab_credentials::TabCaller;
use super::tab_mutation_authority::{TabMutationCaller, TabMutationScope};
use super::ServiceContext;
use codeterm_types::pty::{PromptIdentity, PromptKind};

pub struct AnsweredRequest {
    pub identity: Option<PromptIdentity>,
    pub permission: bool,
    /// A permission is never given to whichever request happens to be next.
    pub refusal: Option<String>,
}

#[derive(Debug, Clone, Copy)]
pub enum PromptAnswerer<'a> {
    Owner,
    Tab(&'a TabCaller),
    Peer {
        full: bool,
    },
    /// An agent on a paired machine; its own permission mode is not known here.
    PeerAgent {
        peer: &'a str,
    },
}

#[derive(Debug, Clone, Copy)]
struct AgentFacts {
    current_launch: bool,
    own_tab: bool,
    leads: bool,
    asks_nobody: bool,
    permission: bool,
}

fn agent_may_answer(facts: AgentFacts) -> Result<(), &'static str> {
    if !facts.current_launch || facts.own_tab || !facts.leads {
        return Err("Only the person or the agent this tab reports to can answer here.");
    }
    if facts.permission && !facts.asks_nobody {
        return Err("You have to ask for permission yourself, so you cannot give it here. The person has to answer in that tab.");
    }
    Ok(())
}

impl ServiceContext {
    pub fn authorize_prompt_answer(
        &self,
        caller: PromptAnswerer<'_>,
        target: &str,
        permission: bool,
    ) -> Result<(), String> {
        let facts = match caller {
            PromptAnswerer::Owner => return Ok(()),
            PromptAnswerer::Peer { full } if full || !permission => return Ok(()),
            PromptAnswerer::Peer { .. } => {
                return Err("This machine has no right to approve permissions here.".into())
            }
            PromptAnswerer::PeerAgent { peer } => AgentFacts {
                current_launch: true,
                own_tab: false,
                leads: self.mux.read().get_tab(target).is_some_and(|tab| {
                    tab.report_target_mesh_peer.as_deref() == Some(peer)
                        || tab
                            .ownership
                            .as_ref()
                            .is_some_and(|owner| owner.peer_id == peer)
                }),
                asks_nobody: false,
                permission,
            },
            PromptAnswerer::Tab(caller) => {
                let (current_launch, parent) = {
                    let mux = self.mux.read();
                    let current = !caller.binding_nonce.is_empty()
                        && mux.get_tab(&caller.tab_id).is_some_and(|tab| {
                            tab.session_binding_nonce.as_deref()
                                == Some(caller.binding_nonce.as_str())
                        });
                    let parent = mux.get_tab(target).is_some_and(|tab| {
                        tab.parent_tab_id.as_deref() == Some(caller.tab_id.as_str())
                    }) || matches!(
                        condition_owner(&mux, target),
                        Some(ConditionOwner::Reporter(Some(owner))) if owner == caller.tab_id
                    );
                    (current, parent)
                };
                AgentFacts {
                    current_launch,
                    own_tab: caller.tab_id == target,
                    leads: parent
                        || self
                            .authorize_tab_mutation(
                                TabMutationCaller::Tab(caller),
                                target,
                                TabMutationScope::default(),
                            )
                            .is_ok(),
                    asks_nobody: self.effective_full_access(&caller.tab_id),
                    permission,
                }
            }
        };
        agent_may_answer(facts).map_err(Into::into)
    }

    /// Binds an answer to one request before anything is checked or sent.
    /// `None` means the named request is already closed.
    pub fn answered_request(
        &self,
        tab: &str,
        key: Option<&str>,
        identity: Option<PromptIdentity>,
    ) -> Option<AnsweredRequest> {
        let named = match key {
            Some(key) => Some(prompt_answers::identity_for_key(tab, key)?),
            None => identity,
        };
        let shown = match &named {
            Some(_) => None,
            None => prompt_answers::shown_identity(tab),
        };
        let unnamed = shown.is_some();
        let identity = named.or(shown);
        let permission = self.prompt_asks_permission(
            tab,
            identity
                .as_ref()
                .and_then(|identity| identity.request_id.as_deref()),
        );
        Some(AnsweredRequest {
            refusal: (unnamed && permission).then(|| prompt_answers::name_the_request(tab)),
            identity,
            permission,
        })
    }

    /// The tab a notification's button answers, and whether it gives a permission.
    pub fn notification_answer_target(&self, id: &str, label: &str) -> (Option<String>, bool) {
        let (prompt, asked_from) = {
            let store = self.notif.lock();
            let asked_from = store
                .answer_slot(id)
                .and_then(|slot| slot.asked_from_tab.clone());
            (store.prompt_option_answer(id, label), asked_from)
        };
        match prompt {
            Some(answer) => {
                let permission = self
                    .prompt_asks_permission(&answer.to_tab, answer.identity.request_id.as_deref());
                (Some(answer.to_tab), permission)
            }
            None => (asked_from, false),
        }
    }

    /// Whether the open request asks for a permission. Anything that is not
    /// provably a question counts as one.
    pub fn prompt_asks_permission(&self, tab: &str, request: Option<&str>) -> bool {
        if let Some(permission) = prompt_answers::asks_permission(tab, request) {
            return permission;
        }
        self.mux.read().get_tab(tab).is_some_and(|tab| {
            // A terminal hook's permission request is structured too; its values name it.
            let hook = tab.pending_prompt.as_ref().is_some_and(|prompt| {
                prompt
                    .options
                    .iter()
                    .any(|option| option.value.starts_with("permission:"))
            });
            hook || tab
                .pending_prompt_kind
                .is_some_and(|kind| kind != PromptKind::Structured)
        })
    }
}

#[cfg(test)]
mod tests;
