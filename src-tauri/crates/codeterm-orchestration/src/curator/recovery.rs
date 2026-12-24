use super::*;
use codeterm_service_core::multiplexer::types::TabCloseReason;
use codeterm_service_core::service::agent_pad::AgentPad;
use std::path::Path;

#[derive(Default)]
pub(super) struct PendingFinish(pub parking_lot::Mutex<std::collections::BTreeSet<String>>);

pub(super) fn is_orphan(run: Option<&CuratorRun>, tab: &str) -> bool {
    match run {
        None => true,
        Some(run) => run.tab_id.as_deref().is_some_and(|owner| owner != tab),
    }
}

fn binding_matches(
    session: Option<&str>,
    nonce: Option<&str>,
    reported: Option<&str>,
    caller_session: Option<&str>,
    caller_nonce: Option<&str>,
) -> bool {
    match (session, nonce, reported, caller_nonce) {
        (Some(session), Some(nonce), Some(reported), Some(caller_nonce)) => {
            caller_session.is_none_or(|value| value == session)
                && nonce == caller_nonce
                && reported == nonce
        }
        _ => false,
    }
}

pub(super) fn caller_binding(
    service: &ServiceContext,
    caller: &AuthenticatedPlanCaller,
) -> Result<(String, String), String> {
    let id = caller.tab_id.as_deref().ok_or("Curator tab required")?;
    let tab = service
        .mux
        .read()
        .get_tab(id)
        .cloned()
        .ok_or("Curator tab absent")?;
    if tab.role_profile.as_deref() != Some("curator") {
        return Err("Curator tab required".into());
    }
    if !binding_matches(
        tab.agent_session_id.as_deref(),
        tab.session_binding_nonce.as_deref(),
        tab.reported_session_binding_nonce.as_deref(),
        caller.session_id.as_deref(),
        caller.binding_nonce.as_deref(),
    ) {
        return Err("Curator session binding changed".into());
    }
    let team = tab.team_id.as_deref().ok_or("Curator Team required")?;
    let plan = service
        .plan_store
        .plan_id_for_team(team)
        .ok_or("Curator plan absent")?;
    Ok((plan, id.into()))
}

fn record_note_committed(
    service: &ServiceContext,
    plan: &str,
    tab: &str,
    text: &str,
    now: u64,
) -> Result<bool, String> {
    let marker = format!("curator-recovery-{tab}");
    if service
        .plan_store
        .curator_recovery_exists(plan, &marker)
        .map_err(|error| error.to_string())?
    {
        return Ok(false);
    }
    service
        .plan_store
        .edit_curator_round(plan, now, |rows| {
            rows.append_recovered_note(tab, text, now);
            Ok(())
        })
        .map_err(|error| error.to_string())?;
    Ok(true)
}

pub(super) fn record_note(
    service: &ServiceContext,
    plan: &str,
    tab: &str,
    text: &str,
    now: u64,
) -> Result<(), String> {
    if record_note_committed(service, plan, tab, text, now)? {
        service.emit_committed_plan_changed(plan);
    }
    Ok(())
}

pub(super) fn recover_pad_without_emit(
    service: &ServiceContext,
    plan: &str,
    tab: &str,
    now: u64,
) -> Result<bool, String> {
    let path = service
        .data_dir()
        .join("runtime")
        .join("agent-pads")
        .join(tab);
    if !path.try_exists().map_err(|error| error.to_string())? {
        return Ok(false);
    }
    let pad = AgentPad::open(service.data_dir(), tab)?;
    let note = pad.path().join("note.md");
    if !note.try_exists().map_err(|error| error.to_string())? {
        return Ok(false);
    }
    let text = pad.read_utf8(Path::new("note.md"))?;
    record_note_committed(service, plan, tab, &text, now)
}

pub(super) fn recover_pad(
    service: &ServiceContext,
    plan: &str,
    tab: &str,
    now: u64,
) -> Result<(), String> {
    if recover_pad_without_emit(service, plan, tab, now)? {
        service.emit_committed_plan_changed(plan);
    }
    Ok(())
}

pub(super) fn close_orphan(service: &ServiceContext, plan: &str, tab: &str) -> Result<(), String> {
    let snapshot = service
        .mux
        .read()
        .get_tab(tab)
        .cloned()
        .ok_or("Curator tab absent")?;
    let team = snapshot.team_id.as_deref().ok_or("Curator Team required")?;
    if snapshot.role_profile.as_deref() != Some("curator")
        || service.plan_store.plan_id_for_team(team).as_deref() != Some(plan)
    {
        return Err("Curator Team binding changed".into());
    }
    service.close_tab_with_precondition(tab, TabCloseReason::AgentRunEnded, |mux, id| {
        let current = mux.get_tab(id).ok_or("Curator tab absent")?;
        if current.team_id != snapshot.team_id
            || current.role_profile != snapshot.role_profile
            || current.agent_session_id != snapshot.agent_session_id
            || current.session_binding_nonce != snapshot.session_binding_nonce
        {
            return Err("Curator tab identity changed".into());
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests;
