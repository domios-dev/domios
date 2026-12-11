use super::restore_binding::{
    restore_resumed_attempt_binding, AttemptBindingRestoreResult, AttemptBindingRestoreTarget,
};
use crate::service::hook_session_binding::SessionStartClaim;
use crate::service::plan::{PlanError, TaskRestartQuery};
use crate::service::{AuthenticatedPlanCaller, ServiceContext};

pub(crate) fn restore_attested_resume_attempt(
    service: &ServiceContext,
    tab_id: &str,
    provider: &str,
    session: &str,
    nonce: &str,
    claim: &SessionStartClaim,
    now_ms: u64,
) -> Result<(), PlanError> {
    if !claim.nonce_verified {
        return Ok(());
    }
    let tab = service
        .mux
        .read()
        .get_tab(tab_id)
        .cloned()
        .ok_or(PlanError::TaskNotFound)?;
    if !super::restore_binding::is_current_worker_role(&tab) {
        return Ok(());
    }
    let Some(binding) = tab.task_binding.as_ref() else {
        return Ok(());
    };
    let (Some(plan), Some(task)) = (&binding.plan_id, &binding.task_id) else {
        return Ok(());
    };
    let resume = tab
        .prior_session_binding_nonces
        .last()
        .is_some_and(|entry| {
            entry.nonce == nonce
                && entry.session_id.is_none()
                && entry.resume_target_session_id.as_deref() == Some(session)
        });
    if !resume {
        return Ok(());
    }
    if tab.agent_type.as_deref() != Some(provider)
        || tab.agent_session_id.as_deref() != Some(session)
        || tab.session_binding_nonce.as_deref() != Some(nonce)
        || tab.reported_session_binding_nonce.as_deref() != Some(nonce)
        || crate::agent::provider_identity::ProviderIdentityEvidence::capture(&tab)
            != *claim.identity_evidence()
    {
        return Err(PlanError::Io(
            "resumed task binding attestation changed".into(),
        ));
    }
    let attempts = service
        .plan_store
        .runtime_current_attempt_bindings_projection(tab_id)?;
    let current = match attempts.as_slice() {
        [] => return Ok(()),
        [current]
            if &current.plan_id == plan
                && &current.task_id == task
                && binding
                    .attempt_id
                    .as_ref()
                    .is_none_or(|id| id == &current.attempt_id) =>
        {
            current
        }
        _ => {
            return Err(PlanError::Io(
                "resumed task binding is ambiguous or changed".into(),
            ))
        }
    };
    let detail = service
        .plan_store
        .task_restart_authority_projection(&TaskRestartQuery {
            task_ref: task,
            attempt_id: &current.attempt_id,
            executor_tab_id: tab_id,
            provider,
            session_id: Some(session),
            nonce,
        })?;
    let old = detail.attempt.as_ref().ok_or(PlanError::TaskNotFound)?;
    if old.session_binding_nonce.as_deref() == Some(nonce) {
        return Ok(());
    }
    if old.acknowledged_at.is_none() || old.owner_epoch != detail.owner_epoch {
        return Err(PlanError::Io(
            "resumed task binding has no exact activated owner".into(),
        ));
    }
    let restored = restore_resumed_attempt_binding(
        service,
        AttemptBindingRestoreTarget {
            plan_id: plan,
            task_id: task,
            attempt_id: &current.attempt_id,
            owner_epoch: detail.owner_epoch,
        },
        &AuthenticatedPlanCaller {
            tab_id: Some(tab_id.into()),
            session_id: Some(session.into()),
            binding_nonce: Some(nonce.into()),
        },
        old.session_binding_nonce
            .as_deref()
            .ok_or_else(|| PlanError::Io("resumed task binding source nonce absent".into()))?,
        now_ms,
    )?;
    if matches!(restored, AttemptBindingRestoreResult::Restored(_)) {
        service.emit_committed_plan_changed(plan);
    }
    Ok(())
}

#[cfg(test)]
mod tests;
