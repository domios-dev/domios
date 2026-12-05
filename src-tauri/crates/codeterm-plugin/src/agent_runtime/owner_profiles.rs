use super::{AgentRuntimeCapability, RuntimeLaunchProfile};
use parking_lot::Mutex;
use std::{
    collections::{BTreeMap, BTreeSet},
    io::Read,
    path::{Path, PathBuf},
    sync::OnceLock,
};

pub type Profiles = BTreeMap<String, RuntimeLaunchProfile>;
const MAX_BYTES: u64 = 2 * 1024 * 1024;
type Cache = BTreeMap<PathBuf, Result<Profiles, String>>;
fn cache() -> &'static Mutex<Cache> {
    static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

pub fn path(provider: &str) -> Result<PathBuf, String> {
    valid_name(provider)?;
    Ok(codeterm_paths::data_dir()
        .join("providers")
        .join(provider)
        .join("profiles/owner-profiles.json"))
}

pub fn icon_cache_dir(provider: &str) -> Result<PathBuf, String> {
    valid_name(provider)?;
    Ok(codeterm_paths::data_dir()
        .join(provider)
        .join("cache/icons"))
}

fn icon_cache_dir_for_store(path: &Path) -> Option<PathBuf> {
    let provider = path
        .parent()
        .and_then(Path::parent)
        .and_then(Path::file_name)?;
    Some(
        codeterm_paths::data_dir()
            .join(provider)
            .join("cache/icons"),
    )
}

pub fn valid_name(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name.len() > 128
        || super::install_validation::reserved_name(name)
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
    {
        return Err(
            "Profile name must be one word of letters, digits, underscores or hyphens".into(),
        );
    }
    Ok(())
}

/// A profile's install receipt is `<name>.json` beside this store, so this name would be the store.
pub fn names_the_store(name: &str) -> bool {
    name.eq_ignore_ascii_case("owner-profiles")
}

pub fn read(path: &Path) -> Result<Profiles, String> {
    let cache_dir = icon_cache_dir_for_store(path);
    read_with_icon_cache(path, cache_dir.as_deref())
}

pub fn read_with_icon_cache(path: &Path, icon_cache: Option<&Path>) -> Result<Profiles, String> {
    let file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(_) => return Err("Owner profiles unavailable".into()),
    };
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Owner profiles unavailable")?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("Owner profiles exceed size limit".into());
    }
    let mut profiles: Profiles =
        serde_json::from_slice(&bytes).map_err(|_| "Invalid owner profiles")?;
    if profiles.len() > 120 {
        return Err("Too many owner profiles".into());
    }
    for (name, profile) in &mut profiles {
        valid_name(name)?;
        if !profile.owner_configured {
            return Err("Invalid owner profile authority".into());
        }
        if profile.icon.is_none() {
            if let (Some(url), Some(cache_dir)) = (&profile.icon_url, icon_cache) {
                profile.icon_svg = crate::plugin_icon::registry::read_cached(cache_dir, url);
            }
        }
    }
    Ok(profiles)
}

pub fn load(provider: &str) -> Result<Profiles, String> {
    let path = path(provider)?;
    cache()
        .lock()
        .entry(path.clone())
        .or_insert_with(|| read(&path))
        .clone()
}

pub fn refresh_icon(provider: &str, url: &str, icon: &str) -> Result<bool, String> {
    refresh_icon_at(&path(provider)?, url, icon)
}

fn refresh_icon_at(path: &Path, url: &str, icon: &str) -> Result<bool, String> {
    let mut cache = cache().lock();
    let profiles = cache
        .entry(path.to_owned())
        .or_insert_with(|| read(path))
        .as_mut()
        .map_err(|error| error.clone())?;
    let mut changed = false;
    for profile in profiles.values_mut() {
        if profile.icon.is_none()
            && profile.icon_url.as_deref() == Some(url)
            && profile.icon_svg.as_deref() != Some(icon)
        {
            profile.icon_svg = Some(icon.to_owned());
            changed = true;
        }
    }
    Ok(changed)
}

pub fn sync_registry_icon_url(provider: &str, profile_id: &str, url: &str) -> Result<bool, String> {
    sync_registry_icon_url_at(&path(provider)?, profile_id, url)
}

