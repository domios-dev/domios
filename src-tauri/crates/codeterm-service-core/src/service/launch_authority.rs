//! Names which part of a tab's launch authority changed while a launch was starting.

use crate::multiplexer::types::Tab;

pub(crate) const ACCOUNT: &str = "account";
pub(crate) const ACCOUNT_SIGN_IN: &str = "saved sign-in";
pub(crate) const PROVIDER: &str = "provider";

pub(crate) fn differing(checks: &[(&'static str, bool)]) -> Vec<&'static str> {
    checks
        .iter()
        .filter(|(_, differs)| *differs)
        .map(|(name, _)| *name)
        .collect()
}

/// Authority every launch must keep from its reservation until its process starts.
pub(crate) fn changed(expected: &Tab, current: &Tab) -> Vec<&'static str> {
    let (launch, planned) = (&current.restorable_launch, &expected.restorable_launch);
    differing(&[
        (ACCOUNT, launch.account_id != planned.account_id),
        (
            ACCOUNT_SIGN_IN,
            launch.account_namespace != planned.account_namespace,
        ),
        (
            "launch nonce",
            current.session_binding_nonce != expected.session_binding_nonce,
        ),
        (
            "lifecycle operation",
            current.lifecycle_epoch != expected.lifecycle_epoch
                || current.lifecycle_operation_id != expected.lifecycle_operation_id,
        ),
        ("team", current.team_id != expected.team_id),
        ("parent", current.parent_tab_id != expected.parent_tab_id),
        (
            "role",
            current.role != expected.role
                || current.role_profile != expected.role_profile
                || current.can_spawn != expected.can_spawn
                || current.depth != expected.depth,
        ),
        ("task", current.task_binding != expected.task_binding),
        ("working directory", current.cwd != expected.cwd),
        (
            "report target",
            current.report_target_tab_id != expected.report_target_tab_id
                || current.report_target_mesh_peer != expected.report_target_mesh_peer,
        ),
        (
            "spawner",
            current.spawned_by_tab_id != expected.spawned_by_tab_id,
        ),
        (
            "owner",
            current.ownership != expected.ownership
                || current.neighbor_authority != expected.neighbor_authority,
        ),
        ("tab type", current.backing != expected.backing),
    ])
}

pub(crate) fn refusal(changed: &[&'static str]) -> String {
    let names = changed.join(", ");
    let next = if changed
        .iter()
        .any(|name| [ACCOUNT, ACCOUNT_SIGN_IN, PROVIDER].contains(name))
    {
        "check the account selected for this tab, then start it again"
    } else {
        "the account is unchanged; start the tab again"
    };
    format!("launch_account_source_changed: {names} changed while the tab was starting; {next}")
}

#[cfg(test)]
mod tests;
