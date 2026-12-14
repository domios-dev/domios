use serde::{Deserialize, Serialize};
use std::collections::{hash_map::Entry, HashMap};
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

mod durable_bell;
mod questions;
pub use durable_bell::DurableBellNotice;

use crate::contract::{AnswerSlot, NotificationAction};
use codeterm_types::pty::PromptIdentity;

use super::answer::{self, AnswerAdmission};
use super::answer_delivery::{self, AnswerDeliveryPlan};
use super::authority::SurfaceOffer;
use super::channel_ask;
use super::channel_placement::{self, ChannelPlacement, SpentQuestion};
use super::dedupe::{
    ConditionLedger, ConditionTransition, DeliveryAdmission, DeliveryLedger, NotificationIdentity,
    TabCondition,
};
use super::deep_link::NotificationTarget;
use super::persist::Persistence;
use super::push::{self as push_keys, NotifyLevel};

#[derive(Debug, Clone, Serialize, ts_rs::TS)]
pub struct Notification {
    pub id: String,
    pub tab_id: Option<String>,
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub tab_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub peer_name: Option<String>,
    /// Navigation hint only: the tab whose chat holds the message this is about.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_tab_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub chat_message_id: Option<String>,
    pub title: String,
    pub body: Option<String>,
    pub severity: NotificationSeverity,
    /// The axis a caller may name explicitly, independent of `severity`. Absent
    /// is a legal, distinct state, never defaulted from `severity` here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub level: Option<NotifyLevel>,
    pub timestamp: u64,
    pub read: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub actions: Option<Vec<NotificationAction>>,
    /// Opened when the record offers a choice. Carries the asking tab captured
    /// at send time and the one answer it may ever hold.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub answer: Option<AnswerSlot>,
    #[serde(skip_serializing_if = "is_false")]
    #[ts(as = "Option<bool>", optional)]
    pub resolved: bool,
    /// The surface this question offers to turn on, and the one label that
    /// turns it on. Daemon-constructed, and read only when an answer is
    /// recorded — an untapped offer changes nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub surface_offer: Option<SurfaceOffer>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub sticky: Option<bool>,
    /// Set when the push sink refused the record. Never surfaced to the caller.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub push_failed: Option<bool>,
    /// Where each channel put the message that carried this record, in that
    /// channel's own terms. Written by the channel, read by the same channel.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(as = "Option<Vec<ChannelPlacement>>", optional)]
    pub placements: Vec<ChannelPlacement>,
    /// The tab condition this record announces; it resolves when that ends.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub condition: Option<TabCondition>,
}

/// Daemon-owned origin of a notification. Every field is resolved against live
/// daemon state; nothing here may be stored straight from a caller payload.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct NotificationProvenance {
    pub tab_id: Option<String>,
    pub tab_title: Option<String>,
    pub workspace_id: Option<String>,
    pub peer_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash, ts_rs::TS)]
pub enum NotificationSeverity {
    Info,
    Warning,
    Error,
}

/// Outcome of push admission. Only `Deliver` and `Supersede` may reach a sink;
/// every variant still leaves the caller with a durable record id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PushAdmission {
    Deliver(String),
    /// Same event key while the record is still open: no second record, no push.
    Duplicate(String),
    /// Novel event key: the open record is rewritten in place and pushed once.
    Supersede(String),
    /// Lifetime ceiling reached: the record still lands, the push does not.
    Suppressed(String),
}

impl PushAdmission {
    pub fn id(&self) -> &str {
        match self {
            Self::Deliver(id)
            | Self::Duplicate(id)
            | Self::Supersede(id)
            | Self::Suppressed(id) => id,
        }
    }

    pub fn should_push(&self) -> bool {
        matches!(self, Self::Deliver(_) | Self::Supersede(_))
    }

    /// A duplicate reuses an existing open record, so no create event is due.
    pub fn opened_or_changed_record(&self) -> bool {
        !matches!(self, Self::Duplicate(_))
    }
}

/// What one notification asks: the buttons it offers, and — when it is an
/// offer to be louder — the surface a tap would turn on. One value, so the
/// choice set and the offer that rides on it cannot be stored apart.
#[derive(Debug, Clone, Default)]
pub struct Ask {
    pub daemon_request: Option<String>,
    pub actions: Option<Vec<NotificationAction>>,
    pub offer: Option<SurfaceOffer>,
    /// The standing tab condition this asks about, if any.
    pub condition: Option<TabCondition>,
}

fn is_false(value: &bool) -> bool {
    !value
}

