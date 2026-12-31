use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::SystemTime;

use super::tailer::TailerHandle;
mod lease;

const SOURCE_IDENTITY_SAMPLE_BYTES: u64 = 64;
static BOOT_SOURCE_SALT: LazyLock<Arc<str>> =
    LazyLock::new(|| uuid::Uuid::new_v4().simple().to_string().into());

thread_local! {
    static TEST_BOOT_SOURCE_SALT: RefCell<Option<Arc<str>>> = const { RefCell::new(None) };
}

fn current_boot_salt() -> Arc<str> {
    TEST_BOOT_SOURCE_SALT
        .with(|slot| slot.borrow().clone())
        .unwrap_or_else(|| BOOT_SOURCE_SALT.clone())
}

#[doc(hidden)]
pub fn with_boot_salt_for_test<T>(salt: &str, f: impl FnOnce() -> T) -> T {
    struct Reset(Option<Arc<str>>);
    impl Drop for Reset {
        fn drop(&mut self) {
            let previous = self.0.take();
            TEST_BOOT_SOURCE_SALT.with(|slot| *slot.borrow_mut() = previous);
        }
    }
    let previous = TEST_BOOT_SOURCE_SALT.with(|slot| slot.borrow_mut().replace(salt.into()));
    let _reset = Reset(previous);
    f()
}

/// Stable file identity across daemon restarts (`domios-jsonl-source-v1`).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct DurableFileId(Arc<str>);

impl DurableFileId {
    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn into_string(self) -> String {
        self.0.to_string()
    }

    #[cfg(test)]
    pub(crate) fn new_for_test(id: impl Into<Arc<str>>) -> Self {
        Self(id.into())
    }
}

/// Per-boot file incarnation salted with this daemon's boot salt (`domios-jsonl-source-v2`).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct BootIncarnationId(Arc<str>);

impl BootIncarnationId {
    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn as_arc(&self) -> &Arc<str> {
        &self.0
    }

    pub fn into_string(self) -> String {
        self.0.to_string()
    }

    #[cfg(test)]
    pub(crate) fn new_for_test(id: impl Into<Arc<str>>) -> Self {
        Self(id.into())
    }
}

/// One materialization of a tab's JSONL transcript as observed by its reader.
/// `absence_witness` names the send capture that saw the exact path absent
/// before this file existed, so every row read from it postdates that capture.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SourceIncarnation {
    pub boot_id: BootIncarnationId,
    pub durable_id: DurableFileId,
    pub absence_witness: Option<Arc<str>>,
}

pub enum SourceCapture {
    Present { len: u64 },
    Absent { witness: Arc<str> },
    Unreadable,
}

pub enum SourceObservation {
    Absent,
    Present {
        incarnation: Option<SourceIncarnation>,
        restart: bool,
    },
}

#[derive(Default)]
struct SourceState {
    bound: Option<(String, PathBuf)>,
    current: Option<SourceIncarnation>,
    current_identity: Option<SourceFileIdentity>,
    pending_absence: Option<Arc<str>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct SourceFileIdentity {
    volume: u64,
    file: u128,
    created: Option<SystemTime>,
    held_offset: u64,
    prefix: Vec<u8>,
    held_window: Vec<u8>,
}

fn source_file_identity(path: &Path, held_offset: u64) -> io::Result<SourceFileIdentity> {
    let mut file = File::open(path)?;
    let metadata = file.metadata()?;
    let len = metadata.len();
    let (volume, file_id) = native_file_identity(&file, &metadata)?;
    let mut prefix = read_identity_window(&mut file, 0, len.min(SOURCE_IDENTITY_SAMPLE_BYTES))?;
    if let Some(end) = prefix.iter().position(|byte| *byte == b'\n') {
        prefix.truncate(end + 1);
    }
    let held_end = held_offset.min(len);
    let held_start = held_end.saturating_sub(SOURCE_IDENTITY_SAMPLE_BYTES);
    let held_window = read_identity_window(&mut file, held_start, held_end - held_start)?;
    Ok(SourceFileIdentity {
        volume,
        file: file_id,
        created: metadata.created().ok(),
        held_offset,
        prefix,
        held_window,
    })
}

pub fn durable_file_identity(path: &Path) -> io::Result<DurableFileId> {
    Ok(source_file_identity(path, 0)?.durable_file_id())
}

#[doc(hidden)]
pub fn boot_incarnation_for_test(path: &Path, boot_salt: &str) -> io::Result<BootIncarnationId> {
    Ok(source_file_identity(path, 0)?.boot_incarnation_id_with_salt(boot_salt))
}

impl SourceFileIdentity {
    fn hash_file_fields(&self, hash: &mut Sha256) {
        hash.update(self.volume.to_le_bytes());
        hash.update(self.file.to_le_bytes());
        if let Some(created) = self.created {
            hash.update([1]);
            let nanos = created
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_nanos() as i128)
                .unwrap_or_else(|error| -(error.duration().as_nanos() as i128));
            hash.update(nanos.to_le_bytes());
        } else {
            hash.update([0]);
        }
        hash.update(&self.prefix);
    }

