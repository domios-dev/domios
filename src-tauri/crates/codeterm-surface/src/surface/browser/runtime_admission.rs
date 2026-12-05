use codeterm_browser::locator::{locate, LocateError};
use codeterm_wire::api_contracts::{BrowserRuntimeMissingReason, BrowserRuntimeRequirement};

use super::BrowserRuntime;

fn requirement(error: LocateError) -> BrowserRuntimeRequirement {
    match error {
        LocateError::NotFound { .. } => BrowserRuntimeRequirement {
            reason: BrowserRuntimeMissingReason::Missing,
            install_supported: false,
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
    pub(super) async fn admit_browser(&self) -> Result<(), String> {
        let configured = self.host.configured_binary();
        let located = tokio::task::spawn_blocking(move || locate(configured.as_deref()))
            .await
            .map_err(|error| format!("browser lookup task failed: {error}"))?;
        match located {
            Ok(_) => Ok(()),
            Err(error) => {
                let needed = requirement(error);
                self.shared
                    .update(|state| state.needs_browser = Some(needed.clone()));
                Err("browser_runtime_missing: Ask the owner to install a browser or select a valid browser path, then recheck.".into())
            }
        }
    }
}

#[cfg(test)]
mod tests;
