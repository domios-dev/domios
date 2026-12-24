//! Notification creation with OS toast support.
mod answer_receipt;
mod daemon;
mod resolution;

mod in_app;
pub use in_app::InAppNotice;

#[cfg(test)]
use codeterm_notification_core::contract::NotificationAction;
use codeterm_notification_core::contract::{adopt_caller_actions, CallerAction};

use super::ServiceContext;
use crate::notification::{
    answer::AnswerAdmission,
    answer_delivery::{self, AnswerDeliveryOutcome},
    authority::{self, SurfaceOffer},
    channel_ask,
    channel_placement::SpentQuestion,
    channels,
    dedupe::TabCondition,
    reach::{self, Unseen},
    store::{Ask, NotificationProvenance},
    NotifState,
};

use codeterm_notifications::notification_create::admission::{
    destination, NoticeDestination, NoticeSource,
};
pub use codeterm_notifications::notification_create::{
    create_notification_with_delivery, NotificationAdmission, NotificationOrigin, PushDispatch,
    PushEnvelope, PushIntent, SurfaceDispatch,
};
fn announce_notification_resolution(
    store: &NotifState,
    ids: &[String],
    mut spend: impl FnMut(&str, &SpentQuestion),
    mut emit: impl FnMut(&str, serde_json::Value),
) {
    for id in ids {
        let spent = { store.lock().spent_question(id) };
        if let Some(spent) = spent {
            spend(id, &spent);
        }
        emit("notification-resolved", serde_json::json!({ "id": id }));
    }
}

fn create_notification_announcing_resolution(
    store: &NotifState,
    create: impl FnOnce() -> String,
    announce: impl FnOnce(&[String]),
) -> String {
    let id = create();
    let superseded = { store.lock().take_superseded() };
    announce(&superseded);
    id
}

pub(crate) fn log_system_notice_in_store(
    notif: &NotifState,
    title: String,
    body: Option<String>,
    severity: Option<&str>,
) -> String {
    create_notification_with_delivery(
        NotificationAdmission::Diagnostic,
        notif,
        |_, _| {},
        title,
        body,
        severity,
        Ask::default(),
        None,
        NotificationOrigin::default(),
        |_| None,
        PushDispatch::inert(),
        SurfaceDispatch::silent(),
        |_| {},
    )
}

impl ServiceContext {
    pub fn create_in_app_notice(
        &self,
        title: String,
        actions: Vec<codeterm_notification_core::contract::NotificationAction>,
        origin: NotificationOrigin,
        intent: PushIntent,
        include_push: bool,
    ) -> String {
        self.create_in_app_notice_record(InAppNotice {
            title,
            actions,
            origin,
            intent,
            include_push,
        })
    }

    pub fn create_in_app_notice_record(&self, notice: InAppNotice) -> String {
        let plan = self.resolve_push_plan(if notice.include_push {
            notice.intent.clone()
        } else {
            PushIntent::default()
        });
        let push_ready = !plan.targets.is_empty() || !plan.refusals.is_empty();
        in_app::create(
            &self.notif,
            notice,
            push_ready,
            PushDispatch {
                intent: plan.intent,
                per_scope_limit: plan.per_scope_limit,
                deliver: move |envelope| {
                    super::notification_push::deliver_plan(
                        &plan.targets,
                        &plan.refusals,
                        self,
                        &envelope,
                    )
                },
            },
            |candidate| self.resolve_tab_provenance(candidate),
            |payload| self.ui.emit("notification-created", payload),
        )
    }

    fn notify_created(&self, payload: serde_json::Value) {
        self.notify_event("notification-created", payload);
    }

    /// Live-multiplexer lookup: a tab id only becomes provenance if the tab is
    /// still open, and its title and workspace come from the tab, not the caller.
    fn resolve_tab_provenance(&self, tab_id: &str) -> Option<NotificationProvenance> {
        let mux = self.mux.read();
        let tab_title = mux.get_tab(tab_id).map(|tab| tab.title.clone())?;
        Some(NotificationProvenance {
            tab_id: Some(tab_id.to_string()),
            tab_title: Some(tab_title),
            workspace_id: mux.find_workspace_for_tab(tab_id),
            peer_name: None,
        })
    }