    fn durable_file_id(&self) -> DurableFileId {
        let mut hash = Sha256::new();
        hash.update(b"domios-jsonl-source-v1\0");
        self.hash_file_fields(&mut hash);
        DurableFileId(format!("{:x}", hash.finalize()).into())
    }

    fn boot_incarnation_id_with_salt(&self, boot_salt: &str) -> BootIncarnationId {
        let mut hash = Sha256::new();
        hash.update(b"domios-jsonl-source-v2\0");
        hash.update(boot_salt.as_bytes());
        hash.update([0]);
        self.hash_file_fields(&mut hash);
        BootIncarnationId(format!("{:x}", hash.finalize()).into())
    }
}

#[cfg(unix)]
fn native_file_identity(_: &File, metadata: &std::fs::Metadata) -> io::Result<(u64, u128)> {
    use std::os::unix::fs::MetadataExt;
    Ok((metadata.dev(), u128::from(metadata.ino())))
}

#[cfg(windows)]
fn native_file_identity(file: &File, _: &std::fs::Metadata) -> io::Result<(u64, u128)> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileIdInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
        BY_HANDLE_FILE_INFORMATION, FILE_ID_INFO,
    };
    let mut identity = FILE_ID_INFO::default();
    if unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileIdInfo,
            std::ptr::from_mut(&mut identity).cast(),
            std::mem::size_of::<FILE_ID_INFO>() as u32,
        )
    } != 0
    {
        return Ok((
            identity.VolumeSerialNumber,
            u128::from_le_bytes(identity.FileId.Identifier),
        ));
    }
    let mut identity = BY_HANDLE_FILE_INFORMATION::default();
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut identity) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let index = (u64::from(identity.nFileIndexHigh) << 32) | u64::from(identity.nFileIndexLow);
    Ok((u64::from(identity.dwVolumeSerialNumber), u128::from(index)))
}

#[cfg(not(any(unix, windows)))]
fn native_file_identity(_: &File, _: &std::fs::Metadata) -> io::Result<(u64, u128)> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "native file identity is unavailable",
    ))
}

fn read_identity_window(file: &mut File, start: u64, len: u64) -> io::Result<Vec<u8>> {
    let mut bytes = vec![0; len as usize];
    if len > 0 {
        file.seek(SeekFrom::Start(start))?;
        file.read_exact(&mut bytes)?;
    }
    Ok(bytes)
}

/// Send captures and transcript readers stat the exact path under one lock, so
/// an absence a capture saw always precedes the presence a reader later sees.
pub struct JsonlSource {
    state: Mutex<SourceState>,
    boot_salt: Option<Arc<str>>,
}

impl Default for JsonlSource {
    fn default() -> Self {
        Self {
            state: Mutex::default(),
            boot_salt: TEST_BOOT_SOURCE_SALT.with(|slot| slot.borrow().clone()),
        }
    }
}

fn opaque_id() -> Arc<str> {
    uuid::Uuid::new_v4().to_string().into()
}

impl SourceState {
    fn binds(&self, session_id: &str, path: &Path) -> Option<bool> {
        self.bound
            .as_ref()
            .map(|(session, bound)| session == session_id && bound == path)
    }

    fn bind(&mut self, session_id: &str, path: &Path) {
        if self.binds(session_id, path) != Some(true) {
            *self = Self {
                bound: Some((session_id.to_string(), path.to_path_buf())),
                ..Self::default()
            };
        }
    }
}

