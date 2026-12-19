//! Per-app opaque frame tickets for remote web clients (`/app-frames/<ticket>/...`).
//!
//! Tickets are bound server-side to one target (a local app or a paired peer's app), the issuing
//! owner credential/client, and the daemon's remote-access epoch. After `ACTIVE_TICKET_TTL`
//! without renewal a ticket stops serving and stays dormant for `DORMANT_TICKET_TTL` so a waking
//! phone can renew the same ticket and nonce without reloading the iframe. App close, explicit
//! revoke, sign-out, or remote-access epoch changes kill the ticket immediately and permanently.

use std::collections::HashMap;
use std::fmt;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use tokio::sync::watch;

use super::types::{ActiveAppInstance, WorkspaceAppSource};

pub const ACTIVE_TICKET_TTL: Duration = Duration::from_secs(10 * 60);
pub const DORMANT_TICKET_TTL: Duration = Duration::from_secs(24 * 60 * 60);
pub const MAX_REMOTE_FRAME_TICKETS: usize = 256;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RemoteFrameTarget {
    Local { app_id: String },
    Peer { peer_id: String, app_id: String },
}

impl RemoteFrameTarget {
    pub fn app_id(&self) -> &str {
        match self {
            Self::Local { app_id } | Self::Peer { app_id, .. } => app_id,
        }
    }

