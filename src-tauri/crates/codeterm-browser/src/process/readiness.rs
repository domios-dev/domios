//! Startup decisions: DevTools readiness, not the launched process's exit, proves a browser.

use std::path::PathBuf;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RootExit {
    /// The launched process was a relaunching stub; the browser lives on in the owned tree.
    Handoff,
    Exited,
}

/// `awaiting_port`: the profile's port file is watched and no endpoint has arrived yet.
pub fn root_exit(code: Option<i32>, awaiting_port: bool, live_members: u32) -> RootExit {
    if awaiting_port && code == Some(0) && live_members > 0 {
        RootExit::Handoff
    } else {
        RootExit::Exited
    }
}

/// `previous` is the file as it was before launch: a leftover from an earlier run proves nothing.
pub fn port_file_endpoint(previous: Option<&str>, current: Option<&str>) -> Option<String> {
    current
        .filter(|current| previous != Some(*current))
        .and_then(crate::launch::active_port_endpoint)
}

pub fn profile_dir(args: &[String]) -> Option<PathBuf> {
    args.iter()
        .find_map(|arg| arg.strip_prefix("--user-data-dir="))
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
}

pub fn relaunch_report(exits: &[(u32, u32)]) -> String {
    let exits = exits
        .iter()
        .map(|(pid, code)| format!("pid {pid} exit code {code}"))
        .collect::<Vec<_>>()
        .join(", ");
    if exits.is_empty() {
        "launched process handed off to a relaunched one that exited before it could be observed"
            .into()
    } else {
        format!("launched process handed off to relaunched processes: {exits}")
    }
}

#[cfg(test)]
mod tests;
