use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::OnceLock;

use codeterm_team_package::contracts::{declared_asks, ConsentReason, TemplateProvenance};
use codeterm_team_package::Package;
use parking_lot::Mutex;
use sha2::{Digest, Sha256};

const MAX_DECISIONS: usize = 256;

fn identity(package: &Package) -> String {
    let mut hash = Sha256::new();
    for (path, bytes) in package.archive_entries() {
        hash.update((path.len() as u64).to_le_bytes());
        hash.update(path.as_bytes());
        hash.update((bytes.len() as u64).to_le_bytes());
        hash.update(bytes);
    }
    format!("{:x}", hash.finalize())
}

#[derive(Debug, Clone)]
struct Issued {
    decision_id: String,
    package: String,
    reasons: Vec<ConsentReason>,
}

#[derive(Default)]
pub struct ConsentLedger {
    issued: Mutex<VecDeque<Issued>>,
    accepted: Mutex<Vec<String>>,
    root: Option<PathBuf>,
}

fn safe_identity_key(identity: &str) -> String {
    if identity.len() == 64
        && identity
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return identity.to_string();
    }
    let mut hash = Sha256::new();
    hash.update(identity.as_bytes());
    format!("{:x}", hash.finalize())
}

impl ConsentLedger {
    pub fn persistent(root: PathBuf) -> Self {
        Self {
            root: Some(root),
            ..Self::default()
        }
    }

    pub fn global() -> &'static Self {
        static LEDGER: OnceLock<ConsentLedger> = OnceLock::new();
        LEDGER.get_or_init(|| {
            Self::persistent(crate::paths::data_dir().join("team-template-consent"))
        })
    }

    pub fn issue_for_identity(&self, identity: &str, reasons: &[ConsentReason]) -> String {
        let key = safe_identity_key(identity);
        let decision_id = format!("consent_{}", uuid::Uuid::new_v4().simple());
        let mut issued = self.issued.lock();
        if issued.len() == MAX_DECISIONS {
            issued.pop_front();
        }
        issued.push_back(Issued {
            decision_id: decision_id.clone(),
            package: key,
            reasons: reasons.to_vec(),
        });
        decision_id
    }

    pub fn issue(&self, package: &Package, reasons: &[ConsentReason]) -> String {
        self.issue_for_identity(&identity(package), reasons)
    }

    pub fn admits_identity(
        &self,
        decision_id: Option<&str>,
        identity: &str,
        reasons: &[ConsentReason],
    ) -> bool {
        let Some(decision_id) = decision_id.map(str::trim).filter(|id| !id.is_empty()) else {
            return false;
        };
        let key = safe_identity_key(identity);
        self.issued.lock().iter().any(|issued| {
            issued.decision_id == decision_id
                && issued.package == key
                && reasons.iter().all(|reason| issued.reasons.contains(reason))
        })
    }

    pub fn admits(
        &self,
        decision_id: Option<&str>,
        package: &Package,
        reasons: &[ConsentReason],
    ) -> bool {
        self.admits_identity(decision_id, &identity(package), reasons)
    }

    pub fn accepted_identity(&self, identity: &str) -> bool {
        let key = safe_identity_key(identity);
        match &self.root {
            Some(root) => std::fs::read(root.join(&key)).is_ok_and(|bytes| bytes == b"accepted"),
            None => self.accepted.lock().contains(&key),
        }
    }

    pub fn accepted(&self, package: &Package) -> bool {
        self.accepted_identity(&identity(package))
    }

    pub fn accept_identity(&self, identity: &str) -> Result<(), String> {
        let key = safe_identity_key(identity);
        match &self.root {
            Some(root) => {
                std::fs::create_dir_all(root).map_err(|error| error.to_string())?;
                codeterm_util::safe_tree::refuse_linked_ancestors(root)?;
                codeterm_util::atomic_write::write_atomic(&root.join(key), b"accepted")
                    .map_err(|error| error.to_string())
            }
            None => {
                let mut accepted = self.accepted.lock();
                if !accepted.contains(&key) {
                    accepted.push(key);
                }
                Ok(())
            }
        }
    }

    pub fn accept(&self, package: &Package) -> Result<(), String> {
        self.accept_identity(&identity(package))
    }
}

pub fn consent_reasons(package: &Package, provenance: TemplateProvenance) -> Vec<ConsentReason> {
    let mut reasons = Vec::new();
    let unverified = matches!(
        provenance,
        TemplateProvenance::Imported | TemplateProvenance::Channel
    );
    if unverified {
        reasons.push(ConsentReason::UnverifiedPackage);
    }
    let has_app_commands =
        crate::service::team_template_payload::domios_apps::has_executable_bundled_app(package);
    if (unverified && !declared_asks(package).is_empty()) || has_app_commands {
        reasons.push(ConsentReason::NewGrants);
    }
    reasons
}

#[cfg(test)]
mod tests;