    pub fn log_system_notice(
        &self,
        title: String,
        body: Option<String>,
        severity: Option<&str>,
    ) -> String {
        log_system_notice_in_store(&self.notif, title, body, severity)
    }

    pub fn create_local_warning_notice(&self, title: String, body: Option<String>) -> String {
        create_notification_with_delivery(
            NotificationAdmission::LocalEvent,
            &self.notif,
            |_, _| {},
            title,
            body,
            Some("warning"),
            Ask::default(),
            Some(true),
            NotificationOrigin::default(),
            |_| None,
            PushDispatch::inert(),
            SurfaceDispatch::silent(),
            |payload| self.notify_created(payload),
        )
    }

    /// A daemon-owned failure on a user-facing tab: one record carrying the tab,
    /// resolved by the condition it announces.
    pub(crate) fn create_tab_condition_failure(
        &self,
        tab_id: &str,
        condition: TabCondition,
        title: String,
        body: String,
    ) -> String {
        create_notification_with_delivery(
            NotificationAdmission::LocalEvent,
            &self.notif,
            |_, _| {},
            title,
            Some(body),
            Some("warning"),
            Ask::about(condition, None),
            Some(true),
            NotificationOrigin::local_tab(tab_id.to_string()),
            |candidate| self.resolve_tab_provenance(candidate),
            PushDispatch::inert(),
            SurfaceDispatch {
                declared: Some(crate::notification::push::NotifyLevel::Failure),
                desktop: crate::notification::desktop::DesktopPolicy::silent(),
            },
            |payload| self.notify_created(payload),
        )
    }

    /// The same explicit notification, plus the honest answer to "will anyone
    /// see this". The record is opened either way — the report is information
    /// for the caller, never a refusal.
    #[allow(clippy::too_many_arguments)]
    pub fn create_agent_notification_reported(
        &self,
        title: String,
        body: Option<String>,
        severity: Option<&str>,
        actions: Option<Vec<CallerAction>>,
        sticky: Option<bool>,
        origin: NotificationOrigin,
        intent: PushIntent,
        offer: Option<SurfaceOffer>,
    ) -> Result<(String, Option<Unseen>), String> {
        if origin.peer_name.is_none() {
            if let Some(tab) = origin.caller_tab_id.as_deref() {
                if let Some(policy) = self.role_policy_for_tab(tab) {
                    policy.authorize_notification(self, tab)?;
                }
            }
        }
        let live_agent_caller = origin.peer_name.is_none()
            && origin.caller_tab_id.as_deref().is_some_and(|id| {
                self.mux
                    .read()
                    .get_tab(id)
                    .is_some_and(|tab| tab.agent_type.is_some())
            });
        if destination(NoticeSource::AgentNotifySend, live_agent_caller) != NoticeDestination::Bell
        {
            return Err(
                "Bell notifications require notify send from a live agent caller tab".into(),
            );
        }
        // The provenance seam: a caller-supplied set becomes stored actions
        // here, through a conversion with no invoke arm to reach.
        Ok(self.create_notification_actions_reported(
            title,
            body,
            severity,
            Ask {
                actions: actions.map(adopt_caller_actions),
                offer,
                condition: None,
                daemon_request: None,
            },
            sticky,
            origin,
            intent,
            None,
        ))
    }

