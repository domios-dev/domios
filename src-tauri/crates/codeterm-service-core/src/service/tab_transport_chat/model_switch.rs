use super::ServiceContext;
use crate::agent::provider::{ModelAvailability, ModelSwitchMode};
use crate::multiplexer::types::{SessionModelIdentity, TabBacking};
use crate::service::agent_lifecycle::{
    ModelSwitchConfirmation, ModelSwitchError, ModelSwitchEvidence, ModelSwitchOutcome,
};
use crate::service::spawn::{spawn_model_catalogue, InvalidModelError};
use crate::service::MuxEmitCause;

impl ServiceContext {
    pub(super) fn record_chatbackend_model_switch(
        &self,
        tab_id: &str,
        plugin_id: &str,
        session_id: &str,
        binding_nonce: &str,
        model: &str,
    ) {
        let updated = {
            let mut mux = self.mux.write();
            match mux.get_tab_mut(tab_id) {
                Some(tab)
                    if tab.session_binding_nonce.as_deref() == Some(binding_nonce)
                        && matches!(
                            &tab.backing,
                            TabBacking::ChatBackend {
                                plugin_id: bound_plugin,
                                session_id: bound_session,
                            } if bound_plugin == plugin_id && bound_session == session_id
                        ) =>
                {
                    let model = model.to_string();
                    tab.agent_requested_model = Some(model.clone());
                    tab.agent_session_model = Some(model.clone());
                    tab.agent_provider_resolved_model = Some(model.clone());
                    tab.agent_session_model_identity = Some(SessionModelIdentity {
                        session_id: session_id.to_string(),
                        session_binding_nonce: binding_nonce.to_string(),
                        launch_report: None,
                        model_switch_turn_confirmed: true,
                    });
                    tab.restorable_launch.requested_model = Some(model);
                    tab.pending_model_selection = None;
                    tab.pending_model_switch_observation = None;
                    tab.model_identity_mismatch = None;
                    tab.model_fallback = None;
                    true
                }
                _ => false,
            }
        };
        if updated {
            self.emit_state_changed(MuxEmitCause::Model);
            self.request_curator_reconcile_for_tab(tab_id);
        }
    }

    pub fn chatbackend_model_switch_tab(&self, tab_id: &str) -> Option<String> {
        let (resolved, plugin_id) = {
            let mux = self.mux.read();
            let resolved = mux.resolve_tab_id(tab_id)?;
            let tab = mux.get_tab(&resolved)?;
            let TabBacking::ChatBackend { plugin_id, .. } = &tab.backing else {
                return None;
            };
            (resolved, plugin_id.clone())
        };
        (!crate::service::agent_runtime::engine::requested(self, &plugin_id)).then_some(resolved)
    }

