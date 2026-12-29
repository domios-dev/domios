use crate::js_runtime::{probe_bin_candidates_with_extra_dirs, BinProbe, BinResolution};
use crate::provider::ProviderAvailability;
use std::path::PathBuf;

mod prerequisites;
pub use prerequisites::{missing_prerequisite_hint, CommandPrerequisite};

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, ts_rs::TS)]
pub struct ProviderCliUpdateJob {
    pub tab_id: String,
    pub state: String,
    pub summary: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, ts_rs::TS)]
pub struct ProviderCliStatus {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub launch_profiles: Option<Vec<ProviderLaunchProfileStatus>>,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub update_job: Option<ProviderCliUpdateJob>,
    #[serde(default)]
    pub latest_version: Option<String>,
    #[serde(default)]
    pub update_check_answered: Option<bool>,
    #[serde(default)]
    pub update_action_supported: bool,
    #[serde(default)]
    pub update_refusal: Option<String>,
    #[serde(default)]
    pub update_summary: Option<String>,
    #[serde(default)]
    pub detected_version: Option<String>,
    #[serde(default)]
    pub version_probe: crate::provider_version::ProbeStatus,
    #[serde(default)]
    pub compatibility: crate::provider_compat::CompatibilityEvaluation,
    pub installed: Option<bool>,
    pub required: bool,
    pub binary: Option<String>,
    pub resolved_path: Option<PathBuf>,
    pub availability: ProviderAvailability,
    pub searched: Vec<PathBuf>,
    pub installer: Option<String>,
    pub updater: Option<String>,
    #[serde(default)]
    pub installer_prerequisites: Vec<CommandPrerequisite>,
    #[serde(default)]
    pub updater_prerequisites: Vec<CommandPrerequisite>,
}

impl ProviderCliStatus {
    pub fn apply_install_owner(&mut self, package: Option<&str>, platform: &str) {
        let Some(path) = self.resolved_path.as_deref() else {
            return;
        };
        let Some(invocation) =
            crate::provider_self_update::volta::invocation(path, package, platform)
        else {
            return;
        };
        self.updater_prerequisites.clear();
        match invocation {
            Ok(invocation) => {
                self.updater = Some(invocation.shell_command(platform));
                self.update_refusal = None;
            }
            Err(reason) => {
                self.updater = None;
                self.update_refusal = Some(reason);
            }
        }
    }

    pub fn apply_self_update(
        &mut self,
        capability: &crate::provider_self_update::ProviderSelfUpdateCapability,
        platform: &str,
    ) {
        use crate::provider_self_update::{detect_installation, update_command, Installation};

        self.updater = None;
        self.updater_prerequisites.clear();
        let Some(path) = &self.resolved_path else {
            return;
        };
        let installation = detect_installation(capability, path, platform);
        if let Some(Installation::AppManaged { guidance }) = installation {
            self.installer = None;
            self.installer_prerequisites.clear();
            self.latest_version = None;
            self.update_job = None;
            self.update_refusal = Some(guidance);
            return;
        }
        self.updater =
            installation.and_then(|owner| update_command(capability, path, &owner, platform));
        self.updater_prerequisites = prerequisites::observe(self.updater.as_deref());
        if self.updater.is_none() {
            self.update_refusal = Some(
                "Installation method is unknown or unsupported. Update with the installer that owns this binary."
                    .into(),
            );
        }
    }
}

pub fn observe_cli(
    binary: String,
    installer: Option<String>,
    updater: Option<String>,
) -> ProviderCliStatus {
    observe_cli_with_compatibility(binary, installer, updater, None)
}

pub fn observe_cli_with_compatibility(
    binary: String,
    installer: Option<String>,
    updater: Option<String>,
    compatibility: Option<&crate::provider_compat::CompatibilityManifest>,
) -> ProviderCliStatus {
    observe_cli_with_compatibility_in(binary, &[], installer, updater, compatibility)
}

pub fn observe_cli_with_compatibility_in(
    binary: String,
    extra_dirs: &[PathBuf],
    installer: Option<String>,
    updater: Option<String>,
    compatibility: Option<&crate::provider_compat::CompatibilityManifest>,
) -> ProviderCliStatus {
    observe_cli_with_compatibility_candidates_in(
        binary,
        &[],
        extra_dirs,
        installer,
        updater,
        compatibility,
    )
}

