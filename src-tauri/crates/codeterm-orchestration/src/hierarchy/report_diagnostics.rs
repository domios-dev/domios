use codeterm_service_core::multiplexer::commands::MuxState;
use codeterm_service_core::service::message_gateway::{
    DeliveryClass, MessageBody, MessageOrigin, OutboundMessage,
};
use codeterm_service_core::service::messenger::MessageEnvelope;
use codeterm_service_core::service::ServiceContext;

#[cfg(test)]
pub(crate) fn deliver_refused_report_diagnostic(
    mux: &MuxState,
    reporter_tab_id: &str,
    message: &str,
    deliver: impl FnOnce(&str, MessageEnvelope, &str) -> Result<(), String>,
) -> Result<String, String> {
    deliver_refused_report_diagnostic_with_fallback(mux, reporter_tab_id, None, message, deliver)
}

fn deliver_refused_report_diagnostic_with_fallback(
    mux: &MuxState,
    reporter_tab_id: &str,
    fallback_owner: Option<&str>,
    message: &str,
    deliver: impl FnOnce(&str, MessageEnvelope, &str) -> Result<(), String>,
) -> Result<String, String> {
    let (recipient, reporter_label) = {
        let guard = mux.read();
        let valid_target = |candidate: Option<&str>| {
            candidate
                .map(str::trim)
                .and_then(|id| guard.resolve_tab_id(id))
                .filter(|id| {
                    !id.is_empty() && *id != reporter_tab_id && guard.get_tab(id).is_some()
                })
        };
        guard
            .get_tab(reporter_tab_id)
            .and_then(|tab| {
                let explicit_target = tab
                    .report_target_mesh_peer
                    .as_deref()
                    .filter(|peer| !peer.trim().is_empty())
                    .is_none()
                    .then(|| valid_target(tab.restorable_launch.explicit_report_target.as_deref()))
                    .flatten();
                let recipient = explicit_target
                    .or_else(|| valid_target(tab.parent_tab_id.as_deref()))
                    .or_else(|| valid_target(fallback_owner))
                    .or_else(|| valid_target(tab.report_target_tab_id.as_deref()))
                    .or_else(|| valid_target(tab.spawned_by_tab_id.as_deref()))?;
                Some((recipient, tab.title.clone()))
            })
            .ok_or_else(|| "refused report diagnostic has no live parent tab".to_string())?
    };
    let mut envelope = MessageEnvelope::report(reporter_label, reporter_tab_id);
    envelope.context = Some("report_refused".into());
    let body = format!("REFUSED REPORT DIAGNOSTIC\n{message}");
    deliver(&recipient, envelope, &body)?;
    Ok(recipient)
}

impl HierarchyReportDiagnosticsExt for ServiceContext {
    fn send_refused_report_diagnostic(
        &self,
        reporter_tab_id: &str,
        message: &str,
    ) -> Result<String, String> {
        let binding = self
            .mux
            .read()
            .get_tab(reporter_tab_id)
            .and_then(|tab| tab.task_binding.as_ref())
            .and_then(|binding| Some((binding.plan_id.clone()?, binding.task_id.clone())));
        let plan_owner = binding
            .as_ref()
            .and_then(|(plan_id, _)| self.plan_store.owner_of(plan_id))
            .and_then(|owner| owner.tab_id);
        if let Some((plan_id, Some(task_id))) = binding.as_ref() {
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64;
            if let Ok(true) = self.plan_store.mark_task_waiting_for_orchestrator(
                plan_id,
                task_id,
                reporter_tab_id,
                now_ms,
            ) {
                self.emit_plan_changed(plan_id);
            }
        }
        deliver_refused_report_diagnostic_with_fallback(
            &self.mux,
            reporter_tab_id,
            plan_owner.as_deref(),
            message,
            |recipient, envelope, body| {
                self.gateway
                    .submit(
                        self,
                        OutboundMessage {
                            target: recipient.to_string(),
                            body: MessageBody::Text {
                                body: body.to_string(),
                            },
                            envelope: Some(envelope),
                            class: DeliveryClass::AgentTraffic,
                            origin: MessageOrigin::LocalTab,
                            idempotency_key: None,
                        },
                    )
                    .map(|_| ())
                    .map_err(|error| error.to_string())
            },
        )
    }
}

#[cfg(test)]
#[path = "report_diagnostics/tests.rs"]
mod tests;

pub trait HierarchyReportDiagnosticsExt {
    fn send_refused_report_diagnostic(
        &self,
        reporter_tab_id: &str,
        message: &str,
    ) -> Result<String, String>;
}
