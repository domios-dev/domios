use crate::service::agent_runtime::launch_profile_install::{exact_package, read_receipt_readonly};
use codeterm_plugin::{
    agent_runtime::RuntimeLaunchProfile, provider_cli::ProviderLaunchProfileStatus,
};
use std::{io::Read, path::Path, time::Duration};

fn latest_package(package: &str) -> Option<String> {
    let client = reqwest::blocking::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(6))
        .build()
        .ok()?;
    let url = format!(
        "https://registry.npmjs.org/{}/latest",
        package.replace('/', "%2f")
    );
    let response = client.get(url).send().ok()?.error_for_status().ok()?;
    let mut bytes = Vec::new();
    response.take(1_048_577).read_to_end(&mut bytes).ok()?;
    if bytes.len() > 1_048_576 {
        return None;
    }
    parse_latest(package, &bytes)
}

fn parse_latest(package: &str, bytes: &[u8]) -> Option<String> {
    let json: serde_json::Value = serde_json::from_slice(bytes).ok()?;
    if json["name"].as_str()? != package {
        return None;
    }
    let version = json["version"].as_str()?;
    semver::Version::parse(version).ok()?;
    Some(version.to_owned())
}

fn check(
    root: &Path,
    id: &str,
    profile: &RuntimeLaunchProfile,
    status: &mut ProviderLaunchProfileStatus,
) {
    if status.installed != Some(true) {
        return;
    }
    let Some(spec) = profile.install.as_ref() else {
        return;
    };
    if spec.distribution.as_deref().unwrap_or("npx") != "npx"
        || spec
            .registry
            .as_deref()
            .is_some_and(|url| url != "https://registry.npmjs.org")
    {
        return;
    }
    let Ok((package, version)) = exact_package(&spec.package) else {
        return;
    };
    let Ok(Some(receipt)) = read_receipt_readonly(root, id, profile) else {
        return;
    };
    if receipt.package != spec.package || receipt.version != version {
        return;
    }
    let latest = latest_package(package);
    if read_receipt_readonly(root, id, profile)
        .ok()
        .flatten()
        .as_ref()
        != Some(&receipt)
    {
        return;
    }
    status.package_version = Some(version.to_owned());
    status.latest_package_version = latest;
}

pub(super) fn check_profiles(
    provider: &str,
    capability: &codeterm_plugin::agent_runtime::AgentRuntimeCapability,
    statuses: &mut [ProviderLaunchProfileStatus],
) {
    let Ok(root) = crate::service::agent_runtime::launch_profile_install::profile_root(provider)
    else {
        return;
    };
    let Some(profiles) = capability.launch_profiles.as_ref() else {
        return;
    };
    for batch in statuses.chunks_mut(8).take(4) {
        std::thread::scope(|scope| {
            for status in batch {
                if let Some(profile) = profiles.get(&status.id) {
                    let root = &root;
                    scope.spawn(move || {
                        let id = status.id.clone();
                        check(root, &id, profile, status);
                    });
                }
            }
        });
    }
}

#[cfg(test)]
mod tests;
