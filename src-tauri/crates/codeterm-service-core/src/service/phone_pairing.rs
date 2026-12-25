use base64::Engine;
use parking_lot::Mutex;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fmt;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::watch;

use crate::ports::host::UiEvents;
use crate::service::tokens::constant_time_eq;

pub const PHONE_PAIRED_EVENT: &str = "mobile-phone-paired";
pub const PAIRED_PHONES_CHANGED_EVENT: &str = "mobile-phones-changed";
pub const PHONE_TOKEN_PREFIX: &str = "dph_";
pub const CODE_TTL: Duration = Duration::from_secs(5 * 60);

const CODE_ENTROPY_BYTES: usize = 16;
const TOKEN_ENTROPY_BYTES: usize = 32;
const MAX_ACTIVE_CODES: usize = 4;
const MAX_TOMBSTONES: usize = 16;
const TOMBSTONE_TTL: Duration = Duration::from_secs(15 * 60);
const MAX_DEVICE_NAME_CHARS: usize = 64;
const MAX_PAIRED_PHONES: usize = 64;
const RATE_LIMIT_WINDOW: Duration = Duration::from_secs(60);
const RATE_LIMIT_MAX_PER_IP: usize = 10;
const RATE_LIMIT_MAX_IPS: usize = 256;

pub struct CreatedPairingCode {
    pub code_id: String,
    pub code: String,
    pub expires_in_secs: u64,
}

impl fmt::Debug for CreatedPairingCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CreatedPairingCode")
            .field("code_id", &self.code_id)
            .field("code", &"[REDACTED]")
            .field("expires_in_secs", &self.expires_in_secs)
            .finish()
    }
}

pub struct ExchangedPhone {
    pub code_id: String,
    pub phone_id: String,
    pub device_name: String,
    pub token: String,
}

