use codeterm_service_core::service::ServiceState;
use codeterm_types::{
    native_host::{NativeHostCompletion, NativeHostOperation, NativeHostResult},
    native_update::{
        apply::{NativeUpdateApplyOptions, NativeUpdateApplyPhase as Phase},
        NativeUpdateRequest, NativeUpdateResult,
    },
};
use codeterm_update::{
    application_host::{async_trait, ApplicationHost},
    apply::{ApplyOptions, ApplyResult},
    UpdatePhase, UpdateStateHandle,
};
use parking_lot::RwLock;
use std::sync::Arc;

type Endpoint = crate::native_host::NativeHostEndpoint<NativeUpdateRequest, NativeUpdateResult>;
pub(crate) type NativeEndpointSlot = Arc<RwLock<Option<Endpoint>>>;

pub(crate) struct NativeApplicationHost {
    pub native: NativeEndpointSlot,
    pub service: ServiceState,
    pub update_state: UpdateStateHandle,
}

#[async_trait]
impl ApplicationHost for NativeApplicationHost {
    fn available(&self) -> bool {
        self.native
            .read()
            .as_ref()
            .is_some_and(|endpoint| endpoint.connection().is_some())
    }

    fn restart(&self) -> Result<(), String> {
        Err("native_capability_unavailable".into())
    }
    fn exit(&self, _: i32) -> Result<(), String> {
        Err("native_capability_unavailable".into())
    }
    async fn copy_image_to_clipboard(&self, _: String) -> Result<(), String> {
        Err("native_capability_unavailable".into())
    }
    async fn check_and_apply(&self, options: ApplyOptions) -> Result<ApplyResult, String> {
        let endpoint = self
            .native
            .read()
            .clone()
            .ok_or("native_capability_unavailable")?;
        let connection = endpoint
            .connection()
            .ok_or("native_capability_unavailable")?;
        let request = endpoint.update_request();
        let operation_id = request.operation_id;
        let service = self.service.clone();
        let continue_tab = options.continue_tab_id;
        let tab = tokio::task::spawn_blocking(move || {
            let registered = register_update_continuation(&service, continue_tab.as_deref())?;
            codeterm_commands::update::shutdown::persist_session(&service)?;
            Ok::<_, String>(continue_tab.filter(|_| registered))
        })
        .await
        .map_err(|e| e.to_string())??;
        let mut withdraw = false;
        let outcome = async {
            let mut completion = endpoint
                .request_update_on_connection(
                    &connection,
                    NativeHostOperation::NativeUpdate {
                        request,
                        apply: Some(NativeUpdateApplyOptions {
                            channel: options.channel,
                            manifest_url: options.manifest_url,
                            initiating_tab_id: options.initiating_tab_id,
                        }),
                    },
                )
                .await;
            let mut sequence = 0;
            loop {
                let result = match completion {
                    NativeHostCompletion::Completed(NativeHostResult::NativeUpdateApply(
                        result,
                    )) => result,
                    NativeHostCompletion::Rejected(reason) => {
                        withdraw = sequence == 0;
                        return Err(admission_error(reason));
                    }
                    NativeHostCompletion::Uncertain(reason) => {
                        log::warn!("[native-update] outcome uncertain: {reason:?}");
                        return Err(
                            "native update outcome uncertain; execution will not be replayed"
                                .into(),
                        );
                    }
                    _ => return Err("invalid native updater reply".into()),
                };
                if result.operation_id != operation_id
                    || result.connection != connection
                    || result.sequence <= sequence
                {
                    return Err("invalid native updater operation or sequence".into());
                }
                sequence = result.sequence;
                if let Some(outcome) = terminal_outcome(&result.phase) {
                    withdraw = !matches!(result.phase, Phase::Relaunching);
                    return outcome;
                }
                match result.phase {
                    Phase::Admitted => self.update_state.lock().set_phase(UpdatePhase::Checking),
                    Phase::Downloading => {
                        self.update_state.lock().set_phase(UpdatePhase::Downloading)
                    }
                    Phase::Applying => self.update_state.lock().set_phase(UpdatePhase::Applying),
                    _ => {}
                }
                completion = endpoint
                    .request_update_on_connection(
                        &connection,
                        NativeHostOperation::ObserveNativeUpdate {
                            operation_id,
                            after_sequence: sequence,
                        },
                    )
                    .await;
            }
        }
        .await;
        if withdraw {
            let service = self.service.clone();
            tokio::task::spawn_blocking(move || {
                if let Some(tab) = tab {
                    service.withdraw_turn_resume_request(
                        &tab,
                        &tab,
                        codeterm_service_core::service::turn_resume::DEFAULT_CONTINUE,
                    )?;
                    codeterm_commands::update::shutdown::persist_session(&service)?;
                }
                Ok::<_, String>(())
            })
            .await
            .map_err(|e| e.to_string())??;
        }
        outcome
    }
}

fn register_update_continuation(
    service: &codeterm_service_core::service::ServiceContext,
    tab_id: Option<&str>,
) -> Result<bool, String> {
    use codeterm_service_core::service::turn_resume::{DEFAULT_CONTINUE, DISABLED};

    let Some(tab_id) = tab_id else {
        return Ok(false);
    };
    let bound_agent = service
        .mux
        .read()
        .get_tab(tab_id)
        .is_some_and(|tab| tab.agent_type.is_some() && tab.agent_session_id.is_some());
    if !bound_agent {
        return Ok(false);
    }
    match service.request_turn_resume_for_caller(tab_id, tab_id, DEFAULT_CONTINUE) {
        Ok(()) => Ok(true),
        Err(reason) if reason == DISABLED || reason == "no_agent_session" => Ok(false),
        Err(reason) => Err(reason),
    }
}

fn admission_error(reason: codeterm_types::native_host::NativeHostRejection) -> String {
    match reason {
        codeterm_types::native_host::NativeHostRejection::UpdateAdmission { reason } => {
            reason.error()
        }
        // The install failure classifier reads this phrase and offers a relaunch.
        codeterm_types::native_host::NativeHostRejection::NotAttached => {
            "the native host is unavailable".into()
        }
        other => {
            log::warn!("[native-update] refused by the host: {other:?}");
            "The update was not started. Restart Domios, then update again.".into()
        }
    }
}

fn terminal_outcome(phase: &Phase) -> Option<Result<ApplyResult, String>> {
    match phase {
        Phase::NoUpdate => Some(Ok(ApplyResult::NoUpdate)),
        Phase::Failed { message } => Some(Err(message.clone())),
        Phase::Relaunching => Some(Ok(ApplyResult::Restarting)),
        Phase::Verified { .. } => Some(Err(
            "unexpected replacement result on the predecessor connection".into(),
        )),
        _ => None,
    }
}

#[cfg(test)]
mod tests;
