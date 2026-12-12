use super::{ServiceContext, SpawnAgentParams};

fn next_fork_title(source: &str, existing: &[&str]) -> String {
    let base = format!("{source} Fork");
    let mut candidate = base.clone();
    let mut number = 2;
    while existing.contains(&candidate.as_str()) {
        candidate = format!("{base} ({number})");
        number += 1;
    }
    candidate
}

#[derive(Debug, serde::Serialize)]
pub struct ForkResult {
    pub tab_id: String,
    pub source_tab_id: String,
    pub source_session_id: String,
    pub session_id: Option<String>,
    pub binding_pending: bool,
}
impl ServiceContext {
    pub(crate) fn name_fork_tab(&self, tab_id: &str, source_title: &str) -> Result<(), String> {
        {
            let mut mux = self.mux.write();
            let titles: Vec<_> = mux.all_tabs().map(|tab| tab.title.as_str()).collect();
            let title = next_fork_title(source_title, &titles);
            // Host-generated fork names use the title model, outside the CLI's one-word contract.
            mux.rename_tab(tab_id, &title)?;
        }
        self.emit_state_changed(super::MuxEmitCause::Title);
        super::session_persist::persist_session_after_mutation(
            self,
            super::session_persist::SessionPersistUrgency::Prompt,
        )?;
        Ok(())
    }

    pub fn agent_fork(&self, source_tab: &str) -> Result<ForkResult, String> {
        self.agent_fork_at_cursor(source_tab, None, None, None, None, None)
    }

