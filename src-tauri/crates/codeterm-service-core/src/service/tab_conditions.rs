use super::message_gateway::{DeliveryClass, MessageBody, MessageOrigin, OutboundMessage};
use super::messenger::MessageEnvelope;
use super::report_target::{resolve_report_target, ReportTarget};
use super::ServiceContext;
use crate::multiplexer::state::MultiplexerState;
use crate::multiplexer::types::{PendingPrompt, Tab, TabAudience};
use crate::notification::dedupe::{ConditionTransition, TabCondition};

mod screen_prompts;

/// How long an agent has to answer for its Worker before the person is told too.
pub(crate) const AGENT_ANSWER_LIMIT: std::time::Duration = std::time::Duration::from_secs(600);

pub(crate) fn is_user_facing(tab: &Tab) -> bool {
    !tab.hidden && tab.audience == TabAudience::User
}

/// A chat the owner talks to, not a Worker, schedule, helper or Neighbor doing work on their behalf.
pub fn is_owner_chat(tab: &Tab) -> bool {
    is_user_facing(tab)
        && tab.neighbor_authority.is_none()
        && tab.role != Some(codeterm_types::pty::AgentRole::Worker)
        && tab.task_binding.is_none()
        && tab.worker_id.is_none()
        && !tab.roleless_tracked
}

fn owner_prompt_notice_body(tab_id: &str, subject: &str, prompt: &PendingPrompt) -> String {
    let need = match ServiceContext::pending_prompt_blocker_kind(prompt) {
        "free_text" => "free-text input",
        "multi_select" => "a multi-select answer",
        "too_many_options" => "an owner choice from more than ten options",
        _ => "a response to the prompt",
    };
    format!(
        "{subject} needs {need}.\nTab: {tab_id}\nPrompt: {}",
        prompt.question
    )
}

fn parent_prompt_report_body(tab_id: &str, prompt: &PendingPrompt) -> String {
    let mut body = format!(
        "Agent needs your response: {}\nAnswer it with `domios tab respond <option> --tab {tab_id}`.",
        prompt.question
    );
    for (index, option) in prompt.options.iter().enumerate() {
        body.push_str(&format!(
            "\n{}. {} (value: {})",
            index + 1,
            option.label,
            option.value
        ));
    }
    body
}

fn local_parent_target(mux: &MultiplexerState, tab_id: &str) -> Option<String> {
    let parent = mux
        .get_tab(tab_id)
        .and_then(|tab| tab.parent_tab_id.as_deref())
        .filter(|parent| *parent != tab_id && mux.get_tab(parent).is_some())
        .map(str::to_string);
    if parent.is_some() {
        return parent;
    }
    let (_, target) = resolve_report_target(mux, tab_id).ok()?;
    match target {
        Some(ReportTarget::Local(target)) if mux.get_tab(&target).is_some() => Some(target),
        _ => None,
    }
}

/// Who a tab's standing conditions are owed to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ConditionOwner {
    User,
    /// Not user-facing: the live local tab its reports go to, if there is one.
    Reporter(Option<String>),
}

pub(crate) fn condition_owner(mux: &MultiplexerState, tab_id: &str) -> Option<ConditionOwner> {
    let tab = mux.get_tab(tab_id)?;
    if is_user_facing(tab) {
        return Some(ConditionOwner::User);
    }
    if tab.audience == TabAudience::UserOwnedAutomation {
        let creator = tab
            .spawned_by_tab_id
            .as_deref()
            .filter(|creator| *creator != tab_id && mux.get_tab(creator).is_some());
        return Some(match creator {
            Some(creator) => ConditionOwner::Reporter(Some(creator.to_string())),
            None => ConditionOwner::User,
        });
    }
    let target = match resolve_report_target(mux, tab_id) {
        Ok((_, Some(ReportTarget::Local(target)))) if mux.get_tab(&target).is_some() => {
            Some(target)
        }
        _ => None,
    };
    Some(ConditionOwner::Reporter(target))
}

/// Reports to an agent that is closed or on another machine, so the person has to be told.
fn reports_out_of_reach(mux: &MultiplexerState, tab_id: &str) -> bool {
    condition_owner(mux, tab_id) == Some(ConditionOwner::Reporter(None))
        && matches!(resolve_report_target(mux, tab_id), Ok((_, Some(_))))
}

