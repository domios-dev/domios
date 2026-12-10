use codeterm_service_core::mesh::types::AccessLevel;

use crate::auth::CallerIdentity;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum AppOpenVerb {
    Open,
    Launch,
    OpenLink,
    Focus,
}

pub(super) fn should_focus_app(
    caller: &CallerIdentity,
    caller_tab_id: Option<&str>,
    verb: AppOpenVerb,
) -> bool {
    let is_owner = caller_tab_id.is_none()
        && matches!(
            caller,
            CallerIdentity::Local
                | CallerIdentity::Peer {
                    access_level: AccessLevel::Full,
                    ..
                }
        );
    match verb {
        AppOpenVerb::Open | AppOpenVerb::Launch | AppOpenVerb::OpenLink => is_owner,
        AppOpenVerb::Focus => {
            is_owner || matches!(caller, CallerIdentity::Tab(_) | CallerIdentity::Local)
        }
    }
}

#[cfg(test)]
mod tests {
    use codeterm_service_core::{
        mesh::types::{AccessLevel, Permission},
        service::tab_credentials::TabCaller,
    };

    use super::{should_focus_app, AppOpenVerb};
    use crate::auth::CallerIdentity;

    fn tab_caller() -> CallerIdentity {
        CallerIdentity::Tab(TabCaller {
            tab_id: "tab_agent".into(),
            binding_nonce: "nonce_1".into(),
        })
    }

    fn peer(access_level: AccessLevel) -> CallerIdentity {
        CallerIdentity::Peer {
            instance_id: "peer_1".into(),
            access_level,
            relay_protocol_version: 2,
        }
    }

    #[test]
    fn focus_decision_matrix_separates_owner_agent_and_explicit_focus_verb() {
        let cases: &[(&str, CallerIdentity, Option<&str>, [bool; 4])] = &[
            (
                "local owner UI/shell",
                CallerIdentity::Local,
                None,
                [true, true, true, true],
            ),
            (
                "owner mesh peer",
                peer(AccessLevel::Full),
                None,
                [true, true, true, true],
            ),
            (
                "authenticated agent tab",
                tab_caller(),
                Some("tab_agent"),
                [false, false, false, true],
            ),
            (
                "authenticated agent tab without header",
                tab_caller(),
                None,
                [false, false, false, true],
            ),
            (
                "local caller with tab header",
                CallerIdentity::Local,
                Some("tab_shell"),
                [false, false, false, true],
            ),
            (
                "full peer with forged tab header",
                peer(AccessLevel::Full),
                Some("tab_remote"),
                [false, false, false, false],
            ),
            (
                "read-only peer",
                peer(AccessLevel::ReadOnly),
                None,
                [false, false, false, false],
            ),
            (
                "agent-isolated peer",
                peer(AccessLevel::AgentIsolated),
                None,
                [false, false, false, false],
            ),
            (
                "custom-access peer",
                peer(AccessLevel::Custom(vec![Permission::ReadTabs])),
                None,
                [false, false, false, false],
            ),
            (
                "relayed caller",
                CallerIdentity::Relayed,
                None,
                [false, false, false, false],
            ),
            (
                "service push",
                CallerIdentity::ServicePush {
                    service_id: "svc_1".into(),
                },
                None,
                [false, false, false, false],
            ),
        ];

        let verbs = [
            AppOpenVerb::Open,
            AppOpenVerb::Launch,
            AppOpenVerb::OpenLink,
            AppOpenVerb::Focus,
        ];

        for (label, caller, tab_id, expected) in cases {
            let actual: [bool; 4] = verbs.map(|verb| should_focus_app(caller, *tab_id, verb));
            assert_eq!(actual, *expected, "unexpected focus matrix for {label}");
        }
    }
}
