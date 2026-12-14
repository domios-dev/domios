//! Who may answer what an agent asks. The owner always may. An agent answers
//! only for tabs it leads, and approves only what it could do itself unasked.

use super::agent_runtime::prompt_answers;
use super::tab_conditions::{condition_owner, ConditionOwner};
use super::tab_credentials::TabCaller;
use super::tab_mutation_authority::{TabMutationCaller, TabMutationScope};
use super::ServiceContext;
use codeterm_types::pty::{PromptIdentity, PromptKind};

/// What one open request asks for, which decides who may give it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AskedFor {
    Answer,
    Permission,
    /// A password or another secret: only the person knows it.
    Secret,
}

pub struct AnsweredRequest {
    pub identity: Option<PromptIdentity>,
    pub asked: AskedFor,
    /// A permission is never given to whichever request happens to be next.
    pub refusal: Option<String>,
}

#[derive(Debug, Clone, Copy)]
pub enum PromptAnswerer<'a> {
    /// The person: a window on this machine or on a paired one with full access.
    Owner,
    Tab(&'a TabCaller),
    LimitedPeer {
        peer: &'a str,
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
    asked: AskedFor,
}

const PERSON_ONLY: &str =
    "This asks for a password or another secret. Only the person can enter it, in that tab.";

fn agent_may_answer(facts: AgentFacts) -> Result<(), &'static str> {
    if !facts.current_launch || facts.own_tab || !facts.leads {
        return Err("Only the person or the agent this tab reports to can answer here.");
    }
    match facts.asked {
        AskedFor::Secret => Err(PERSON_ONLY),
        AskedFor::Permission if !facts.asks_nobody => Err("You have to ask for permission yourself, so you cannot give it here. The person has to answer in that tab."),
        AskedFor::Permission | AskedFor::Answer => Ok(()),
    }
}

fn limited_peer_may_answer(owns_tab: bool, asked: AskedFor) -> Result<(), &'static str> {
    if !owns_tab {
        return Err("This machine can answer only in tabs it started here.");
    }
    match asked {
        AskedFor::Secret => Err(PERSON_ONLY),
        AskedFor::Permission => Err("This machine has no right to approve permissions here."),
        AskedFor::Answer => Ok(()),
    }
}

impl ServiceContext {
    pub fn authorize_prompt_answer(
        &self,
        caller: PromptAnswerer<'_>,
        target: &str,
        asked: AskedFor,
    ) -> Result<(), String> {
        let facts = match caller {
            PromptAnswerer::Owner => return Ok(()),
            PromptAnswerer::LimitedPeer { peer } => {
                return limited_peer_may_answer(self.tab_is_owned_by_peer(target, peer), asked)
                    .map_err(Into::into)
            }
            PromptAnswerer::PeerAgent { peer } => AgentFacts {
                current_launch: true,
                own_tab: false,
                leads: self.tab_is_owned_by_peer(target, peer)
                    || self.tab_reports_to_peer(target, peer),
                asks_nobody: false,
                asked,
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
                    asked,
                }
            }
        };
        agent_may_answer(facts).map_err(Into::into)
    }

    fn tab_reports_to_peer(&self, tab: &str, peer: &str) -> bool {
        self.mux
            .read()
            .get_tab(tab)
            .is_some_and(|tab| tab.report_target_mesh_peer.as_deref() == Some(peer))
    }

    fn tab_is_owned_by_peer(&self, tab: &str, peer: &str) -> bool {
        !peer.is_empty()
            && self
                .mux
                .read()
                .get_tab(tab)
                .and_then(|tab| tab.ownership.as_ref())
                .is_some_and(|owner| owner.peer_id == peer)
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
        let asked = self.prompt_asks_for(
            tab,
            identity
                .as_ref()
                .and_then(|identity| identity.request_id.as_deref()),
        );
        Some(AnsweredRequest {
            refusal: (unnamed && asked == AskedFor::Permission)
                .then(|| prompt_answers::name_the_request(tab)),
            identity,
            asked,
        })
    }

    /// The tab a notification's button answers, and what that answer gives.
    pub fn notification_answer_target(&self, id: &str, label: &str) -> (Option<String>, AskedFor) {
        let (prompt, asked_from) = {
            let store = self.notif.lock();
            let asked_from = store
                .answer_slot(id)
                .and_then(|slot| slot.asked_from_tab.clone());
            (store.prompt_option_answer(id, label), asked_from)
        };
        match prompt {
            Some(answer) => {
                let asked =
                    self.prompt_asks_for(&answer.to_tab, answer.identity.request_id.as_deref());
                (Some(answer.to_tab), asked)
            }
            None => (asked_from, AskedFor::Answer),
        }
    }

    pub fn prompt_asks_for(&self, tab: &str, request: Option<&str>) -> AskedFor {
        if prompt_answers::asks_for_secret(tab, request) {
            AskedFor::Secret
        } else if self.prompt_asks_permission(tab, request) {
            AskedFor::Permission
        } else {
            AskedFor::Answer
        }
    }

    /// Whether the open request asks for a permission. Anything that is not
    /// provably a question counts as one.
    pub(crate) fn prompt_asks_permission(&self, tab: &str, request: Option<&str>) -> bool {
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