impl JsonlSource {
    /// False while another reader holds the source through its file I/O.
    fn try_bind(&self, session_id: &str, path: &Path) -> bool {
        self.state
            .try_lock()
            .map(|mut state| state.bind(session_id, path))
            .is_some()
    }

    fn wait_until_free(&self) {
        drop(self.state.lock());
    }

    pub fn capture(&self, session_id: &str, path: &Path) -> SourceCapture {
        let mut guard = self.state.lock();
        let state = &mut *guard;
        state.bind(session_id, path);
        match std::fs::metadata(path) {
            Ok(metadata) => SourceCapture::Present {
                len: metadata.len(),
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => SourceCapture::Absent {
                witness: state.pending_absence.get_or_insert_with(opaque_id).clone(),
            },
            Err(_) => SourceCapture::Unreadable,
        }
    }

    /// A reader holding `held` at byte `offset` restarts at zero whenever the
    /// file it was reading is no longer the observed incarnation.
    pub fn observe(
        &self,
        session_id: &str,
        path: &Path,
        held: Option<&SourceIncarnation>,
        offset: u64,
    ) -> SourceObservation {
        let mut guard = self.state.lock();
        let state = &mut *guard;
        let binds = state.binds(session_id, path);
        let metadata = match std::fs::metadata(path) {
            Ok(metadata) => metadata,
            Err(error) => {
                if error.kind() == std::io::ErrorKind::NotFound && binds == Some(true) {
                    state.current = None;
                    state.current_identity = None;
                }
                return SourceObservation::Absent;
            }
        };
        let len = metadata.len();
        match binds {
            Some(false) => {
                return SourceObservation::Present {
                    incarnation: None,
                    restart: false,
                }
            }
            Some(true) => {}
            None => {
                *state = SourceState {
                    bound: Some((session_id.to_string(), path.to_path_buf())),
                    ..SourceState::default()
                };
            }
        }
        let held_is_current = held.is_some() && held == state.current.as_ref();
        let truncated = held_is_current && offset > len;
        let observed_identity = source_file_identity(path, offset);
        let Some(observed_identity) = observed_identity.ok() else {
            state.current = None;
            state.current_identity = None;
            return SourceObservation::Present {
                incarnation: None,
                restart: true,
            };
        };
        let identity_changed = state.current.is_some()
            && state.current_identity.as_ref().is_some_and(|identity| {
                source_file_identity(path, identity.held_offset).map_or(true, |mut observed| {
                    observed.prefix.truncate(identity.prefix.len());
                    observed != *identity
                })
            });
        if state.pending_absence.is_some()
            || state.current.is_none()
            || truncated
            || identity_changed
        {
            let absence_witness = state.pending_absence.take();
            let boot_salt = self.boot_salt.clone().unwrap_or_else(current_boot_salt);
            state.current = Some(SourceIncarnation {
                boot_id: observed_identity.boot_incarnation_id_with_salt(&boot_salt),
                durable_id: observed_identity.durable_file_id(),
                absence_witness,
            });
        }
        if state
            .current_identity
            .as_ref()
            .is_none_or(|identity| identity.held_offset <= observed_identity.held_offset)
        {
            state.current_identity = Some(observed_identity);
        }
        let current = state.current.clone();
        let restart = match held {
            Some(held) => Some(held) != current.as_ref(),
            None => offset > len,
        };
        SourceObservation::Present {
            incarnation: current,
            restart,
        }
    }
}

struct Entry {
    handle: TailerHandle,
    subscribers: HashSet<String>,
    session_id: String,
    session_binding_nonce: Option<String>,
    reader_binding: Option<String>,
}

impl Entry {
    fn usable(&self, session_id: &str, session_binding_nonce: Option<&str>) -> bool {
        self.session_id == session_id
            && self.session_binding_nonce.as_deref() == session_binding_nonce
            && self.handle.is_alive()
    }
}

#[derive(Default)]
pub struct ChatRegistry {
    inner: Mutex<HashMap<String, Entry>>,
    sources: Mutex<HashMap<String, Arc<JsonlSource>>>,
    pub snapshot_flights: super::snapshot_flight::SnapshotFlights,
    pub row_cache: super::row_cache::RowCache,
    pub tail_cache: super::tail_cache::TailCache,
    pub preview_references: crate::service::local_preview::reference_inventory::ReferenceInventory,
}

impl ChatRegistry {
    pub fn memory_stats(&self) -> serde_json::Value {
        let tailers = self.inner.try_lock().map(|entries| entries.len());
        let sources = self.sources.try_lock().map(|entries| entries.len());
        serde_json::json!({
            "tailers": tailers,
            "sources": sources,
            "row_cache": self.row_cache.memory_stats(),
            "tail_cache": self.tail_cache.memory_stats(),
            "preview_references": self.preview_references.memory_stats(),
        })
    }

    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn jsonl_source(&self, tab_id: &str) -> Arc<JsonlSource> {
        self.sources
            .lock()
            .entry(tab_id.to_string())
            .or_default()
            .clone()
    }

