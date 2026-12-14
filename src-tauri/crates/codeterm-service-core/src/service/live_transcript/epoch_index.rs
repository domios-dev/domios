use std::io;
use std::path::{Path, PathBuf};

use crate::multiplexer::types::{ContextEpochArchive, ContextEpochTransport};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::store::{
    encoded_record_path, invalid_data, invalid_input, read_private, refused, validate_record_id,
    validate_tab_id, write_private, MAX_RECORD_BYTES,
};
use super::{
    BindingTarget, ConciergeEpoch, EpochArchive, EpochHistory, TranscriptBinding,
    TranscriptOwnerState, TranscriptStore,
};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct EpochDocument {
    owner_tab_id: String,
    pub(super) activation_revision: u64,
    pub(super) history: EpochHistory,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) archive_source: Option<ContextEpochArchive>,
    #[serde(default)]
    admitted_turn: bool,
}

impl TranscriptStore {
    pub fn stage_epoch(&self, expected_revision: u64, epoch: ConciergeEpoch) -> io::Result<()> {
        self.stage_epoch_document(expected_revision, epoch, None)
    }

    pub fn stage_attached_epoch(
        &self,
        expected_revision: u64,
        epoch: ConciergeEpoch,
        archive_source: ContextEpochArchive,
    ) -> io::Result<()> {
        if archive_source.provider != epoch.provider
            || archive_source.session_id != epoch.session_id
            || archive_source.transport != ContextEpochTransport::ChatBackend
        {
            return Err(invalid_input(
                "Transcript archive source does not match the epoch",
            ));
        }
        self.stage_epoch_document(expected_revision, epoch, Some(archive_source))
    }

    fn stage_epoch_document(
        &self,
        expected_revision: u64,
        epoch: ConciergeEpoch,
        archive_source: Option<ContextEpochArchive>,
    ) -> io::Result<()> {
        validate_epoch(&epoch)?;
        let mut state = self.inner.state.lock();
        state.require_healthy()?;
        state.binding.require_open()?;
        state.binding.require_revision(expected_revision)?;
        let owner_tab_id = &state.binding.binding.owner_tab_id;
        if let Some(existing) = read_epoch(&self.inner.root, owner_tab_id, &epoch.epoch_id)? {
            if existing.activation_revision == expected_revision
                && existing.history.epoch == epoch
                && existing.history.archive.is_none()
                && existing.archive_source == archive_source
            {
                return Ok(());
            }
            return Err(refused("Transcript epoch identity is already committed"));
        }
        if archive_source.is_some() {
            let path =
                session_reservation_path(&self.inner.root, &epoch.provider, &epoch.session_id);
            match read_private::<String>(&path, MAX_RECORD_BYTES)? {
                Some(existing) if existing != epoch.epoch_id => {
                    return Err(refused(
                        "Transcript router provider session was already used",
                    ));
                }
                Some(_) => {}
                None => {
                    if let Err(error) = write_private(&path, &epoch.epoch_id, MAX_RECORD_BYTES) {
                        state.fence_writes();
                        return Err(error);
                    }
                }
            }
        }
        let path = epoch_path(&self.inner.root, &epoch.epoch_id);
        let record = EpochDocument {
            owner_tab_id: owner_tab_id.clone(),
            activation_revision: expected_revision,
            archive_source,
            admitted_turn: false,
            history: EpochHistory {
                epoch,
                archive: None,
            },
        };
        if let Err(error) = write_private(&path, &record, MAX_RECORD_BYTES) {
            state.fence_writes();
            return Err(error);
        }
        Ok(())
    }

    pub fn epoch(&self, epoch_id: &str) -> io::Result<Option<EpochHistory>> {
        let state = self.inner.state.lock();
        state.require_healthy()?;
        Ok(read_epoch(
            &self.inner.root,
            &state.binding.binding.owner_tab_id,
            epoch_id,
        )?
        .map(|document| document.history))
    }

    pub(in crate::service) fn has_router_session(
        &self,
        provider: &str,
        session: &str,
    ) -> io::Result<bool> {
        session_reservation_path(&self.inner.root, provider, session).try_exists()
    }

