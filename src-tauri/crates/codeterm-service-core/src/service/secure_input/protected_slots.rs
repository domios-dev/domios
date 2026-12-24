use std::collections::HashSet;
use std::path::Path;

use crate::secrets::{owner_of, SecretOwner};

use super::{SecureInputError, SecureInputRegistry, MAX_PROTECTED_SLOTS};

pub fn supports_vault_slot_agent_access(backend_id: &str) -> bool {
    backend_id != "bitwarden"
}

pub fn is_reserved_vault_slot(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    lower.starts_with("domios.instance:")
        || lower.starts_with("domios:instance:")
        || lower.starts_with("domios.bridge:")
        || lower.starts_with("domios:bridge:")
        || lower.starts_with("codeterm.plugin.")
        || lower.starts_with("domios:plugin:")
}

/// Slots that can never be read by agents regardless of `protected-vault-slots.json`.
/// Kept strictly scoped so ordinary `domios-*`/`codeterm-*` entries remain readable as before.
pub fn is_always_owner_only_vault_slot(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    is_reserved_vault_slot(&lower)
        || crate::startup::is_telegram_host_secret_slot(&lower)
        || lower.starts_with("domios:provider:")
        || lower.starts_with("domios:git:")
}

/// Host-owned system slots using the single authoritative list in `codeterm_secrets::owner_of`.
/// Refused for masked-card `vault:<NAME>` creation (except `telegram_bot_token`) and never shown
/// or toggleable via the agent-access switch.
pub fn is_system_vault_slot(name: &str) -> bool {
    owner_of(name) == SecretOwner::System || is_always_owner_only_vault_slot(name)
}

pub(super) fn load_protected_slots(path: &Path) -> (HashSet<String>, Option<String>) {
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return (HashSet::new(), None);
        }
        Err(err) => {
            let msg = format!("could not read {}: {err}", path.display());
            log::error!("[secure_input] {msg}; failing closed for all protected vault checks");
            return (HashSet::new(), Some(msg));
        }
    };
    match serde_json::from_str::<Vec<String>>(&raw) {
        Ok(list) => (
            list.into_iter()
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .take(MAX_PROTECTED_SLOTS)
                .collect(),
            None,
        ),
        Err(err) => {
            let msg = format!("corrupt {}: {err}", path.display());
            log::error!("[secure_input] {msg}; failing closed for all protected vault checks");
            (HashSet::new(), Some(msg))
        }
    }
}

pub(super) fn persist_protected_slots(path: &Path, slots: &[String]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("protected slots path has no parent: {}", path.display()))?;
    std::fs::create_dir_all(parent)
        .map_err(|err| format!("create protected slots dir failed: {err}"))?;
    let json = serde_json::to_vec_pretty(slots)
        .map_err(|err| format!("serialize protected slots failed: {err}"))?;
    let tmp = path.with_extension(format!("tmp-{}", uuid::Uuid::new_v4().simple()));
    std::fs::write(&tmp, &json)
        .map_err(|err| format!("write protected slots temp file failed: {err}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(err) = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600)) {
            let _ = std::fs::remove_file(&tmp);
            return Err(format!("chmod protected slots temp file failed: {err}"));
        }
    }
    if let Err(err) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("replace protected slots file failed: {err}"));
    }
    Ok(())
}

impl SecureInputRegistry {
    pub fn protected_slots_load_error(&self) -> Option<String> {
        self.inner.lock().protected_slots_load_error.clone()
    }

    pub fn try_mark_protected_vault_slot(&self, name: &str) -> Result<(), String> {
        let key = name.trim().to_ascii_lowercase();
        if key.is_empty() {
            return Err("Secret name must not be empty".into());
        }
        let mut inner = self.inner.lock();
        if let Some(err) = &inner.protected_slots_load_error {
            return Err(format!(
                "Protected secrets list could not be read ({err}); repair it first"
            ));
        }
        if inner.protected_vault_slots.contains(&key) {
            return Ok(());
        }
        if inner.protected_vault_slots.len() >= MAX_PROTECTED_SLOTS {
            return Err(format!(
                "Protected secret limit ({MAX_PROTECTED_SLOTS}) reached; remove unused protected entries first"
            ));
        }
        if let Some(path) = inner.protected_slots_path.clone() {
            let mut next: Vec<String> = inner.protected_vault_slots.iter().cloned().collect();
            next.push(key.clone());
            next.sort();
            persist_protected_slots(&path, &next)?;
        }
        inner.protected_vault_slots.insert(key);
        Ok(())
    }

    pub fn mark_protected_vault_slot(&self, name: &str) {
        if let Err(err) = self.try_mark_protected_vault_slot(name) {
            log::warn!("[secure_input] mark_protected_vault_slot failed: {err}");
        }
    }

