use super::{provisioning, State};
use crate::service::{restore_admission::changes, ServiceContext};
use std::path::{Path, PathBuf};

struct Claim<'a> {
    state: &'a State,
    home: &'a Path,
}

impl<'a> Claim<'a> {
    /// Never waits: the caller holds the shared turn that other accounts need.
    fn take(state: &'a State, home: &'a Path) -> Result<Self, String> {
        if state.writing_homes.lock().insert(home.to_owned()) {
            Ok(Self { state, home })
        } else {
            Err("account_provisioning_busy: an earlier start of this account is still writing its saved sign-in files; start the tab again once it finishes".into())
        }
    }
}

impl Drop for Claim<'_> {
    fn drop(&mut self) {
        self.state.writing_homes.lock().remove(self.home);
        changes().notify();
    }
}

/// Runs the only writer of one account home; an abandoned job that has not started writing never does.
pub(super) fn write_home<T, E: From<String>>(
    svc: &ServiceContext,
    home: PathBuf,
    write: impl FnOnce() -> Result<T, E>,
) -> Result<T, E> {
    let state = svc.ext_or_init::<State>(State::default);
    let _claim = Claim::take(state, &home)?;
    let _credentials = state.share_credentials()?;
    provisioning::require_current()?;
    write()
}