pub fn observe_cli_with_compatibility_candidates_in(
    binary: String,
    aliases: &[String],
    extra_dirs: &[PathBuf],
    installer: Option<String>,
    updater: Option<String>,
    compatibility: Option<&crate::provider_compat::CompatibilityManifest>,
) -> ProviderCliStatus {
    let candidates = crate::js_runtime::cli_binary_candidates(&binary, aliases);
    let observation = crate::provider_version::observe_candidates_in(&candidates, extra_dirs);
    let probe = probe_bin_candidates_with_extra_dirs(&candidates, extra_dirs);
    let mut status = status_from_probe(binary, probe, installer, updater);
    status.compatibility =
        crate::provider_compat::evaluate(compatibility, observation.version.as_deref());
    status.detected_version = observation.version;
    status.version_probe = observation.status;
    status.installer_prerequisites = prerequisites::observe(status.installer.as_deref());
    status.updater_prerequisites = prerequisites::observe(status.updater.as_deref());
    status
}

pub fn status_from_probe(
    binary: String,
    probe: BinProbe,
    installer: Option<String>,
    updater: Option<String>,
) -> ProviderCliStatus {
    let availability = ProviderAvailability::from_resolution(&probe.resolution);
    let (installed, resolved_path) = match probe.resolution {
        BinResolution::Found(path) => (Some(true), Some(path)),
        BinResolution::Missing => (Some(false), None),
        BinResolution::Unknown => (None, None),
    };
    ProviderCliStatus {
        launch_profiles: None,
        display_name: None,
        update_job: None,
        latest_version: None,
        update_check_answered: None,
        update_action_supported: false,
        update_refusal: None,
        update_summary: None,
        detected_version: None,
        version_probe: crate::provider_version::ProbeStatus::Pending,
        compatibility: crate::provider_compat::evaluate(None, None),
        installed,
        required: true,
        binary: Some(binary),
        resolved_path,
        availability,
        searched: probe.searched,
        installer: installer.filter(|command| !command.trim().is_empty()),
        updater: updater.filter(|command| !command.trim().is_empty()),
        installer_prerequisites: Vec::new(),
        updater_prerequisites: Vec::new(),
    }
}

pub fn no_cli() -> ProviderCliStatus {
    ProviderCliStatus {
        launch_profiles: None,
        display_name: None,
        update_job: None,
        latest_version: None,
        update_check_answered: None,
        update_action_supported: false,
        update_refusal: None,
        update_summary: None,
        detected_version: None,
        version_probe: crate::provider_version::ProbeStatus::Missing,
        compatibility: crate::provider_compat::evaluate(None, None),
        required: false,
        installed: None,
        binary: None,
        resolved_path: None,
        availability: ProviderAvailability::Available,
        searched: Vec::new(),
        installer: None,
        updater: None,
        installer_prerequisites: Vec::new(),
        updater_prerequisites: Vec::new(),
    }
}

pub fn manifest_cli_status(
    manifest: &crate::js_runtime::manifest::PluginManifest,
    platform: &str,
) -> Option<ProviderCliStatus> {
    if manifest.capabilities.chat_backend.enabled() && !manifest.capabilities.agent_provider {
        return Some(no_cli());
    }
    if !manifest.capabilities.agent_provider {
        return None;
    }
    if let Some(profiles) = manifest
        .capabilities
        .agent_runtime
        .as_ref()
        .and_then(|runtime| runtime.launch_profiles.as_ref())
    {
        return Some(status_from_profiles(
            profiles
                .keys()
                .map(|id| ProviderLaunchProfileStatus {
                    id: id.clone(),
                    installed: None,
                    package_version: None,
                    latest_package_version: None,
                })
                .collect(),
        ));
    }
    let install_dirs = manifest.cli_install_dirs(platform);
    Some(observe_cli_with_compatibility_candidates_in(
        manifest
            .cli_binary
            .as_deref()
            .or(manifest.binary_name.as_deref())
            .unwrap_or(&manifest.id)
            .to_owned(),
        &manifest.cli_binary_aliases,
        &install_dirs,
        manifest.installer.get(platform).cloned(),
        manifest.updater.get(platform).cloned(),
        manifest.cli_compatibility.as_ref(),
    ))
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, ts_rs::TS)]
pub struct ProviderLaunchProfileStatus {
    pub id: String,
    pub installed: Option<bool>,
    pub package_version: Option<String>,
    pub latest_package_version: Option<String>,
}

pub fn status_from_profiles(profiles: Vec<ProviderLaunchProfileStatus>) -> ProviderCliStatus {
    let installed = if profiles
        .iter()
        .any(|profile| profile.installed == Some(true))
    {
        Some(true)
    } else if profiles.iter().any(|profile| profile.installed.is_none()) {
        None
    } else {
        Some(false)
    };
    let mut status = no_cli();
    status.installed = installed;
    status.availability = match installed {
        Some(true) => ProviderAvailability::Available,
        Some(false) => ProviderAvailability::Unavailable,
        None => ProviderAvailability::Unknown,
    };
    status.launch_profiles = Some(profiles);
    status
}

#[cfg(test)]
mod tests;
