use std::cell::RefCell;
use std::path::Path;
use std::sync::Arc;

/// Verified provenance of a staged plugin bundle, determined inside `codeterm-plugins`
/// from the exact install/update source branch before activation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StagedInstallProvenance {
    /// Verified official channel (`codeterm-core` or `codeterm-plugins`) backed by its
    /// official URL on disk with matching registry key, record name, and manifest name.
    OfficialChannel,
    /// Local directory, `.dompl` package, user-added channel, or unverified/shadowed cache.
    ThirdParty,
}

pub type Reload<'a> = dyn FnMut() -> Result<(), String> + 'a;
pub type InstallOperation<'a> = dyn FnMut(&mut Reload<'_>) -> Result<(), String> + 'a;
pub type InstallVerifier =
    Arc<dyn Fn(&str, &Path, StagedInstallProvenance) -> Result<(), String> + Send + Sync>;

pub trait InstallLifecycle: Send + Sync {
    fn install(
        &self,
        id: &str,
        destination: &Path,
        operation: &mut InstallOperation<'_>,
    ) -> Result<(), String>;
}

thread_local! {
    static LIFECYCLE: RefCell<Option<Arc<dyn InstallLifecycle>>> = RefCell::default();
    static VERIFIER: RefCell<Option<InstallVerifier>> = RefCell::default();
}

struct LifecycleScope(Option<Arc<dyn InstallLifecycle>>);

impl Drop for LifecycleScope {
    fn drop(&mut self) {
        LIFECYCLE.with(|current| *current.borrow_mut() = self.0.take());
    }
}

struct VerifierScope(Option<InstallVerifier>);

impl Drop for VerifierScope {
    fn drop(&mut self) {
        VERIFIER.with(|current| *current.borrow_mut() = self.0.take());
    }
}

pub fn with_install_lifecycle<T>(
    lifecycle: Arc<dyn InstallLifecycle>,
    operation: impl FnOnce() -> T,
) -> T {
    let previous = LIFECYCLE.with(|current| current.borrow_mut().replace(lifecycle));
    let _scope = LifecycleScope(previous);
    operation()
}

/// Runs `operation` with a staging verifier called inside `stage_and_activate` after the
/// plugin files are copied to staging and before activation touches the live plugin directory.
pub fn with_install_verifier<T>(verifier: InstallVerifier, operation: impl FnOnce() -> T) -> T {
    let previous = VERIFIER.with(|current| current.borrow_mut().replace(verifier));
    let _scope = VerifierScope(previous);
    operation()
}

pub(super) fn verify_staged(
    id: &str,
    staging: &Path,
    provenance: StagedInstallProvenance,
) -> Result<(), String> {
    let verifier = VERIFIER.with(|current| current.borrow().clone());
    match verifier {
        Some(verifier) => verifier(id, staging, provenance),
        None => Ok(()),
    }
}

pub(super) fn activate(id: &str, staging: &Path, destination: &Path) -> Result<(), String> {
    let lifecycle = LIFECYCLE.with(|current| current.borrow().clone());
    match lifecycle {
        Some(lifecycle) => lifecycle.install(id, destination, &mut |reload| {
            super::install_swap::activate_with_reload(staging, destination, reload)
        }),
        None => super::install_swap::activate(staging, destination),
    }
}
