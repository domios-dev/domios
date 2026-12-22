use crate::service::tab_chat::chatbackend_history::digest_origin_path;
use codeterm_util::private_file;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{io, path::Path};

const MAX_ENTRIES: usize = 64;
const MAX_RECORD_BYTES: usize = 512 * 1024;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct RecordedMember {
    pub(super) send_id: String,
    pub(super) body: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(super) enum RecordedEntry {
    OwnerBatch {
        body_sha256: String,
        members: Vec<RecordedMember>,
    },
    SingleOwner {
        body_sha256: String,
        content: String,
    },
}

impl RecordedEntry {
    fn body_sha256(&self) -> &str {
        match self {
            Self::OwnerBatch { body_sha256, .. } | Self::SingleOwner { body_sha256, .. } => {
                body_sha256
            }
        }
    }
}

#[derive(Default, Serialize, Deserialize)]
pub(super) struct DigestOriginStore {
    entries: Vec<RecordedEntry>,
}

pub(super) fn body_fingerprint(body: &str) -> String {
    let normalized = if body.contains('\r') {
        body.replace("\r\n", "\n")
    } else {
        body.to_owned()
    };
    let trimmed = normalized.trim_end_matches('\n');
    let digest = Sha256::digest(trimmed.as_bytes());
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

impl DigestOriginStore {
    pub(super) fn read(path: &Path) -> io::Result<Self> {
        let file = private_file::open_owner_only(path, MAX_RECORD_BYTES as u64)?;
        Ok(serde_json::from_reader(file)?)
    }

    fn write(&self, path: &Path) -> io::Result<()> {
        let bytes = serde_json::to_vec(self)?;
        if bytes.len() > MAX_RECORD_BYTES {
            return Err(io::Error::other(
                "Digest origin record exceeds its size bound",
            ));
        }
        private_file::write_atomic(path, &bytes)
    }

    pub(super) fn lookup(&self, body: &str) -> Option<&RecordedEntry> {
        let fingerprint = body_fingerprint(body);
        self.entries
            .iter()
            .rev()
            .find(|entry| entry.body_sha256() == fingerprint)
    }

    pub(super) fn record_at(path: &Path, entry: RecordedEntry) -> io::Result<()> {
        let mut current = match Self::read(path) {
            Ok(existing) => existing,
            Err(error) if error.kind() == io::ErrorKind::NotFound => Self::default(),
            Err(error) => return Err(error),
        };
        let fp = entry.body_sha256().to_owned();
        current
            .entries
            .retain(|existing| existing.body_sha256() != fp);
        current.entries.push(entry);
        while current.entries.len() > MAX_ENTRIES {
            current.entries.remove(0);
        }
        while serde_json::to_vec(&current)
            .map(|bytes| bytes.len() > MAX_RECORD_BYTES)
            .unwrap_or(true)
        {
            if current.entries.len() <= 1 {
                return Ok(());
            }
            current.entries.remove(0);
        }
        current.write(path)
    }
}

pub(crate) fn load_for_session(
    provider: Option<&str>,
    session: Option<&str>,
) -> Option<DigestOriginStore> {
    let (provider, session) = (provider?, session?);
    if provider.is_empty() || session.is_empty() {
        return None;
    }
    let path = digest_origin_path(provider, session);
    match DigestOriginStore::read(&path) {
        Ok(store) if !store.entries.is_empty() => Some(store),
        Ok(_) => None,
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => {
            log::warn!("[runtime-transcript] digest origin could not be restored: {error}");
            None
        }
    }
}

pub(crate) fn record_owner_batch(
    provider: &str,
    session: &str,
    body: &str,
    members: Vec<(String, String)>,
) {
    if provider.is_empty() || session.is_empty() || members.len() < 2 {
        return;
    }
    let path = digest_origin_path(provider, session);
    let entry = RecordedEntry::OwnerBatch {
        body_sha256: body_fingerprint(body),
        members: members
            .into_iter()
            .map(|(send_id, body)| RecordedMember { send_id, body })
            .collect(),
    };
    if let Err(error) = DigestOriginStore::record_at(&path, entry) {
        log::warn!("[runtime-transcript] digest origin batch could not be saved: {error}");
    }
}

pub(crate) fn record_single_owner(provider: &str, session: &str, body: &str, content: &str) {
    if provider.is_empty() || session.is_empty() {
        return;
    }
    let path = digest_origin_path(provider, session);
    let entry = RecordedEntry::SingleOwner {
        body_sha256: body_fingerprint(body),
        content: content.to_owned(),
    };
    if let Err(error) = DigestOriginStore::record_at(&path, entry) {
        log::warn!("[runtime-transcript] digest origin single-owner could not be saved: {error}");
    }
}
