use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Weak};

use parking_lot::Mutex;

use super::super::utility_deadline_model::{
    decide_resume_evidence_remove, decide_resume_evidence_write, DurableResumeEvidence,
    LiveResumeState, LoadedResumeEvidence, ResumeEvidenceWritePlan, ResumeEvidenceWriteRequest,
};
use super::super::ServiceContext;
use crate::multiplexer::types::LostCommandResumeStatus;

static RESUME_EVIDENCE_LOCKS: LazyLock<Mutex<HashMap<PathBuf, Weak<Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

struct OwnedLiveResume {
    attempt_id: String,
    status: LostCommandResumeStatus,
    timeout_bound: bool,
}

impl OwnedLiveResume {
    fn as_ref(&self) -> LiveResumeState<'_> {
        LiveResumeState {
            attempt_id: &self.attempt_id,
            status: self.status,
            timeout_bound: self.timeout_bound,
        }
    }
}

fn lock_path(path: &Path) -> Arc<Mutex<()>> {
    let mut locks = RESUME_EVIDENCE_LOCKS.lock();
    locks.retain(|_, weak| weak.strong_count() > 0);
    if let Some(existing) = locks.get(path).and_then(Weak::upgrade) {
        return existing;
    }
    let lock = Arc::new(Mutex::new(()));
    locks.insert(path.to_path_buf(), Arc::downgrade(&lock));
    lock
}

fn read_live_resume(service: &ServiceContext, tab_id: &str) -> Option<OwnedLiveResume> {
    let mux = service.mux.read();
    let resume = mux
        .get_tab(tab_id)?
        .close_restore
        .as_ref()?
        .lost_command_resume
        .as_ref()?;
    Some(OwnedLiveResume {
        attempt_id: resume.attempt_id.clone(),
        status: resume.status,
        timeout_bound: resume.timeout_bound,
    })
}

pub(super) fn resume_evidence_path(service: &ServiceContext, tab_id: &str) -> PathBuf {
    service
        .agent_pad_data_dir
        .join("utility-resume")
        .join(format!("{tab_id}.json"))
}

fn read_resume_evidence_file(path: &Path, tab_id: &str) -> LoadedResumeEvidence {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return LoadedResumeEvidence::Missing;
        }
        Err(_) => return LoadedResumeEvidence::Unreadable,
    };
    match serde_json::from_slice::<DurableResumeEvidence>(&bytes) {
        Ok(record) if record.tab_id == tab_id => LoadedResumeEvidence::Present(record),
        _ => LoadedResumeEvidence::Unreadable,
    }
}

fn write_atomic_evidence(path: &Path, bytes: &[u8]) -> Result<(), String> {
    std::fs::create_dir_all(path.parent().ok_or("resume evidence directory missing")?)
        .map_err(|e| e.to_string())?;
    codeterm_util::atomic_write::write_atomic(path, bytes).map_err(|e| e.to_string())
}