    /// Attach `subscriber_id` to a live tailer bound to `session_id`.
    /// Returns `true` only when such a tailer exists.
    /// A dead or stale-session entry is dropped (and its thread stopped) and
    /// `false` is returned so the caller spawns a fresh tailer.
    pub fn acquire(
        &self,
        tab_id: &str,
        session_id: &str,
        session_binding_nonce: Option<&str>,
        subscriber_id: &str,
    ) -> bool {
        let mut g = self.inner.lock();
        match g.get(tab_id) {
            Some(entry) if entry.usable(session_id, session_binding_nonce) => {
                entry.handle.reattach();
                g.get_mut(tab_id)
                    .unwrap()
                    .subscribers
                    .insert(subscriber_id.to_string());
                true
            }
            Some(_) => {
                let stale = g.remove(tab_id);
                drop(g);
                if let Some(entry) = stale {
                    entry.handle.shutdown();
                }
                false
            }
            None => false,
        }
    }

    /// Re-read this tab's transcript without touching its subscription. Host events
    /// (status transitions, provider hooks) call it so delivery never waits on FSEvents.
    pub fn wake(&self, tab_id: &str) {
        if let Some(entry) = self.inner.lock().get(tab_id) {
            entry.handle.wake();
        }
    }

    /// Register a freshly spawned tailer for `tab_id`/`session_id`.
    ///
    /// Returns `true` if the new tailer was registered. Returns `false` only
    /// when a still-usable tailer for the same session raced in ahead of this
    /// caller — then the provided duplicate handle is shut down and the
    /// existing entry adopts `subscriber_id`. A dead or
    /// stale-session entry is replaced by the new handle.
    pub fn insert(
        &self,
        tab_id: String,
        session_id: String,
        session_binding_nonce: Option<String>,
        subscriber_id: String,
        handle: TailerHandle,
    ) -> bool {
        let mut g = self.inner.lock();
        match g.get(&tab_id) {
            Some(entry) if entry.usable(&session_id, session_binding_nonce.as_deref()) => {
                g.get_mut(&tab_id)
                    .unwrap()
                    .subscribers
                    .insert(subscriber_id);
                drop(g);
                handle.shutdown();
                false
            }
            _ => {
                let old = g.insert(
                    tab_id,
                    Entry {
                        handle,
                        subscribers: HashSet::from([subscriber_id]),
                        session_id,
                        session_binding_nonce,
                        reader_binding: None,
                    },
                );
                drop(g);
                if let Some(entry) = old {
                    entry.handle.shutdown();
                }
                true
            }
        }
    }

    /// Replace this tab/session's pending watcher with its materialized tailer.
    /// The watcher owns the call, so dropping its handle signals without joining it.
    pub fn replace_if_current(
        &self,
        tab_id: &str,
        session_id: &str,
        session_binding_nonce: Option<&str>,
        handle: TailerHandle,
    ) -> bool {
        let old = {
            let mut g = self.inner.lock();
            let Some(entry) = g.get(tab_id) else {
                drop(g);
                handle.shutdown();
                return false;
            };
            if !entry.usable(session_id, session_binding_nonce) {
                drop(g);
                handle.shutdown();
                return false;
            }
            let subscribers = entry.subscribers.clone();
            let reader_binding = entry.reader_binding.clone();
            g.insert(
                tab_id.to_string(),
                Entry {
                    handle,
                    subscribers,
                    session_id: session_id.to_string(),
                    session_binding_nonce: session_binding_nonce.map(str::to_string),
                    reader_binding,
                },
            )
        };
        drop(old);
        true
    }