    /// Dedicated display-only notification admission for verified account-mesh
    /// peers with `AccessLevel::Full`. Never accepts caller actions, offers, or
    /// local navigation targets.
    pub fn create_remote_peer_notification_reported(
        &self,
        title: String,
        body: Option<String>,
        severity: Option<&str>,
        sticky: Option<bool>,
        peer_name: String,
        intent: PushIntent,
    ) -> Result<(String, Option<Unseen>), String> {
        let peer_name = peer_name.trim().to_string();
        if peer_name.is_empty() {
            return Err("Authenticated remote peer name is required".into());
        }
        Ok(self.create_notification_actions_reported(
            title,
            body,
            severity,
            Ask::default(),
            sticky,
            NotificationOrigin {
                caller_tab_id: None,
                claimed_tab_id: None,
                peer_name: Some(peer_name),
                target: Default::default(),
            },
            intent,
            None,
        ))
    }

    pub(crate) fn create_login_notification(
        &self,
        tab: &str,
        body: String,
    ) -> Result<String, String> {
        let intent = PushIntent {
            level: Some(crate::notification::push::NotifyLevel::ActionNeeded),
            event_key: Some(uuid::Uuid::new_v4().to_string()),
        };
        if self.resolve_push_plan(intent.clone()).targets.is_empty() {
            return Err("No phone notification channel is available. Configure notifications or open the sign-in link.".into());
        }
        Ok(self
            .create_notification_actions_reported(
                "Provider sign-in".into(),
                Some("Continue provider sign-in on your phone.".into()),
                Some("info"),
                Ask::default(),
                Some(false),
                NotificationOrigin::local_tab(tab.into()),
                intent,
                Some(body),
            )
            .0)
    }

