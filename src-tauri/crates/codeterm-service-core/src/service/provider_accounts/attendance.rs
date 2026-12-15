//! Whether a person is at the launched tab, decided from host facts about the launch.

use super::super::spawn::{SpawnTabSpec, TabCommand, TabVisibility};
use super::super::unattended_launch::LaunchPurpose;
use super::super::{ServiceContext, SpawnAgentParams};
use crate::multiplexer::types::TabAudience;

/// What a launch does when its account is merely signed out.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WhenSignedOut {
    /// The tab opens on that account and shows its own sign-in.
    OpenTab,
    /// Nobody would see the sign-in, so the launch is refused instead of waiting.
    Refuse,
    /// As `Refuse`, for a path too hot to wait: the credentials are checked for the next call.
    RefuseWithoutWaiting,
}

pub(crate) fn for_params(svc: &ServiceContext, params: &SpawnAgentParams) -> WhenSignedOut {
    let mux = svc.mux.read();
    decide(params, |id| {
        mux.get_tab(id).map(|tab| {
            tab.agent_type
                .as_deref()
                .is_some_and(|agent| !agent.is_empty())
        })
    })
}

pub(crate) fn for_spec(svc: &ServiceContext, spec: &SpawnTabSpec) -> WhenSignedOut {
    if !matches!(spec.visibility, TabVisibility::Visible)
        || !matches!(spec.audience, TabAudience::User)
    {
        return WhenSignedOut::Refuse;
    }
    spec.chatbackend_launch
        .as_ref()
        .map_or(WhenSignedOut::OpenTab, |launch| {
            for_params(svc, &launch.params)
        })
}

/// Whether a person opens this chat to talk to it, so it starts on the settings they know.
pub(crate) fn opens_personal_chat(svc: &ServiceContext, params: &SpawnAgentParams) -> bool {
    for_params(svc, params) == WhenSignedOut::OpenTab && !is_worker(params.role.as_deref())
}

/// [`opens_personal_chat`] for a tab spec, which may carry no launch parameters.
pub(crate) fn spec_opens_personal_chat(svc: &ServiceContext, spec: &SpawnTabSpec) -> bool {
    if for_spec(svc, spec) != WhenSignedOut::OpenTab {
        return false;
    }
    if let Some(launch) = spec.chatbackend_launch.as_ref() {
        return launch.agent.launch_purpose == LaunchPurpose::Agent
            && !is_worker(launch.params.role.as_deref());
    }
    let TabCommand::Agent(agent) = &spec.command else {
        return true;
    };
    agent.launch_purpose == LaunchPurpose::Agent
        && agent.worker_id.is_none()
        && opens_personal_chat(
            svc,
            &SpawnAgentParams {
                role: agent.role.clone(),
                spawned_by_tab_id: agent.spawned_by_tab_id.clone(),
                creator_tab_id: spec.creator_tab_id.clone(),
                ..Default::default()
            },
        )
}

fn is_worker(role: Option<&str>) -> bool {
    role.is_some_and(|role| role.eq_ignore_ascii_case("worker"))
}

/// `agent_tab` answers whether a local tab runs an agent; `None` means no such local tab.
fn decide(params: &SpawnAgentParams, agent_tab: impl Fn(&str) -> Option<bool>) -> WhenSignedOut {
    let unattended = !matches!(params.audience, TabAudience::User)
        || params.neighbor_authority.is_some()
        || params.plan_task.is_some()
        || params.task_id.is_some()
        || params.task_launch_authority.is_some()
        || params.remote_task_binding.is_some();
    if unattended {
        return WhenSignedOut::Refuse;
    }
    if params.user_created {
        return WhenSignedOut::OpenTab;
    }
    // A launching tab this machine does not know is an agent on a paired peer.
    let launched_by_agent = [&params.spawned_by_tab_id, &params.creator_tab_id]
        .into_iter()
        .flatten()
        .any(|id| agent_tab(id).unwrap_or(true));
    if launched_by_agent {
        WhenSignedOut::Refuse
    } else {
        WhenSignedOut::OpenTab
    }
}

#[cfg(test)]
mod tests;