    pub(in crate::service) fn persisted_router_session(
        runtime_dir: &Path,
        provider: &str,
        session: &str,
    ) -> io::Result<bool> {
        let owners = match std::fs::read_dir(runtime_dir.join("transcripts")) {
            Ok(owners) => owners,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(error),
        };
        for owner in owners {
            let owner = owner?;
            if owner.file_type()?.is_dir()
                && session_reservation_path(&owner.path(), provider, session).try_exists()?
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub fn epoch_archive_source(&self, epoch: &ConciergeEpoch) -> io::Result<ContextEpochArchive> {
        let state = self.inner.state.lock();
        state.require_healthy()?;
        let document = require_epoch(
            &self.inner.root,
            &state.binding.binding.owner_tab_id,
            &epoch.epoch_id,
        )?;
        if document.history.epoch != *epoch {
            return Err(refused("Transcript archive source has a different epoch"));
        }
        document
            .archive_source
            .ok_or_else(|| refused("Transcript epoch has no archive source"))
    }

    pub(in crate::service) fn mark_epoch_admitted(
        &self,
        binding: &TranscriptBinding,
        epoch: &ConciergeEpoch,
    ) -> io::Result<()> {
        let mut state = self.inner.state.lock();
        self.require_cursor(&state, binding)?;
        if !matches!(&binding.target, BindingTarget::Attached { epoch_id } if epoch_id == &epoch.epoch_id)
        {
            return Err(refused("Transcript route requires an attached epoch"));
        }
        let mut document = require_epoch(&self.inner.root, &binding.owner_tab_id, &epoch.epoch_id)?;
        if document.history.epoch != *epoch || document.history.archive.is_some() {
            return Err(refused("Transcript route epoch identity mismatch"));
        }
        if !document.admitted_turn {
            document.admitted_turn = true;
            if let Err(error) = write_private(
                &epoch_path(&self.inner.root, &epoch.epoch_id),
                &document,
                MAX_RECORD_BYTES,
            ) {
                state.fence_writes();
                return Err(error);
            }
        }
        Ok(())
    }

    pub(in crate::service) fn epoch_has_admitted_turn(
        &self,
        epoch: &ConciergeEpoch,
    ) -> io::Result<bool> {
        let state = self.inner.state.lock();
        state.require_healthy()?;
        let document = require_epoch(
            &self.inner.root,
            &state.binding.binding.owner_tab_id,
            &epoch.epoch_id,
        )?;
        if document.history.epoch != *epoch || document.archive_source.is_none() {
            return Err(refused("Transcript epoch admission history is unavailable"));
        }
        Ok(document.admitted_turn)
    }

    pub fn archive_epoch(&self, epoch: &ConciergeEpoch, archive: EpochArchive) -> io::Result<()> {
        let mut state = self.inner.state.lock();
        state.require_healthy()?;
        let mut document = require_epoch(
            &self.inner.root,
            &state.binding.binding.owner_tab_id,
            &epoch.epoch_id,
        )?;
        if document.history.epoch != *epoch {
            return Err(refused("Transcript epoch identity mismatch"));
        }
        if matches!(&state.binding.owner, TranscriptOwnerState::Open { .. })
            && matches!(&state.binding.binding.target, BindingTarget::Attached { epoch_id } if epoch_id == &epoch.epoch_id)
        {
            return Err(refused(
                "Fence the active transcript epoch before archiving",
            ));
        }
        if archive.history_ref.is_empty()
            || archive.history_ref.len() > 4096
            || archive.ended_at_ms < epoch.started_at_ms
        {
            return Err(invalid_input("Invalid transcript epoch archive"));
        }
        if let Some(source) = &document.archive_source {
            if serde_json::from_str::<ContextEpochArchive>(&archive.history_ref)
                .ok()
                .as_ref()
                != Some(source)
            {
                return Err(refused("Transcript archive identity mismatch"));
            }
        }
        if let Some(existing) = document.history.archive {
            return if existing == archive {
                Ok(())
            } else {
                Err(refused(
                    "Transcript epoch archive identity is already committed",
                ))
            };
        }
        document.history.archive = Some(archive);
        if let Err(error) = write_private(
            &epoch_path(&self.inner.root, &epoch.epoch_id),
            &document,
            MAX_RECORD_BYTES,
        ) {
            state.fence_writes();
            return Err(error);
        }
        Ok(())
    }
}

pub(super) fn require_epoch(
    root: &Path,
    owner_tab_id: &str,
    epoch_id: &str,
) -> io::Result<EpochDocument> {
    read_epoch(root, owner_tab_id, epoch_id)?
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "Transcript epoch is missing"))
}

fn read_epoch(
    root: &Path,
    owner_tab_id: &str,
    epoch_id: &str,
) -> io::Result<Option<EpochDocument>> {
    validate_record_id(epoch_id)?;
    let record = read_private::<EpochDocument>(&epoch_path(root, epoch_id), MAX_RECORD_BYTES)?;
    if let Some(record) = &record {
        if record.owner_tab_id != owner_tab_id || record.history.epoch.epoch_id != epoch_id {
            return Err(invalid_data("Transcript epoch identity mismatch"));
        }
        validate_epoch(&record.history.epoch)?;
        if let Some(source) = &record.archive_source {
            let epoch = &record.history.epoch;
            if source.provider != epoch.provider
                || source.session_id != epoch.session_id
                || source.transport != ContextEpochTransport::ChatBackend
                || read_private::<String>(
                    &session_reservation_path(root, &epoch.provider, &epoch.session_id),
                    MAX_RECORD_BYTES,
                )?
                .as_deref()
                    != Some(epoch_id)
            {
                return Err(invalid_data(
                    "Transcript epoch archive source identity mismatch",
                ));
            }
        }
    }
    Ok(record)
}

fn epoch_path(root: &Path, epoch_id: &str) -> PathBuf {
    encoded_record_path(&root.join("concierge_epochs"), epoch_id)
}

fn session_reservation_path(root: &Path, provider: &str, session_id: &str) -> PathBuf {
    let mut key = Sha256::new();
    key.update((provider.len() as u64).to_le_bytes());
    key.update(provider.as_bytes());
    key.update(session_id.as_bytes());
    root.join("concierge_epochs")
        .join(format!("session-{:x}.json", key.finalize()))
}

fn validate_epoch(epoch: &ConciergeEpoch) -> io::Result<()> {
    validate_record_id(&epoch.epoch_id)?;
    validate_tab_id(&epoch.runtime_tab_id)?;
    if [&epoch.session_id, &epoch.binding_nonce, &epoch.provider]
        .iter()
        .any(|value| value.is_empty() || value.len() > 512)
        || epoch.model.as_ref().is_some_and(|model| model.len() > 512)
    {
        return Err(invalid_input("Invalid transcript epoch runtime identity"));
    }
    Ok(())
}