#[derive(Debug, Clone, PartialEq)]
pub struct PromptOptionAnswer {
    pub to_tab: String,
    pub value: String,
    pub identity: PromptIdentity,
    pub delivered: bool,
}

impl Ask {
    pub fn offering(actions: Option<Vec<NotificationAction>>) -> Self {
        Self {
            actions,
            daemon_request: None,
            offer: None,
            condition: None,
        }
    }

    pub fn about(condition: TabCondition, actions: Option<Vec<NotificationAction>>) -> Self {
        Self {
            actions,
            daemon_request: None,
            offer: None,
            condition: Some(condition),
        }
    }
}

/// A push-eligible request. `scope` and `event_key` are daemon-derived; the
/// caller cannot opt out of either.
pub struct PushRequest {
    pub scope: String,
    pub level: NotifyLevel,
    pub event_key: String,
    pub title: String,
    pub body: Option<String>,
    pub severity: NotificationSeverity,
    pub provenance: NotificationProvenance,
    pub per_scope_limit: u32,
    /// Stays until somebody deals with it, also across a restart.
    pub sticky: Option<bool>,
    /// A levelled notification carries its question too: an escalation that
    /// asks must be answerable on the channel it reached.
    pub ask: Ask,
}

struct PushSlot {
    event_key: String,
    notification_id: String,
}

pub struct NotificationStore {
    notifications: Vec<Notification>,
    max_notifications: usize,
    /// One open coalescing slot per (scope, level). Closed on read, clear,
    /// eviction or tab close — never by elapsed time.
    push_slots: HashMap<(String, NotifyLevel), PushSlot>,
    /// Lifetime push count per scope. A count, so no clock can advance it.
    push_counts: HashMap<String, PushCount>,
    question_slots: HashMap<(String, String), String>,
    /// Live identities of unread records: the same message twice opens one.
    deliveries: DeliveryLedger,
    /// Standing conditions already announced, so re-observation stays quiet.
    conditions: ConditionLedger,
    answer_claims: HashMap<String, AnswerClaim>,
    superseded: Vec<String>,
    ended_questions: Vec<String>,
    persistence: Option<Persistence>,
}

const MAX_PUSH_SCOPES: usize = 2048;
const NOTIFICATION_AGE_MS: u64 = 30 * 24 * 60 * 60 * 1000;

struct PushCount {
    total: u32,
    last_seen_ms: u64,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(PartialEq, Eq)]
enum AnswerClaim {
    InFlight,
    Unconfirmed,
}

impl NotificationStore {
    pub fn memory_stats(&self) -> serde_json::Value {
        serde_json::json!({
            "count": self.notifications.len(),
            "max_entries": self.max_notifications,
            "approx_bytes": codeterm_util::memory_size::estimate(&self.notifications),
            "push_slots": self.push_slots.len(),
            "push_scopes": self.push_counts.len(),
            "question_slots": self.question_slots.len(),
            "answer_claims": self.answer_claims.len(),
        })
    }

    pub fn new(max: usize) -> Self {
        Self {
            notifications: Vec::new(),
            max_notifications: max,
            push_slots: HashMap::new(),
            push_counts: HashMap::new(),
            question_slots: HashMap::new(),
            deliveries: DeliveryLedger::default(),
            conditions: ConditionLedger::default(),
            answer_claims: HashMap::new(),
            superseded: Vec::new(),
            ended_questions: Vec::new(),
            persistence: None,
        }
    }

    /// A store whose unread sticky records survive the daemon, loaded with
    /// whatever the previous daemon left waiting on the user.
    pub fn open_persisted(path: std::path::PathBuf, max: usize) -> Self {
        let (persistence, mut restored) = Persistence::open(path);
        if restored.len() > max {
            restored.drain(..restored.len() - max);
        }
        let mut store = Self::new(max);
        store.notifications = restored;
        store.persistence = Some(persistence);
        store
    }

    fn sync_persisted(&mut self) {
        if let Some(persistence) = self.persistence.as_mut() {
            persistence.sync(&self.notifications);
        }
    }