    pub fn try_unmark_protected_vault_slot(&self, name: &str) -> Result<(), String> {
        let key = name.trim().to_ascii_lowercase();
        if key.is_empty() {
            return Ok(());
        }
        let mut inner = self.inner.lock();
        if let Some(err) = &inner.protected_slots_load_error {
            return Err(format!(
                "Protected secrets list could not be read ({err}); repair it before opening secrets to agents"
            ));
        }
        if !inner.protected_vault_slots.contains(&key) {
            return Ok(());
        }
        if let Some(path) = inner.protected_slots_path.clone() {
            let mut next: Vec<String> = inner
                .protected_vault_slots
                .iter()
                .filter(|slot| *slot != &key)
                .cloned()
                .collect();
            next.sort();
            persist_protected_slots(&path, &next)?;
        }
        inner.protected_vault_slots.remove(&key);
        Ok(())
    }

    pub fn unmark_protected_vault_slot(&self, name: &str) {
        if let Err(err) = self.try_unmark_protected_vault_slot(name) {
            log::warn!("[secure_input] unmark_protected_vault_slot failed: {err}");
        }
    }

    pub fn set_vault_slot_agent_access(
        &self,
        name: &str,
        allow_agent_access: bool,
    ) -> Result<bool, SecureInputError> {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err(SecureInputError::BadRequest(
                "Secret name must not be empty".into(),
            ));
        }
        if is_system_vault_slot(trimmed) {
            return Err(SecureInputError::Forbidden(
                "This secret is reserved for Domios and cannot be changed with this switch.".into(),
            ));
        }
        if allow_agent_access {
            self.try_unmark_protected_vault_slot(trimmed)
                .map_err(SecureInputError::Internal)?;
            Ok(true)
        } else {
            self.try_mark_protected_vault_slot(trimmed)
                .map_err(SecureInputError::Internal)?;
            Ok(false)
        }
    }

    pub fn is_protected_vault_slot_in(&self, backend_id: &str, name: &str) -> bool {
        if supports_vault_slot_agent_access(backend_id) {
            self.is_protected_vault_slot(name)
        } else {
            is_always_owner_only_vault_slot(name)
        }
    }

    pub fn is_protected_vault_slot(&self, name: &str) -> bool {
        if is_always_owner_only_vault_slot(name) {
            return true;
        }
        let inner = self.inner.lock();
        if inner.protected_slots_load_error.is_some() {
            return true;
        }
        let key = name.trim().to_ascii_lowercase();
        inner.protected_vault_slots.contains(&key)
    }

    /// Caches vault org/collection names already fetched by Settings so masked cards can show
    /// human-readable destinations without making an extra slow backend call.
    pub fn cache_vault_scope_names(
        &self,
        orgs: Option<&[(String, String)]>,
        colls: Option<&[(String, String)]>,
    ) {
        let mut inner = self.inner.lock();
        if let Some(orgs) = orgs {
            inner.vault_org_names.clear();
            for (id, name) in orgs {
                inner.vault_org_names.insert(id.clone(), name.clone());
            }
        }
        if let Some(colls) = colls {
            if inner.vault_coll_names.len() + colls.len() > 512 {
                inner.vault_coll_names.clear();
            }
            for (id, name) in colls {
                inner.vault_coll_names.insert(id.clone(), name.clone());
            }
        }
    }

    /// Human-readable default destination for local `vault:<NAME>` cards, or `None` when no
    /// default organization or collection is configured. Never performs I/O.
    pub fn describe_vault_destination(
        &self,
        cfg: &crate::config::schema::SecretsConfig,
    ) -> Option<String> {
        let org_id = cfg.default_organization.trim();
        let coll_id = cfg.default_collection.trim();
        if org_id.is_empty() && coll_id.is_empty() {
            return None;
        }
        let inner = self.inner.lock();
        let org_name = (!org_id.is_empty())
            .then(|| inner.vault_org_names.get(org_id).cloned())
            .flatten();
        let coll_name = (!coll_id.is_empty())
            .then(|| inner.vault_coll_names.get(coll_id).cloned())
            .flatten();
        let is_bw = cfg.backend.eq_ignore_ascii_case("bitwarden");
        let label = match (org_name, coll_name) {
            (Some(org), Some(coll)) if is_bw => format!("Bitwarden: {org} / {coll}"),
            (Some(org), None) if is_bw && coll_id.is_empty() => format!("Bitwarden: {org}"),
            (Some(org), Some(coll)) => format!("{org} / {coll}"),
            (Some(org), None) if coll_id.is_empty() => org,
            (None, Some(coll)) if is_bw && org_id.is_empty() => format!("Bitwarden: {coll}"),
            (None, Some(coll)) if org_id.is_empty() => coll,
            _ if is_bw && !coll_id.is_empty() => "your default Bitwarden collection".into(),
            _ if is_bw => "your default Bitwarden organization".into(),
            _ if !coll_id.is_empty() => "your default vault collection".into(),
            _ => "your default vault organization".into(),
        };
        Some(label)
    }
}