    /// Tell every surface these records resolved: channels stop offering
    /// their buttons and the panel drops them from the live set.
    pub(crate) fn announce_resolved(&self, ids: &[String]) {
        announce_notification_resolution(
            &self.notif,
            ids,
            |id, spent| self.spend_on_channels(id, spent),
            |name, payload| self.notify_event(name, payload),
        );
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn create_notification_actions_reported(
        &self,
        title: String,
        body: Option<String>,
        severity: Option<&str>,
        ask: Ask,
        sticky: Option<bool>,
        origin: NotificationOrigin,
        intent: PushIntent,
        private_body: Option<String>,
    ) -> (String, Option<Unseen>) {
        // The declared level outlives the push policy: an install whose
        // channels resolve to nobody still has a desktop gate to satisfy.
        let declared = intent.level;
        let event_key = intent.event_key.clone();
        let super::notification_push::PushPlan {
            mut intent,
            per_scope_limit,
            targets,
            refusals,
        } = self.resolve_push_plan(intent);
        intent.event_key = event_key;
        if ask.daemon_request.is_some() {
            intent.level = declared;
        }
        let surfaces = self.resolve_surface_dispatch(declared);
        // Judged before the plan is moved into the sink, off the same targets
        // the sink will use — so the report cannot disagree with the delivery.
        let unseen = reach::unseen(reach::Reach {
            show_bell: self.bell_visible(),
            declared,
            desktop: &surfaces.desktop,
            push: reach::PushReach {
                carrying: targets.len(),
                refused: refusals
                    .iter()
                    .map(|refusal| refusal.service.clone())
                    .collect(),
            },
        });
        let id = create_notification_announcing_resolution(
            &self.notif,
            || {
                create_notification_with_delivery(
                    if ask.daemon_request.is_some() {
                        NotificationAdmission::UserConsent
                    } else {
                        NotificationAdmission::Explicit
                    },
                    &self.notif,
                    |title, body| {
                        let _ = self.shell.os_notify(title, body);
                    },
                    title,
                    body,
                    severity,
                    ask,
                    sticky,
                    origin,
                    |candidate| self.resolve_tab_provenance(candidate),
                    PushDispatch {
                        intent,
                        per_scope_limit,
                        deliver: move |envelope: PushEnvelope| {
                            if let Some(body) = private_body {
                                deliver_private_push(envelope, body, |envelope| {
                                    super::notification_push::deliver_plan(
                                        &targets, &refusals, self, &envelope,
                                    )
                                })
                            } else {
                                super::notification_push::deliver_plan(
                                    &targets, &refusals, self, &envelope,
                                )
                            }
                        },
                    },
                    surfaces,
                    |payload| self.notify_created(payload),
                )
            },
            |ids| self.announce_resolved(ids),
        );
        (id, unseen)
    }

    /// Record the user's choice. The command carries the record and the chosen
    /// label only — the tab it answers to was captured when the question was
    /// sent, so nothing is resolved here.
    pub fn answer_notification(&self, id: &str, label: &str) -> Result<serde_json::Value, String> {
        if self
            .notif
            .lock()
            .answer_slot(id)
            .is_some_and(|slot| slot.daemon_request.is_some())
        {
            return Err("Daemon questions require the local owner".into());
        }
        self.answer_notification_inner(id, label)
    }

    /// Trusted owner entry point; callers must authenticate the local owner before invoking it.
    pub fn answer_notification_as_owner(
        &self,
        id: &str,
        label: &str,
    ) -> Result<serde_json::Value, String> {
        self.answer_notification_inner(id, label)
    }

    fn answer_notification_inner(
        &self,
        id: &str,
        label: &str,
    ) -> Result<serde_json::Value, String> {
        if let Some(result) = self.answer_host_question(id, label) {
            return result;
        }

        // The guard is dropped before the event fans out: nothing downstream of
        // an emit may re-enter the store while it is still held.
        let admission = self.notif.lock().record_answer(id, label);
        self.reconcile_notification_questions();
        // An offer applies only to the first recording that proved it, so a later tap cannot widen the surface.
        if let Some(proof) = authority::tap_proof(&admission) {
            self.apply_surface_offer(id, label, proof);
        }
        match admission {
            // Carrying the answer back is an ordered consequence of recording
            // it: the send happens before this call returns.
            AnswerAdmission::Recorded(chosen) => Ok(self.settle_recorded_answer(id, chosen)),
            // A second tap is not an error to the user: the standing answer is what the question holds, and it is unchanged.
            AnswerAdmission::AlreadyAnswered(standing) => {
                let delivered = self
                    .notif
                    .lock()
                    .answer_slot(id)
                    .is_some_and(|slot| slot.delivered);
                if delivered {
                    Ok(serde_json::json!({ "answered": standing, "delivered": true }))
                } else {
                    Ok(self.settle_recorded_answer(id, standing))
                }
            }
            AnswerAdmission::Undeliverable => {
                Err("The tab that asked this question is gone".to_string())
            }
            AnswerAdmission::NotOffered if self.question_is_closed(id) => {
                Err(QUESTION_CLOSED.to_string())
            }
            AnswerAdmission::NotOffered => {
                Err("That choice was not offered by this notification".to_string())
            }
        }
    }

    /// Answer a bridge-verified owner's tap only from this notification's delivered message.
    /// None leaves unrelated traffic unclaimed; a refusal must be shown in the channel.
    pub fn claim_channel_answer(
        &self,
        callback_data: &str,
        chat_id: i64,
        message_id: Option<i64>,
    ) -> Option<Result<(), String>> {
        let tapped = channel_ask::decode(callback_data)?;
        let locator = message_id.map(|id| codeterm_bridge::bridge::telegram::locator(chat_id, id));
        // Drop the guard before answering: the answer path takes this same store lock.
        let resolved = {
            let store = self.notif.lock();
            if !store
                .channel_placements(&tapped.notification_id)
                .iter()
                .any(|placement| {
                    placement.service == "telegram"
                        && Some(placement.locator.as_str()) == locator.as_deref()
                })
            {
                return Some(Err(
                    "This message did not carry that notification question".into()
                ));
            }
            store.offered_choice(&tapped.notification_id, tapped.index)
        };
        Some(match resolved {
            Some(label) => self
                .answer_notification_as_owner(&tapped.notification_id, &label)
                .and_then(|result| channel_refusal(&label, &result).map_or(Ok(()), Err)),
            None if self.question_is_closed(&tapped.notification_id) => Err(QUESTION_CLOSED.into()),
            None => Err("That notification choice is no longer available".into()),
        })
    }

    fn question_is_closed(&self, id: &str) -> bool {
        self.notif
            .lock()
            .notification(id)
            .is_some_and(|record| record.resolved)
    }

    /// Apply whatever this record offered, and only when the tapped label is
    /// the one it named. An untapped or declined offer never reaches here, and
    /// what changes is the one field `authority::apply` writes.
    fn apply_surface_offer(&self, id: &str, label: &str, proof: authority::TapProof) {
        // Read the level from the answered record so a tap cannot grant a notification kind the question did not show.
        let standing = {
            let store = self.notif.lock();
            store.surface_offer(id).zip(store.level(id))
        };
        let Some((offer, level)) = standing else {
            return;
        };
        if !offer.accepted_by(label) {
            return;
        }
        let mut cfg = self.configuration();
        authority::apply(proof, &mut cfg.notifications, &offer.target, level);
        let cfg = match crate::config::save_config_and_apply(
            self.ext::<crate::config::ConfigState>(),
            cfg,
        ) {
            Ok(applied) => applied,
            Err(reason) => {
                log::error!("[notify-offer] accepted offer on {id} could not be saved: {reason}");
                return;
            }
        };
        self.ui.emit(
            "config-changed",
            serde_json::to_value(serde_json::to_value(&cfg).unwrap_or_default())
                .unwrap_or_default(),
        );
    }

    /// A question answered once stops presenting live controls on every channel
    /// that carried it. Each placement goes back to the channel that reported
    /// it; a channel that cannot rewrite what it sent says so and is logged,
    /// because presentation may never cost the user their recorded answer.
    fn spend_on_channels(&self, id: &str, spent: &SpentQuestion) {
        let roster = channels::roster();
        for placement in &spent.placements {
            let attempt =
                channels::resolve_in(&roster, &placement.service).and_then(|registered| {
                    registered.channel.spend(
                        self,
                        &placement.locator,
                        &spent.message_for(registered.channel.bounds()),
                    )
                });
            if let Err(reason) = attempt {
                log::warn!(
                    "[notify-answer] {id} is answered but its {} message still shows the question: {reason}",
                    placement.service
                );
            }
        }
    }

    /// Carry the standing answer to the tab that asked, as a caller of the
    /// existing envelope path, and report what actually happened. A refused
    /// send leaves the record answered-but-undelivered, never delivered.
    fn settle_answer(&self, id: &str, standing: String) -> serde_json::Value {
        let events = self.events.subscribe();
        let mut receipt = None;
        let outcome = answer_delivery::settle(
            &self.notif,
            id,
            |to_tab, envelope, body| {
                let (handoff, send_id) = self.notification_answer_handoff(to_tab, envelope, body);
                receipt = send_id.map(|send_id| (to_tab.to_owned(), send_id));
                handoff
            },
            |spent| self.spend_on_channels(id, spent),
        );
        if let Some(detail) = outcome.failure() {
            log::warn!("[notify-answer] {id} recorded but not delivered: {detail}");
        }
        let result = self.publish_answer_delivery(id, &standing, outcome);
        if let Some((tab, send_id)) = receipt {
            self.watch_notification_answer(id, standing, tab, send_id, events);
        }
        result
    }

    pub fn resolve_prompt_notifications(
        &self,
        tab_id: &str,
        identity: &codeterm_types::pty::PromptIdentity,
    ) -> Vec<String> {
        self.resolve_prompt_transition(tab_id, Some(identity.clone()), None)
    }

    pub(crate) fn resolve_prompt_transition(
        &self,
        tab_id: &str,
        previous: Option<codeterm_types::pty::PromptIdentity>,
        current: Option<&codeterm_types::pty::PromptIdentity>,
    ) -> Vec<String> {
        // A tab holds one prompt at a time, so a displaced or cleared prompt ends the whole condition.
        let displaced = previous
            .as_ref()
            .is_some_and(|previous| Some(previous) != current);
        let prompt_cleared = displaced
            && current.is_none()
            && !self
                .mux
                .read()
                .get_tab(tab_id)
                .is_some_and(|tab| tab.pending_prompt.is_some());
        let resolved = {
            let mut store = self.notif.lock();
            let mut resolved = super::prompt_resolution::resolve_displaced_prompt(
                &mut store, tab_id, previous, current,
            );
            if prompt_cleared {
                resolved.extend(store.resolve_tab_condition(tab_id, TabCondition::PendingPrompt));
            }
            resolved
        };
        if prompt_cleared {
            self.clear_pending_prompt_parent_routes(tab_id);
            self.set_cron_owner_prompt_waiting(tab_id, false);
        }
        self.announce_resolved(&resolved);
        resolved
    }

    pub(crate) fn answer_prompt_notifications(
        &self,
        tab_id: &str,
        identity: &codeterm_types::pty::PromptIdentity,
        option_index: usize,
        answered_via: &str,
    ) -> Vec<String> {
        match identity.options.get(option_index) {
            Some(option) => self.answer_prompt_value(tab_id, identity, &option.value, answered_via),
            None => Vec::new(),
        }
    }

    pub(crate) fn answer_prompt_value(
        &self,
        tab_id: &str,
        identity: &codeterm_types::pty::PromptIdentity,
        chosen: &str,
        answered_via: &str,
    ) -> Vec<String> {
        let answered =
            self.notif
                .lock()
                .answer_prompt_value(tab_id, identity, chosen, answered_via);
        for id in &answered {
            let spent = { self.notif.lock().spent_question(id) };
            if let Some(spent) = spent {
                self.spend_on_channels(id, &spent);
            }
            self.notify_event(
                "notification-answered",
                serde_json::json!({
                    "id": id,
                    "answered_via": answered_via,
                    "delivered": true,
                    "resolved": true,
                }),
            );
            self.notify_event("notification-resolved", serde_json::json!({ "id": id }));
        }
        answered
    }

    pub(crate) fn record_channel_placement(&self, id: &str, service: &str, locator: &str) {
        let spent = {
            self.notif
                .lock()
                .remember_channel_placement_and_spent_question(id, service, locator)
        };
        if let Some(spent) = spent {
            self.spend_on_channels(id, &spent);
        }
    }

    fn settle_recorded_answer(&self, id: &str, standing: String) -> serde_json::Value {
        let prompt_answer = { self.notif.lock().prompt_option_answer(id, &standing) };
        let prompt_standing = standing.clone();
        route_prompt_answer(
            prompt_answer,
            |answer| self.settle_prompt_option_answer(id, prompt_standing, answer),
            || self.settle_answer(id, standing),
        )
    }

    fn settle_prompt_option_answer(
        &self,
        id: &str,
        standing: String,
        answer: crate::notification::store::PromptOptionAnswer,
    ) -> serde_json::Value {
        if !answer.delivered {
            let claim = self.notif.lock().claim_answer_delivery(id);
            match claim {
                Some(crate::notification::answer_delivery::AnswerDeliveryPlan::Owed(_)) => {}
                Some(
                    crate::notification::answer_delivery::AnswerDeliveryPlan::AlreadyDelivered,
                ) => {
                    return serde_json::json!({ "answered": standing, "delivered": true });
                }
                None
                | Some(crate::notification::answer_delivery::AnswerDeliveryPlan::Unconfirmed) => {
                    return serde_json::json!({ "answered": standing, "submit_unconfirmed": true });
                }
                Some(crate::notification::answer_delivery::AnswerDeliveryPlan::Nothing) => {
                    return serde_json::json!({ "answered": standing, "delivered": false,
                        "deliveryError": "The notification is no longer available" });
                }
            }
        }
        let response = if answer.delivered {
            Ok(crate::service::tab::RespondPromptOutcome::Structured)
        } else {
            self.respond_prompt_with_identity(&answer.to_tab, &answer.value, &answer.identity)
        };
        let refusal = match response {
            Ok(crate::service::tab::RespondPromptOutcome::Sent)
            | Ok(crate::service::tab::RespondPromptOutcome::Structured) => {
                self.notif.lock().mark_answer_delivered(id);
                None
            }
            Ok(crate::service::tab::RespondPromptOutcome::StalePrompt) => {
                Some(("stale_prompt", Some(QUESTION_CLOSED.to_string())))
            }
            Ok(crate::service::tab::RespondPromptOutcome::PromptNotOnScreen) => Some((
                "prompt_not_on_screen",
                Some(
                    "The question is no longer on the agent's screen. Open the tab to check."
                        .into(),
                ),
            )),
            Ok(crate::service::tab::RespondPromptOutcome::NoPty) => Some((
                "no_pty",
                Some("The agent is not running. Open the tab to start it again.".into()),
            )),
            Ok(crate::service::tab::RespondPromptOutcome::InvalidOption) => Some((
                "invalid_option",
                Some("The agent did not accept this answer. Open the tab and answer there.".into()),
            )),
            Err(detail) => Some(("response_failed", Some(detail))),
        };
        if refusal.is_some() {
            self.notif.lock().release_answer_delivery(id);
        }
        let delivered = refusal.is_none();
        let refusal_payload = refusal.as_ref().map(|(reason, detail)| {
            serde_json::json!({
                "reason": reason,
                "detail": detail,
            })
        });
        let spent = { self.notif.lock().spent_question(id) };
        if let Some(spent) = spent {
            self.spend_on_channels(id, &spent);
        }
        self.notify_event(
            "notification-answered",
            serde_json::json!({
                "id": id,
                "answered": standing,
                "delivered": delivered,
                "refusal": refusal_payload,
            }),
        );
        match refusal {
            Some((reason, detail)) => serde_json::json!({
                "answered": standing,
                "delivered": false,
                "refusal": {
                    "reason": reason,
                    "detail": detail,
                },
            }),
            None => serde_json::json!({ "answered": standing, "delivered": true }),
        }
    }
}

const QUESTION_CLOSED: &str =
    "This question is already closed, so your answer was not used. Open the tab to see what the agent does now.";

/// What a channel must say when the tap did not answer the question.
fn channel_refusal(label: &str, result: &serde_json::Value) -> Option<String> {
    if let Some(refusal) = result.get("refusal").filter(|value| !value.is_null()) {
        return Some(
            refusal["detail"]
                .as_str()
                .unwrap_or("The answer did not reach the agent. Open the tab and answer there.")
                .to_string(),
        );
    }
    let standing = result["answered"].as_str()?;
    (standing != label).then(|| format!("This question was already answered: {standing}"))
}

fn route_prompt_answer<T>(
    prompt_answer: Option<crate::notification::store::PromptOptionAnswer>,
    respond_prompt: impl FnOnce(crate::notification::store::PromptOptionAnswer) -> T,
    deliver_message: impl FnOnce() -> T,
) -> T {
    match prompt_answer {
        Some(answer) => respond_prompt(answer),
        None => deliver_message(),
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
use crate::notification::{
    deep_link::NotificationTarget, desktop::DesktopPolicy, store::NotificationSeverity,
};
#[cfg(test)]
mod bell_choice_tests;

#[cfg(test)]
use crate::notification::push::NotifyLevel;

fn deliver_private_push(
    mut envelope: PushEnvelope,
    body: String,
    deliver: impl FnOnce(PushEnvelope) -> Result<(), String>,
) -> Result<(), String> {
    envelope.content.body = Some(body);
    deliver(envelope).map_err(|_| "Private notification delivery failed".to_string())
}

#[cfg(test)]
#[path = "notification/private_push_tests.rs"]
mod private_push_tests;

fn neighbor_notice_push(mut envelope: PushEnvelope) -> PushEnvelope {
    envelope.content.title = "Neighbor activity".into();
    envelope.content.body = Some("Open Neighbors on your machine to view it.".into());
    envelope.content.provenance = Default::default();
    envelope.choices.clear();
    envelope
}
