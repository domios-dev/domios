use super::*;
use std::collections::BTreeMap;

#[derive(Default)]
pub struct Cell {
    known: parking_lot::Mutex<BTreeMap<String, KnownReceiver>>,
    version: AtomicU64,
}

pub struct KnownReceiver {
    generation: u64,
    receiver: FriendReceiver,
}

#[derive(Clone, PartialEq, Eq)]
pub struct FriendReceiver {
    pub status: ReceiverStatus,
    pub binding: String,
}

impl FriendReceiver {
    #[cfg(test)]
    pub fn from_status(status: &ReceiverStatus) -> Self {
        Self {
            status: status.clone(),
            binding: codeterm_neighbors::crypto::sha256_hex(&serde_json::to_vec(status).unwrap()),
        }
    }

    pub fn from_projection(
        receiver: codeterm_neighbors::wire::EffectiveReceiver,
        installation: &str,
    ) -> Result<Self, String> {
        if receiver.revision > codeterm_neighbors::wire::MAX_SAFE_INTEGER
            || receiver.receiving
                && (receiver.installation_id.is_none() || receiver.enc_key_id.is_none())
        {
            return Err(Error::InvalidEnvelope.to_string());
        }
        let fields = json!([
            receiver.installation_id,
            receiver.enc_key_id,
            receiver.revision,
            receiver.receiving
        ]);
        let binding = codeterm_neighbors::crypto::sha256_hex(
            &serde_json::to_vec(&fields).map_err(|_| Error::InvalidEnvelope.to_string())?,
        );
        Ok(Self {
            status: ReceiverStatus::effective(&receiver, installation),
            binding,
        })
    }
}

pub struct Change {
    pub version: u64,
    pub friendship_id: String,
    pub previous: Option<FriendReceiver>,
    pub current: Option<FriendReceiver>,
}

pub trait NeighborsExt {
    fn neighbor_friend_receiver_views(&self) -> Value;
    fn neighbor_friend_receiver_snapshot(
        &self,
    ) -> (
        BTreeMap<String, codeterm_neighbors::responses::ReceiverState>,
        u64,
    );
    fn stop_neighbor_concierge_listener(&self, friendship: &str);
    fn retire_neighbor_concierge_listener(
        &self,
        friendship: &str,
        status: codeterm_neighbors::supervisor::ListenerState,
    );
    fn neighbor_friend_receiving_here(&self, friendship: &str) -> bool;
    fn neighbor_friend_receiver(&self, friendship: &str) -> Option<ReceiverStatus>;
    fn neighbor_friend_receiver_binding(&self, friendship: &str) -> Option<String>;
    fn require_neighbor_friend_receiver(
        &self,
        friendship: &str,
        revision: Option<u64>,
    ) -> codeterm_neighbors::Result<()>;
    fn forget_neighbor_friend_receivers(&self) -> u64;
    fn retire_neighbor_friend_receivers(&self) -> Vec<String>;
    #[cfg(test)]
    fn forget_neighbor_friend_receiver(&self, friendship: &str) -> u64;
    fn remember_neighbor_friend_receiver(
        &self,
        friendship: &str,
        receiver: FriendReceiver,
        generation: u64,
    ) -> Result<Vec<Change>, String>;
    fn remember_neighbor_friend_receivers(
        &self,
        receivers: BTreeMap<String, FriendReceiver>,
        generation: u64,
    ) -> Result<Vec<Change>, String>;
    #[cfg(any(test, feature = "test-support"))]
    fn set_neighbor_friend_receiver_for_test(
        &self,
        friendship: &str,
        receiving_here: Option<bool>,
        revision: u64,
    );
    #[cfg(any(test, feature = "test-support"))]
    fn set_neighbor_friend_receiver_binding_for_test(&self, friendship: &str, binding: &str);
}

impl NeighborsExt for ServiceContext {
    fn neighbor_friend_receiver_views(&self) -> Value {
        json!(self.neighbor_friend_receiver_snapshot().0)
    }

