use super::*;

impl UserSendStore {
    pub(crate) fn cancel_runtime_envelope(
        &self,
        tab_id: &str,
        token: &str,
        send_id: &str,
    ) -> Result<bool, String> {
        let tab = self.tab(tab_id);
        let mut data = tab.data.lock();
        let loaded = self.load(&tab, &mut data)?;
        tab.check_available()?;
        let Some(record) = loaded
            .index
            .records
            .iter()
            .find(|record| {
                record.send_id == send_id
                    && record.client_token.as_deref() == Some(token)
                    && record.state == UserSendState::Queued
                    && record.handoff_session.is_none()
            })
            .cloned()
        else {
            return Ok(false);
        };
        let mut next = loaded.index.clone();
        next.records.retain(|record| record.send_id != send_id);
        continuity::retain_receipt(&mut next, &record, continuity::ReceiptState::Cancelled);
        self.persist(&tab, &next)?;
        loaded.index = next;
        tab.unsettled
            .store(unsettled_count(&loaded.index), Ordering::Release);
        drop(data);
        self.cleanup_dismissed_payload(&record);
        self.emit_queue_change(tab_id);
        Ok(true)
    }
}
