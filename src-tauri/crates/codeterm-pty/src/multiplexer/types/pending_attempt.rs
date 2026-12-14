use super::{PendingDeliveryRecord, PendingDeliveryState};

impl PendingDeliveryRecord {
    pub fn mark_unconfirmed(&mut self) {
        if !self.state.is_accepted() {
            self.state = PendingDeliveryState::Unconfirmed;
        }
    }

    /// Only for an attempt proven to have written nothing: the same record may be sent again.
    pub fn release_unwritten_attempt(&mut self) {
        if matches!(
            self.state,
            PendingDeliveryState::Pending | PendingDeliveryState::Unconfirmed
        ) {
            self.state = PendingDeliveryState::Pending;
            self.attempt_provenance = None;
        }
    }
}