/// A hidden automation run that never reported to anybody: no person and no agent expects it.
pub(crate) fn nobody_to_ask(mux: &MultiplexerState, tab_id: &str) -> bool {
    mux.get_tab(tab_id)
        .is_some_and(super::unattended_launch::runs_unattended)
        && condition_owner(mux, tab_id) == Some(ConditionOwner::Reporter(None))
        && !reports_out_of_reach(mux, tab_id)
}

/// An agent in this state hears nothing until somebody starts it again.
pub(crate) fn agent_away(mux: &MultiplexerState, tab_id: &str) -> bool {
    mux.get_tab(tab_id)
        .is_none_or(|tab| tab.frozen || tab.exit_suspected_at.is_some() || tab.agent_type.is_none())
}

/// What one condition says, to whichever owner it reaches. `hint` is the extra
/// line an agent owner needs to act on it without the user's controls.
pub(crate) struct ConditionNotice {
    pub title: String,
    pub body: String,
    pub hint: Option<String>,
    /// Automatic recovery stopped: a user owner gets one record, not a log line.
    pub recovery_stopped: bool,
}

/// Where one raised condition went.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ConditionRoute {
    Logged,
    /// One owner record that resolves with the condition.
    Notified {
        id: String,
    },
    /// Reported to the owning agent tab instead of the user.
    Reported {
        to: String,
    },
    /// Already reported and not yet resolved: the same news stays quiet.
    AlreadyReported,
    /// Not user-facing and no agent owns it: recorded in the log only.
    Unowned,
    TabGone,
}

impl ServiceContext {
    pub(crate) fn tab_is_user_facing(&self, tab_id: &str) -> bool {
        self.mux.read().get_tab(tab_id).is_some_and(is_user_facing)
    }

    pub(crate) fn raise_tab_condition(
        &self,
        tab_id: &str,
        condition: TabCondition,
        notice: ConditionNotice,
    ) -> ConditionRoute {
        let (owner, label) = {
            let mux = self.mux.read();
            (
                condition_owner(&mux, tab_id),
                mux.display_label_for_tab(tab_id),
            )
        };
        let target = match owner {
            None => return ConditionRoute::TabGone,
            Some(ConditionOwner::User) => {
                if self.notif.lock().observe_tab_condition(tab_id, condition)
                    == ConditionTransition::AlreadyAnnounced
                {
                    return ConditionRoute::AlreadyReported;
                }
                if notice.recovery_stopped {
                    let id = self.create_tab_condition_failure(
                        tab_id,
                        condition,
                        notice.title,
                        notice.body,
                    );
                    return ConditionRoute::Notified { id };
                }
                self.log_system_notice(notice.title, Some(notice.body), Some("warning"));
                return ConditionRoute::Logged;
            }
            Some(ConditionOwner::Reporter(target)) => target,
        };
        if self.notif.lock().observe_tab_condition(tab_id, condition)
            == ConditionTransition::AlreadyAnnounced
        {
            return ConditionRoute::AlreadyReported;
        }
        let Some(target) = target else {
            log::info!(
                "[tab-condition] tab={tab_id} condition={} is not user-facing and has no report target; kept off the user's surfaces",
                condition.as_str()
            );
            return ConditionRoute::Unowned;
        };
        let mut body = format!("{}: {}", notice.title, notice.body);
        if let Some(hint) = notice.hint {
            body.push('\n');
            body.push_str(&hint);
        }
        let message = OutboundMessage {
            target: target.clone(),
            body: MessageBody::Text { body },
            envelope: Some(MessageEnvelope::report(label, tab_id)),
            class: DeliveryClass::SystemNotice,
            origin: MessageOrigin::System,
            idempotency_key: None,
        };
        // The owner may be mid-turn; its delivery must not hold the output path that observed the condition.
        let svc = self.clone();
        let reporter = tab_id.to_string();
        let owner = target.clone();
        std::thread::spawn(move || match svc.gateway.submit(&svc, message) {
            Ok(_) => log::info!(
                "[tab-condition] tab={reporter} condition={} reported to {owner}",
                condition.as_str()
            ),
            Err(error) => log::warn!(
                "[tab-condition] tab={reporter} condition={} report failed: {error}",
                condition.as_str()
            ),
        });
        ConditionRoute::Reported { to: target }
    }

