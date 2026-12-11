//! A client meeting an installed pair that is mid-swap or newer than itself waits or hands over, never stops.
use super::{ClientStartupFailure, TransientStart};
use std::io;

/// What one verification of the installed pair on disk found.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Installed<'a> {
    /// The inventory could not be read whole, as while an installer rewrites it.
    Unreadable,
    /// The server or client executable differs from the inventory beside it.
    Mismatched,
    /// Inventory and executables agree; `client_replaced` when the client binary is not the one this process started as.
    Consistent {
        build: &'a str,
        client_replaced: bool,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum InstallDecision {
    Attach,
    /// A swap is in progress: wait for the inventory or executables to change.
    Updating,
    /// A complete pair of another build replaced this client: relaunch the installed client.
    Handover,
}

/// `own_build` is the build this running client was compiled from.
pub(super) fn decide(own_build: &str, installed: Installed<'_>) -> InstallDecision {
    match installed {
        Installed::Unreadable | Installed::Mismatched => InstallDecision::Updating,
        Installed::Consistent {
            build,
            client_replaced: true,
        } if own_build != UNKNOWN_BUILD && build != own_build => InstallDecision::Handover,
        Installed::Consistent { .. } => InstallDecision::Attach,
    }
}

const UNKNOWN_BUILD: &str = "unknown";

/// Marks an install-verification error that a finished swap can resolve.
#[derive(Debug)]
struct SkewedInstall {
    unreadable: bool,
    message: String,
}

impl std::fmt::Display for SkewedInstall {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for SkewedInstall {}

pub(super) fn mismatched(message: &str) -> io::Error {
    io::Error::new(
        io::ErrorKind::PermissionDenied,
        SkewedInstall {
            unreadable: false,
            message: message.into(),
        },
    )
}

pub(super) fn unreadable(error: io::Error) -> io::Error {
    io::Error::new(
        error.kind(),
        SkewedInstall {
            unreadable: true,
            message: format!("Installed component inventory is unreadable: {error}"),
        },
    )
}

fn observed(error: &io::Error) -> Option<Installed<'static>> {
    let skew = error.get_ref()?.downcast_ref::<SkewedInstall>()?;
    Some(if skew.unreadable {
        Installed::Unreadable
    } else {
        Installed::Mismatched
    })
}

/// An install-verification error; a skewed install waits as an update instead of refusing.
pub(super) fn startup_failure(error: &io::Error) -> ClientStartupFailure {
    let failure = ClientStartupFailure::from(error.to_string());
    match observed(error).map(|installed| decide(codeterm_build_info::sha(), installed)) {
        Some(InstallDecision::Updating) => failure.with_transient(TransientStart::ServerUpdating),
        _ => failure,
    }
}

/// The inventory could not be read at start; an installer rewriting it makes this an update, not a refusal.
pub(crate) fn inventory_failure(error: io::Error) -> ClientStartupFailure {
    startup_failure(&unreadable(error))
}

/// After a verified install: a stale client relaunches the installed one and waits as updating meanwhile.
pub(super) fn hand_over_if_replaced(
    app: &super::AppHandle,
    installed: &codeterm_types::server_bootstrap::ServerComponentManifest,
    started_client: &codeterm_types::server_bootstrap::ClientIdentity,
) -> Result<(), ClientStartupFailure> {
    let decision = decide(
        codeterm_build_info::sha(),
        Installed::Consistent {
            build: &installed.server_build,
            client_replaced: &installed.client_identity != started_client,
        },
    );
    if decision != InstallDecision::Handover {
        return Ok(());
    }
    log::info!(
        "[native-client] installed build {} replaced this client; handing over",
        installed.server_build
    );
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(error) = codeterm_client_shell::application_host::relaunch_installed_client(&app)
        {
            log::error!("[native-client] hand-over to the installed client failed: {error}");
        }
    });
    Err(
        ClientStartupFailure::from("Handing over to the installed client")
            .with_transient(TransientStart::ServerUpdating),
    )
}

#[cfg(test)]
mod tests;