    /// Release `subscriber_id`; an unknown subscription cannot stop a shared tailer.
    pub fn stop(&self, tab_id: &str, subscriber_id: &str) {
        let h = {
            let mut g = self.inner.lock();
            let Some(entry) = g.get_mut(tab_id) else {
                return;
            };
            if !entry.subscribers.remove(subscriber_id) {
                return;
            }
            if !entry.subscribers.is_empty() || entry.handle.session_owned() {
                return;
            }
            g.remove(tab_id).map(|entry| entry.handle)
        };
        if let Some(handle) = h {
            handle.shutdown();
        }
    }

    pub fn shutdown_tab(&self, tab_id: &str) {
        self.preview_references.drop_tab(tab_id);
        self.row_cache.drop_tab(tab_id);
        super::structured_sink::clear_tab(tab_id);
        self.sources.lock().remove(tab_id);
        let h = self.inner.lock().remove(tab_id).map(|entry| entry.handle);
        if let Some(handle) = h {
            handle.shutdown();
        }
    }

    pub fn shutdown_session(&self, tab_id: &str, session_id: &str) {
        self.preview_references.drop_tab(tab_id);
        let handle = {
            let mut entries = self.inner.lock();
            if entries
                .get(tab_id)
                .is_none_or(|entry| entry.session_id != session_id)
            {
                return;
            }
            entries.remove(tab_id).map(|entry| entry.handle)
        };
        if let Some(handle) = handle {
            handle.shutdown();
        }
    }

    pub fn is_running(&self, tab_id: &str) -> bool {
        self.inner.lock().contains_key(tab_id)
    }

    pub fn current_offset(&self, tab_id: &str) -> Option<u64> {
        self.inner
            .lock()
            .get(tab_id)
            .map(|entry| entry.handle.current_offset())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::thread;
    use std::time::Duration;

    const SID: &str = "sid-A";

    fn incarnation(source: &JsonlSource, path: &Path) -> SourceIncarnation {
        match source.observe(SID, path, None, 0) {
            SourceObservation::Present {
                incarnation: Some(incarnation),
                ..
            } => incarnation,
            _ => panic!("file observation must establish an incarnation"),
        }
    }

    #[test]
    fn unchanged_file_keeps_its_incarnation_after_registry_rebuild_and_append() {
        use std::io::Write;
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("session.jsonl");
        let source = JsonlSource::default();
        assert!(matches!(
            source.capture(SID, &path),
            SourceCapture::Absent { .. }
        ));
        assert!(source.try_bind(SID, &path));
        std::fs::write(&path, b"first\n").unwrap();
        let first = incarnation(&source, &path);
        assert!(source.try_bind(SID, &path));
        assert_eq!(incarnation(&source, &path), first);
        let rebuilt = incarnation(&JsonlSource::default(), &path);
        assert_eq!(first.boot_id, rebuilt.boot_id);
        assert_eq!(first.durable_id, rebuilt.durable_id);
        assert!(first.absence_witness.is_some());
        assert!(rebuilt.absence_witness.is_none());
        let mut file = File::options().append(true).open(&path).unwrap();
        file.write_all(b"second\n").unwrap();
        let appended = incarnation(&source, &path);
        assert_eq!(first.boot_id, appended.boot_id);
        assert_eq!(first.durable_id, appended.durable_id);
        let after_append = incarnation(&JsonlSource::default(), &path);
        assert_eq!(first.boot_id, after_append.boot_id);
        assert_eq!(first.durable_id, after_append.durable_id);
    }

    #[test]
    fn launch_rebind_handles_a_new_session_or_store_without_a_late_reader_reclaiming_it() {
        let root = tempfile::tempdir().unwrap();
        let old_path = root.path().join("old-store.jsonl");
        let other_path = root.path().join("new-store.jsonl");
        std::fs::write(&old_path, b"old\n").unwrap();
        std::fs::write(&other_path, b"new\n").unwrap();
        for (session, path) in [("new-session", &old_path), (SID, &other_path)] {
            let source = JsonlSource::default();
            let old = incarnation(&source, &old_path);
            assert!(source.try_bind(session, path));
            let SourceObservation::Present {
                incarnation: Some(current),
                ..
            } = source.observe(session, path, None, 0)
            else {
                panic!("launch must adopt its exact source")
            };
            assert!(matches!(
                source.observe(SID, &old_path, Some(&old), 0),
                SourceObservation::Present {
                    incarnation: None,
                    ..
                }
            ));
            assert!(matches!(source.observe(session, path, Some(&current), 0),
                SourceObservation::Present { incarnation: Some(after), restart: false }
                    if after == current));
        }
    }

    #[test]
    fn recreated_file_with_equal_prefix_gets_a_distinct_incarnation() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("session.jsonl");
        let bytes = b"same first record\n";
        std::fs::write(&path, bytes).unwrap();
        let source = JsonlSource::default();
        let first = incarnation(&source, &path);
        std::fs::rename(&path, temp.path().join("retired.jsonl")).unwrap();
        std::fs::write(&path, bytes).unwrap();
        let second = incarnation(&source, &path);
        assert_ne!(first.boot_id, second.boot_id);
        assert_ne!(first.durable_id, second.durable_id);
        let after_recreate = incarnation(&JsonlSource::default(), &path);
        assert_eq!(second.boot_id, after_recreate.boot_id);
        assert_eq!(second.durable_id, after_recreate.durable_id);
    }