    pub(crate) fn notify_launch_provider_question(
        &self,
        tab_id: &str,
        prompt: &PendingPrompt,
        kind: codeterm_types::pty::PromptKind,
    ) -> bool {
        let launch_question = kind == codeterm_types::pty::PromptKind::Provider
            && prompt.multi_select != Some(true)
            && !prompt.options.is_empty()
            && self.mux.read().get_tab(tab_id).is_some_and(|tab| {
                (is_user_facing(tab)
                    || (!tab.hidden && tab.role == Some(codeterm_types::pty::AgentRole::Manager)))
                    && tab.pending_prompt.as_ref() == Some(prompt)
                    && tab.pending_prompt_kind == Some(kind)
                    // Launch clears agent_booting before the readiness observer publishes its stage.
                    && (super::unattended_launch::at_owned_launch_prompt(tab)
                        || tab.agent_booting
                        || (tab.boot_stage
                            == Some(codeterm_types::pty::BootStage::AwaitingOwnerPrompt)
                            && !self.boot_held_for_owner_prompt(tab_id)))
            });
        if launch_question {
            self.offer_prompt_to_person(tab_id, prompt, kind);
        }
        launch_question
    }

    /// One notification that answers this exact screen prompt, once per prompt.
    fn offer_prompt_to_person(
        &self,
        tab_id: &str,
        prompt: &PendingPrompt,
        kind: codeterm_types::pty::PromptKind,
    ) {
        use codeterm_notification_core::contract::NotificationAction;
        let Some(event_key) = self.claim_launch_provider_question_notice(tab_id, prompt) else {
            return;
        };
        let identity = codeterm_types::pty::PromptIdentity::new(kind, prompt);
        let mut actions: Vec<_> = prompt
            .options
            .iter()
            .filter(|_| prompt.multi_select != Some(true))
            .map(|option| NotificationAction::RespondPromptOption {
                label: option.label.clone(),
                value: option.value.clone(),
                identity: identity.clone(),
            })
            .collect();
        if actions.is_empty() {
            actions.push(NotificationAction::Url {
                label: "Open tab".into(),
                value: format!("domios://tab/{tab_id}"),
            });
        }
        let (notification_id, _) = self.create_notification_actions_reported(
            prompt.question.clone(),
            None,
            Some("warning"),
            crate::notification::store::Ask::about(TabCondition::PendingPrompt, Some(actions)),
            Some(true),
            super::notification::NotificationOrigin::local_tab(tab_id.into()),
            super::notification::PushIntent {
                level: Some(crate::notification::push::NotifyLevel::ActionNeeded),
                event_key: Some(event_key),
            },
            None,
        );
        log::debug!(
            "[launch-provider-question] tab={tab_id} notification={notification_id} route=owner choices={}",
            prompt.options.len()
        );
        let current = self
            .mux
            .read()
            .get_tab(tab_id)
            .is_some_and(|tab| tab.prompt_identity().as_ref() == Some(&identity));
        if !current {
            self.resolve_prompt_notifications(tab_id, &identity);
        }
    }

    fn shows_prompt(
        &self,
        tab_id: &str,
        prompt: &PendingPrompt,
        kind: codeterm_types::pty::PromptKind,
    ) -> bool {
        self.mux.read().get_tab(tab_id).is_some_and(|tab| {
            tab.pending_prompt.as_ref() == Some(prompt) && tab.pending_prompt_kind == Some(kind)
        })
    }

    pub(crate) fn route_pending_prompt(
        &self,
        tab_id: &str,
        prompt: &PendingPrompt,
        kind: codeterm_types::pty::PromptKind,
    ) -> Option<String> {
        let (target, asked, _report_thread) =
            self.route_pending_prompt_with(tab_id, prompt, kind, Self::report_prompt)?;
        let service = self.clone();
        let reporter = tab_id.to_string();
        crate::async_runtime::spawn(async move {
            tokio::time::sleep(AGENT_ANSWER_LIMIT).await;
            let _ = crate::async_runtime::spawn_blocking(move || {
                service.screen_prompt_unanswered(&reporter, asked);
            })
            .await;
        });
        Some(target)
    }

