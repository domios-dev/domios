//! Who hears that an agent waits for an answer: the agent the tab reports to,
//! or the person. Both can answer the exact request from where they read it.

use super::question_answers::{self, Question};
use super::tab_watch;
use crate::service::tab_conditions::{condition_owner, nobody_to_ask, ConditionOwner};
use crate::service::ServiceContext;
use codeterm_notification_core::contract::{NotificationAction, NotifyLevel};
use codeterm_types::pty::{PendingPrompt, PromptIdentity, PromptKind};
use serde_json::Value;
use std::sync::Arc;

/// One newly opened request, with everything a notice may say about it.
pub(super) struct Opened {
    pub tab_id: String,
    pub tab_title: String,
    pub token: String,
    pub prompt: PendingPrompt,
    pub identity: PromptIdentity,
    pub questions: Option<Vec<Question>>,
    pub document: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Audience {
    Person,
    Agent(String),
    Nobody,
}

impl Opened {
    pub(super) fn new(
        tab_id: &str,
        tab_title: String,
        token: String,
        prompt: PendingPrompt,
        identity: PromptIdentity,
        detail: Option<&Value>,
    ) -> Option<Self> {
        let elicitation = detail.and_then(|detail| detail.get("elicitation"));
        let is_questions = elicitation
            .and_then(|elicitation| elicitation.get("mode"))
            .and_then(Value::as_str)
            == Some("questions");
        let questions = question_answers::asked(detail);
        if is_questions && questions.is_none() {
            return None;
        }
        let document = elicitation
            .and_then(|elicitation| elicitation.pointer("/document/markdown"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        Some(Self {
            tab_id: tab_id.to_owned(),
            tab_title,
            token,
            prompt,
            identity,
            questions,
            document,
        })
    }

    fn secret(&self) -> bool {
        self.questions
            .as_deref()
            .is_some_and(question_answers::asks_for_secret)
    }

    fn title(&self) -> String {
        let title = &self.tab_title;
        match (&self.questions, self.identity.kind) {
            (Some(_), _) => format!("{title} has a question"),
            (None, PromptKind::Permission) => format!("{title} needs permission"),
            (None, _) => format!("{title} needs your answer"),
        }
    }

    /// Buttons that answer at once, or one button that opens the tab.
    fn actions(&self) -> Vec<NotificationAction> {
        let choice = |label: &str, value: &str| NotificationAction::RespondPromptOption {
            label: label.to_owned(),
            value: value.to_owned(),
            identity: self.identity.clone(),
        };
        let choices: Vec<_> = match &self.questions {
            Some(questions) => question_answers::tap_answers(questions)
                .unwrap_or_default()
                .iter()
                .map(|tap| choice(&tap.label, &tap.reply))
                .collect(),
            None if self.prompt.multi_select == Some(true) => Vec::new(),
            None => self
                .prompt
                .options
                .iter()
                .map(|option| choice(&option.label, &option.value))
                .collect(),
        };
        if choices.is_empty() {
            vec![NotificationAction::Url {
                label: "Open tab".into(),
                value: format!("domios://tab/{}", self.tab_id),
            }]
        } else {
            choices
        }
    }

    fn body(&self, answerable: bool) -> String {
        let asked = match &self.questions {
            Some(questions) => question_answers::question_text(questions),
            None => self.prompt.question.clone(),
        };
        if answerable {
            asked
        } else if self.secret() {
            format!("{asked}\nOpen the tab to type the answer. It stays hidden.")
        } else {
            format!("{asked}\nOpen the tab to answer.")
        }
    }

    fn report(&self) -> String {
        let command = format!(
            "domios tab respond --tab {} --request {}",
            self.tab_id,
            request_key(&self.token)
        );
        let asked = match &self.questions {
            Some(questions) => question_answers::report_text(questions, &command),
            None => {
                let mut text = self.prompt.question.clone();
                for (index, option) in self.prompt.options.iter().enumerate() {
                    text.push_str(&format!("\n{}. {}", index + 1, option.label));
                }
                if self.prompt.options.is_empty() {
                    format!("{text}\nOpen tab {} to answer.", self.tab_id)
                } else {
                    format!("{text}\nAnswer with the number: {command} 1")
                }
            }
        };
        match &self.document {
            Some(document) => format!("{}\n{document}\n\n{asked}", self.title()),
            None => format!("{}: {asked}", self.title()),
        }
    }
}

/// A short name for one open request, so a late answer cannot reach the next one.
pub(super) fn request_key(token: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(token.as_bytes());
    digest[..6]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// A secret is never sent through another agent: only the person can type it.
pub(super) fn audience(
    owner: Option<ConditionOwner>,
    nobody_to_ask: bool,
    is_question: bool,
    secret: bool,
) -> Audience {
    match owner {
        None => Audience::Nobody,
        Some(_) if nobody_to_ask && is_question => Audience::Nobody,
        Some(ConditionOwner::Reporter(Some(target))) if !secret => Audience::Agent(target),
        Some(_) => Audience::Person,
    }
}

/// `automatic` requests are about to be answered by the tab's own setting.
pub(super) fn announce(svc: &ServiceContext, opened: Opened, automatic: bool) {
    let audience = {
        let mux = svc.mux.read();
        audience(
            condition_owner(&mux, &opened.tab_id),
            nobody_to_ask(&mux, &opened.tab_id),
            opened.questions.is_some(),
            opened.secret(),
        )
    };
    match audience {
        Audience::Nobody => {}
        Audience::Person => notify_person(svc, opened),
        Audience::Agent(_) if automatic => {}
        Audience::Agent(target) => {
            let svc = svc.clone();
            // The owner may be mid-turn; delivery must not hold the runtime's event path.
            std::thread::spawn(move || {
                if let Err(error) = svc.report_prompt(&opened.tab_id, &target, opened.report()) {
                    log::warn!(
                        "[runtime-prompt] tab={} report to {target} failed: {error}",
                        opened.tab_id
                    );
                    if super::prompt_answers::is_open(&opened.tab_id, &opened.token) {
                        notify_person(&svc, opened);
                    }
                }
            });
        }
    }
}

fn notify_person(svc: &ServiceContext, opened: Opened) {
    let tab = opened.tab_id.clone();
    let watched = tab_watch::is_watched(&tab);
    notify(svc, Arc::new(opened), watched);
    // The person may have left while the quiet notice was being written.
    if watched {
        renotify_if_unwatched(svc, &tab);
    }
}

pub(super) fn renotify_if_unwatched(svc: &ServiceContext, tab: &str) {
    if !tab_watch::is_watched(tab) {
        person_left(svc, tab);
    }
}

/// Every request shown quietly in this tab now interrupts, once.
pub(super) fn person_left(svc: &ServiceContext, tab: &str) -> Option<std::thread::JoinHandle<()>> {
    let unseen = super::prompt_answers::take_quiet(tab);
    if unseen.is_empty() {
        return None;
    }
    let svc = svc.clone();
    // The window's connection closes on a runtime thread, which must not wait for a channel.
    Some(std::thread::spawn(move || {
        for opened in unseen {
            notify(&svc, opened, false);
        }
    }))
}

fn notify(svc: &ServiceContext, opened: Arc<Opened>, watched: bool) {
    let actions = opened.actions();
    let answerable = actions
        .iter()
        .any(|action| matches!(action, NotificationAction::RespondPromptOption { .. }));
    let id = svc.notify_runtime_prompt(
        &opened.tab_id,
        opened.title(),
        opened.body(answerable),
        actions,
        // The bell keeps the question either way; only the interruption is dropped.
        (!watched).then_some(NotifyLevel::ActionNeeded),
        format!("runtime-prompt:{}", opened.token),
    );
    if let Some(stale) = super::prompt_answers::attach_notice(&opened, id, watched) {
        svc.close_runtime_prompt_notice(&stale);
    }
}

#[cfg(test)]
mod tests;