    pub fn peer_id(&self) -> Option<&str> {
        match self {
            Self::Local { .. } => None,
            Self::Peer { peer_id, .. } => Some(peer_id),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RemoteFrameOwner {
    pub token_fp: String,
    pub client_id: Option<String>,
    pub remote_access_epoch: Option<u64>,
}

#[derive(Clone, PartialEq, Eq)]
pub struct IssuedRemoteFrame {
    pub ticket: String,
    pub nonce: String,
    pub expires_at_ms: u64,
    pub ttl_ms: u64,
}

impl fmt::Debug for IssuedRemoteFrame {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("IssuedRemoteFrame")
            .field("ticket", &"<redacted>")
            .field("nonce", &"<redacted>")
            .field("expires_at_ms", &self.expires_at_ms)
            .field("ttl_ms", &self.ttl_ms)
            .finish()
    }
}

#[derive(Clone)]
pub struct ActiveRemoteFrame {
    pub target: RemoteFrameTarget,
    pub nonce: String,
    pub parent_origin: Option<String>,
    pub expires_at: Instant,
    pub revoked: watch::Receiver<bool>,
}

impl fmt::Debug for ActiveRemoteFrame {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ActiveRemoteFrame")
            .field("target", &self.target)
            .field("nonce", &"<redacted>")
            .field("parent_origin", &self.parent_origin)
            .finish()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RemoteFrameError {
    CapacityFull,
    NotFound,
    Forbidden,
}

struct TicketEntry {
    target: RemoteFrameTarget,
    owner: RemoteFrameOwner,
    nonce: String,
    parent_origin: Option<String>,
    expires_at: Instant,
    dormant_until: Instant,
    revoked_tx: watch::Sender<bool>,
}

impl TicketEntry {
    fn mark_revoked(&self) {
        let _ = self.revoked_tx.send(true);
    }
}

#[derive(Default)]
pub struct RemoteFrameTickets {
    entries: Mutex<HashMap<String, TicketEntry>>,
}

pub fn is_valid_ticket(ticket: &str) -> bool {
    ticket.len() == 64 && ticket.bytes().all(|b| b.is_ascii_hexdigit())
}

fn generate_ticket() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

fn generate_nonce() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn purge_expired(entries: &mut HashMap<String, TicketEntry>, now: Instant) {
    entries.retain(|_, entry| {
        if entry.dormant_until <= now {
            entry.mark_revoked();
            false
        } else {
            true
        }
    });
}

fn evict_oldest_dormant(entries: &mut HashMap<String, TicketEntry>, now: Instant) -> bool {
    let victim = entries
        .iter()
        .filter(|(_, entry)| entry.expires_at <= now)
        .min_by_key(|(_, entry)| entry.dormant_until)
        .map(|(ticket, _)| ticket.clone());
    if let Some(ticket) = victim {
        if let Some(removed) = entries.remove(&ticket) {
            removed.mark_revoked();
        }
        true
    } else {
        false
    }
}

impl RemoteFrameTickets {
    pub fn issue(
        &self,
        target: RemoteFrameTarget,
        owner: RemoteFrameOwner,
        parent_origin: Option<String>,
    ) -> Result<IssuedRemoteFrame, RemoteFrameError> {
        self.issue_at(target, owner, parent_origin, Instant::now(), now_epoch_ms())
    }

    pub fn issue_at(
        &self,
        target: RemoteFrameTarget,
        owner: RemoteFrameOwner,
        parent_origin: Option<String>,
        now: Instant,
        now_ms: u64,
    ) -> Result<IssuedRemoteFrame, RemoteFrameError> {
        let mut entries = self.entries.lock();
        purge_expired(&mut entries, now);
        while entries.len() >= MAX_REMOTE_FRAME_TICKETS {
            if !evict_oldest_dormant(&mut entries, now) {
                return Err(RemoteFrameError::CapacityFull);
            }
        }
        let ticket = generate_ticket();
        let nonce = generate_nonce();
        let ttl_ms = ACTIVE_TICKET_TTL.as_millis() as u64;
        let expires_at = now + ACTIVE_TICKET_TTL;
        let dormant_until = expires_at + DORMANT_TICKET_TTL;
        let (revoked_tx, _) = watch::channel(false);
        entries.insert(
            ticket.clone(),
            TicketEntry {
                target,
                owner,
                nonce: nonce.clone(),
                parent_origin,
                expires_at,
                dormant_until,
                revoked_tx,
            },
        );
        Ok(IssuedRemoteFrame {
            ticket,
            nonce,
            expires_at_ms: now_ms.saturating_add(ttl_ms),
            ttl_ms,
        })
    }

    pub fn renew(
        &self,
        ticket: &str,
        target: &RemoteFrameTarget,
        owner: &RemoteFrameOwner,
        parent_origin: Option<String>,
    ) -> Result<IssuedRemoteFrame, RemoteFrameError> {
        self.renew_at(
            ticket,
            target,
            owner,
            parent_origin,
            Instant::now(),
            now_epoch_ms(),
        )
    }

    pub fn renew_at(
        &self,
        ticket: &str,
        target: &RemoteFrameTarget,
        owner: &RemoteFrameOwner,
        parent_origin: Option<String>,
        now: Instant,
        now_ms: u64,
    ) -> Result<IssuedRemoteFrame, RemoteFrameError> {
        if !is_valid_ticket(ticket) {
            return Err(RemoteFrameError::NotFound);
        }
        let mut entries = self.entries.lock();
        purge_expired(&mut entries, now);
        let Some(entry) = entries.get_mut(ticket) else {
            return Err(RemoteFrameError::NotFound);
        };
        if entry.owner.remote_access_epoch != owner.remote_access_epoch {
            if let Some(removed) = entries.remove(ticket) {
                removed.mark_revoked();
            }
            return Err(RemoteFrameError::NotFound);
        }
        if entry.target != *target
            || entry.owner.token_fp != owner.token_fp
            || entry.owner.client_id != owner.client_id
        {
            return Err(RemoteFrameError::Forbidden);
        }
        let ttl_ms = ACTIVE_TICKET_TTL.as_millis() as u64;
        let expires_at = now + ACTIVE_TICKET_TTL;
        entry.expires_at = expires_at;
        entry.dormant_until = expires_at + DORMANT_TICKET_TTL;
        if parent_origin.is_some() {
            entry.parent_origin = parent_origin;
        }
        Ok(IssuedRemoteFrame {
            ticket: ticket.to_owned(),
            nonce: entry.nonce.clone(),
            expires_at_ms: now_ms.saturating_add(ttl_ms),
            ttl_ms,
        })
    }

    pub fn validate_active(
        &self,
        ticket: &str,
        current_epoch: Option<u64>,
    ) -> Option<ActiveRemoteFrame> {
        self.validate_active_at(ticket, current_epoch, Instant::now())
    }

    pub fn validate_active_at(
        &self,
        ticket: &str,
        current_epoch: Option<u64>,
        now: Instant,
    ) -> Option<ActiveRemoteFrame> {
        if !is_valid_ticket(ticket) {
            return None;
        }
        let mut entries = self.entries.lock();
        let entry = entries.get(ticket)?;
        if entry.dormant_until <= now || entry.owner.remote_access_epoch != current_epoch {
            if let Some(removed) = entries.remove(ticket) {
                removed.mark_revoked();
            }
            return None;
        }
        // Dormant tickets stop serving until the owning client explicitly renews them.
        if entry.expires_at <= now {
            return None;
        }
        Some(ActiveRemoteFrame {
            target: entry.target.clone(),
            nonce: entry.nonce.clone(),
            parent_origin: entry.parent_origin.clone(),
            expires_at: entry.expires_at,
            revoked: entry.revoked_tx.subscribe(),
        })
    }

    pub fn revoke_ticket(&self, ticket: &str, app_id: &str, owner: &RemoteFrameOwner) -> bool {
        if !is_valid_ticket(ticket) {
            return false;
        }
        let mut entries = self.entries.lock();
        let matches = entries.get(ticket).is_some_and(|entry| {
            entry.target.app_id() == app_id
                && entry.owner.token_fp == owner.token_fp
                && entry.owner.client_id == owner.client_id
        });
        if matches {
            if let Some(removed) = entries.remove(ticket) {
                removed.mark_revoked();
                return true;
            }
        }
        false
    }

    pub fn revoke_app(&self, app_id: &str) {
        let mut entries = self.entries.lock();
        entries.retain(|_, entry| match &entry.target {
            RemoteFrameTarget::Local { app_id: id } if id == app_id => {
                entry.mark_revoked();
                false
            }
            _ => true,
        });
    }

    pub fn revoke_peer(&self, peer_id: &str) {
        let mut entries = self.entries.lock();
        entries.retain(|_, entry| match &entry.target {
            RemoteFrameTarget::Peer { peer_id: id, .. } if id == peer_id => {
                entry.mark_revoked();
                false
            }
            _ => true,
        });
    }

    pub fn clear(&self) {
        let mut entries = self.entries.lock();
        for (_, entry) in entries.drain() {
            entry.mark_revoked();
        }
    }
}

fn strip_app_mount(path: &str, app_id: &str) -> String {
    let encoded_prefix = format!("/apps/{}/", super::app_server::encode_path_segment(app_id));
    let plain_prefix = format!("/apps/{app_id}/");
    for prefix in [encoded_prefix, plain_prefix] {
        if let Some(rest) = path.strip_prefix(&prefix) {
            return rest.to_owned();
        }
    }
    path.trim_start_matches('/').to_owned()
}

/// Entry path for an active local app instance (`None` for native `Surface` apps).
pub fn entry_path_for_instance(instance: &ActiveAppInstance) -> Option<String> {
    let parsed_path = url::Url::parse(&instance.serve_url)
        .map(|u| u.path().to_owned())
        .unwrap_or_default();
    match &instance.source {
        WorkspaceAppSource::Dir { entry, .. } => {
            let explicit = entry.trim().trim_start_matches('/');
            if !explicit.is_empty() {
                return Some(explicit.to_owned());
            }
            let stripped = strip_app_mount(&parsed_path, &instance.app_id);
            Some(if stripped.is_empty() {
                "index.html".into()
            } else {
                stripped
            })
        }
        WorkspaceAppSource::Builtin { .. } | WorkspaceAppSource::Core { .. } => {
            let stripped = strip_app_mount(&parsed_path, &instance.app_id);
            Some(if stripped.is_empty() {
                "index.html".into()
            } else {
                stripped
            })
        }
        WorkspaceAppSource::Backend => Some(strip_app_mount(&parsed_path, &instance.app_id)),
        WorkspaceAppSource::Url { .. } => Some(parsed_path.trim_start_matches('/').to_owned()),
        WorkspaceAppSource::Surface { .. } => None,
    }
}

#[cfg(test)]
mod tests;