fn remove_file_if_present(path: &Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

pub(super) fn load_resume_evidence(
    service: &ServiceContext,
    tab_id: &str,
) -> LoadedResumeEvidence {
    let path = resume_evidence_path(service, tab_id);
    let file_lock = lock_path(&path);
    let _guard = file_lock.lock();
    read_resume_evidence_file(&path, tab_id)
}

pub(super) fn persist_resume_status(
    service: &ServiceContext,
    tab_id: &str,
    attempt_id: &str,
    status: LostCommandResumeStatus,
    timeout_bound: bool,
) -> Result<(), String> {
    let request = ResumeEvidenceWriteRequest {
        attempt_id,
        status,
        timeout_bound,
    };
    persist_resume_status_with(
        service,
        tab_id,
        &request,
        false,
        &write_atomic_evidence,
        &remove_file_if_present,
    )
}

pub(super) fn persist_reissue_claim(
    service: &ServiceContext,
    tab_id: &str,
    attempt_id: &str,
    timeout_bound: bool,
) -> Result<(), String> {
    let request = ResumeEvidenceWriteRequest {
        attempt_id,
        status: LostCommandResumeStatus::Reissued,
        timeout_bound,
    };
    persist_resume_status_with(
        service,
        tab_id,
        &request,
        true,
        &write_atomic_evidence,
        &remove_file_if_present,
    )
}

fn persist_resume_status_with(
    service: &ServiceContext,
    tab_id: &str,
    request: &ResumeEvidenceWriteRequest<'_>,
    require_live_match: bool,
    write_bytes: &impl Fn(&Path, &[u8]) -> Result<(), String>,
    remove_file: &impl Fn(&Path) -> Result<(), String>,
) -> Result<(), String> {
    let path = resume_evidence_path(service, tab_id);
    let file_lock = lock_path(&path);
    let _guard = file_lock.lock();
    // Revalidate live mux state under the per-path lock, dropping mux before any disk I/O.
    let live = read_live_resume(service, tab_id);
    let on_disk = read_resume_evidence_file(&path, tab_id);
    let live_state = live.as_ref().map(OwnedLiveResume::as_ref);
    match decide_resume_evidence_write(request, live_state.as_ref(), &on_disk.as_state()) {
        ResumeEvidenceWritePlan::AlreadyPersisted => Ok(()),
        ResumeEvidenceWritePlan::SkipStale => {
            if require_live_match {
                Err("opt-in attempt changed before durable claim".into())
            } else {
                Ok(())
            }
        }
        ResumeEvidenceWritePlan::RemoveStale => {
            remove_file(path.as_path())?;
            if require_live_match {
                Err("opt-in attempt closed before durable claim".into())
            } else {
                Ok(())
            }
        }
        ResumeEvidenceWritePlan::Write {
            status: write_status,
            timeout_bound: write_timeout_bound,
        } => {
            let evidence = DurableResumeEvidence {
                tab_id: tab_id.to_string(),
                attempt_id: request.attempt_id.to_string(),
                status: write_status,
                timeout_bound: write_timeout_bound,
            };
            let bytes = serde_json::to_vec(&evidence).map_err(|e| e.to_string())?;
            match write_bytes(path.as_path(), bytes.as_slice()) {
                Ok(()) => Ok(()),
                Err(write_error) => {
                    let needs_invalidation = matches!(
                        write_status,
                        LostCommandResumeStatus::Completed | LostCommandResumeStatus::Reissued
                    ) || write_timeout_bound;
                    if needs_invalidation {
                        match remove_file(path.as_path()) {
                            Ok(()) => Err(format!(
                                "resume evidence write failed ({write_error}); removed stale evidence fail-closed"
                            )),
                            Err(remove_error) => Err(format!(
                                "resume evidence write failed ({write_error}); fail-closed removal also failed ({remove_error})"
                            )),
                        }
                    } else {
                        Err(write_error)
                    }
                }
            }
        }
    }
}

pub(super) fn remove_resume_evidence_checked(service: &ServiceContext, tab_id: &str) {
    remove_resume_evidence_with(service, tab_id, &remove_file_if_present);
}

fn remove_resume_evidence_with(
    service: &ServiceContext,
    tab_id: &str,
    remove_file: &impl Fn(&Path) -> Result<(), String>,
) {
    let path = resume_evidence_path(service, tab_id);
    let file_lock = lock_path(&path);
    let _guard = file_lock.lock();
    let live = read_live_resume(service, tab_id);
    let on_disk = read_resume_evidence_file(&path, tab_id);
    let live_state = live.as_ref().map(OwnedLiveResume::as_ref);
    if decide_resume_evidence_remove(live_state.as_ref(), &on_disk.as_state()) {
        if let Err(error) = remove_file(path.as_path()) {
            log::warn!("[utility-restore] failed to remove resume evidence: {error}");
        }
    }
}

#[cfg(test)]
mod tests;
