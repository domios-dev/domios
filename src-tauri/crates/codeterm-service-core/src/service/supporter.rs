pub use codeterm_supporter::*;
use std::sync::Arc;
pub mod registry;

pub fn runtime_with_notifications(svc: &super::ServiceContext) -> Arc<SupporterRuntime> {
    let runtime = runtime();
    // Hold Weak handles in the process-global SupporterRuntime so shutdown or
    // in-process restarts never keep an old ServiceContext or its DB files open.
    let mux = Arc::downgrade(&svc.mux);
    let ui = Arc::downgrade(&svc.ui);
    let title_mux = Arc::downgrade(&svc.mux);
    runtime.attach_tab_titles(Arc::new(move |tab| {
        title_mux
            .upgrade()
            .and_then(|mux| mux.read().get_tab(tab).map(|tab| tab.title.clone()))
    }));
    runtime.attach_visibility(
        Arc::new(move |tab| {
            mux.upgrade()
                .and_then(|mux| mux.read().get_tab(tab).and_then(|tab| tab.team_id.clone()))
        }),
        Arc::new(move |event| {
            if let Some(ui) = ui.upgrade() {
                ui.emit(
                    "supporter-journal-appended",
                    serde_json::to_value(event).unwrap_or_default(),
                );
            }
        }),
    );
    let notif = Arc::downgrade(&svc.notif);
    runtime.attach_alert_sink(Arc::new(move |alert| {
        if let Some(notif) = notif.upgrade() {
            super::notification::log_system_notice_in_store(
                &notif,
                alert.title,
                None,
                Some(
                    if alert.level == codeterm_notification_core::contract::NotifyLevel::Failure {
                        "error"
                    } else {
                        "warning"
                    },
                ),
            );
        }
    }));
    runtime
}

pub fn activity_status(runtime: &SupporterRuntime, cap: usize) -> responses::SupporterActivity {
    runtime.status(cap)
}

pub fn observation_scheduler_status() -> responses::SupporterObservationScheduler {
    super::supporter_tab_state::scheduler::status()
}
