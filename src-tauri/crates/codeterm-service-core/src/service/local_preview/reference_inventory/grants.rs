//! Pictures that agents of this machine sent to a chat, recorded when the host delivers the message.
//! The sender comes from the host's envelope, so no transcript text can grant anything.

use std::collections::{BTreeMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};

use codeterm_local_preview::references::named_images;
use serde::{Deserialize, Serialize};

use crate::service::{
    messenger::{MessageEnvelope, MessageKind},
    ServiceContext,
};

const MAX_RECIPIENTS: usize = 128;
const MAX_IMAGES: usize = 256;
const MAX_STORE_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
struct Grant {
    sender: String,
    image: String,
}

/// Recipient tab to its grants, oldest first. A grant outlives its sender's tab.
#[derive(Default, Serialize, Deserialize)]
pub(super) struct Grants(BTreeMap<String, Vec<Grant>>);

impl Grants {
    fn insert(&mut self, recipient: &str, sender: &str, images: HashSet<String>) -> bool {
        if !self.0.contains_key(recipient) && self.0.len() >= MAX_RECIPIENTS {
            self.0.pop_first();
        }
        let grants = self.0.entry(recipient.to_owned()).or_default();
        let mut changed = false;
        for image in images {
            if !grants.iter().any(|grant| grant.image == image) {
                grants.push(Grant {
                    sender: sender.to_owned(),
                    image,
                });
                changed = true;
            }
        }
        let excess = grants.len().saturating_sub(MAX_IMAGES);
        grants.drain(..excess);
        changed
    }
}

fn store_path(svc: &ServiceContext) -> PathBuf {
    svc.agent_pad_data_dir
        .join("runtime")
        .join("routed-image-grants.json")
}

fn load(path: &Path) -> Grants {
    let read = || -> Result<Grants, String> {
        let file = match std::fs::File::open(path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Grants::default())
            }
            Err(error) => return Err(error.to_string()),
        };
        let mut bytes = Vec::new();
        file.take(MAX_STORE_BYTES)
            .read_to_end(&mut bytes)
            .map_err(|error| error.to_string())?;
        serde_json::from_slice(&bytes).map_err(|error| error.to_string())
    };
    read().unwrap_or_else(|error| {
        log::warn!("[preview.grants] unreadable store, starting empty: {error}");
        Grants::default()
    })
}

fn save(path: &Path, grants: &Grants) -> Result<(), String> {
    let text = serde_json::to_string(grants).map_err(|error| error.to_string())?;
    if text.len() as u64 > MAX_STORE_BYTES {
        return Err("Image grant store is full".into());
    }
    crate::persisted_state::StateFile::new(path)
        .with_private_permissions()
        .without_backups()
        .save(&text)
}

fn with_grants<T>(svc: &ServiceContext, action: impl FnOnce(&Path, &mut Grants) -> T) -> T {
    let path = store_path(svc);
    let mut grants = svc.chat_registry.preview_references.grants.lock();
    action(&path, grants.get_or_insert_with(|| load(&path)))
}

/// Whether the host saw an agent of this machine send this: no Neighbor, peer, bridge or plugin.
fn local_envelope(envelope: &MessageEnvelope) -> bool {
    matches!(
        envelope.kind,
        MessageKind::Message | MessageKind::Report | MessageKind::Reminder
    ) && !envelope.from_tab.is_empty()
        && !envelope.from_remote_caller
        && !envelope.from_limited_peer
        && envelope.from_mesh.is_none()
        && envelope.peer.is_none()
        && envelope.from_plugin.is_none()
        && envelope.from_app.is_none()
        && envelope.from_neighbor.is_none()
        && envelope.neighbor_friend.is_none()
        && envelope.neighbor_message.is_none()
}

impl ServiceContext {
    /// Whether the tab is a Neighbor's concierge or one of its children.
    pub(crate) fn is_neighbor_tab(&self, tab: &str) -> bool {
        let mux = self.mux.read();
        mux.resolve_tab_id(tab)
            .and_then(|id| mux.get_tab(&id))
            .is_some_and(|tab| tab.neighbor_authority.is_some())
    }

    /// Records the pictures a message names, before the message can appear in the recipient's
    /// chat. A sender that is not an open agent tab of this owner records nothing.
    pub fn record_image_grants(&self, recipient: &str, envelope: &MessageEnvelope, body: &str) {
        if !local_envelope(envelope) || !(body.contains("<ds-") || body.contains("<domios")) {
            return;
        }
        let parties = {
            let mux = self.mux.read();
            mux.resolve_tab_id(&envelope.from_tab)
                .and_then(|id| mux.get_tab(&id))
                .filter(|sender| {
                    sender.neighbor_authority.is_none()
                        && (sender.agent_type.is_some() || sender.agent_booting)
                })
                .map(|sender| {
                    let recipient = mux.resolve_tab_id(recipient);
                    (recipient, sender.id.clone())
                })
        };
        let Some((Some(recipient), sender)) = parties else {
            return;
        };
        let images = named_images(body);
        if images.is_empty() {
            return;
        }
        with_grants(self, |path, grants| {
            if grants.insert(&recipient, &sender, images) {
                if let Err(error) = save(path, grants) {
                    log::warn!("[preview.grants] not saved: {error}");
                }
            }
        });
    }

    pub(crate) fn granted_images(&self, recipient: &str) -> HashSet<String> {
        with_grants(self, |_, grants| {
            grants
                .0
                .get(recipient)
                .into_iter()
                .flatten()
                .map(|grant| grant.image.clone())
                .collect()
        })
    }

    /// A closed chat keeps no grants; the grants its tab sent to other chats stay.
    pub(crate) fn revoke_image_grants(&self, recipient: &str) {
        with_grants(self, |path, grants| {
            if grants.0.remove(recipient).is_some() {
                if let Err(error) = save(path, grants) {
                    log::warn!("[preview.grants] revocation not saved: {error}");
                }
            }
        });
    }
}
