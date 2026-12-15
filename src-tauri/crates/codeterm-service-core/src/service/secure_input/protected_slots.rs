use std::collections::HashSet;
use std::path::Path;

use super::{SecureInputError, SecureInputRegistry, MAX_PROTECTED_SLOTS};

pub fn is_reserved_vault_slot(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    lower.starts_with("domios.instance:")
        || lower.starts_with("domios:instance:")
        || lower.starts_with("domios.bridge:")
        || lower.starts_with("domios:bridge:")
        || lower.starts_with("codeterm.plugin.")
        || lower.starts_with("domios:plugin:")
}

pub fn is_always_owner_only_vault_slot(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    is_reserved_vault_slot(&lower)
        || crate::startup::is_telegram_host_secret_slot(&lower)
        || lower.starts_with("domios:")
}

pub(super) fn load_protected_slots(path: &Path) -> HashSet<String> {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return HashSet::new();
    };
    let Ok(list) = serde_json::from_str::<Vec<String>>(&raw) else {
        return HashSet::new();
    };
    list.into_iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .take(MAX_PROTECTED_SLOTS)
        .collect()
}

pub(super) fn persist_protected_slots(path: &Path, slots: &[String]) {
    let Some(parent) = path.parent() else {
        return;
    };
    if std::fs::create_dir_all(parent).is_err() {
        return;
    }
    let Ok(json) = serde_json::to_vec_pretty(slots) else {
        return;
    };
    let tmp = path.with_extension(format!("tmp-{}", uuid::Uuid::new_v4().simple()));
    if std::fs::write(&tmp, &json).is_err() {
        return;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    if std::fs::rename(&tmp, path).is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
}

impl SecureInputRegistry {
    pub fn mark_protected_vault_slot(&self, name: &str) {
        let key = name.trim().to_ascii_lowercase();
        if key.is_empty() {
            return;
        }
        let persist_target = {
            let mut inner = self.inner.lock();
            if inner.protected_vault_slots.len() >= MAX_PROTECTED_SLOTS
                && !inner.protected_vault_slots.contains(&key)
            {
                return;
            }
            if !inner.protected_vault_slots.insert(key) {
                return;
            }
            inner.protected_slots_path.as_ref().map(|path| {
                let mut slots: Vec<String> = inner.protected_vault_slots.iter().cloned().collect();
                slots.sort();
                (path.clone(), slots)
            })
        };
        if let Some((path, slots)) = persist_target {
            persist_protected_slots(&path, &slots);
        }
    }

    pub fn unmark_protected_vault_slot(&self, name: &str) {
        let key = name.trim().to_ascii_lowercase();
        if key.is_empty() {
            return;
        }
        let persist_target = {
            let mut inner = self.inner.lock();
            if !inner.protected_vault_slots.remove(&key) {
                return;
            }
            inner.protected_slots_path.as_ref().map(|path| {
                let mut slots: Vec<String> = inner.protected_vault_slots.iter().cloned().collect();
                slots.sort();
                (path.clone(), slots)
            })
        };
        if let Some((path, slots)) = persist_target {
            persist_protected_slots(&path, &slots);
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
        if allow_agent_access && is_always_owner_only_vault_slot(trimmed) {
            return Err(SecureInputError::Forbidden(
                "This secret is reserved for Domios and cannot be opened to agents.".into(),
            ));
        }
        if allow_agent_access {
            self.unmark_protected_vault_slot(trimmed);
            Ok(true)
        } else {
            self.mark_protected_vault_slot(trimmed);
            Ok(false)
        }
    }

    pub fn is_protected_vault_slot(&self, name: &str) -> bool {
        if is_always_owner_only_vault_slot(name) {
            return true;
        }
        let key = name.trim().to_ascii_lowercase();
        self.inner.lock().protected_vault_slots.contains(&key)
    }
}