    fn neighbor_friend_receiver_snapshot(
        &self,
    ) -> (
        BTreeMap<String, codeterm_neighbors::responses::ReceiverState>,
        u64,
    ) {
        let lapsed = self.neighbor_lapsed_installations();
        let installations = self.neighbor_receiver_installations();
        let generation = self.neighbor_cell().generation.load(Ordering::Acquire);
        let cell = self.extensions.get_or_init(Cell::default);
        let known = cell.known.lock();
        let views: BTreeMap<String, codeterm_neighbors::responses::ReceiverState> = known
            .iter()
            .filter(|(_, known)| known.generation == generation)
            .map(|(id, known)| {
                (
                    id.clone(),
                    Self::receiver_state(&known.receiver.status, &lapsed, &installations),
                )
            })
            .collect();
        (views, cell.version.load(Ordering::Acquire))
    }

    fn stop_neighbor_concierge_listener(&self, friendship: &str) {
        self.retire_neighbor_concierge_listener(
            friendship,
            codeterm_neighbors::supervisor::ListenerState::Stopped,
        );
    }

    fn retire_neighbor_concierge_listener(
        &self,
        friendship: &str,
        status: codeterm_neighbors::supervisor::ListenerState,
    ) {
        let stopped = {
            let mut listeners = self.neighbor_cell().listeners.lock();
            if let Some(listener) = listeners.active.remove(friendship) {
                let _ = listener.shutdown.send(true);
                listeners.retired.insert(friendship.into(), listener.task);
                true
            } else {
                false
            }
        };
        if stopped {
            self.neighbor_cell()
                .states
                .lock()
                .insert(friendship.into(), status);
            self.ui.emit(
                "neighbor-runtime-status",
                json!(
                    codeterm_neighbors::responses::NeighborListenerEvent::Listener {
                        friendship_id: Some(friendship.into()),
                        status,
                        error: None,
                        reason: None
                    }
                ),
            );
        }
    }
    fn neighbor_friend_receiving_here(&self, friendship: &str) -> bool {
        self.neighbor_friend_receiver(friendship)
            .is_some_and(|status| status.receiving_here())
    }

    fn neighbor_friend_receiver(&self, friendship: &str) -> Option<ReceiverStatus> {
        self.require_neighbors_enabled().ok()?;
        let generation = self.neighbor_cell().generation.load(Ordering::Acquire);
        if self.neighbor_stop_local_pending(generation) {
            return None;
        }
        self.extensions
            .get_or_init(Cell::default)
            .known
            .lock()
            .get(friendship)
            .filter(|known| known.generation == generation)
            .map(|known| known.receiver.status.clone())
    }

    fn neighbor_friend_receiver_binding(&self, friendship: &str) -> Option<String> {
        self.require_neighbors_enabled().ok()?;
        let generation = self.neighbor_cell().generation.load(Ordering::Acquire);
        if self.neighbor_stop_local_pending(generation) {
            return None;
        }
        self.extensions
            .get_or_init(Cell::default)
            .known
            .lock()
            .get(friendship)
            .filter(|known| known.generation == generation)
            .map(|known| known.receiver.binding.clone())
    }

    fn require_neighbor_friend_receiver(
        &self,
        friendship: &str,
        revision: Option<u64>,
    ) -> codeterm_neighbors::Result<()> {
        self.neighbor_friend_receiver(friendship)
            .filter(|status| {
                status.receiving_here()
                    && revision.is_none_or(|revision| revision == status.receiver_revision)
            })
            .map(|_| ())
            .ok_or(Error::NotReceiver)
    }

    fn forget_neighbor_friend_receivers(&self) -> u64 {
        let cell = self.extensions.get_or_init(Cell::default);
        let version = {
            let mut known = cell.known.lock();
            known.clear();
            cell.version.fetch_add(1, Ordering::AcqRel) + 1
        };
        self.reset_neighbor_restore_grants_loaded();
        version
    }

    fn retire_neighbor_friend_receivers(&self) -> Vec<String> {
        let cell = self.extensions.get_or_init(Cell::default);
        let retired = {
            let mut known = cell.known.lock();
            let generation = self.retire_neighbor_runtime_generation();
            cell.version.fetch_add(1, Ordering::AcqRel);
            std::mem::take(&mut *known)
                .into_iter()
                .filter(|(id, entry)| {
                    hex_id(id, 64)
                        && entry.generation == generation
                        && entry.receiver.status.receiving_here()
                })
                .map(|(id, _)| id)
                .collect()
        };
        self.reset_neighbor_restore_grants_loaded();
        retired
    }

