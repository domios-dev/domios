use super::*;

impl ServiceContext {
    pub fn expire_notifications(&self, now: u64) {
        let Some(expired) = self
            .notif
            .try_lock()
            .map(|mut store| store.expire_retained(now))
        else {
            return;
        };
        if expired.is_empty() {
            return;
        }
        for (id, spent) in expired {
            if let Some(question) = spent {
                self.spend_on_channels(&id, &question);
            }
            self.notify_event("notification-cleared", serde_json::json!({"id": id}));
        }
        self.reconcile_notification_questions();
    }

    pub fn clear_notifications(&self, id: Option<&str>) {
        let spent = self.notif.lock().clear_resolved(id);
        for (id, question) in spent {
            if let Some(question) = question {
                self.spend_on_channels(&id, &question);
            }
            self.notify_event("notification-cleared", serde_json::json!({"id": id}));
        }
        self.reconcile_notification_questions();
    }

    pub fn resolve_notification(&self, id: &str, caller: Option<&str>) -> Result<(), String> {
        self.notif.lock().resolve_question(id, caller)?;
        self.announce_resolved(&[id.to_owned()]);
        self.reconcile_notification_questions();
        Ok(())
    }

    /// The one record a runtime request leaves in the bell and on the channels.
    pub(crate) fn notify_runtime_prompt(
        &self,
        tab_id: &str,
        title: String,
        body: String,
        actions: Vec<codeterm_notification_core::contract::NotificationAction>,
        level: Option<crate::notification::push::NotifyLevel>,
        event_key: String,
    ) -> String {
        let (id, _) = self.create_notification_actions_reported(
            title,
            Some(body),
            Some("warning"),
            Ask::about(TabCondition::AgentQuestion, Some(actions)),
            Some(true),
            NotificationOrigin::local_tab(tab_id.into()),
            PushIntent {
                level,
                event_key: Some(event_key),
            },
            None,
        );
        id
    }

    pub(crate) fn close_runtime_prompt_notice(&self, id: &str) {
        let closed = self.notif.lock().resolve_id(id);
        if closed {
            self.announce_resolved(&[id.to_owned()]);
        }
    }

    /// Rewrites the messages of questions that a restart ended, now that a channel can.
    pub(crate) fn close_ended_questions(&self) {
        let ended = self.notif.lock().take_ended_questions();
        self.announce_resolved(&ended);
    }

    pub fn reconcile_notification_questions(&self) {
        let Ok(now) = self.curator_now() else { return };
        let ids = match crate::service::curator_runtime::curator_bootstrap_ids(&self.plan_store) {
            Ok(ids) => ids,
            Err(error) => {
                log::error!("[curator] notification selection: {error}");
                return;
            }
        };
        for id in ids {
            if let Err(error) = self.orchestration().reconcile_curator_id(&id, now) {
                log::error!("[curator] notification reconciliation {id}: {error}");
            }
        }
    }
}