    pub fn switch_chatbackend_tab_model(
        &self,
        tab_id: &str,
        requested: &str,
        effort: Option<&str>,
    ) -> Result<ModelSwitchOutcome, ModelSwitchError> {
        let (resolved_tab, frozen) = {
            let mux = self.mux.read();
            let resolved = mux
                .resolve_tab_id(tab_id)
                .ok_or_else(|| ModelSwitchError::NotFound(format!("Tab {tab_id} not found")))?;
            let frozen = mux.get_tab(&resolved).is_some_and(|tab| tab.frozen);
            (resolved, frozen)
        };
        if frozen {
            self.wake_frozen_tab(&resolved_tab)
                .map_err(ModelSwitchError::RuntimeControlRefused)?;
        }
        self.chatbackend_reopen_if_restored(&resolved_tab)
            .map_err(ModelSwitchError::RuntimeControlRefused)?;

        let (plugin_id, session_id, previous_model) = {
            let mux = self.mux.read();
            let tab = mux
                .get_tab(&resolved_tab)
                .ok_or_else(|| ModelSwitchError::NotFound(format!("Tab {tab_id} not found")))?;
            let (plugin_id, session_id) = match &tab.backing {
                TabBacking::ChatBackend {
                    plugin_id,
                    session_id,
                } => (plugin_id.clone(), session_id.clone()),
                _ => {
                    return Err(ModelSwitchError::NotSwitchable(
                        "Tab is not backed by a chatBackend session".into(),
                    ))
                }
            };
            let previous = tab
                .agent_session_model
                .clone()
                .or_else(|| tab.agent_provider_resolved_model.clone())
                .or_else(|| tab.agent_requested_model.clone());
            (plugin_id, session_id, previous)
        };

        let provider = self.chatbackend_registry.get(&plugin_id).ok_or_else(|| {
            if self.agent_registry.provider_arc(&plugin_id).is_some() {
                ModelSwitchError::NotSwitchable(
                    "Provider session is transitioning; retry once ready".into(),
                )
            } else {
                ModelSwitchError::NotSwitchable(super::removed_chatbackend_error(&plugin_id))
            }
        })?;
        let mechanism = provider.model_switch();
        if mechanism == ModelSwitchMode::Unsupported {
            return Err(ModelSwitchError::Unsupported {
                provider: plugin_id,
            });
        }

        let normalized = spawn_model_catalogue::normalize_requested_model(&plugin_id, requested);
        let descriptor = self.chatbackend_registry.descriptor(&plugin_id);
        let available_models = descriptor
            .as_ref()
            .map(|descriptor| descriptor.available_models.as_slice())
            .unwrap_or(&[]);
        let valid_model_ids = || {
            available_models
                .iter()
                .filter(|model| model.availability() != ModelAvailability::Unavailable)
                .map(|model| model.id.clone())
                .collect::<Vec<_>>()
        };
        if normalized.is_empty() {
            return Err(ModelSwitchError::InvalidModel(InvalidModelError {
                provider_id: plugin_id,
                requested_model: requested.trim().to_string(),
                valid_model_ids: valid_model_ids(),
                provider_mismatch: None,
                ambiguous_providers: Vec::new(),
                unavailable_reason: None,
            }));
        }
        let target_model = if available_models.is_empty() {
            normalized
        } else {
            let matched =
                spawn_model_catalogue::find_catalogue_model(&normalized, available_models)
                    .filter(|model| model.availability() != ModelAvailability::Unavailable);
            match matched {
                Some(model) => model.id.clone(),
                None => {
                    return Err(ModelSwitchError::InvalidModel(InvalidModelError {
                        provider_id: plugin_id,
                        requested_model: normalized,
                        valid_model_ids: valid_model_ids(),
                        provider_mismatch: None,
                        ambiguous_providers: Vec::new(),
                        unavailable_reason: None,
                    }));
                }
            }
        };

        if let Some(effort) = effort.map(str::trim).filter(|value| !value.is_empty()) {
            return Err(ModelSwitchError::UnsupportedReasoningEffort {
                model: target_model,
                requested: effort.to_string(),
                supported: Vec::new(),
            });
        }

        let info = self
            .chatbackend_set_model(&plugin_id, &session_id, &target_model)
            .map_err(|error| {
                if error.to_ascii_lowercase().contains("session is busy") {
                    ModelSwitchError::RuntimeBusy
                } else {
                    ModelSwitchError::RuntimeControlRefused(error)
                }
            })?;
        let confirmed = info
            .model
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| target_model.clone());
        Ok(ModelSwitchOutcome {
            tab_id: resolved_tab,
            provider: plugin_id,
            session_id,
            restart: None,
            mechanism,
            fallback_reason: None,
            previous_model,
            requested_model: target_model,
            launched_model: confirmed.clone(),
            confirmation_detail: None,
            confirmation: ModelSwitchConfirmation::Observed {
                model: confirmed,
                evidence: ModelSwitchEvidence::LiveSessionRecord,
            },
            control_changes: Vec::new(),
        })
    }
}

#[cfg(test)]
mod tests;
