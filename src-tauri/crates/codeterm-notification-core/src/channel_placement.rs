//! Where a channel put the message that carried a question, and what that
//! message becomes once the question is spent.
//!
//! A locator is written by the channel that sent the message and read back by
//! that same channel. Nothing here parses one: core keeps the pair and hands it
//! back, so a channel this build has never met stores its address the same way.

use serde::{Deserialize, Serialize};

use super::channel_ask::PushMessage;
use super::dedupe::TabCondition;
use super::push;
use super::store::{Notification, NotificationProvenance};

pub(crate) const MAX_PLACEMENTS_PER_NOTIFICATION: usize = 64;

/// One channel's own address for a message it placed.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, ts_rs::TS)]
pub struct ChannelPlacement {
    pub service: String,
    pub locator: String,
}

/// Remember where a channel put this record's message. A fan to several
/// recipients is several placements; the same message reported twice is one.
pub fn remember(
    notifications: &mut [Notification],
    id: &str,
    service: &str,
    locator: &str,
) -> bool {
    let Some(target) = notifications.iter_mut().find(|n| n.id == id) else {
        return false;
    };
    let placement = ChannelPlacement {
        service: service.trim().to_string(),
        locator: locator.trim().to_string(),
    };
    if placement.service.is_empty() || placement.locator.is_empty() {
        return false;
    }
    if target.placements.contains(&placement) {
        return true;
    }
    if target.placements.len() >= MAX_PLACEMENTS_PER_NOTIFICATION {
        return false;
    }
    target.placements.push(placement);
    true
}

pub fn placements(notifications: &[Notification], id: &str) -> Vec<ChannelPlacement> {
    notifications
        .iter()
        .find(|n| n.id == id)
        .map(|n| n.placements.clone())
        .unwrap_or_default()
}

/// One spent question, and every channel message that still presents it as
/// open. The rewrite carries no choices: that is what makes it spent.
///
/// Held unrendered for the same reason a push is: the length bound belongs to
/// the channel doing the rewrite, not to whoever answered.
#[derive(Debug, Clone)]
pub struct SpentQuestion {
    pub placements: Vec<ChannelPlacement>,
    content: push::PushContent,
    /// The answer that took effect; `None` when it closed some other way.
    label: Option<String>,
    record: String,
}

impl SpentQuestion {
    /// The rewrite one channel receives, bounded by that channel. Its final
    /// status line is reserved out of the budget so appending it cannot overrun.
    pub fn message_for(&self, bounds: push::PushBounds) -> PushMessage {
        let status = spent_status(self.label.as_deref());
        let reserved = status.chars().count() + 2;
        let carried = self.content.render(bounds.reserving(reserved));
        PushMessage {
            text: format!("{}\n\n{status}", carried.trim_end()),
            choices: Vec::new(),
            record: self.record.clone(),
            origin_tab: None,
        }
    }
}

/// What one record owes the channels that carried it once answered or cleared.
/// `None` while open or when no channel placement exists.
pub fn spent_question(notifications: &[Notification], id: &str) -> Option<SpentQuestion> {
    let target = notifications.iter().find(|n| n.id == id)?;
    if target.placements.is_empty() {
        return None;
    }
    // A question that only offered to open its tab has no slot, but it closes too.
    if target.answer.is_none() && target.condition != Some(TabCondition::AgentQuestion) {
        return None;
    }
    let answered = target
        .answer
        .as_ref()
        .filter(|slot| !target.resolved || slot.delivered)
        .and_then(|slot| slot.answered.clone());
    if answered.is_none() && !target.resolved {
        return None;
    }
    Some(SpentQuestion {
        placements: target.placements.clone(),
        content: push::PushContent {
            level: target.level?,
            title: target.title.clone(),
            body: target.body.clone(),
            provenance: NotificationProvenance {
                tab_id: target.tab_id.clone(),
                tab_title: target.tab_title.clone(),
                workspace_id: target.workspace_id.clone(),
                peer_name: target.peer_name.clone(),
            },
        },
        label: answered,
        record: target.id.clone(),
    })
}

