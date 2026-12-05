use crate::multiplexer::state::MultiplexerState;
use crate::multiplexer::types::Tab;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum LaunchOwnership {
    Main,
    FreshSession,
}

#[derive(Default, Debug, PartialEq, Eq)]
pub(super) struct FreshLaunchSelection {
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub preset_args: Vec<String>,
}

pub(super) struct TabModelChoice<'a> {
    pub tab_provider: Option<&'a str>,
    pub requested_model: Option<&'a str>,
    pub restorable_requested_model: Option<&'a str>,
    pub restorable_model: Option<&'a str>,
    pub requested_effort: Option<&'a str>,
    pub restorable_requested_effort: Option<&'a str>,
    pub restorable_resolved_effort: Option<&'a str>,
}

impl<'a> TabModelChoice<'a> {
    pub(super) fn from_tab(tab: &'a Tab) -> Self {
        Self {
            tab_provider: tab.agent_type.as_deref(),
            requested_model: tab.agent_requested_model.as_deref(),
            restorable_requested_model: tab.restorable_launch.requested_model.as_deref(),
            restorable_model: tab.restorable_launch.model.as_deref(),
            requested_effort: tab.reasoning_effort_identity.requested.as_deref(),
            restorable_requested_effort: tab
                .restorable_launch
                .requested_reasoning_effort
                .as_deref(),
            restorable_resolved_effort: tab.restorable_launch.resolved_reasoning_effort.as_deref(),
        }
    }
}

fn non_empty_choice(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// Preserves the owner's explicit tab model and effort choice across General
/// restore, rebind, and respawn for the same provider; never leaks across a
/// provider switch.
pub(super) fn preserved_launch_selection(
    target_provider: &str,
    tab: TabModelChoice<'_>,
    mut configured: FreshLaunchSelection,
) -> FreshLaunchSelection {
    if tab.tab_provider != Some(target_provider) {
        return configured;
    }
    let model = non_empty_choice(tab.requested_model)
        .or_else(|| non_empty_choice(tab.restorable_requested_model))
        .or_else(|| non_empty_choice(tab.restorable_model));
    let effort = non_empty_choice(tab.requested_effort)
        .or_else(|| non_empty_choice(tab.restorable_requested_effort))
        .or_else(|| non_empty_choice(tab.restorable_resolved_effort));
    if model.is_some() {
        configured.model = model;
    }
    if effort.is_some() {
        configured.reasoning_effort = effort;
    }
    configured
}

pub(super) fn default_selection(
    config: &crate::config::schema::GeneralAgentConfig,
) -> FreshLaunchSelection {
    FreshLaunchSelection {
        model: config.model.clone(),
        reasoning_effort: config.reasoning_effort.clone(),
        preset_args: Vec::new(),
    }
}

pub(super) struct TabLaunch<'a> {
    pub tab_id: String,
    pub session_id: Option<String>,
    pub provider: &'a str,
    pub permission_bypass: bool,
    pub ownership: LaunchOwnership,
    pub allow_bootstrap: bool,
    pub selection: FreshLaunchSelection,
}

impl LaunchOwnership {
    pub(super) fn select_session(self, session: Option<String>) -> Option<String> {
        session.filter(|_| self == Self::Main)
    }

    pub(super) fn bootstrap(self) -> bool {
        self == Self::Main
    }

    pub(super) fn persist_session_id(self, provider: &str, session: &str) {
        self.with_main_state(|| super::state::persist_session_id(provider, session));
    }

    fn with_main_state(self, write: impl FnOnce()) {
        if self == Self::Main {
            write();
        }
    }
}

pub fn owns_main(mux: &MultiplexerState, tab: &Tab) -> bool {
    super::is_general_agent(tab)
        && mux.resolve_tab_id(super::GENERAL_ALIAS).as_deref() == Some(tab.id.as_str())
}