    pub fn agent_fork_at_cursor(
        &self,
        source_tab: &str,
        cursor: Option<&str>,
        expected_session_id: Option<&str>,
        expected_account_id: Option<&str>,
        expected_launch_profile: Option<&str>,
        expected_installation_id: Option<&str>,
    ) -> Result<ForkResult, String> {
        let (source, workspace) = {
            let mux = self.mux.read();
            let source = mux
                .get_tab(source_tab)
                .cloned()
                .ok_or("source tab not found")?;
            let workspace = mux
                .snapshot()
                .workspaces
                .into_iter()
                .find(|workspace| workspace.tabs.contains(&source.id))
                .map(|workspace| workspace.id);
            (source, workspace)
        };
        let provider = source
            .agent_type
            .as_deref()
            .ok_or("source tab has no provider")?;
        let session = source
            .agent_session_id
            .as_deref()
            .filter(|id| !id.is_empty())
            .ok_or("source tab has no verified session")?;
        let cwd = source
            .cwd
            .as_deref()
            .filter(|path| !path.is_empty())
            .ok_or("source session working directory is unavailable")?;

        if let Some(expected) = expected_session_id {
            if expected != session {
                return Err(format!(
                    "session_mismatch: expected session '{expected}', source tab is bound to '{session}'"
                ));
            }
        }
        if let Some(expected) = expected_account_id {
            let actual = source
                .restorable_launch
                .account_id
                .as_deref()
                .unwrap_or("default");
            if expected != actual {
                return Err(format!(
                    "account_mismatch: expected account '{expected}', source tab belongs to '{actual}'"
                ));
            }
        }
        if let Some(expected) = expected_launch_profile {
            let actual = super::agent_runtime::launch_profile::of_tab(&source);
            if actual.as_deref() != Some(expected) {
                return Err(format!(
                    "profile_mismatch: expected launch profile '{expected}', source tab profile differs"
                ));
            }
        }
        if let Some(expected) = expected_installation_id {
            let actual = super::agent_runtime::login::local_installation_id(self);
            if actual.as_deref() != Some(expected) {
                return Err(format!(
                    "installation_mismatch: expected installation '{expected}', host installation differs"
                ));
            }
        }

        let is_runtime_tab = matches!(
            source.backing,
            crate::multiplexer::types::TabBacking::ChatBackend { .. }
        ) && super::agent_runtime::requested_for_tab(self, &source.id);

        if let Some(raw_cursor) = cursor {
            if !is_runtime_tab
                || !super::agent_runtime::thread_history::supports_session_fork(&source.id)
            {
                return Err(
                    "cursor_fork_unsupported: verified assistant-cursor branching requires an active forking runtime"
                        .into(),
                );
            }
            let live_session = super::agent_runtime::engine::for_tab(&source.id)
                .ok_or("Runtime session unavailable")?;
            let current_binding = {
                let context = live_session.context.lock();
                if context.active_turn_id.is_some() || !context.active_turns.is_empty() {
                    return Err("An active source thread cannot be forked".into());
                }
                let bound_thread = context
                    .thread_id
                    .clone()
                    .ok_or("Runtime thread unavailable")?;
                if bound_thread != session {
                    return Err(format!(
                        "session_mismatch: live runtime thread '{bound_thread}' differs from tab session '{session}'"
                    ));
                }
                super::agent_runtime::thread_history::ThreadHistoryBinding {
                    thread_id: bound_thread,
                    binding_nonce: context.binding_nonce.clone(),
                    epoch: context.epoch,
                }
            };
            let store_overlay = super::agent_runtime::session_store::overlay_for_binding(
                source.restorable_launch.session_store.as_ref(),
            )
            .or_else(|| {
                super::agent_runtime::session_store::default_overlay_for_provider(self, provider)
            });
            let session_path =
                codeterm_plugin::provider_account::with_store_environment(store_overlay, || {
                    self.agent_registry
                        .with_provider(provider, |p| p.session_file_path_checked(cwd, session))
                        .transpose()
                })?
                .flatten()
                .ok_or_else(|| {
                    "source_transcript_unavailable: source session transcript is unavailable"
                        .to_string()
                })?;
            let verified = super::tab_chat::fork_history::verify_native_assistant_cursor_in_file(
                &session_path,
                session,
                raw_cursor,
            )?;
            let owner = self.clone();
            let tab = source.id.clone();
            let value = super::agent_runtime::blocking::task(async move {
                super::agent_runtime::thread_history::operate(
                    &owner,
                    &tab,
                    super::agent_runtime::thread_history::ThreadHistoryRequest {
                        action: codeterm_plugin::agent_runtime::RuntimeThreadHistoryAction::Fork,
                        turn_id: verified.cursor_uuid,
                        confirmed: false,
                        binding: Some(current_binding),
                    },
                )
                .await
            })??;
            let forked_tab_id = value["tabId"]
                .as_str()
                .ok_or("Fork did not return a tab id")?
                .to_string();
            let forked_thread_id = value["threadId"].as_str().map(str::to_string);
            return Ok(ForkResult {
                tab_id: forked_tab_id,
                source_tab_id: source.id.clone(),
                source_session_id: session.into(),
                binding_pending: forked_thread_id.is_none(),
                session_id: forked_thread_id,
            });
        }

        if is_runtime_tab {
            if super::agent_runtime::thread_history::supports_session_fork(&source.id) {
                return super::agent_runtime::thread_history::fork_live_session_blocking(
                    self, &source.id,
                );
            }
            return Err(
                "session_fork_unsupported: this provider does not declare session forks".into(),
            );
        }

        let supported = self
            .agent_registry
            .with_provider(provider, |provider| provider.fork_session_args().is_some())
            .unwrap_or(false);
        if !supported {
            if super::agent_runtime::thread_history::supports_session_fork(&source.id) {
                return super::agent_runtime::thread_history::fork_live_session_blocking(
                    self, &source.id,
                );
            }
            return Err(
                "session_fork_unsupported: this provider does not declare session forks".into(),
            );
        }
        let store_overlay = super::agent_runtime::session_store::overlay_for_binding(
            source.restorable_launch.session_store.as_ref(),
        )
        .or_else(|| {
            super::agent_runtime::session_store::default_overlay_for_provider(self, provider)
        });
        let exists =
            codeterm_plugin::provider_account::with_store_environment(store_overlay, || {
                self.agent_registry
                    .with_provider(provider, |provider| {
                        provider.session_exists(cwd, session) == Some(true)
                    })
                    .unwrap_or(false)
            });
        if !exists {
            return Err("source session transcript is unavailable".into());
        }
        let result = self.spawn_agent_sync(SpawnAgentParams {
            agent: Some(provider.into()),
            launch_profile: super::agent_runtime::launch_profile::of_tab(&source),
            workspace_id: workspace,
            cwd: Some(cwd.into()),
            title: Some("Fork".into()),
            description: Some(format!("Fork of tab {}", source.id)),
            resume_session_id: Some(session.into()),
            fork_session: true,
            model: source
                .restorable_launch
                .model
                .clone()
                .or(source.agent_provider_resolved_model.clone()),
            reasoning_effort: source.restorable_launch.resolved_reasoning_effort.clone(),
            activate: Some(true),
            ..Default::default()
        })?;
        self.name_fork_tab(&result.tab_id, &source.title)?;
        let bound = self
            .mux
            .read()
            .get_tab(&result.tab_id)
            .and_then(|tab| tab.agent_session_id.clone());
        Ok(ForkResult {
            tab_id: result.tab_id,
            source_tab_id: source.id.clone(),
            source_session_id: session.into(),
            binding_pending: bound.is_none(),
            session_id: bound,
        })
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn fork_titles_keep_source_and_number_collisions() {
        assert_eq!(super::next_fork_title("Scout", &[]), "Scout Fork");
        assert_eq!(
            super::next_fork_title("Scout", &["Scout Fork"]),
            "Scout Fork (2)"
        );
        assert_eq!(
            super::next_fork_title("Scout", &["Scout Fork", "Scout Fork (2)"]),
            "Scout Fork (3)"
        );
        assert_eq!(super::next_fork_title("Scout Fork", &[]), "Scout Fork Fork");
        assert_eq!(
            super::next_fork_title("Scout", &["Scout Fork", "Scout Fork (3)"]),
            "Scout Fork (2)"
        );
    }

    #[test]
    fn agent_fork_host_intent_cannot_be_injected_through_spawn_json() {
        let params: super::SpawnAgentParams =
            serde_json::from_value(serde_json::json!({"fork_session":true})).unwrap();
        assert!(!params.fork_session);
    }

    #[test]
    fn agent_fork_at_cursor_rejects_mismatched_scope_and_non_runtime_tabs_without_creating_tabs() {
        let (mut mux, tab_id) = crate::multiplexer::state::MultiplexerState::new();
        {
            let tab = mux.get_tab_mut(&tab_id).unwrap();
            tab.agent_type = Some("claude".into());
            tab.agent_session_id = Some("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa".into());
            tab.cwd = Some("/work/project".into());
            tab.restorable_launch.account_id = Some("acct-1".into());
            tab.agent_runtime_config = Some(serde_json::json!({ "launchProfile": "work" }));
        }
        let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
        let before_tabs = fixture.service.mux.read().all_tabs().count();
        let cursor = Some("22222222-2222-4222-8222-222222222222");

        assert!(fixture
            .service
            .agent_fork_at_cursor(
                &tab_id,
                cursor,
                Some("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"),
                None,
                None,
                None,
            )
            .unwrap_err()
            .starts_with("session_mismatch:"));
        assert!(fixture
            .service
            .agent_fork_at_cursor(&tab_id, cursor, None, Some("acct-other"), None, None)
            .unwrap_err()
            .starts_with("account_mismatch:"));
        assert!(fixture
            .service
            .agent_fork_at_cursor(&tab_id, cursor, None, None, Some("personal"), None)
            .unwrap_err()
            .starts_with("profile_mismatch:"));
        assert!(fixture
            .service
            .agent_fork_at_cursor(
                &tab_id,
                cursor,
                None,
                None,
                None,
                Some("inst-mismatch-opaque"),
            )
            .unwrap_err()
            .starts_with("installation_mismatch:"));
        // Non-runtime (PTY) tab rejects cursor fork without creating any child tab.
        assert!(fixture
            .service
            .agent_fork_at_cursor(
                &tab_id,
                cursor,
                Some("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
                Some("acct-1"),
                Some("work"),
                None,
            )
            .unwrap_err()
            .starts_with("cursor_fork_unsupported:"));
        assert_eq!(fixture.service.mux.read().all_tabs().count(), before_tabs);
    }
}