    /// Add a notification. Returns the notification ID.
    pub fn add(
        &mut self,
        title: String,
        body: Option<String>,
        severity: NotificationSeverity,
        tab_id: Option<String>,
        workspace_id: Option<String>,
    ) -> String {
        self.add_ext(
            title,
            body,
            severity,
            NotificationProvenance {
                tab_id,
                workspace_id,
                ..Default::default()
            },
            Ask::default(),
            None,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn add_ext(
        &mut self,
        title: String,
        body: Option<String>,
        severity: NotificationSeverity,
        provenance: NotificationProvenance,
        ask: Ask,
        sticky: Option<bool>,
        level: Option<NotifyLevel>,
    ) -> String {
        let Ask {
            daemon_request,
            actions,
            offer,
            condition,
        } = ask;
        let id = Uuid::new_v4().to_string();
        let timestamp = now_ms();

        // Send-time capture: the asking tab is read from the provenance this
        // record is being created with, never resolved when an answer is tapped.
        let answer =
            answer::slot_for(actions.as_deref(), provenance.tab_id.as_deref()).map(|mut slot| {
                slot.daemon_request = daemon_request;
                slot
            });
        let notification = Notification {
            id: id.clone(),
            tab_id: provenance.tab_id,
            workspace_id: provenance.workspace_id,
            tab_title: provenance.tab_title,
            peer_name: provenance.peer_name,
            target_tab_id: None,
            chat_message_id: None,
            title,
            body,
            severity,
            level,
            timestamp,
            read: false,
            actions,
            answer,
            resolved: false,
            surface_offer: offer,
            sticky,
            push_failed: None,
            placements: Vec::new(),
            condition,
        };

        self.notifications.push(notification);

        while self.notifications.len() > self.max_notifications {
            let evicted = self.notifications.remove(0);
            self.forget_record_indexes(&evicted.id);
        }

        self.sync_persisted();
        id
    }

    /// One live record per tab and condition. The same notice again is that
    /// record; a changed notice resolves the one it supersedes and opens anew.
    fn admit_condition(
        &mut self,
        provenance: &NotificationProvenance,
        condition: Option<TabCondition>,
        title: &str,
        body: Option<&str>,
    ) -> Option<String> {
        // Two questions may be open at once, even with the same words.
        let condition = condition.filter(|condition| *condition != TabCondition::AgentQuestion);
        let (Some(condition), Some(tab_id)) = (condition, provenance.tab_id.clone()) else {
            return None;
        };
        let standing = self.notifications.iter().find(|n| {
            !n.resolved && n.condition == Some(condition) && n.tab_id.as_deref() == Some(&tab_id)
        })?;
        if standing.title.trim() == title.trim()
            && standing.body.as_deref().unwrap_or_default().trim()
                == body.unwrap_or_default().trim()
        {
            return Some(standing.id.clone());
        }
        let replaced = self.resolve_tab_condition(&tab_id, condition);
        self.superseded.extend(replaced);
        None
    }

    pub fn take_superseded(&mut self) -> Vec<String> {
        std::mem::take(&mut self.superseded)
    }

    /// The condition ended: every open record announcing it on this tab is
    /// resolved, and a later recurrence is news again.
    pub fn resolve_tab_condition(&mut self, tab_id: &str, condition: TabCondition) -> Vec<String> {
        let mut resolved = Vec::new();
        for notification in &mut self.notifications {
            if notification.resolved
                || notification.condition != Some(condition)
                || notification.tab_id.as_deref() != Some(tab_id)
            {
                continue;
            }
            notification.resolved = true;
            notification.read = true;
            notification.actions = None;
            resolved.push(notification.id.clone());
        }
        for id in &resolved {
            self.close_push_slot_for(id);
            self.deliveries.release(id);
        }
        self.conditions
            .observe_absent(&push_keys::tab_scope(tab_id), condition.as_str());
        self.sync_persisted();
        resolved
    }

    /// Every condition of a tab ends with the tab.
    pub fn resolve_tab_conditions(&mut self, tab_id: &str) -> Vec<String> {
        TabCondition::ALL
            .into_iter()
            .flat_map(|condition| self.resolve_tab_condition(tab_id, condition))
            .collect()
    }

    /// Restored condition records whose tab did not come back describe
    /// nothing live any more.
    pub fn retire_tabless_conditions(&mut self, tab_is_live: impl Fn(&str) -> bool) -> Vec<String> {
        let orphaned: Vec<(String, TabCondition)> = self
            .notifications
            .iter()
            .filter(|n| !n.resolved)
            .filter_map(|n| Some((n.tab_id.clone()?, n.condition?)))
            .filter(|(tab_id, _)| !tab_is_live(tab_id))
            .collect();
        orphaned
            .into_iter()
            .flat_map(|(tab_id, condition)| self.resolve_tab_condition(&tab_id, condition))
            .collect()
    }

    /// The agents that asked these questions stopped with the previous daemon.
    /// Their channel messages are closed by `take_ended_questions`.
    pub fn end_restored_questions(&mut self) -> usize {
        for condition in [TabCondition::AgentQuestion, TabCondition::PendingPrompt] {
            let mut tabs: Vec<String> = self
                .notifications
                .iter()
                .filter(|n| !n.resolved && n.condition == Some(condition))
                .filter_map(|n| n.tab_id.clone())
                .collect();
            tabs.sort_unstable();
            tabs.dedup();
            for tab in tabs {
                let ended = self.resolve_tab_condition(&tab, condition);
                self.ended_questions.extend(ended);
            }
        }
        self.ended_questions.len()
    }

    /// Once a channel is connected; a second call finds none.
    pub fn take_ended_questions(&mut self) -> Vec<String> {
        std::mem::take(&mut self.ended_questions)
    }

    /// Latch for a condition routed away from the user: only the first
    /// observation is announced until the condition resolves.
    pub fn observe_tab_condition(
        &mut self,
        tab_id: &str,
        condition: TabCondition,
    ) -> ConditionTransition {
        self.conditions
            .observe_present(&push_keys::tab_scope(tab_id), condition.as_str())
    }

    /// Add a notification unless an identical one is already live. Identity is
    /// derived here, so no caller can opt out of it.
    #[allow(clippy::too_many_arguments)]
    pub fn add_deduped(
        &mut self,
        title: String,
        body: Option<String>,
        severity: NotificationSeverity,
        provenance: NotificationProvenance,
        ask: Ask,
        sticky: Option<bool>,
        level: Option<NotifyLevel>,
    ) -> DeliveryAdmission {
        if let Some(id) = self.admit_condition(&provenance, ask.condition, &title, body.as_deref())
        {
            return DeliveryAdmission::Duplicate(id);
        }
        let prompt_choices = ask
            .actions
            .iter()
            .flatten()
            .filter_map(|action| match action {
                NotificationAction::RespondPromptOption {
                    identity, value, ..
                } => Some(format!("{identity:?}:{value}")),
                _ => None,
            })
            .collect();
        let identity = NotificationIdentity::of(&provenance, &severity, &title, body.as_deref())
            .with_prompt_choices(prompt_choices);
        if let Some(id) = self.deliveries.existing(&identity) {
            let escalates = level.is_some()
                && self
                    .notification(&id)
                    .is_some_and(|existing| existing.level.is_none());
            if !escalates {
                return DeliveryAdmission::Duplicate(id);
            }
            if self.resolve_id(&id) {
                self.superseded.push(id);
            }
        }
        let id = self.add_ext(title, body, severity, provenance, ask, sticky, level);
        self.deliveries.bind(identity, id.clone());
        DeliveryAdmission::Deliver(id)
    }

    /// Observe a condition that stays true. Only the absent -> present edge is
    /// news; every later observation of the same condition is the same news.
    pub fn observe_condition_present(
        &mut self,
        scope: &str,
        condition: &str,
    ) -> ConditionTransition {
        self.conditions.observe_present(scope, condition)
    }

    /// The condition resolved, so a later recurrence is a fresh transition.
    pub fn observe_condition_absent(&mut self, scope: &str, condition: &str) -> bool {
        self.conditions.observe_absent(scope, condition)
    }

    pub fn supersede_question(&mut self, scope: &str, event_key: &str) {
        let Some(id) = self
            .question_slots
            .remove(&(scope.to_string(), event_key.to_string()))
        else {
            return;
        };
        let unanswered = self.notification(&id).is_some_and(|record| {
            !record.resolved
                && record
                    .answer
                    .as_ref()
                    .is_some_and(|slot| slot.answered.is_none())
        });
        if unanswered && self.resolve_id(&id) {
            self.superseded.push(id.clone());
        }
        self.close_push_slot_for(&id);
        self.deliveries.release(&id);
    }

    pub fn remember_question(&mut self, scope: String, event_key: String, id: &str) {
        if self
            .notification(id)
            .is_some_and(|record| record.condition.is_none() && record.answer.is_some())
        {
            self.question_slots.insert((scope, event_key), id.into());
        }
    }

    /// Admit a push-eligible notification. Dedup and coalescing are decided
    /// here so no caller can opt out of them.
    pub fn add_push(&mut self, request: PushRequest) -> PushAdmission {
        let asks_question = answer::slot_for(
            request.ask.actions.as_deref(),
            request.provenance.tab_id.as_deref(),
        )
        .is_some();
        if request.ask.condition.is_none() {
            self.supersede_question(&request.scope, &request.event_key);
        }
        if let Some(id) = self.admit_condition(
            &request.provenance,
            request.ask.condition,
            &request.title,
            request.body.as_deref(),
        ) {
            return PushAdmission::Duplicate(id);
        }
        let slot_key = (request.scope.clone(), request.level);
        let open = self.push_slots.get(&slot_key).map(|slot| {
            (
                slot.event_key == request.event_key,
                slot.notification_id.clone(),
            )
        });

        if let Some((true, id)) = &open {
            if !asks_question || request.ask.condition.is_some() {
                return PushAdmission::Duplicate(id.clone());
            }
        }

        let PushRequest {
            scope,
            level,
            event_key,
            title,
            body,
            severity,
            provenance,
            per_scope_limit,
            sticky,
            ask,
        } = request;

        // Questions cannot be coalesced because rewriting one under the user's finger could make a tap answer a different record.
        // A condition record resolves on its own event, so it never absorbs or becomes another notice.
        let reused = open.and_then(|(_, id)| {
            (!asks_question
                && !self.offers_choice(&id)
                && ask.condition.is_none()
                && self
                    .notification(&id)
                    .is_some_and(|n| n.condition.is_none())
                && self.rewrite_in_place(
                    &id,
                    title.clone(),
                    body.clone(),
                    severity.clone(),
                    &provenance,
                    level,
                    ask.actions.clone(),
                ))
            .then_some(id)
        });
        let is_supersede = reused.is_some();
        let id = match reused {
            Some(id) => id,
            None => self.add_ext(title, body, severity, provenance, ask, sticky, Some(level)),
        };

        self.remember_question(scope.clone(), event_key.clone(), &id);
        self.push_slots.insert(
            slot_key,
            PushSlot {
                event_key,
                notification_id: id.clone(),
            },
        );

        if !self.admit_push_budget(scope, per_scope_limit, now_ms()) {
            return PushAdmission::Suppressed(id);
        }
        if is_supersede {
            PushAdmission::Supersede(id)
        } else {
            PushAdmission::Deliver(id)
        }
    }

    fn admit_push_budget(&mut self, scope: String, limit: u32, now: u64) -> bool {
        if self.push_counts.len() >= MAX_PUSH_SCOPES && !self.push_counts.contains_key(&scope) {
            return false;
        }
        let count = self.push_counts.entry(scope).or_insert(PushCount {
            total: 0,
            last_seen_ms: now,
        });
        count.total = count.total.saturating_add(1);
        count.last_seen_ms = now;
        count.total <= limit
    }

    pub fn expire_retained(&mut self, now: u64) -> Vec<(String, Option<SpentQuestion>)> {
        let expired = |timestamp| now.saturating_sub(timestamp) >= NOTIFICATION_AGE_MS;
        self.push_counts.retain(|scope, count| {
            let transient = scope.starts_with("peer:") || scope.starts_with("consent:");
            !transient || !expired(count.last_seen_ms)
        });
        if !self.notifications.iter().any(|row| expired(row.timestamp)) {
            return Vec::new();
        }
        let expired_rows = self
            .notifications
            .extract_if(.., |row| expired(row.timestamp))
            .collect::<Vec<_>>();
        let spent = expired_rows
            .into_iter()
            .map(|mut row| {
                self.forget_record_indexes(&row.id);
                if let Some(request) = row
                    .answer
                    .as_ref()
                    .and_then(|slot| slot.daemon_request.as_ref())
                {
                    self.close_push_scope(&format!("consent:{request}"));
                }
                row.resolved = true;
                let spent = channel_placement::spent_question(std::slice::from_ref(&row), &row.id);
                (row.id, spent)
            })
            .collect();
        self.sync_persisted();
        spent
    }

    fn forget_record_indexes(&mut self, id: &str) {
        self.release_answer_delivery(id);
        self.close_push_slot_for(id);
        self.question_slots
            .retain(|_, question_id| question_id.as_str() != id);
        self.deliveries.release(id);
        self.superseded.retain(|superseded| superseded != id);
    }

    /// Content-only rewrite: the coalesced record keeps its id, position and
    /// opening timestamp so it reads as one event, not a new one.
    #[allow(clippy::too_many_arguments)]
    fn rewrite_in_place(
        &mut self,
        id: &str,
        title: String,
        body: Option<String>,
        severity: NotificationSeverity,
        provenance: &NotificationProvenance,
        level: NotifyLevel,
        actions: Option<Vec<NotificationAction>>,
    ) -> bool {
        let Some(target) = self.notifications.iter_mut().find(|n| n.id == id) else {
            return false;
        };
        target.title = title;
        target.body = body;
        target.severity = severity;
        target.level = Some(level);
        target.tab_id = provenance.tab_id.clone();
        target.tab_title = provenance.tab_title.clone();
        target.workspace_id = provenance.workspace_id.clone();
        target.peer_name = provenance.peer_name.clone();
        target.read = false;
        target.push_failed = None;
        target.actions = actions;
        self.sync_persisted();
        true
    }

    /// Record that the push sink refused this notification. The caller's id is
    /// unaffected; delivery failure never travels back to the agent.
    pub fn mark_push_failed(&mut self, id: &str) -> bool {
        match self.notifications.iter_mut().find(|n| n.id == id) {
            Some(target) => {
                target.push_failed = Some(true);
                true
            }
            None => false,
        }
    }

    /// Close every coalescing boundary owned by a closing tab. Tab ids are not
    /// reused, so dropping the counter cannot reset a live scope's ceiling.
    pub fn close_push_scope(&mut self, scope: &str) {
        self.push_slots
            .retain(|(slot_scope, _), _| slot_scope != scope);
        self.push_counts.remove(scope);
        self.question_slots.retain(|(asker, _), _| asker != scope);
        self.deliveries.release_scope(scope);
        self.conditions.close_scope(scope);
    }

    fn close_push_slot_for(&mut self, id: &str) {
        self.push_slots.retain(|_, slot| slot.notification_id != id);
    }

    /// Point this record at the message the latest send named. Always a full
    /// overwrite, so a rewritten record never keeps a stale jump target.
    pub fn set_target(&mut self, id: &str, target: NotificationTarget) -> bool {
        let Some(record) = self.notifications.iter_mut().find(|n| n.id == id) else {
            return false;
        };
        record.target_tab_id = target.tab_id;
        record.chat_message_id = target.chat_message_id;
        self.sync_persisted();
        true
    }

    #[cfg(test)]
    pub(crate) fn update_summary(
        &mut self,
        id: &str,
        title: String,
        body: String,
    ) -> Option<serde_json::Value> {
        let record = self
            .notifications
            .iter_mut()
            .find(|record| record.id == id)?;
        if record.title == title && record.body.as_deref() == Some(body.as_str()) {
            return None;
        }
        record.title = title;
        record.body = Some(body);
        let payload = serde_json::to_value(&*record).ok()?;
        self.sync_persisted();
        Some(payload)
    }

    pub fn notification(&self, id: &str) -> Option<&Notification> {
        self.notifications
            .iter()
            .find(|notification| notification.id == id)
    }

    pub fn list(&self, unread_only: bool) -> Vec<&Notification> {
        if unread_only {
            self.notifications.iter().filter(|n| !n.read).collect()
        } else {
            self.notifications.iter().collect()
        }
    }

    pub fn resolve_id(&mut self, id: &str) -> bool {
        let Some(notification) = self
            .notifications
            .iter_mut()
            .find(|n| n.id == id && !n.resolved)
        else {
            return false;
        };
        notification.resolved = true;
        notification.read = true;
        notification.actions = None;
        self.close_push_slot_for(id);
        self.deliveries.release(id);
        self.sync_persisted();
        true
    }

    pub fn mark_read(&mut self, id: &str) -> bool {
        if let Some(n) = self.notifications.iter_mut().find(|n| n.id == id) {
            n.read = true;
            self.close_push_slot_for(id);
            self.deliveries.release(id);
            self.sync_persisted();
            true
        } else {
            false
        }
    }

    pub fn clear(&mut self, id: Option<&str>) {
        match id {
            Some(id) => {
                self.notifications.retain(|n| n.id != id);
                self.forget_record_indexes(id);
            }
            None => {
                self.notifications.clear();
                self.answer_claims.clear();
                self.superseded.clear();
                self.question_slots.clear();
                self.push_slots.clear();
                self.deliveries.clear();
            }
        }
        self.sync_persisted();
    }

    pub fn resolve_prompt_notifications(
        &mut self,
        tab_id: &str,
        identity: &PromptIdentity,
    ) -> Vec<String> {
        let mut resolved = Vec::new();
        for notification in &mut self.notifications {
            let matching_prompt = notification.actions.as_deref().is_some_and(|actions| {
                actions.iter().any(|action| {
                    matches!(
                        action,
                        NotificationAction::RespondPromptOption {
                            identity: offered,
                            ..
                        } if offered == identity
                    )
                })
            });
            let asked_here = notification
                .answer
                .as_ref()
                .is_some_and(|answer| answer.asked_from_tab.as_deref() == Some(tab_id));
            if notification.tab_id.as_deref() == Some(tab_id)
                && matching_prompt
                && asked_here
                && !notification.resolved
            {
                notification.resolved = true;
                notification.read = true;
                notification.actions = None;
                resolved.push(notification.id.clone());
            }
        }
        for id in &resolved {
            self.close_push_slot_for(id);
            self.deliveries.release(id);
        }
        self.sync_persisted();
        resolved
    }

    /// Records the offered choice whose value was sent from another surface.
    pub fn answer_prompt_value(
        &mut self,
        tab_id: &str,
        identity: &PromptIdentity,
        chosen: &str,
        answered_via: &str,
    ) -> Vec<String> {
        let mut answered = Vec::new();
        for notification in &mut self.notifications {
            if notification.tab_id.as_deref() != Some(tab_id) || notification.resolved {
                continue;
            }
            let Some(slot) = notification.answer.as_mut() else {
                continue;
            };
            if slot.answered.is_some() || slot.asked_from_tab.as_deref() != Some(tab_id) {
                continue;
            }
            let Some(actions) = notification.actions.as_deref() else {
                continue;
            };
            let action = actions.iter().find(|action| {
                matches!(
                    action,
                    NotificationAction::RespondPromptOption { identity: offered, value, .. }
                        if offered == identity && value == chosen
                )
            });
            let Some(action) = action else {
                continue;
            };
            let Some(label) = action.answer_label() else {
                continue;
            };
            slot.answered = Some(label.to_string());
            slot.answered_via = Some(answered_via.to_string());
            slot.delivered = true;
            notification.resolved = true;
            notification.read = true;
            notification.actions = None;
            answered.push(notification.id.clone());
        }
        for id in &answered {
            self.close_push_slot_for(id);
            self.deliveries.release(id);
        }
        self.sync_persisted();
        answered
    }

    /// The one answer this notification may hold, and the tab it was asked
    /// from. Read-only: recording goes through `record_answer`.
    pub fn answer_slot(&self, id: &str) -> Option<&AnswerSlot> {
        self.notifications
            .iter()
            .find(|n| n.id == id)?
            .answer
            .as_ref()
    }

    pub fn prompt_option_answer(&self, id: &str, label: &str) -> Option<PromptOptionAnswer> {
        let notification = self.notifications.iter().find(|item| item.id == id)?;
        let answer = notification.answer.as_ref()?;
        let to_tab = answer.asked_from_tab.clone()?;
        let action = notification
            .actions
            .as_deref()?
            .iter()
            .find(|action| action.answer_label() == Some(label))?;
        let NotificationAction::RespondPromptOption {
            value, identity, ..
        } = action
        else {
            return None;
        };
        Some(PromptOptionAnswer {
            to_tab,
            value: value.clone(),
            identity: identity.clone(),
            delivered: answer.delivered,
        })
    }

    /// Whether this record still stands as a question.
    pub fn offers_choice(&self, id: &str) -> bool {
        self.notifications
            .iter()
            .find(|n| n.id == id)
            .and_then(|n| n.actions.as_deref())
            .is_some_and(|actions| !channel_ask::offered_labels(actions).is_empty())
    }

    /// The label at one offered position of this record. A tapped token names
    /// a position, and only the record decides which labels it ever offered —
    /// so a token cannot name a label this notification never carried.
    pub fn offered_choice(&self, id: &str, index: usize) -> Option<String> {
        let actions = self
            .notifications
            .iter()
            .find(|n| n.id == id)?
            .actions
            .as_deref()?;
        channel_ask::label_at(actions, index).map(str::to_string)
    }

    /// The options a channel carries for this record, each with the opaque
    /// token that names its position back to this very store.
    pub fn offered_choices_for_channel(&self, id: &str) -> Vec<channel_ask::ChannelChoice> {
        match self
            .notifications
            .iter()
            .find(|n| n.id == id)
            .and_then(|n| n.actions.as_deref())
        {
            Some(actions) => channel_ask::choices_for(id, actions),
            None => Vec::new(),
        }
    }

    /// The surface this record offers to turn on, if it is an offer at all.
    pub fn surface_offer(&self, id: &str) -> Option<SurfaceOffer> {
        self.notifications
            .iter()
            .find(|n| n.id == id)?
            .surface_offer
            .clone()
    }

    /// The level the caller declared for this record, if any. Read-only: the
    /// emitted payload reads this back so it never drifts from what is stored.
    pub fn level(&self, id: &str) -> Option<NotifyLevel> {
        self.notifications.iter().find(|n| n.id == id)?.level
    }

    /// Record the user's choice. The invariant lives here, not in any surface:
    /// the same question renders in more than one place, and a per-surface
    /// guard would let it take two answers.
    pub fn record_answer(&mut self, id: &str, label: &str) -> AnswerAdmission {
        let admission = answer::record(&mut self.notifications, id, label);
        self.sync_persisted();
        admission
    }

    pub fn resolve_daemon_request(&mut self, request: &str) -> Vec<String> {
        let ids: Vec<String> = self
            .notifications
            .iter()
            .filter(|record| {
                record
                    .answer
                    .as_ref()
                    .and_then(|slot| slot.daemon_request.as_deref())
                    == Some(request)
            })
            .map(|record| record.id.clone())
            .collect();
        let resolved = ids.into_iter().filter(|id| self.resolve_id(id)).collect();
        self.close_push_scope(&format!("consent:{request}"));
        resolved
    }

    pub fn record_detached_answer(&mut self, id: &str, label: &str) -> AnswerAdmission {
        let admission = answer::record_detached(&mut self.notifications, id, label);
        self.sync_persisted();
        admission
    }

    pub fn record_answer_via(
        &mut self,
        id: &str,
        label: &str,
        answered_via: &str,
    ) -> AnswerAdmission {
        let admission = answer::record_via(&mut self.notifications, id, label, answered_via);
        self.sync_persisted();
        admission
    }

    /// What one record owes the tab that asked. Read-only: the send itself
    /// happens outside the guard, through the existing envelope path.
    pub fn answer_delivery_plan(&self, id: &str) -> AnswerDeliveryPlan {
        answer_delivery::plan(&self.notifications, id)
    }

    pub fn claim_answer_delivery(&mut self, id: &str) -> Option<AnswerDeliveryPlan> {
        let plan = self.answer_delivery_plan(id);
        if matches!(plan, AnswerDeliveryPlan::Owed(_)) {
            match self.answer_claims.entry(id.to_string()) {
                Entry::Vacant(entry) => {
                    entry.insert(AnswerClaim::InFlight);
                }
                Entry::Occupied(entry) if *entry.get() == AnswerClaim::Unconfirmed => {
                    return Some(AnswerDeliveryPlan::Unconfirmed);
                }
                Entry::Occupied(_) => return None,
            }
        }
        Some(plan)
    }

    pub fn mark_answer_unconfirmed(&mut self, id: &str) {
        if let Some(claim) = self.answer_claims.get_mut(id) {
            *claim = AnswerClaim::Unconfirmed;
        }
    }

    pub fn release_answer_delivery(&mut self, id: &str) {
        self.answer_claims.remove(id);
    }

    /// The standing answer reached the asking tab.
    pub fn mark_answer_delivered(&mut self, id: &str) -> bool {
        self.release_answer_delivery(id);
        let marked = answer_delivery::mark_delivered(&mut self.notifications, id);
        self.sync_persisted();
        marked
    }

    /// A channel reported where it put this record's message. Stored verbatim:
    /// a locator means whatever the channel that wrote it means by it.
    pub fn remember_channel_placement(&mut self, id: &str, service: &str, locator: &str) -> bool {
        let remembered = channel_placement::remember(&mut self.notifications, id, service, locator);
        self.sync_persisted();
        remembered
    }

    /// Remember a receipt and return any closed question that must be rewritten.
    pub fn remember_channel_placement_and_spent_question(
        &mut self,
        id: &str,
        service: &str,
        locator: &str,
    ) -> Option<SpentQuestion> {
        if self.remember_channel_placement(id, service, locator) {
            self.spent_question(id)
        } else {
            None
        }
    }

    pub fn channel_placements(&self, id: &str) -> Vec<ChannelPlacement> {
        channel_placement::placements(&self.notifications, id)
    }

    /// What this record owes the channels that carried it once it holds an
    /// answer. Read-only: the rewriting happens outside the guard.
    pub fn spent_question(&self, id: &str) -> Option<SpentQuestion> {
        channel_placement::spent_question(&self.notifications, id)
    }

    /// The tab that asked has closed. Its unanswered questions become visibly
    /// undeliverable; answers already recorded stay exactly as they were.
    pub fn forget_answer_tab(&mut self, tab_id: &str) {
        answer::forget_tab(&mut self.notifications, tab_id);
        self.sync_persisted();
    }

    pub fn unread_count(&self) -> usize {
        self.notifications.iter().filter(|n| !n.read).count()
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod condition_tests;
