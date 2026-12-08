use codeterm_browser::locator::{locate, LocateError, LocatedBrowser};
use codeterm_wire::api_contracts::{BrowserRuntimeMissingReason, BrowserRuntimeRequirement};

use super::BrowserRuntime;

fn requirement(error: LocateError) -> BrowserRuntimeRequirement {
    match error {
        LocateError::NotFound { .. } => BrowserRuntimeRequirement {
            reason: BrowserRuntimeMissingReason::Missing,
            install_supported: codeterm_browser::runtime_settings::platform().is_some(),
            custom_path: None,
        },
        LocateError::ConfiguredMissing(path) => BrowserRuntimeRequirement {
            reason: BrowserRuntimeMissingReason::CustomPathMissing,
            install_supported: false,
            custom_path: Some(path.to_string_lossy().into_owned()),
        },
    }
}

impl BrowserRuntime {
    pub(super) async fn admit_browser(&self, mark_waiting: bool) -> Result<LocatedBrowser, String> {
        let configured = self.host.configured_binary();
        let settings = self.settings.clone();
        let located = tokio::task::spawn_blocking(move || match settings {
            Some(settings) => settings.select(),
            None => locate(configured.as_deref()),
        })
        .await
        .map_err(|error| format!("browser lookup task failed: {error}"))?;
        match located {
            Ok(located) => Ok(located),
            Err(error) => {
                let needed = requirement(error);
                if mark_waiting {
                    self.shared
                        .update(|state| state.needs_browser = Some(needed.clone()));
                }
                Err("browser_runtime_missing: Ask the owner to install a browser or select a valid browser path, then recheck.".into())
            }
        }
    }

    pub(super) async fn mark_launch_failure<T>(
        &self,
        result: Result<T, String>,
    ) -> Result<T, String> {
        if result
            .as_ref()
            .is_err_and(|error| error.starts_with("browser_runtime_missing:"))
        {
            if matches!(self.host.status(), codeterm_browser::BrowserStatus::Running) {
                return result;
            }
            let _ = self.admit_browser(true).await;
            if self.shared.state().needs_browser.is_none() {
                self.shared.update(|state| {
                    state.needs_browser = Some(requirement(LocateError::NotFound { searched: 0 }))
                });
            }
        }
        result
    }
}

pub(super) async fn waiting_after_admission(
    gate: &tokio::sync::Mutex<()>,
    waiting: impl FnOnce() -> bool,
) -> bool {
    let guard = gate.lock().await;
    drop(guard);
    waiting()
}

#[cfg(test)]
mod tests;