/// The line a spent question ends with: the answer, or that none is needed.
/// It may have been answered elsewhere, cancelled, or cut off by a restart.
fn spent_status(label: Option<&str>) -> String {
    label
        .map(|label| format!("Answered: {}", label.trim()))
        .unwrap_or_else(|| "Closed. This no longer needs an answer.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contract::{adopt_caller_actions, answer_actions};
    use crate::push::PushBounds;
    use crate::store::{NotificationSeverity, NotificationStore};

    const BOUNDS: PushBounds = PushBounds::for_ceiling(4096);

    fn one_record() -> (NotificationStore, String) {
        let mut store = NotificationStore::new(10);
        let id = store.add_ext(
            "Deploy?".into(),
            None,
            NotificationSeverity::Info,
            NotificationProvenance::default(),
            crate::store::Ask::default(),
            None,
            None,
        );
        (store, id)
    }

    #[test]
    fn spent_question_placements_accumulate_per_recipient_and_never_duplicate() {
        let (mut store, id) = one_record();
        assert!(store.remember_channel_placement(&id, "telegram", "5:9"));
        assert!(store.remember_channel_placement(&id, "telegram", "6:9"));
        assert!(store.remember_channel_placement(&id, "telegram", "5:9"));
        assert_eq!(store.channel_placements(&id).len(), 2);
    }

    #[test]
    fn spent_question_a_record_nobody_stored_holds_no_placement() {
        let (mut store, _) = one_record();
        assert!(!store.remember_channel_placement("no-such-record", "telegram", "5:9"));
        assert!(store.channel_placements("no-such-record").is_empty());
    }

    #[test]
    fn placement_cap_keeps_existing_callback_authority() {
        let (mut store, id) = one_record();
        for index in 0..MAX_PLACEMENTS_PER_NOTIFICATION {
            assert!(store.remember_channel_placement(&id, "telegram", &index.to_string()));
        }
        assert!(!store.remember_channel_placement(&id, "telegram", "overflow"));
        assert!(store.remember_channel_placement(&id, "telegram", "0"));
        assert_eq!(
            store.channel_placements(&id).len(),
            MAX_PLACEMENTS_PER_NOTIFICATION
        );
    }

    #[test]
    fn spent_question_is_owed_only_once_an_answer_stands() {
        let mut store = NotificationStore::new(10);
        let id = store.add_ext(
            "Deploy?".into(),
            None,
            NotificationSeverity::Info,
            NotificationProvenance {
                tab_id: Some("tab-asking".into()),
                ..Default::default()
            },
            crate::store::Ask::offering(Some(adopt_caller_actions(
                answer_actions(&["Ship it".to_string(), "Hold".to_string()]).expect("legal set"),
            ))),
            None,
            Some(crate::push::NotifyLevel::ActionNeeded),
        );
        store.remember_channel_placement(&id, "telegram", "5:9");
        assert!(
            store.spent_question(&id).is_none(),
            "an open question is not spent"
        );

        store.record_answer(&id, "Ship it");
        let spent = store
            .spent_question(&id)
            .expect("an answered question is spent");
        let rewrite = spent.message_for(BOUNDS);
        assert!(rewrite.text.contains("Ship it"));
        assert!(!rewrite.offers_choices());
        assert_eq!(spent.placements.len(), 1);
    }

    #[test]
    fn a_closed_question_names_only_an_answer_that_took_effect() {
        for delivered in [false, true] {
            let mut store = NotificationStore::new(10);
            let id = store.add_ext(
                "Deploy?".into(),
                None,
                NotificationSeverity::Info,
                NotificationProvenance {
                    tab_id: Some("tab-asking".into()),
                    ..Default::default()
                },
                crate::store::Ask::offering(Some(adopt_caller_actions(
                    answer_actions(&["Ship it".to_string(), "Hold".to_string()])
                        .expect("legal set"),
                ))),
                None,
                Some(crate::push::NotifyLevel::ActionNeeded),
            );
            store.remember_channel_placement(&id, "telegram", "5:9");
            store.record_answer(&id, "Ship it");
            if delivered {
                store.mark_answer_delivered(&id);
            }
            store.resolve_id(&id);
            let text = store.spent_question(&id).unwrap().message_for(BOUNDS).text;
            assert_eq!(text.contains("Ship it"), delivered);
            assert!(text.contains("Deploy?"));
        }
    }
}