impl fmt::Debug for ExchangedPhone {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ExchangedPhone")
            .field("code_id", &self.code_id)
            .field("phone_id", &self.phone_id)
            .field("device_name", &self.device_name)
            .field("token", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PairedPhoneSummary {
    pub id: String,
    pub name: String,
    pub created_at_ms: u64,
    pub last_used_at_ms: Option<u64>,
    pub connected: bool,
    pub pending_removal: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ExchangeError {
    RateLimited { retry_after_secs: u64 },
    Invalid,
    Expired,
    Used,
    CapacityReached,
    PersistFailed(String),
}

struct ActiveCode {
    id: String,
    code_hash: [u8; 32],
    expires_at: Instant,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TombstoneReason {
    Expired,
    Used,
}

struct CodeTombstone {
    code_hash: [u8; 32],
    reason: TombstoneReason,
    expires_at: Instant,
}

#[derive(Default)]
struct PairingCodes {
    active: VecDeque<ActiveCode>,
    tombstones: VecDeque<CodeTombstone>,
}

impl PairingCodes {
    fn prune(&mut self, now: Instant) {
        let mut i = 0;
        while i < self.active.len() {
            if self.active[i].expires_at <= now {
                if let Some(expired) = self.active.remove(i) {
                    self.push_tombstone(expired.code_hash, TombstoneReason::Expired, now);
                }
            } else {
                i += 1;
            }
        }
        while self
            .tombstones
            .front()
            .is_some_and(|entry| entry.expires_at <= now)
        {
            self.tombstones.pop_front();
        }
    }

    fn push_tombstone(&mut self, code_hash: [u8; 32], reason: TombstoneReason, now: Instant) {
        self.tombstones.push_back(CodeTombstone {
            code_hash,
            reason,
            expires_at: now + TOMBSTONE_TTL,
        });
        while self.tombstones.len() > MAX_TOMBSTONES {
            self.tombstones.pop_front();
        }
    }
}

#[derive(Default)]
struct FailureRateLimiter {
    per_ip: HashMap<IpAddr, VecDeque<Instant>>,
}

impl FailureRateLimiter {
    fn check_and_record_failure(&mut self, ip: IpAddr, now: Instant) -> Result<(), u64> {
        let cutoff = now.checked_sub(RATE_LIMIT_WINDOW);
        self.per_ip.retain(|_, queue| {
            Self::prune_queue(queue, cutoff);
            !queue.is_empty()
        });
        if let Some(queue) = self.per_ip.get(&ip) {
            if queue.len() >= RATE_LIMIT_MAX_PER_IP {
                return Err(Self::retry_after(queue, now));
            }
        } else if self.per_ip.len() >= RATE_LIMIT_MAX_IPS {
            if let Some(oldest_ip) = self
                .per_ip
                .iter()
                .min_by_key(|(_, queue)| queue.back().copied())
                .map(|(addr, _)| *addr)
            {
                self.per_ip.remove(&oldest_ip);
            }
        }
        self.per_ip.entry(ip).or_default().push_back(now);
        Ok(())
    }

    fn prune_queue(queue: &mut VecDeque<Instant>, cutoff: Option<Instant>) {
        let Some(cutoff) = cutoff else { return };
        while queue.front().is_some_and(|ts| *ts <= cutoff) {
            queue.pop_front();
        }
    }

    fn retry_after(queue: &VecDeque<Instant>, now: Instant) -> u64 {
        let Some(oldest) = queue.front().copied() else {
            return 1;
        };
        let elapsed = now.saturating_duration_since(oldest);
        RATE_LIMIT_WINDOW
            .saturating_sub(elapsed)
            .as_secs()
            .saturating_add(1)
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct StoredPhone {
    id: String,
    name: String,
    token_hash_hex: String,
    created_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_used_at_ms: Option<u64>,
}

#[derive(Serialize, Deserialize)]
struct StoredPhoneFile {
    version: u32,
    phones: Vec<StoredPhone>,
}

struct PhoneRecord {
    id: String,
    name: String,
    token_hash: [u8; 32],
    created_at_ms: u64,
    last_used_at_ms: Option<u64>,
    active_connections: usize,
    revoked: bool,
    revoked_tx: watch::Sender<bool>,
}

impl PhoneRecord {
    fn to_stored(&self) -> StoredPhone {
        StoredPhone {
            id: self.id.clone(),
            name: self.name.clone(),
            token_hash_hex: encode_hex(&self.token_hash),
            created_at_ms: self.created_at_ms,
            last_used_at_ms: self.last_used_at_ms,
        }
    }

    fn to_summary(&self) -> PairedPhoneSummary {
        PairedPhoneSummary {
            id: self.id.clone(),
            name: self.name.clone(),
            created_at_ms: self.created_at_ms,
            last_used_at_ms: self.last_used_at_ms,
            connected: !self.revoked && self.active_connections > 0,
            pending_removal: self.revoked,
        }
    }
}

#[derive(Default)]
struct PhonesState {
    revision: u64,
    records: Vec<PhoneRecord>,
    marker_revoked_ids: HashSet<String>,
}

impl PhonesState {
    fn snapshot(&self) -> (u64, Vec<StoredPhone>) {
        (
            self.revision,
            self.records
                .iter()
                .filter(|record| !record.revoked)
                .map(PhoneRecord::to_stored)
                .collect(),
        )
    }

    fn all_revoked_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self
            .marker_revoked_ids
            .iter()
            .cloned()
            .chain(
                self.records
                    .iter()
                    .filter(|record| record.revoked)
                    .map(|record| record.id.clone()),
            )
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        ids.sort();
        ids
    }
}

pub struct PhoneConnectionGuard {
    store: Arc<PhonePairingStore>,
    phone_id: String,
    ui: Option<Arc<dyn UiEvents>>,
}

impl Drop for PhoneConnectionGuard {
    fn drop(&mut self) {
        let changed = {
            let mut phones = self.store.phones.lock();
            if let Some(record) = phones
                .records
                .iter_mut()
                .find(|item| item.id == self.phone_id)
            {
                let was_connected = record.active_connections > 0;
                record.active_connections = record.active_connections.saturating_sub(1);
                was_connected && record.active_connections == 0
            } else {
                false
            }
        };
        if changed {
            if let Some(ui) = &self.ui {
                ui.emit(PAIRED_PHONES_CHANGED_EVENT, serde_json::Value::Null);
            }
        }
    }
}

pub struct PhonePairingStore {
    storage_path: Option<PathBuf>,
    codes: Mutex<PairingCodes>,
    rate_limiter: Mutex<FailureRateLimiter>,
    // Lock order: persist_lock -> phones (never acquire persist_lock while holding phones).
    persist_lock: Mutex<u64>,
    phones: Mutex<PhonesState>,
}

impl PhonePairingStore {
    pub fn open(path: PathBuf) -> Self {
        let marker_revoked_ids = load_revoked_marker(&path);
        let records = load_stored_phones(&path)
            .into_iter()
            .filter(|record| !marker_revoked_ids.contains(&record.id))
            .collect();
        Self {
            storage_path: Some(path),
            codes: Mutex::new(PairingCodes::default()),
            rate_limiter: Mutex::new(FailureRateLimiter::default()),
            persist_lock: Mutex::new(0),
            phones: Mutex::new(PhonesState {
                revision: 0,
                records,
                marker_revoked_ids,
            }),
        }
    }

    pub fn in_memory() -> Self {
        Self {
            storage_path: None,
            codes: Mutex::new(PairingCodes::default()),
            rate_limiter: Mutex::new(FailureRateLimiter::default()),
            persist_lock: Mutex::new(0),
            phones: Mutex::new(PhonesState::default()),
        }
    }

    pub fn create_code(&self) -> CreatedPairingCode {
        self.create_code_at(Instant::now())
    }

    pub fn create_code_at(&self, now: Instant) -> CreatedPairingCode {
        let mut raw = [0u8; CODE_ENTROPY_BYTES];
        rand::thread_rng().fill_bytes(&mut raw);
        let code = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw);
        let code_hash = sha256_bytes(code.as_bytes());
        let code_id = uuid::Uuid::new_v4().to_string();

        let mut codes = self.codes.lock();
        codes.prune(now);
        while codes.active.len() >= MAX_ACTIVE_CODES {
            if let Some(evicted) = codes.active.pop_front() {
                codes.push_tombstone(evicted.code_hash, TombstoneReason::Expired, now);
            }
        }
        codes.active.push_back(ActiveCode {
            id: code_id.clone(),
            code_hash,
            expires_at: now + CODE_TTL,
        });

        CreatedPairingCode {
            code_id,
            code,
            expires_in_secs: CODE_TTL.as_secs(),
        }
    }

    pub fn cancel_code(&self, code_id: &str) -> bool {
        self.cancel_code_at(code_id, Instant::now())
    }

    pub fn cancel_code_at(&self, code_id: &str, now: Instant) -> bool {
        let mut codes = self.codes.lock();
        codes.prune(now);
        let Some(index) = codes.active.iter().position(|entry| entry.id == code_id) else {
            return false;
        };
        if let Some(removed) = codes.active.remove(index) {
            codes.push_tombstone(removed.code_hash, TombstoneReason::Expired, now);
            return true;
        }
        false
    }

    pub fn exchange_code(
        &self,
        client_ip: IpAddr,
        candidate_code: &str,
        device_name: Option<&str>,
    ) -> Result<ExchangedPhone, ExchangeError> {
        self.exchange_code_at(
            client_ip,
            candidate_code,
            device_name,
            Instant::now(),
            now_ms(),
        )
    }

    pub fn exchange_code_at(
        &self,
        client_ip: IpAddr,
        candidate_code: &str,
        device_name: Option<&str>,
        now: Instant,
        now_epoch_ms: u64,
    ) -> Result<ExchangedPhone, ExchangeError> {
        if !is_pairing_code_shape(candidate_code) {
            if let Err(retry_after_secs) = self
                .rate_limiter
                .lock()
                .check_and_record_failure(client_ip, now)
            {
                return Err(ExchangeError::RateLimited { retry_after_secs });
            }
            return Err(ExchangeError::Invalid);
        }

        let candidate_hash = sha256_bytes(candidate_code.as_bytes());
        let matched_code_id = {
            let mut codes = self.codes.lock();
            codes.prune(now);
            let mut matched_index = None;
            for (index, entry) in codes.active.iter().enumerate() {
                if constant_time_eq(&entry.code_hash, &candidate_hash) {
                    matched_index = Some(index);
                }
            }
            if let Some(index) = matched_index {
                let removed = codes.active.remove(index).ok_or(ExchangeError::Invalid)?;
                codes.push_tombstone(removed.code_hash, TombstoneReason::Used, now);
                removed.id
            } else {
                let mut tombstone_reason = None;
                for entry in &codes.tombstones {
                    if constant_time_eq(&entry.code_hash, &candidate_hash) {
                        tombstone_reason = Some(entry.reason);
                    }
                }
                drop(codes);
                if let Err(retry_after_secs) = self
                    .rate_limiter
                    .lock()
                    .check_and_record_failure(client_ip, now)
                {
                    return Err(ExchangeError::RateLimited { retry_after_secs });
                }
                return match tombstone_reason {
                    Some(TombstoneReason::Used) => Err(ExchangeError::Used),
                    Some(TombstoneReason::Expired) => Err(ExchangeError::Expired),
                    None => Err(ExchangeError::Invalid),
                };
            }
        };

        let mut token_bytes = [0u8; TOKEN_ENTROPY_BYTES];
        rand::thread_rng().fill_bytes(&mut token_bytes);
        let token = format!("{PHONE_TOKEN_PREFIX}{}", encode_hex(&token_bytes));
        let token_hash = sha256_bytes(token.as_bytes());
        let phone_id = uuid::Uuid::new_v4().to_string();
        let clean_name = sanitize_device_name(device_name);

        let mut written_rev = self.persist_lock.lock();
        let (target_rev, snapshot) = {
            let mut phones = self.phones.lock();
            if phones
                .records
                .iter()
                .filter(|record| !record.revoked)
                .count()
                >= MAX_PAIRED_PHONES
            {
                return Err(ExchangeError::CapacityReached);
            }
            let (revoked_tx, _) = watch::channel(false);
            phones.records.push(PhoneRecord {
                id: phone_id.clone(),
                name: clean_name.clone(),
                token_hash,
                created_at_ms: now_epoch_ms,
                last_used_at_ms: Some(now_epoch_ms),
                active_connections: 0,
                revoked: false,
                revoked_tx,
            });
            phones.revision = phones.revision.saturating_add(1);
            phones.snapshot()
        };

        if let Err(error) = self.persist_snapshot_locked(&snapshot, target_rev, &mut written_rev) {
            let mut phones = self.phones.lock();
            phones.records.retain(|record| record.id != phone_id);
            phones.revision = phones.revision.saturating_add(1);
            return Err(ExchangeError::PersistFailed(error));
        }

        {
            let mut phones = self.phones.lock();
            phones.records.retain(|record| !record.revoked);
            phones.marker_revoked_ids.clear();
        }
        if let Some(path) = &self.storage_path {
            clear_revocation_marker(path);
        }

        Ok(ExchangedPhone {
            code_id: matched_code_id,
            phone_id,
            device_name: clean_name,
            token,
        })
    }

    pub fn authenticate_token(&self, candidate: &str) -> Option<String> {
        self.authenticate_token_at(candidate, now_ms())
    }

    pub fn authenticate_token_at(&self, candidate: &str, now_epoch_ms: u64) -> Option<String> {
        if !is_phone_token_shape(candidate) {
            return None;
        }
        let candidate_hash = sha256_bytes(candidate.as_bytes());
        let mut phones = self.phones.lock();
        let mut matched_index = None;
        for (index, record) in phones.records.iter().enumerate() {
            if !record.revoked && constant_time_eq(&record.token_hash, &candidate_hash) {
                matched_index = Some(index);
            }
        }
        let index = matched_index?;
        phones.records[index].last_used_at_ms = Some(now_epoch_ms);
        Some(phones.records[index].id.clone())
    }

    pub fn subscribe_revocation(&self, phone_id: &str) -> Option<watch::Receiver<bool>> {
        let phones = self.phones.lock();
        phones
            .records
            .iter()
            .find(|item| item.id == phone_id && !item.revoked)
            .map(|item| item.revoked_tx.subscribe())
    }

    pub fn connect_phone(
        self: &Arc<Self>,
        phone_id: &str,
        ui: Option<Arc<dyn UiEvents>>,
    ) -> Option<(PhoneConnectionGuard, watch::Receiver<bool>)> {
        let (rx, became_connected) = {
            let mut phones = self.phones.lock();
            let record = phones
                .records
                .iter_mut()
                .find(|item| item.id == phone_id && !item.revoked)?;
            let was_connected = record.active_connections > 0;
            record.active_connections = record.active_connections.saturating_add(1);
            (record.revoked_tx.subscribe(), !was_connected)
        };
        if became_connected {
            if let Some(ui_ref) = &ui {
                ui_ref.emit(PAIRED_PHONES_CHANGED_EVENT, serde_json::Value::Null);
            }
        }
        Some((
            PhoneConnectionGuard {
                store: self.clone(),
                phone_id: phone_id.to_string(),
                ui,
            },
            rx,
        ))
    }

    pub fn list_phones(&self) -> Vec<PairedPhoneSummary> {
        let phones = self.phones.lock();
        let mut summaries = phones
            .records
            .iter()
            .map(PhoneRecord::to_summary)
            .collect::<Vec<_>>();
        summaries.sort_by(|a, b| {
            b.pending_removal
                .cmp(&a.pending_removal)
                .then_with(|| {
                    b.last_used_at_ms
                        .unwrap_or(b.created_at_ms)
                        .cmp(&a.last_used_at_ms.unwrap_or(a.created_at_ms))
                })
                .then_with(|| b.created_at_ms.cmp(&a.created_at_ms))
        });
        summaries
    }

    pub fn revoke_phone(&self, phone_id: &str) -> Result<bool, String> {
        let mut written_rev = self.persist_lock.lock();
        let (target_rev, snapshot, revoked_ids) = {
            let mut phones = self.phones.lock();
            let Some(record) = phones
                .records
                .iter_mut()
                .find(|record| record.id == phone_id)
            else {
                return Ok(false);
            };
            if !record.revoked {
                record.revoked = true;
                record.revoked_tx.send_replace(true);
            }
            phones.revision = phones.revision.saturating_add(1);
            let (rev, snapshot) = phones.snapshot();
            (rev, snapshot, phones.all_revoked_ids())
        };
        if let Some(path) = &self.storage_path {
            if let Err(error) = write_revocation_marker(path, &revoked_ids) {
                log::warn!("[phone-pairing] failed to write revocation marker: {error}");
            }
        }
        if let Err(error) = self.persist_snapshot_locked(&snapshot, target_rev, &mut written_rev) {
            log::warn!("[phone-pairing] failed to persist phone revocation: {error}");
            return Err(error);
        }
        {
            let mut phones = self.phones.lock();
            phones.records.retain(|record| !record.revoked);
            phones.marker_revoked_ids.clear();
        }
        if let Some(path) = &self.storage_path {
            clear_revocation_marker(path);
        }
        Ok(true)
    }

    fn persist_snapshot_locked(
        &self,
        phones: &[StoredPhone],
        target_rev: u64,
        written_rev: &mut u64,
    ) -> Result<(), String> {
        let Some(path) = &self.storage_path else {
            *written_rev = (*written_rev).max(target_rev);
            return Ok(());
        };
        if target_rev < *written_rev {
            return Ok(());
        }
        let payload = StoredPhoneFile {
            version: 1,
            phones: phones.to_vec(),
        };
        let bytes = serde_json::to_vec_pretty(&payload).map_err(|error| error.to_string())?;
        codeterm_util::private_file::write_atomic(path, &bytes)
            .map_err(|error| error.to_string())?;
        *written_rev = target_rev;
        Ok(())
    }
}

pub fn is_phone_token_shape(token: &str) -> bool {
    let Some(rest) = token.strip_prefix(PHONE_TOKEN_PREFIX) else {
        return false;
    };
    rest.len() == TOKEN_ENTROPY_BYTES * 2 && rest.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn is_pairing_code_shape(code: &str) -> bool {
    (16..=128).contains(&code.len())
        && code
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

pub fn sanitize_device_name(raw: Option<&str>) -> String {
    let cleaned = raw
        .unwrap_or_default()
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect::<String>();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let truncated: String = collapsed.chars().take(MAX_DEVICE_NAME_CHARS).collect();
    if truncated.is_empty() {
        "Phone".to_string()
    } else {
        truncated
    }
}

fn sha256_bytes(input: &[u8]) -> [u8; 32] {
    let digest = Sha256::digest(input);
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

fn encode_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn decode_hex_32(hex: &str) -> Option<[u8; 32]> {
    if hex.len() != 64 || !hex.is_ascii() {
        return None;
    }
    let mut out = [0u8; 32];
    for (slot, chunk) in out.iter_mut().zip(hex.as_bytes().chunks_exact(2)) {
        let pair = std::str::from_utf8(chunk).ok()?;
        *slot = u8::from_str_radix(pair, 16).ok()?;
    }
    Some(out)
}

fn load_stored_phones(path: &Path) -> Vec<PhoneRecord> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Vec::new(),
        Err(error) => {
            log::warn!(
                "[phone-pairing] failed to read {}: {}",
                path.display(),
                error
            );
            return Vec::new();
        }
    };
    let parsed: StoredPhoneFile = match serde_json::from_slice(&bytes) {
        Ok(parsed) => parsed,
        Err(error) => {
            log::warn!(
                "[phone-pairing] failed to parse {}: {}",
                path.display(),
                error
            );
            return Vec::new();
        }
    };
    parsed
        .phones
        .into_iter()
        .filter_map(|stored| {
            let token_hash = decode_hex_32(&stored.token_hash_hex)?;
            let (revoked_tx, _) = watch::channel(false);
            Some(PhoneRecord {
                id: stored.id,
                name: sanitize_device_name(Some(&stored.name)),
                token_hash,
                created_at_ms: stored.created_at_ms,
                last_used_at_ms: stored.last_used_at_ms,
                active_connections: 0,
                revoked: false,
                revoked_tx,
            })
        })
        .take(MAX_PAIRED_PHONES)
        .collect()
}

fn revocation_marker_path(storage_path: &Path) -> PathBuf {
    storage_path.with_extension("revoked")
}

fn load_revoked_marker(storage_path: &Path) -> HashSet<String> {
    let marker_path = revocation_marker_path(storage_path);
    let content = match std::fs::read_to_string(&marker_path) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return HashSet::new(),
        Err(error) => {
            log::warn!(
                "[phone-pairing] failed to read {}: {}",
                marker_path.display(),
                error
            );
            return HashSet::new();
        }
    };
    content
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_owned)
        .collect()
}

fn write_revocation_marker(storage_path: &Path, revoked_ids: &[String]) -> Result<(), String> {
    let marker_path = revocation_marker_path(storage_path);
    if revoked_ids.is_empty() {
        clear_revocation_marker(storage_path);
        return Ok(());
    }
    let mut body = revoked_ids.join("\n");
    body.push('\n');
    codeterm_util::private_file::write_atomic(&marker_path, body.as_bytes())
        .map_err(|error| error.to_string())
}

fn clear_revocation_marker(storage_path: &Path) {
    let marker_path = revocation_marker_path(storage_path);
    if let Err(error) = std::fs::remove_file(&marker_path) {
        if error.kind() != std::io::ErrorKind::NotFound {
            log::warn!(
                "[phone-pairing] failed to remove {}: {}",
                marker_path.display(),
                error
            );
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests;