fn sync_registry_icon_url_at(path: &Path, profile_id: &str, url: &str) -> Result<bool, String> {
    if !crate::plugin_icon::registry::valid_url(url) {
        return Ok(false);
    }
    let needs_update = {
        let mut cache = cache().lock();
        let profiles = cache
            .entry(path.to_owned())
            .or_insert_with(|| read(path))
            .as_ref()
            .map_err(|error| error.clone())?;
        profiles.get(profile_id).is_some_and(|profile| {
            profile.icon.is_none() && profile.icon_url.as_deref() != Some(url)
        })
    };
    if !needs_update {
        return Ok(false);
    }
    update_at(path, |profiles| {
        let Some(profile) = profiles.get_mut(profile_id) else {
            return Ok(false);
        };
        if profile.icon.is_some() || profile.icon_url.as_deref() == Some(url) {
            return Ok(false);
        }
        profile.icon_url = Some(url.to_owned());
        Ok(true)
    })
}

pub fn inspect_locked<T>(
    provider: &str,
    inspect: impl FnOnce(&Profiles) -> Result<T, String>,
) -> Result<T, String> {
    let path = path(provider)?;
    let mut cache = cache().lock();
    let profiles = cache
        .entry(path.clone())
        .or_insert_with(|| read(&path))
        .as_ref()
        .map_err(Clone::clone)?;
    inspect(profiles)
}

pub fn update<T>(
    provider: &str,
    change: impl FnOnce(&mut Profiles) -> Result<T, String>,
) -> Result<T, String> {
    let path = path(provider)?;
    update_at(&path, change)
}

fn update_at<T>(
    path: &Path,
    change: impl FnOnce(&mut Profiles) -> Result<T, String>,
) -> Result<T, String> {
    let mut cache = cache().lock();
    let mut profiles = cache
        .entry(path.to_owned())
        .or_insert_with(|| read(path))
        .clone()?;
    let result = change(&mut profiles)?;
    if profiles.len() > 120 {
        return Err("Too many owner profiles".into());
    }
    let mut declarations = profiles.clone();
    for profile in declarations.values_mut() {
        profile.icon_svg = None;
    }
    let bytes = serde_json::to_vec(&declarations).map_err(|_| "Invalid owner profiles")?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("Owner profiles exceed size limit".into());
    }
    std::fs::create_dir_all(path.parent().ok_or("Profile directory unavailable")?)
        .map_err(|_| "Profile directory unavailable")?;
    codeterm_util::atomic_write::write_atomic(&path, bytes)
        .map_err(|_| "Owner profiles could not be saved")?;
    cache.insert(path.to_owned(), Ok(profiles));
    Ok(result)
}

pub fn overlay(
    provider: &str,
    capability: AgentRuntimeCapability,
) -> Result<AgentRuntimeCapability, String> {
    let Some(builtins) = &capability.launch_profiles else {
        return Ok(capability);
    };
    let owner = load(provider)?;
    for id in owner.keys().filter(|id| builtins.contains_key(*id)) {
        warn_shadowed_once(provider, id);
    }
    overlay_with(capability, owner)
}

/// Capability reads repeat on every provider poll; a standing collision is reported once per process.
fn warn_shadowed_once(provider: &str, id: &str) {
    const MAX_REPORTED: usize = 256;
    static REPORTED: OnceLock<Mutex<BTreeSet<(String, String)>>> = OnceLock::new();
    let mut reported = REPORTED.get_or_init(Default::default).lock();
    let key = (provider.to_owned(), id.to_owned());
    if reported.len() >= MAX_REPORTED || reported.contains(&key) {
        return;
    }
    reported.insert(key);
    log::warn!(
        "[agent-runtime] ignoring {provider} owner launch profile '{id}' shadowed by a built-in profile"
    );
}

pub fn overlay_with(
    mut capability: AgentRuntimeCapability,
    owner: Profiles,
) -> Result<AgentRuntimeCapability, String> {
    if let Some(profiles) = &mut capability.launch_profiles {
        // An inherited bundle icon is resolved from the same sanitized asset its built-in declares.
        let bundle_icons: BTreeMap<String, String> = profiles
            .values()
            .filter_map(|profile| Some((profile.icon.clone()?, profile.icon_svg.clone()?)))
            .collect();
        for (id, mut profile) in owner {
            if profiles.contains_key(&id) {
                continue;
            }
            if let Some(bundled) = profile
                .icon
                .as_ref()
                .and_then(|icon| bundle_icons.get(icon).cloned())
            {
                profile.icon_svg = Some(bundled);
            }
            profiles.insert(id, profile);
        }
        // Resolved on every load, so existing installs gain it without rewriting their records.
        for profile in profiles.values_mut() {
            super::limits_source::resolve_registry_defaults(profile, &capability.registry_defaults);
        }
        capability
            .validate_declaration()
            .map_err(|_| "Invalid owner profile declaration")?;
    }
    Ok(capability)
}

#[cfg(test)]
mod tests;
