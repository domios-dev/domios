//! Screen prompts an agent was asked to answer. One it does not answer in time,
//! or cannot answer any more, goes to the person once.

use super::{PendingPrompt, ServiceContext};
use codeterm_types::pty::PromptKind;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::LazyLock;

struct Asked {
    number: u64,
    agent: String,
    prompt: PendingPrompt,
    kind: PromptKind,
}

/// At most one per tab: a tab shows one screen prompt at a time.
static ASKED: LazyLock<Mutex<HashMap<String, Asked>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static NEXT: AtomicU64 = AtomicU64::new(1);

/// Returns the number that names this one asking.
pub(super) fn remember(tab: &str, agent: &str, prompt: &PendingPrompt, kind: PromptKind) -> u64 {
    let number = NEXT.fetch_add(1, Ordering::Relaxed);
    ASKED.lock().insert(
        tab.to_owned(),
        Asked {
            number,
            agent: agent.to_owned(),
            prompt: prompt.clone(),
            kind,
        },
    );
    number
}

impl ServiceContext {
    pub(super) fn screen_prompt_unanswered(&self, tab: &str, number: u64) {
        let asked = {
            let mut waiting = ASKED.lock();
            if waiting.get(tab).is_none_or(|asked| asked.number != number) {
                return;
            }
            waiting.remove(tab)
        };
        if let Some(asked) = asked {
            self.ask_person_if_open(tab, &asked);
        }
    }

    pub(crate) fn screen_prompt_waits_for(&self, agent: &str) -> bool {
        ASKED.lock().values().any(|asked| asked.agent == agent)
    }

    /// Every screen prompt this agent was asked to answer; call it off the output path.
    pub(crate) fn screen_prompts_left_by(&self, agent: &str) {
        let left: Vec<(String, Asked)> = {
            let mut waiting = ASKED.lock();
            let tabs: Vec<String> = waiting
                .iter()
                .filter(|(_, asked)| asked.agent == agent)
                .map(|(tab, _)| tab.clone())
                .collect();
            tabs.into_iter()
                .filter_map(|tab| waiting.remove_entry(&tab))
                .collect()
        };
        for (tab, asked) in left {
            self.ask_person_if_open(&tab, &asked);
        }
    }

    fn ask_person_if_open(&self, tab: &str, asked: &Asked) {
        if self.shows_prompt(tab, &asked.prompt, asked.kind) {
            self.offer_prompt_to_person(tab, &asked.prompt, asked.kind);
        }
    }
}
