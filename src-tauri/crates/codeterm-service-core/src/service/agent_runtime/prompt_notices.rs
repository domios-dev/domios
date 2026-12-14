//! Who hears that an agent waits for an answer: the agent the tab reports to,
//! or the person. Both can answer the exact request from where they read it.

use super::question_answers::{self, Question};
use super::window_presence;
use crate::service::tab_conditions::{
    agent_away, condition_owner, nobody_to_ask, ConditionOwner, AGENT_ANSWER_LIMIT,
};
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
    /// A form or a sign-in page: only the tab itself can show it.
    pub form: bool,
    pub secret: bool,
}

/// How long a request waits in a run that has nobody to ask, whichever provider asks.
const NOBODY_LIMIT: std::time::Duration = std::time::Duration::from_secs(120);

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
            form: !is_questions && elicitation.is_some_and(Value::is_object),
            secret: question_answers::asks_for_secret(detail),
        })
    }

    fn permission(&self) -> bool {
        self.identity.kind != PromptKind::Structured || (self.questions.is_none() && !self.form)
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
        let asked = match &self.document {
            Some(document) => format!("{asked}\n\n{}", opening(document)),
            None => asked,
        };
        if answerable {
            asked
        } else if self.secret {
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

/// The start of a plan, cut at a line end; the whole text is in the tab.
fn opening(document: &str) -> String {
    const LIMIT: usize = 600;
    let document = document.trim();
    let Some((end, _)) = document.char_indices().nth(LIMIT) else {
        return document.to_owned();
    };
    let start = &document[..end];
    let start = start.rfind('\n').map_or(start, |line| &start[..line]);
    format!("{}\n… Open the tab to read all of it.", start.trim_end())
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

/// What decides who hears about one request.
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct Asked {
    pub permission: bool,
    pub nobody_to_ask: bool,
    /// A scheduled run: the agent that created it may have moved on long ago.
    pub scheduled: bool,
    /// The reporting agent is awake, can give this answer, and may give it.
    pub agent_can_answer: bool,
}

pub(super) fn audience(owner: Option<ConditionOwner>, asked: Asked) -> Audience {
    match owner {
        None => Audience::Nobody,
        Some(_) if asked.nobody_to_ask && !asked.permission => Audience::Nobody,
        Some(ConditionOwner::Reporter(Some(target)))
            if asked.agent_can_answer && !asked.scheduled =>
        {
            Audience::Agent(target)
        }
        Some(_) => Audience::Person,
    }
}

/// `automatic` requests are about to be answered by the tab's own setting.
pub(super) fn announce(svc: &ServiceContext, opened: Opened, automatic: bool) {
    let (owner, nobody, scheduled) = {
        let mux = svc.mux.read();
        (
            condition_owner(&mux, &opened.tab_id),
            nobody_to_ask(&mux, &opened.tab_id),
            mux.get_tab(&opened.tab_id).is_some_and(|tab| {
                tab.audience == crate::multiplexer::types::TabAudience::UserOwnedAutomation
            }),
        )
    };
    let reports_to_agent = matches!(&owner, Some(ConditionOwner::Reporter(Some(_))));
    let agent_can_answer = match &owner {
        // A secret or a form never passes through another agent: only the person can fill it in.
        Some(ConditionOwner::Reporter(Some(agent))) if !opened.secret && !opened.form => {
            let away = agent_away(&svc.mux.read(), agent);
            !away && (!opened.permission() || svc.effective_full_access(agent))
        }
        _ => false,
    };
    let asked = Asked {
        permission: opened.permission(),
        nobody_to_ask: nobody,
        scheduled,
        agent_can_answer,
    };
    let opened = Arc::new(opened);
    if nobody {
        limit_unattended(svc, opened.clone());
    }
    match audience(owner, asked) {
        Audience::Nobody => {}
        _ if automatic && reports_to_agent => {}
        Audience::Person => notify_person(svc, opened),
        Audience::Agent(target) => {
            super::prompt_answers::told(&opened, &target);
            limit_agent(svc, opened.clone());
            let svc = svc.clone();
            // The owner may be mid-turn; delivery must not hold the runtime's event path.
            std::thread::spawn(move || {
                if let Err(error) = svc.report_prompt(&opened.tab_id, &target, opened.report()) {
                    log::warn!(
                        "[runtime-prompt] tab={} report to {target} failed: {error}",
                        opened.tab_id
                    );
                    unanswered_by_agent(&svc, &opened);
                }
                let away = agent_away(&svc.mux.read(), &target);
                if away {
                    agent_left(&svc, &target);
                }
            });
        }
    }
}

/// The agent that was asked closed, stopped or fell asleep: what it left open goes to the person.
pub(crate) fn agent_left(svc: &ServiceContext, agent: &str) {
    // Quitting ends every agent, and the next start closes their questions.
    if crate::crash::shutdown::is_shutting_down() {
        return;
    }
    let mut waiting = super::prompt_answers::take_told(agent);
    // A Team closes as a whole: the asking tabs went with their Orchestrator.
    waiting.retain(|opened| svc.mux.read().get_tab(&opened.tab_id).is_some());
    if waiting.is_empty() && !svc.screen_prompt_waits_for(agent) {
        return;
    }
    let svc = svc.clone();
    let agent = agent.to_owned();
    // This runs where an agent's process ends, which must not wait for a channel.
    std::thread::spawn(move || {
        svc.screen_prompts_left_by(&agent);
        for opened in waiting {
            notify_person(&svc, opened);
        }
    });
}

fn limit_agent(svc: &ServiceContext, opened: Arc<Opened>) {
    let svc = svc.clone();
    crate::async_runtime::spawn(async move {
        tokio::time::sleep(AGENT_ANSWER_LIMIT).await;
        let _ =
            crate::async_runtime::spawn_blocking(move || unanswered_by_agent(&svc, &opened)).await;
    });
}

/// The agent keeps the question and may still answer; the person now hears it too, once.
pub(super) fn unanswered_by_agent(svc: &ServiceContext, opened: &Opened) {
    if let Some(waiting) = super::prompt_answers::take_told_request(&opened.tab_id, &opened.token) {
        notify_person(svc, waiting);
    }
}

fn limit_unattended(svc: &ServiceContext, opened: Arc<Opened>) {
    let svc = svc.clone();
    crate::async_runtime::spawn(async move {
        tokio::time::sleep(NOBODY_LIMIT).await;
        // Somebody may have adopted the run in the meantime; then it waits like any other.
        if nobody_to_ask(&svc.mux.read(), &opened.tab_id) {
            super::prompt_answers::decline_unanswered(&svc, &opened.tab_id, &opened.token).await;
        }
    });
}

fn notify_person(svc: &ServiceContext, opened: Arc<Opened>) {
    let tab = opened.tab_id.clone();
    let watched = window_presence::is_watched(&tab);
    notify(svc, opened, watched);
    // The person may have left while the quiet notice was being written.
    if watched {
        renotify_if_unwatched(svc, &tab);
    }
}

pub(super) fn renotify_if_unwatched(svc: &ServiceContext, tab: &str) {
    if !window_presence::is_watched(tab) {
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
    // A window's report arrives on a runtime thread, which must not wait for a channel.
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
