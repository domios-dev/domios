use super::*;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum DeferredPrepCommit {
    Committed,
    Stale,
    Rejected(String),
}

impl UserSendRecord {
    pub(super) fn prepared_suffix(&self) -> &'static str {
        if self.prepared_finalized {
            "prepared_final"
        } else {
            "prepared"
        }
    }
}

impl UserSendStore {
    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn admit_with_follow_up_deferred(
        &self,
        reservation: &UserReservation,
        original: &str,
        prepared: &str,
        body: Option<PreparedUserBody>,
        typed_follow_up: Option<String>,
        held_before_readiness: bool,
        deferred_image_prep: bool,
    ) -> Result<UserSendRecord, String> {
        self.admit_with_follow_up_deferred_with_origin(
            reservation,
            original,
            prepared,
            body,
            typed_follow_up,
            held_before_readiness,
            deferred_image_prep,
            crate::service::messenger::WorkOrigin::Owner,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn admit_with_follow_up_deferred_with_origin(
        &self,
        reservation: &UserReservation,
        original: &str,
        prepared: &str,
        body: Option<PreparedUserBody>,
        typed_follow_up: Option<String>,
        held_before_readiness: bool,
        deferred_image_prep: bool,
        origin: crate::service::messenger::WorkOrigin,
    ) -> Result<UserSendRecord, String> {
        self.admit_with_question(
            reservation,
            original,
            prepared,
            body,
            typed_follow_up,
            held_before_readiness,
            RuntimeAdmission {
                deferred_image_prep,
                direct_local_owner: origin.is_direct_owner(),
                provenance: origin.chat_provenance(),
                ..RuntimeAdmission::default()
            },
        )
    }

    pub(crate) fn base_prepared(&self, record: &UserSendRecord) -> Result<String, String> {
        self.read_payload(
            record,
            record.prepared_suffix(),
            &record.prepared_digest,
            record.prepared_bytes,
        )
    }

    pub(crate) fn final_deferred_transport(
        &self,
        record: &UserSendRecord,
        prepared: &str,
        body: Option<&PreparedUserBody>,
    ) -> Result<String, String> {
        if prepared.len() > MAX_PREPARED_BYTES {
            return Err("prepared transport exceeds storage bound".into());
        }
        let tab = self.tab(&record.authority.tab_id);
        let prepared = match body {
            Some(body) => rebase_prepared_pointer(
                prepared,
                &body.returned_path,
                &tab.payload_path(&record.send_id, "body")?,
            )?,
            None => prepared.to_string(),
        };
        Ok(codeterm_pty::pty::ansi::sanitize_agent_prompt_input(
            &prepared,
        ))
    }

    pub(crate) fn complete_deferred_image_prep(
        &self,
        record: &UserSendRecord,
        prepared: &str,
        body: Option<PreparedUserBody>,
        typed_follow_up: Option<String>,
    ) -> Result<DeferredPrepCommit, String> {
        if prepared.len() > MAX_PREPARED_BYTES
            || body
                .as_ref()
                .is_some_and(|body| body.bytes.len() > MAX_PREPARED_BYTES)
            || typed_follow_up
                .as_ref()
                .is_some_and(|text| text.len() > MAX_PREPARED_BYTES)
        {
            return Ok(DeferredPrepCommit::Rejected(
                "user payload exceeds bounded storage work".into(),
            ));
        }
        let tab = self.tab(&record.authority.tab_id);
        let body_path = tab.payload_path(&record.send_id, "body")?;
        let prepared = match self.final_deferred_transport(record, prepared, body.as_ref()) {
            Ok(value) => value,
            Err(reason) => return Ok(DeferredPrepCommit::Rejected(reason)),
        };
        let mut data = tab.data.lock();
        let loaded = self.load(&tab, &mut data)?;
        tab.check_available()?;
        let mut next = loaded.index.clone();
        let Some(current) = next
            .records
            .iter_mut()
            .find(|item| item.send_id == record.send_id)
        else {
            return Ok(DeferredPrepCommit::Stale);
        };
        if current.state != UserSendState::Queued
            || !current.deferred_image_prep
            || current.edit.is_some()
            || current.authority != record.authority
            || current.owner_epoch != self.epoch
            || record.owner_epoch != self.epoch
        {
            return Ok(DeferredPrepCommit::Stale);
        }
        let body_path_str = match body
            .as_ref()
            .map(|_| {
                body_path
                    .to_str()
                    .map(|path| codeterm_paths::strip_verbatim_prefix(path).to_string())
                    .ok_or("durable prepared path is not Unicode")
            })
            .transpose()
        {
            Ok(value) => value,
            Err(reason) => return Ok(DeferredPrepCommit::Rejected(reason.into())),
        };
        current.prepared_digest = digest(prepared.as_bytes());
        current.prepared_bytes = prepared.len();
        current.body_digest = body.as_ref().map(|body| digest(&body.bytes));
        current.body_path = body_path_str;
        current.body_bytes = body.as_ref().map_or(0, |body| body.bytes.len());
        current.typed_follow_up = typed_follow_up;
        current.deferred_image_prep = false;
        current.prepared_finalized = true;
        if let Err(reason) = validate_index(&next, &record.authority.tab_id) {
            return Ok(DeferredPrepCommit::Rejected(reason));
        }
        // Write finalized payload to a new suffix so the committed index's <send_id>.prepared
        // remains intact if a crash or persist failure occurs before index.json commits.
        let persisted = (|| {
            self.boundary("payload")?;
            write_replace(
                &tab.payload_path(&record.send_id, "prepared_final")?,
                prepared.as_bytes(),
            )?;
            if let Some(body) = body {
                write_replace(&body_path, &body.bytes)?;
            }
            sync_directory(&tab.dir)?;
            self.persist(&tab, &next)
        })();
        if let Err(error) = persisted {
            return Err(tab.fail_storage(error));
        }
        loaded.index = next;
        if let Ok(superseded) = tab.payload_path(&record.send_id, "prepared") {
            if let Err(error) = fs::remove_file(&superseded) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    log::debug!("[chat-send] superseded deferred prepared cleanup failed: {error}");
                }
            } else if let Err(error) = sync_directory(&tab.dir) {
                log::debug!("[chat-send] superseded deferred prepared sync failed: {error}");
            }
        }
        Ok(DeferredPrepCommit::Committed)
    }
}