    #[test]
    fn incarnation_hash_excludes_cursor_samples_and_distinguishes_absent_creation_time() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("session.jsonl");
        std::fs::write(&path, b"first\nsecond\n").unwrap();
        let first = source_file_identity(&path, 0).unwrap();
        let second = source_file_identity(&path, 10).unwrap();
        assert_ne!(first.held_window, second.held_window);
        assert_eq!(first.durable_file_id(), second.durable_file_id());
        assert_eq!(
            first.boot_incarnation_id_with_salt("boot-a"),
            second.boot_incarnation_id_with_salt("boot-a")
        );
        let mut absent = first.clone();
        absent.created = None;
        let mut epoch = absent.clone();
        epoch.created = Some(std::time::UNIX_EPOCH);
        assert_ne!(absent.durable_file_id(), epoch.durable_file_id());
        assert_ne!(
            absent.boot_incarnation_id_with_salt("boot-a"),
            epoch.boot_incarnation_id_with_salt("boot-a")
        );
    }

    #[test]
    fn boot_incarnation_changes_across_boot_salts_while_durable_identity_stays_stable() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("session.jsonl");
        std::fs::write(&path, b"first\nsecond\n").unwrap();
        let first =
            with_boot_salt_for_test("boot-a", || incarnation(&JsonlSource::default(), &path));
        let second =
            with_boot_salt_for_test("boot-b", || incarnation(&JsonlSource::default(), &path));
        assert_eq!(first.durable_id, second.durable_id);
        assert_eq!(first.durable_id, durable_file_identity(&path).unwrap());
        assert_ne!(first.boot_id, second.boot_id);
        assert_ne!(first.durable_id.as_str(), first.boot_id.as_str());
    }

    #[test]
    fn truncate_and_regrow_past_held_offset_starts_a_new_incarnation() {
        use std::io::Write;

        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("session.jsonl");
        let original = b"0123456789-original-turn\n";
        std::fs::write(&path, original).unwrap();
        let source = JsonlSource::default();
        let SourceObservation::Present {
            incarnation: Some(first),
            ..
        } = source.observe(SID, &path, None, 0)
        else {
            panic!("initial file observation must establish an incarnation");
        };
        let held_offset = original.len() as u64;
        assert!(matches!(
            source.observe(SID, &path, Some(&first), held_offset),
            SourceObservation::Present { restart: false, .. }
        ));

        let replacement = b"abcdefghij-replaced-turn\n";
        assert_eq!(replacement.len(), original.len());
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .truncate(true)
            .open(&path)
            .unwrap();
        file.write_all(replacement).unwrap();
        file.sync_all().unwrap();

        let SourceObservation::Present {
            incarnation: Some(second),
            restart,
        } = source.observe(SID, &path, Some(&first), held_offset)
        else {
            panic!("regrown file observation must carry a fresh incarnation");
        };
        assert!(
            restart,
            "changed sampled bytes invalidate the held position"
        );
        assert_ne!(first.boot_id, second.boot_id);
        assert_ne!(first.durable_id, second.durable_id);
        assert_eq!(second.absence_witness, None);
    }

    fn handle_at(offset: u64) -> TailerHandle {
        let stop = Arc::new(AtomicBool::new(false));
        let thread_stop = stop.clone();
        TailerHandle::new(
            stop,
            Arc::new(AtomicU64::new(offset)),
            thread::spawn(move || {
                while !thread_stop.load(Ordering::Acquire) {
                    thread::sleep(Duration::from_millis(5));
                }
            }),
        )
    }

    /// A handle whose polling thread has already exited — models a tailer that
    /// gave up on its own (session file vanished) while still registered.
    fn dead_handle() -> TailerHandle {
        let stop = Arc::new(AtomicBool::new(true));
        let h = TailerHandle::new(stop, Arc::new(AtomicU64::new(0)), thread::spawn(|| {}));
        while h.is_alive() {
            thread::sleep(Duration::from_millis(2));
        }
        h
    }

    #[test]
    fn two_leases_release_one_subscriber_at_a_time() {
        let registry = ChatRegistry::default();
        assert!(registry.insert(
            "tab".into(),
            SID.into(),
            None,
            "desktop".into(),
            handle_at(42)
        ));
        assert!(registry.acquire("tab", SID, None, "web"));
        assert!(registry.is_running("tab"));

        registry.stop("tab", "desktop");
        assert!(
            registry.is_running("tab"),
            "first client leaving must not stop shared tailer",
        );
        assert_eq!(registry.current_offset("tab"), Some(42));

        registry.stop("tab", "web");
        assert!(
            !registry.is_running("tab"),
            "last client leaving stops shared tailer",
        );
    }

    #[test]
    fn duplicate_lease_start_is_idempotent() {
        let registry = ChatRegistry::default();
        assert!(registry.insert(
            "tab".into(),
            SID.into(),
            None,
            "desktop".into(),
            handle_at(10)
        ));
        assert!(!registry.insert(
            "tab".into(),
            SID.into(),
            None,
            "desktop".into(),
            handle_at(99)
        ));
        assert_eq!(
            registry.current_offset("tab"),
            Some(10),
            "duplicate insert must keep original tailer",
        );

        registry.stop("tab", "desktop");
        assert!(!registry.is_running("tab"));
    }

    #[test]
    fn acquire_drops_dead_tailer_and_signals_respawn() {
        let registry = ChatRegistry::default();
        assert!(registry.insert(
            "tab".into(),
            SID.into(),
            None,
            "desktop".into(),
            dead_handle()
        ));
        assert!(
            !registry.acquire("tab", SID, None, "desktop"),
            "a dead-but-registered tailer must not be reused",
        );
        assert!(
            !registry.is_running("tab"),
            "the corpse must be evicted so the caller spawns fresh",
        );
        // The fresh tailer registers cleanly.
        assert!(registry.insert(
            "tab".into(),
            SID.into(),
            None,
            "desktop".into(),
            handle_at(7)
        ));
        assert_eq!(registry.current_offset("tab"), Some(7));
    }

    #[test]
    fn acquire_drops_stale_session_tailer() {
        let registry = ChatRegistry::default();
        assert!(registry.insert(
            "tab".into(),
            "old-sid".into(),
            None,
            "desktop".into(),
            handle_at(5)
        ));
        assert!(
            !registry.acquire("tab", "new-sid", None, "desktop"),
            "a tailer bound to a rolled-past session is stale",
        );
        assert!(!registry.is_running("tab"));
        assert!(registry.insert(
            "tab".into(),
            "new-sid".into(),
            None,
            "desktop".into(),
            handle_at(9)
        ));
        assert_eq!(registry.current_offset("tab"), Some(9));
    }

    #[test]
    fn rotation_stops_stale_pending_watch_before_replacement() {
        let registry = ChatRegistry::default();
        let stopped = Arc::new(AtomicBool::new(false));
        let watch_stop = stopped.clone();
        let watch = TailerHandle::new(
            watch_stop.clone(),
            Arc::new(AtomicU64::new(0)),
            thread::spawn(move || {
                while !watch_stop.load(Ordering::Acquire) {
                    thread::sleep(Duration::from_millis(5));
                }
            }),
        );
        assert!(registry.insert(
            "tab".into(),
            "old-sid".into(),
            None,
            "desktop".into(),
            watch
        ));

        assert!(
            !registry.acquire("tab", "new-sid", None, "desktop"),
            "rotation must evict the stale watch rather than reuse it",
        );
        assert!(stopped.load(Ordering::Acquire));
        assert!(!registry.is_running("tab"));
    }

    #[test]
    fn shutdown_tab_stops_even_with_multiple_subscribers() {
        let registry = ChatRegistry::default();
        assert!(registry.insert(
            "tab".into(),
            SID.into(),
            None,
            "desktop".into(),
            handle_at(42)
        ));
        assert!(registry.acquire("tab", SID, None, "web"));
        registry.shutdown_tab("tab");
        assert!(!registry.is_running("tab"));
    }

    #[test]
    fn insert_replaces_dead_tailer() {
        let registry = ChatRegistry::default();
        assert!(registry.insert(
            "tab".into(),
            SID.into(),
            None,
            "desktop".into(),
            dead_handle()
        ));
        assert!(
            registry.insert(
                "tab".into(),
                SID.into(),
                None,
                "desktop".into(),
                handle_at(33)
            ),
            "a fresh tailer must replace a dead corpse rather than be discarded",
        );
        assert_eq!(registry.current_offset("tab"), Some(33));
    }

    #[test]
    fn rapid_start_stop_churn_keeps_one_live_tailer() {
        let registry = ChatRegistry::default();
        for _ in 0..50 {
            if !registry.acquire("tab", SID, None, "desktop") {
                registry.insert(
                    "tab".into(),
                    SID.into(),
                    None,
                    "desktop".into(),
                    handle_at(1),
                );
            }
            registry.stop("tab", "desktop");
        }
        // Final mount with no matching stop leaves a single live tailer.
        if !registry.acquire("tab", SID, None, "desktop") {
            registry.insert(
                "tab".into(),
                SID.into(),
                None,
                "desktop".into(),
                handle_at(1),
            );
        }
        assert!(registry.is_running("tab"));
        assert!(
            registry.acquire("tab", SID, None, "web"),
            "the surviving tailer is alive and reusable",
        );
    }

    #[test]
    fn unknown_lease_stop_is_a_noop() {
        let registry = ChatRegistry::default();
        assert!(registry.insert(
            "tab".into(),
            SID.into(),
            None,
            "desktop".into(),
            handle_at(42)
        ));
        registry.stop("tab", "never-acquired");
        assert!(registry.is_running("tab"));
        registry.stop("tab", "desktop");
        assert!(!registry.is_running("tab"));
    }

    #[test]
    fn event_tailer_survives_subscriber_churn_until_session_rotation() {
        let registry = ChatRegistry::default();
        let stop = Arc::new(AtomicBool::new(false));
        let thread_stop = stop.clone();
        let (wake, events) = std::sync::mpsc::sync_channel(1);
        let handle = TailerHandle::event_driven(
            stop.clone(),
            Arc::new(AtomicU64::new(42)),
            thread::spawn(move || {
                while events.recv().is_ok() {
                    if thread_stop.load(Ordering::Acquire) {
                        return;
                    }
                }
            }),
            wake,
        );
        assert!(registry.insert("tab".into(), SID.into(), None, "desktop".into(), handle));
        for _ in 0..50 {
            registry.stop("tab", "desktop");
            assert!(registry.acquire("tab", SID, None, "desktop"));
            assert_eq!(registry.current_offset("tab"), Some(42));
            assert!(!stop.load(Ordering::Acquire));
        }
        assert!(!registry.acquire("tab", "new-session", None, "desktop"));
        assert!(stop.load(Ordering::Acquire));
        assert!(!registry.is_running("tab"));
    }

    #[test]
    fn replacement_preserves_live_leases() {
        let registry = ChatRegistry::default();
        assert!(registry.insert(
            "tab".into(),
            SID.into(),
            None,
            "desktop".into(),
            handle_at(1)
        ));
        assert!(registry.acquire("tab", SID, None, "web"));
        assert!(registry.replace_if_current("tab", SID, None, handle_at(2)));
        registry.stop("tab", "desktop");
        assert!(registry.is_running("tab"));
        registry.stop("tab", "web");
        assert!(!registry.is_running("tab"));
    }
}

#[cfg(test)]
#[path = "registry_binding_tests.rs"]
mod binding_tests;
