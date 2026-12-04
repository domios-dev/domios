//! At most one PTY-written answer per prompt occurrence. A choice's keys and a
//! typed sign-in code both take one atomic claim keyed by the tab's launch and
//! the detector's occurrence before any byte is written. The claim is never
//! released by transport outcome: a concurrent, re-mounted or retried answer
//! is refused until the live screen has been seen without that prompt.

use super::ServiceContext;
use crate::multiplexer::types::Tab;
use codeterm_types::pty::PromptIdentity;
use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::Instant;

/// The launch and prompt occurrence one answer is written for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct AnswerFence {
    pub pty_id: String,
    pub binding_nonce: Option<String>,
    pub occurrence: Option<Instant>,
    pub identity: Option<PromptIdentity>,
}

#[derive(Clone, Debug)]
pub(crate) struct AnswerClaim {
    fence: AnswerFence,
    absence_epoch: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ClaimVerdict {
    Granted,
    /// This exact occurrence already has its one answer.
    AlreadyAnswered,
    /// An earlier answer to the same prompt may still be landing: the screen
    /// has not been seen without it since that write.
    AnswerInFlight,
}

/// `absence_epoch` is the detector's count of live evaluations that found no
/// prompt; it advancing past the claim proves the earlier answer took effect.
pub(crate) fn decide(
    existing: Option<&AnswerClaim>,
    fence: &AnswerFence,
    absence_epoch: u64,
) -> ClaimVerdict {
    let Some(existing) = existing else {
        return ClaimVerdict::Granted;
    };
    if existing.fence.pty_id != fence.pty_id || existing.fence.binding_nonce != fence.binding_nonce
    {
        return ClaimVerdict::Granted;
    }
    if existing.fence.occurrence.is_some() && existing.fence.occurrence == fence.occurrence {
        return ClaimVerdict::AlreadyAnswered;
    }
    let unknown_occurrence = existing.fence.occurrence.is_none() || fence.occurrence.is_none();
    if absence_epoch <= existing.absence_epoch
        && (unknown_occurrence || existing.fence.identity == fence.identity)
    {
        return ClaimVerdict::AnswerInFlight;
    }
    ClaimVerdict::Granted
}

static CLAIMS: LazyLock<parking_lot::Mutex<HashMap<String, AnswerClaim>>> =
    LazyLock::new(Default::default);

/// One lock decides and records, so two racing answers cannot both be granted.
pub(crate) fn claim(tab_id: &str, fence: AnswerFence, absence_epoch: u64) -> ClaimVerdict {
    let mut claims = CLAIMS.lock();
    let verdict = decide(claims.get(tab_id), &fence, absence_epoch);
    if verdict == ClaimVerdict::Granted {
        claims.insert(
            tab_id.to_string(),
            AnswerClaim {
                fence,
                absence_epoch,
            },
        );
    }
    verdict
}

pub(crate) fn forget_tab(tab_id: &str) {
    CLAIMS.lock().remove(tab_id);
}

impl ServiceContext {
    pub(crate) fn prompt_answer_fence(&self, tab_id: &str, tab: &Tab, pty_id: &str) -> AnswerFence {
        AnswerFence {
            pty_id: pty_id.to_string(),
            binding_nonce: tab.session_binding_nonce.clone(),
            occurrence: self.prompt_detector.lock().active_prompt_occurrence(tab_id),
            identity: tab.prompt_identity(),
        }
    }

    /// Claim the answer, then hand its steps to the PTY writer once. Refusal
    /// writes nothing.
    pub(crate) fn write_claimed_prompt_answer(
        &self,
        tab_id: &str,
        fence: AnswerFence,
        steps: Vec<Vec<u8>>,
    ) -> ClaimVerdict {
        let absence_epoch = self.prompt_detector.lock().prompt_absence_epoch(tab_id);
        let pty_id = fence.pty_id.clone();
        let verdict = claim(tab_id, fence, absence_epoch);
        if verdict == ClaimVerdict::Granted {
            super::output::write_bound_prompt_steps(self.pty.clone(), pty_id, steps, || true);
        } else {
            log::info!("[prompt-answer] tab={tab_id} refused second answer: {verdict:?}");
        }
        verdict
    }

    /// Chat shows a link and a text field only for a provider-declared text entry.
    pub(crate) fn live_prompt_text_entry(
        &self,
        agent_type: Option<&str>,
        screen: Option<&str>,
    ) -> Option<crate::agent::provider::PromptTextEntry> {
        self.agent_registry.prompt_text_entry(agent_type?, screen?)
    }
}

pub(crate) fn set_text_entry(
    tab: &mut Tab,
    entry: Option<crate::agent::provider::PromptTextEntry>,
) {
    tab.pending_prompt_text_entry = entry.is_some();
    tab.pending_prompt_link = entry.and_then(|entry| entry.link);
}

#[cfg(test)]
#[path = "prompt_answer/tests.rs"]
mod tests;