    fn route_pending_prompt_with(
        &self,
        tab_id: &str,
        prompt: &PendingPrompt,
        kind: codeterm_types::pty::PromptKind,
        deliver: impl FnOnce(&Self, &str, &str, String) -> Result<(), String> + Send + 'static,
    ) -> Option<(String, u64, std::thread::JoinHandle<()>)> {
        if !self.shows_prompt(tab_id, prompt, kind) {
            return None;
        }

        crate::service::launch_readiness::owner_prompt_pending(tab_id, &prompt.question);
        self.set_cron_owner_prompt_waiting(tab_id, true);
        self.handle_prompt_chain_blocker(tab_id, prompt);

        let launch_question = self.notify_launch_provider_question(tab_id, prompt, kind);

        let (owner, parent, out_of_reach) = {
            let mux = self.mux.read();
            (
                condition_owner(&mux, tab_id),
                local_parent_target(&mux, tab_id),
                reports_out_of_reach(&mux, tab_id),
            )
        };

        if !launch_question
            && owner == Some(ConditionOwner::User)
            && self
                .claim_pending_prompt_notice_event_key(tab_id, prompt)
                .is_some()
        {
            let subject = self.prompt_notice_subject(tab_id);
            self.log_system_notice(
                crate::service::prompt_chain::owner_prompt_notice_title(prompt).into(),
                Some(owner_prompt_notice_body(tab_id, &subject, prompt)),
                Some("warning"),
            );
        }

        let target = match owner {
            Some(ConditionOwner::Reporter(target)) => target,
            Some(ConditionOwner::User) => parent,
            None => None,
        };
        // A screen cannot prove that it is only a question, so it counts as a permission.
        let may_not_approve = target.as_deref().is_some_and(|agent| {
            !self.effective_full_access(agent) && self.prompt_asks_permission(tab_id, None)
        });
        let scheduled = self
            .mux
            .read()
            .get_tab(tab_id)
            .is_some_and(|tab| tab.audience == TabAudience::UserOwnedAutomation);
        let away = out_of_reach
            || target
                .as_deref()
                .is_some_and(|agent| agent_away(&self.mux.read(), agent));
        if may_not_approve || scheduled || away {
            self.offer_prompt_to_person(tab_id, prompt, kind);
            return None;
        }
        let Some(target) =
            target.filter(|_| self.claim_pending_prompt_parent_route(tab_id, prompt))
        else {
            return None;
        };

        let body = parent_prompt_report_body(tab_id, prompt);
        let asked = screen_prompts::remember(tab_id, &target, prompt, kind);
        let service = self.clone();
        let reporter = tab_id.to_string();
        let condition = TabCondition::PendingPrompt;
        let reported_to = target.clone();
        let report_thread = std::thread::spawn(move || {
            match deliver(&service, &reporter, &reported_to, body) {
                Ok(()) => log::info!(
                    "[tab-condition] tab={reporter} condition={} reported to {reported_to}",
                    condition.as_str()
                ),
                Err(error) => {
                    log::warn!(
                        "[tab-condition] tab={reporter} condition={} report failed: {error}",
                        condition.as_str()
                    );
                    service.screen_prompt_unanswered(&reporter, asked);
                }
            }
            // The agent may have gone while the report was on its way.
            let away = agent_away(&service.mux.read(), &reported_to);
            if away {
                service.screen_prompt_unanswered(&reporter, asked);
            }
        });
        Some((target, asked, report_thread))
    }

    /// Blocks until the owning agent's tab accepted the report; call it off the output path.
    pub(crate) fn report_prompt(
        &self,
        tab_id: &str,
        target: &str,
        body: String,
    ) -> Result<(), String> {
        let message = OutboundMessage {
            target: target.to_string(),
            body: MessageBody::Text { body },
            envelope: Some(MessageEnvelope::report(
                self.prompt_notice_subject(tab_id),
                tab_id,
            )),
            class: DeliveryClass::SystemNotice,
            origin: MessageOrigin::System,
            idempotency_key: None,
        };
        self.gateway
            .submit(self, message)
            .map(|_| ())
            .map_err(|error| error.to_string())
    }

    pub fn retire_closed_tab_notifications(&self, tab_id: &str) {
        let resolved = {
            let mut store = self.notif.lock();
            let resolved = store.resolve_tab_conditions(tab_id);
            store.close_push_scope(&crate::notification::push::tab_scope(tab_id));
            store.forget_answer_tab(tab_id);
            resolved
        };
        self.announce_resolved(&resolved);
        super::agent_runtime::agent_left(self, tab_id);
    }

    /// A fresh agent process reached readiness: the previous process's exit is
    /// over, and so is any prompt it was blocked on unless one is showing now.
    pub(crate) fn retire_superseded_process_conditions(&self, tab_id: &str) {
        let prompt_showing = self
            .mux
            .read()
            .get_tab(tab_id)
            .is_some_and(|tab| tab.pending_prompt.is_some());
        let resolved = {
            let mut store = self.notif.lock();
            let mut resolved = store.resolve_tab_condition(tab_id, TabCondition::AgentExited);
            if !prompt_showing {
                resolved.extend(store.resolve_tab_condition(tab_id, TabCondition::PendingPrompt));
            }
            resolved
        };
        self.announce_resolved(&resolved);
    }
}

#[cfg(test)]
mod tests;