    #[cfg(test)]
    fn forget_neighbor_friend_receiver(&self, friendship: &str) -> u64 {
        let cell = self.extensions.get_or_init(Cell::default);
        let mut known = cell.known.lock();
        known.remove(friendship);
        cell.version.fetch_add(1, Ordering::AcqRel) + 1
    }

    fn remember_neighbor_friend_receiver(
        &self,
        friendship: &str,
        receiver: FriendReceiver,
        generation: u64,
    ) -> Result<Vec<Change>, String> {
        let cell = self.extensions.get_or_init(Cell::default);
        let mut known = cell.known.lock();
        self.require_neighbor_generation(generation)?;
        let previous = known
            .get(friendship)
            .filter(|known| known.generation == generation)
            .map(|known| known.receiver.clone());
        if previous.as_ref() == Some(&receiver) {
            return Ok(vec![]);
        }
        known.insert(
            friendship.into(),
            KnownReceiver {
                generation,
                receiver: receiver.clone(),
            },
        );
        let version = cell.version.fetch_add(1, Ordering::AcqRel) + 1;
        drop(known);
        self.notify_neighbor_restore_ready(None);
        Ok(vec![Change {
            version,
            friendship_id: friendship.into(),
            previous,
            current: Some(receiver),
        }])
    }

    fn remember_neighbor_friend_receivers(
        &self,
        receivers: BTreeMap<String, FriendReceiver>,
        generation: u64,
    ) -> Result<Vec<Change>, String> {
        let cell = self.extensions.get_or_init(Cell::default);
        let mut known = cell.known.lock();
        self.require_neighbor_generation(generation)?;
        let mut changes = Vec::new();
        for friendship in known
            .keys()
            .chain(receivers.keys())
            .cloned()
            .collect::<std::collections::BTreeSet<_>>()
        {
            let previous = known
                .get(&friendship)
                .filter(|value| value.generation == generation)
                .map(|value| value.receiver.clone());
            let current = receivers.get(&friendship).cloned();
            if previous != current {
                changes.push(Change {
                    version: 0,
                    friendship_id: friendship,
                    previous,
                    current,
                });
            }
        }
        *known = receivers
            .into_iter()
            .map(|(id, receiver)| {
                (
                    id,
                    KnownReceiver {
                        generation,
                        receiver,
                    },
                )
            })
            .collect();
        if !changes.is_empty() {
            let version = cell.version.fetch_add(1, Ordering::AcqRel) + 1;
            for change in &mut changes {
                change.version = version;
            }
        }
        drop(known);
        self.notify_neighbor_restore_ready(None);
        Ok(changes)
    }

    #[cfg(any(test, feature = "test-support"))]
    fn set_neighbor_friend_receiver_for_test(
        &self,
        friendship: &str,
        receiving_here: Option<bool>,
        revision: u64,
    ) {
        let cell = self.extensions.get_or_init(Cell::default);
        let mut known = cell.known.lock();
        if let Some(here) = receiving_here {
            known.insert(
                friendship.into(),
                KnownReceiver {
                    generation: self.neighbor_cell().generation.load(Ordering::Acquire),
                    receiver: FriendReceiver {
                        binding: format!("fixture:{here}:{revision}"),
                        status: ReceiverStatus {
                            receiver_revision: revision,
                            receiver_installation_id: Some(
                                if here {
                                    "fixture-here"
                                } else {
                                    "fixture-elsewhere"
                                }
                                .into(),
                            ),
                            receiver_encryption_key_id: None,
                            receiver_machine_label: Some("Fixture".into()),
                            receiving_enabled: true,
                            is_me: here,
                        },
                    },
                },
            );
        } else {
            known.remove(friendship);
        }
        cell.version.fetch_add(1, Ordering::AcqRel);
        drop(known);
        self.notify_neighbor_restore_ready(None);
    }

    #[cfg(any(test, feature = "test-support"))]
    fn set_neighbor_friend_receiver_binding_for_test(&self, friendship: &str, binding: &str) {
        let cell = self.extensions.get_or_init(Cell::default);
        if let Some(known) = cell.known.lock().get_mut(friendship) {
            known.receiver.binding = binding.into();
            cell.version.fetch_add(1, Ordering::AcqRel);
        }
    }
}

#[cfg(test)]
pub mod tests;