pub(super) fn sanctioned_session(tab: &Tab) -> bool {
    let home = super::general_dir();
    tab.provisioned_cwd.as_deref().map(std::path::Path::new) == Some(home.as_path())
        && tab.team_id.is_none()
        && tab.parent_tab_id.is_none()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fresh_session_never_reads_bootstrap_or_writes_main_state() {
        let mut writes = 0;
        LaunchOwnership::FreshSession.with_main_state(|| writes += 1);
        assert_eq!(writes, 0);
        assert!(!LaunchOwnership::FreshSession.bootstrap());
        LaunchOwnership::Main.with_main_state(|| writes += 1);
        assert_eq!(writes, 1);
        assert!(LaunchOwnership::Main.bootstrap());
    }

    #[test]
    fn fresh_selection_refuses_a_main_snapshot_session() {
        assert_eq!(
            LaunchOwnership::FreshSession.select_session(Some("main-session".into())),
            None
        );
        assert_eq!(
            LaunchOwnership::Main.select_session(Some("main-session".into())),
            Some("main-session".into())
        );
    }

    #[test]
    fn main_alias_alone_owns_automatic_recovery() {
        let mut mux = MultiplexerState::empty();
        super::super::ensure_general_workspace(&mut mux, false);
        let main = mux.resolve_tab_id(super::super::GENERAL_ALIAS).unwrap();
        let workspace = mux.find_workspace_for_tab(&main).unwrap();
        let sibling = mux.create_tab(&workspace).unwrap();
        super::super::identity::apply_general_agent_kind(mux.get_tab_mut(&sibling).unwrap());
        assert!(owns_main(&mux, mux.get_tab(&main).unwrap()));
        assert!(!owns_main(&mux, mux.get_tab(&sibling).unwrap()));
    }

    #[test]
    fn preserved_launch_selection_keeps_explicit_choice_on_same_provider_and_drops_on_switch() {
        let configured = FreshLaunchSelection {
            model: Some("sonnet".into()),
            reasoning_effort: Some("medium".into()),
            preset_args: vec![],
        };
        let explicit = preserved_launch_selection(
            "provider-a",
            TabModelChoice {
                tab_provider: Some("provider-a"),
                requested_model: Some("opus"),
                restorable_requested_model: Some("haiku"),
                restorable_model: Some("sonnet"),
                requested_effort: Some("high"),
                restorable_requested_effort: Some("low"),
                restorable_resolved_effort: Some("low"),
            },
            FreshLaunchSelection {
                model: configured.model.clone(),
                reasoning_effort: configured.reasoning_effort.clone(),
                preset_args: vec![],
            },
        );
        assert_eq!(explicit.model.as_deref(), Some("opus"));
        assert_eq!(explicit.reasoning_effort.as_deref(), Some("high"));

        let from_restorable = preserved_launch_selection(
            "provider-a",
            TabModelChoice {
                tab_provider: Some("provider-a"),
                requested_model: None,
                restorable_requested_model: None,
                restorable_model: Some("opus"),
                requested_effort: None,
                restorable_requested_effort: None,
                restorable_resolved_effort: Some("max"),
            },
            FreshLaunchSelection::default(),
        );
        assert_eq!(from_restorable.model.as_deref(), Some("opus"));
        assert_eq!(from_restorable.reasoning_effort.as_deref(), Some("max"));

        let switched_provider = preserved_launch_selection(
            "provider-b",
            TabModelChoice {
                tab_provider: Some("provider-a"),
                requested_model: Some("opus"),
                restorable_requested_model: Some("opus"),
                restorable_model: Some("opus"),
                requested_effort: Some("high"),
                restorable_requested_effort: Some("high"),
                restorable_resolved_effort: Some("high"),
            },
            FreshLaunchSelection {
                model: Some("gpt-5.6".into()),
                reasoning_effort: Some("medium".into()),
                preset_args: vec![],
            },
        );
        assert_eq!(switched_provider.model.as_deref(), Some("gpt-5.6"));
        assert_eq!(
            switched_provider.reasoning_effort.as_deref(),
            Some("medium")
        );
    }
}
