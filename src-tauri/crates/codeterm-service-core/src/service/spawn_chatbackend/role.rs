use super::SpawnTabSpec;
use crate::multiplexer::state::MultiplexerState;
use crate::service::general_agent::refuse_parenting_under_general_agent;
use crate::service::orchestrator::skip_local_worker_role;
use crate::service::team_roles::stamp_role_label;
use crate::service::{MuxEmitCause, ServiceContext};

pub(super) fn place_chatbackend_role_kind(
    mux: &mut MultiplexerState,
    tab_id: &str,
    role: &str,
    profile: Option<&str>,
    parent: Option<&str>,
    can_spawn: Option<bool>,
) -> Result<(), String> {
    let (parsed, profile) = ServiceContext::parse_role_kind(role, profile)?;
    mux.set_tab_role_kind(tab_id, parsed, profile.as_deref(), parent)?;
    if let Some(can_spawn) = can_spawn {
        mux.set_can_spawn(tab_id, can_spawn)?;
    }
    Ok(())
}

impl ServiceContext {
    pub(super) fn assign_chatbackend_spawn_role(
        &self,
        tab_id: &str,
        role: &str,
        role_profile: Option<&str>,
        spec: &SpawnTabSpec,
        can_spawn: Option<bool>,
        emit_state_change: bool,
    ) -> Result<(), String> {
        let (parsed, profile) = Self::parse_role_kind(role, role_profile)?;
        let parent = spec.parent_tab_id.as_deref();
        let params = spec
            .chatbackend_launch
            .as_ref()
            .map(|launch| &launch.params);
        if skip_local_worker_role(
            &parsed,
            parent,
            params.and_then(|params| params.report_target_mesh_peer.as_deref()),
        ) {
            self.mux
                .write()
                .set_detached_worker_role(tab_id, profile.as_deref())?;
            if emit_state_change {
                self.emit_state_changed(MuxEmitCause::TabLifecycle);
            }
            return Ok(());
        }
        refuse_parenting_under_general_agent(&self.mux.read(), parent)?;
        if profile.as_deref() == Some(codeterm_types::agent::role_kind::builtins::PLANNER) {
            if let Some(plan_id) = params
                .and_then(|params| params.plan_id.as_deref())
                .filter(|id| !id.trim().is_empty())
            {
                self.place_planner_on_plan(tab_id, plan_id, parent, false)?;
                stamp_role_label(self, tab_id);
                return Ok(());
            }
        }
        if emit_state_change {
            self.set_tab_role_with_profile(tab_id, role, profile.as_deref(), parent, can_spawn)?;
        } else {
            let mut mux = self.mux.write();
            place_chatbackend_role_kind(
                &mut mux,
                tab_id,
                role,
                profile.as_deref(),
                parent,
                can_spawn,
            )?;
        }
        stamp_role_label(self, tab_id);
        Ok(())
    }

    pub(super) fn resolve_chatbackend_team_attachment(
        &self,
        spec: &SpawnTabSpec,
        ws_id: &str,
        role: Option<&str>,
    ) -> Result<crate::service::team_membership::AgentTeamAttachmentResolution, String> {
        if spec.detach_from_team && spec.team_id.is_some() {
            return Err("team_id cannot be combined with detach_from_team".into());
        }
        let inherit_team = spec.visibility == crate::service::spawn::TabVisibility::Visible
            && spec.chatbackend_launch.is_some()
            && role.is_none();
        let mux = self.mux.read();
        if inherit_team {
            crate::service::team_membership::resolve_agent_team_attachment(
                &mux,
                spec.team_id.as_deref(),
                spec.creator_tab_id.as_deref(),
                ws_id,
                spec.detach_from_team,
                false,
            )
        } else {
            crate::service::team_membership::resolve_spawn_attachment(
                &mux,
                spec.team_id.as_deref(),
                spec.creator_tab_id.as_deref(),
                ws_id,
            )
            .map(|attachment| {
                crate::service::team_membership::AgentTeamAttachmentResolution {
                    attachment,
                    warning: None,
                }
            })
        }
    }

    pub(super) fn apply_chatbackend_team_attachment(
        &self,
        attachment: Option<&crate::service::team_membership::TeamAttachment>,
        tab_id: &str,
        explicit_parent_tab_id: Option<&str>,
        rollback_on_error: bool,
        emit_state_change: bool,
    ) -> Result<(), String> {
        let Some(attachment) = attachment else {
            return Ok(());
        };
        let applied = {
            let mut mux = self.mux.write();
            crate::service::team_membership::apply_agent_team_attachment(
                &mut mux,
                attachment,
                tab_id,
                explicit_parent_tab_id,
            )
        };
        if let Err(error) = applied {
            if rollback_on_error {
                self.rollback_provisional_tab_via_close(tab_id);
            }
            if emit_state_change {
                self.emit_state_changed(MuxEmitCause::TabLifecycle);
            }
            return Err(error);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::service::spawn::{TabCommand, TabVisibility};
    use crate::service::test_fixture::ServiceFixture;
    use crate::service::SpawnAgentParams;

    #[test]
    fn chatbackend_team_inheritance_gate_covers_agent_spawn_tab_new_and_hidden_runs() {
        let (mut mux, orchestrator) = MultiplexerState::new();
        mux.set_orchestrator_role(&orchestrator).unwrap();
        let team_id = mux
            .resolve_or_mint_team_for_parent(&orchestrator)
            .unwrap()
            .team_id;
        let ws_id = mux.find_workspace_for_tab(&orchestrator).unwrap();
        let fixture = ServiceFixture::new(mux);

        let agent_spec = SpawnTabSpec::from_agent_params(SpawnAgentParams {
            agent: Some("opaque-backend".into()),
            creator_tab_id: Some(orchestrator.clone()),
            workspace_id: Some(ws_id.clone()),
            ..Default::default()
        });
        let inherited = fixture
            .service
            .resolve_chatbackend_team_attachment(&agent_spec, &ws_id, None)
            .unwrap();
        let attachment = inherited
            .attachment
            .expect("visible roleless agent spawn inherits Team");
        assert_eq!(attachment.team_id, team_id);
        assert!(attachment.inherited);
        assert!(inherited.warning.is_none());

        let roled = fixture
            .service
            .resolve_chatbackend_team_attachment(&agent_spec, &ws_id, Some("Worker"))
            .unwrap();
        assert!(roled.attachment.is_none());
        assert!(roled.warning.is_none());

        let mut hidden_spec = agent_spec.clone();
        hidden_spec.visibility = TabVisibility::Hidden;
        let hidden = fixture
            .service
            .resolve_chatbackend_team_attachment(&hidden_spec, &ws_id, None)
            .unwrap();
        assert!(hidden.attachment.is_none());
        assert!(hidden.warning.is_none());

        let tab_new_spec = SpawnTabSpec {
            workspace_id: Some(ws_id.clone()),
            creator_tab_id: Some(orchestrator),
            visibility: TabVisibility::Visible,
            command: TabCommand::ChatBackend {
                plugin_id: "opaque-backend".into(),
                config: serde_json::Value::Null,
                role: None,
                role_profile: None,
                can_spawn: None,
                watcher: None,
            },
            chatbackend_launch: None,
            ..Default::default()
        };
        let tab_new = fixture
            .service
            .resolve_chatbackend_team_attachment(&tab_new_spec, &ws_id, None)
            .unwrap();
        assert!(tab_new.attachment.is_none());
        assert!(tab_new.warning.is_none());
    }
}
