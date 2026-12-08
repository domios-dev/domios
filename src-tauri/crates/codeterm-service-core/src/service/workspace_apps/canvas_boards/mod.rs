mod geometry;
pub mod http;
pub mod layout;
pub mod layout_service;
pub mod media;
pub mod ops;
pub mod regions;
pub mod storage;

use std::collections::HashMap;
use std::sync::Arc;

use axum::http::{header, HeaderMap};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

use super::scope;
use super::types::AppScope;
use crate::service::ServiceContext;

pub use codeterm_local_preview::artifact_directive::{
    CANVAS_FILE_FORMAT, CANVAS_OLD_FORMAT_MESSAGE,
};
pub use http::{error_to_response, handle_app_api_request};
pub use layout_service::{LayoutRequest, LayoutResponse, PlaceRegionRequest};
pub use ops::{
    apply_ops_to_document, claim_region_on_document, ApplyOpsRequest, CanvasBoardOp, CanvasCaller,
    ClaimRegionRequest, UpsertRegionInput,
};
pub use storage::{
    CanvasAuthor, CanvasBoardDocument, CanvasBoardEnvelope, CanvasBoardError, CanvasBoardSummary,
    CanvasRegion, CanvasView,
};

const SSE_CHANNEL_CAPACITY: usize = 64;

#[derive(Clone, Debug, Serialize)]
pub struct CanvasBoardSseEvent {
    pub id: String,
    pub revision: u64,
    pub board: CanvasBoardDocument,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct CreateBoardRequest {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub scope: Option<AppScope>,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct ListBoardsFilter {
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub team_id: Option<String>,
    #[serde(default)]
    pub tab_id: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct ClaimRegionResponse {
    pub id: String,
    pub scope: AppScope,
    pub revision: u64,
    pub region: CanvasRegion,
    pub board: CanvasBoardDocument,
}

#[derive(Default)]
pub struct CanvasBoardsService {
    locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    channels: Mutex<HashMap<String, broadcast::Sender<CanvasBoardSseEvent>>>,
    list_channels: Mutex<HashMap<String, broadcast::Sender<()>>>,
}

impl CanvasBoardsService {
    pub fn new() -> Self {
        Self::default()
    }

    fn board_key(scope: &AppScope, board_id: &str) -> String {
        format!("{}:{board_id}", storage::scope_storage_key(scope))
    }

    fn board_lock(&self, scope: &AppScope, board_id: &str) -> Arc<Mutex<()>> {
        let key = Self::board_key(scope, board_id);
        let mut locks = self.locks.lock();
        Arc::clone(locks.entry(key).or_insert_with(|| Arc::new(Mutex::new(()))))
    }

    pub fn subscribe(
        &self,
        scope: &AppScope,
        board_id: &str,
    ) -> broadcast::Receiver<CanvasBoardSseEvent> {
        let key = Self::board_key(scope, board_id);
        let mut channels = self.channels.lock();
        let tx = channels
            .entry(key)
            .or_insert_with(|| broadcast::channel(SSE_CHANNEL_CAPACITY).0);
        tx.subscribe()
    }

    pub fn subscribe_list(&self, scope: &AppScope) -> broadcast::Receiver<()> {
        let key = storage::scope_storage_key(scope);
        let mut channels = self.list_channels.lock();
        channels
            .entry(key)
            .or_insert_with(|| broadcast::channel(SSE_CHANNEL_CAPACITY).0)
            .subscribe()
    }

    fn broadcast_list(&self, scope: &AppScope) {
        if let Some(tx) = self
            .list_channels
            .lock()
            .get(&storage::scope_storage_key(scope))
            .cloned()
        {
            let _ = tx.send(());
        }
    }

    fn broadcast_update(&self, scope: &AppScope, board_id: &str, doc: &CanvasBoardDocument) {
        let key = Self::board_key(scope, board_id);
        let tx = self.channels.lock().get(&key).cloned();
        if let Some(tx) = tx {
            let _ = tx.send(CanvasBoardSseEvent {
                id: board_id.to_string(),
                revision: doc.revision,
                board: doc.clone(),
            });
        }
    }

    pub fn resolve_caller(
        svc: &ServiceContext,
        authenticated_tab_id: Option<&str>,
    ) -> Result<CanvasCaller, CanvasBoardError> {
        let Some(tab_id) = authenticated_tab_id else {
            return Ok(CanvasCaller::Owner);
        };
        let mux = svc.mux.read();
        let tab = mux
            .get_tab(tab_id)
            .ok_or_else(|| CanvasBoardError::Forbidden("Caller tab is no longer active".into()))?;
        let label = if tab.title.trim().is_empty() {
            tab_id.to_string()
        } else {
            tab.title.clone()
        };
        Ok(CanvasCaller::Tab {
            tab_id: tab_id.to_string(),
            label,
        })
    }

    pub fn authorize_scope(
        svc: &ServiceContext,
        caller: &CanvasCaller,
        target: &AppScope,
    ) -> Result<(), CanvasBoardError> {
        let CanvasCaller::Tab { tab_id, .. } = caller else {
            return Ok(());
        };
        let mux = svc.mux.read();
        let allowed = match target {
            AppScope::Tab { tab_id: scope_tab } => scope_tab == tab_id,
            AppScope::Team { team_id } => {
                mux.get_tab(tab_id).and_then(|t| t.team_id.as_deref()) == Some(team_id.as_str())
            }
            AppScope::General => scope::is_general_tab(&mux, tab_id),
        };
        if allowed {
            Ok(())
        } else {
            Err(CanvasBoardError::Forbidden(
                "Caller does not have access to this canvas board scope".into(),
            ))
        }
    }

    pub fn create_board(
        &self,
        svc: &ServiceContext,
        caller: &CanvasCaller,
        req: CreateBoardRequest,
    ) -> Result<CanvasBoardEnvelope, CanvasBoardError> {
        let resolved_scope = {
            let mux = svc.mux.read();
            match req.scope {
                Some(requested) => scope::validate_and_resolve_scope(
                    &mux,
                    caller.tab_id(),
                    requested,
                    caller.tab_id().is_some(),
                )
                .map_err(map_app_error)?,
                None => match caller.tab_id() {
                    Some(tab_id) => {
                        if let Some(team_id) = mux.get_tab(tab_id).and_then(|t| t.team_id.clone()) {
                            AppScope::Team { team_id }
                        } else if scope::is_general_tab(&mux, tab_id) {
                            AppScope::General
                        } else {
                            AppScope::Tab {
                                tab_id: tab_id.to_string(),
                            }
                        }
                    }
                    None => AppScope::General,
                },
            }
        };
        Self::authorize_scope(svc, caller, &resolved_scope)?;

        let board_id = match req.id {
            Some(explicit) => storage::validate_board_id(&explicit)?,
            None => storage::new_board_id(),
        };
        let lock = self.board_lock(&resolved_scope, &board_id);
        let _guard = lock.lock();
        let apps_paths = super::paths::AppsPaths::from_service(svc);
        let apps_root = apps_paths.root();
        if storage::find_board_in_any_scope(apps_root, &board_id).is_some() {
            return Err(CanvasBoardError::AlreadyExists(format!(
                "Canvas board '{board_id}' already exists"
            )));
        }
        let title = req
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let doc = CanvasBoardDocument::empty(title);
        let path = storage::board_file_path(apps_root, &resolved_scope, &board_id)?;
        storage::write_board_atomic(&path, &doc)?;
        self.broadcast_list(&resolved_scope);
        Ok(CanvasBoardEnvelope {
            id: board_id,
            scope: resolved_scope,
            revision: doc.revision,
            board: doc,
        })
    }

    pub fn list_boards(
        &self,
        svc: &ServiceContext,
        caller: &CanvasCaller,
        filter: &ListBoardsFilter,
    ) -> Result<Vec<CanvasBoardSummary>, CanvasBoardError> {
        let apps_paths = super::paths::AppsPaths::from_service(svc);
        let apps_root = apps_paths.root();
        let scopes: Vec<AppScope> = match caller {
            CanvasCaller::Owner => {
                if let Some(kind) = filter.scope.as_deref().filter(|s| !s.is_empty()) {
                    match kind {
                        "general" => vec![AppScope::General],
                        "team" => match filter.team_id.as_deref().filter(|s| !s.is_empty()) {
                            Some(team_id) => vec![AppScope::Team {
                                team_id: team_id.to_string(),
                            }],
                            None => storage::list_all_scopes_on_disk(apps_root)
                                .into_iter()
                                .filter(|s| matches!(s, AppScope::Team { .. }))
                                .collect(),
                        },
                        "tab" => match filter.tab_id.as_deref().filter(|s| !s.is_empty()) {
                            Some(tab_id) => vec![AppScope::Tab {
                                tab_id: tab_id.to_string(),
                            }],
                            None => storage::list_all_scopes_on_disk(apps_root)
                                .into_iter()
                                .filter(|s| matches!(s, AppScope::Tab { .. }))
                                .collect(),
                        },
                        other => {
                            return Err(CanvasBoardError::BadRequest(format!(
                                "Invalid scope filter '{other}': expected 'general', 'team', or 'tab'"
                            )));
                        }
                    }
                } else if let Some(team_id) = filter.team_id.as_deref().filter(|s| !s.is_empty()) {
                    vec![AppScope::Team {
                        team_id: team_id.to_string(),
                    }]
                } else if let Some(tab_id) = filter.tab_id.as_deref().filter(|s| !s.is_empty()) {
                    vec![AppScope::Tab {
                        tab_id: tab_id.to_string(),
                    }]
                } else {
                    storage::list_all_scopes_on_disk(apps_root)
                }
            }
            CanvasCaller::Tab { tab_id, .. } => {
                let mux = svc.mux.read();
                let mut visible = vec![AppScope::Tab {
                    tab_id: tab_id.clone(),
                }];
                if let Some(team_id) = mux.get_tab(tab_id).and_then(|t| t.team_id.clone()) {
                    visible.push(AppScope::Team { team_id });
                }
                if scope::is_general_tab(&mux, tab_id) {
                    visible.push(AppScope::General);
                }
                drop(mux);

                if let Some(req_team) = filter.team_id.as_deref().filter(|s| !s.is_empty()) {
                    let target = AppScope::Team {
                        team_id: req_team.to_string(),
                    };
                    Self::authorize_scope(svc, caller, &target)?;
                    visible.retain(|s| *s == target);
                }
                if let Some(req_tab) = filter.tab_id.as_deref().filter(|s| !s.is_empty()) {
                    let target = AppScope::Tab {
                        tab_id: req_tab.to_string(),
                    };
                    Self::authorize_scope(svc, caller, &target)?;
                    visible.retain(|s| *s == target);
                }
                if let Some(kind) = filter.scope.as_deref().filter(|s| !s.is_empty()) {
                    match kind {
                        "general" => {
                            Self::authorize_scope(svc, caller, &AppScope::General)?;
                            visible.retain(|s| matches!(s, AppScope::General));
                        }
                        "team" => {
                            visible.retain(|s| matches!(s, AppScope::Team { .. }));
                        }
                        "tab" => {
                            visible.retain(|s| matches!(s, AppScope::Tab { .. }));
                        }
                        other => {
                            return Err(CanvasBoardError::BadRequest(format!(
                                "Invalid scope filter '{other}': expected 'general', 'team', or 'tab'"
                            )));
                        }
                    }
                }
                visible
            }
        };

        let mut all = Vec::new();
        for sc in scopes {
            all.extend(storage::list_boards_in_scope(apps_root, &sc)?);
        }
        all.sort_by(|a, b| {
            b.updated_at
                .cmp(&a.updated_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        Ok(all)
    }

    pub fn list_boards_for_scope(
        &self,
        svc: &ServiceContext,
        scope: &AppScope,
    ) -> Result<Vec<CanvasBoardSummary>, CanvasBoardError> {
        let apps_paths = super::paths::AppsPaths::from_service(svc);
        storage::list_boards_in_scope(apps_paths.root(), scope)
    }

    fn locate_authorized_board(
        &self,
        svc: &ServiceContext,
        caller: &CanvasCaller,
        board_id: &str,
        expected_scope: Option<&AppScope>,
    ) -> Result<(AppScope, std::path::PathBuf), CanvasBoardError> {
        let apps_paths = super::paths::AppsPaths::from_service(svc);
        let apps_root = apps_paths.root();
        let id = storage::validate_board_id(board_id)?;
        if let Some(scope) = expected_scope {
            Self::authorize_scope(svc, caller, scope)?;
            let path = storage::board_file_path(apps_root, scope, &id)?;
            if !path.is_file() {
                return Err(CanvasBoardError::NotFound(format!(
                    "Canvas board '{id}' not found"
                )));
            }
            return Ok((scope.clone(), path));
        }
        let Some((scope, path)) = storage::find_board_in_any_scope(apps_root, &id) else {
            return Err(CanvasBoardError::NotFound(format!(
                "Canvas board '{id}' not found"
            )));
        };
        Self::authorize_scope(svc, caller, &scope)?;
        Ok((scope, path))
    }

    pub fn get_board(
        &self,
        svc: &ServiceContext,
        caller: &CanvasCaller,
        board_id: &str,
        expected_scope: Option<&AppScope>,
    ) -> Result<CanvasBoardEnvelope, CanvasBoardError> {
        let (scope, path) = self.locate_authorized_board(svc, caller, board_id, expected_scope)?;
        let (doc, _) = storage::read_board_file(&path)?;
        Ok(CanvasBoardEnvelope {
            id: board_id.to_string(),
            scope,
            revision: doc.revision,
            board: doc,
        })
    }

    pub fn delete_board(
        &self,
        svc: &ServiceContext,
        caller: &CanvasCaller,
        board_id: &str,
        expected_scope: Option<&AppScope>,
    ) -> Result<(), CanvasBoardError> {
        let (scope, path) = self.locate_authorized_board(svc, caller, board_id, expected_scope)?;
        let lock = self.board_lock(&scope, board_id);
        let _guard = lock.lock();
        std::fs::remove_file(&path).map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                CanvasBoardError::NotFound(format!("Canvas board '{board_id}' not found"))
            } else {
                CanvasBoardError::Internal(format!("Could not delete canvas board: {err}"))
            }
        })?;
        self.broadcast_list(&scope);
        Ok(())
    }

    pub fn export_board(
        &self,
        svc: &ServiceContext,
        caller: &CanvasCaller,
        board_id: &str,
        expected_scope: Option<&AppScope>,
    ) -> Result<String, CanvasBoardError> {
        let (_, path) = self.locate_authorized_board(svc, caller, board_id, expected_scope)?;
        let (doc, _) = storage::read_board_file(&path)?;
        storage::serialize_board_v2(&doc)
    }

    pub fn claim_region(
        &self,
        svc: &ServiceContext,
        caller: &CanvasCaller,
        board_id: &str,
        expected_scope: Option<&AppScope>,
        if_match_revision: Option<u64>,
        req: ClaimRegionRequest,
    ) -> Result<ClaimRegionResponse, CanvasBoardError> {
        let (scope, path) = self.locate_authorized_board(svc, caller, board_id, expected_scope)?;
        let lock = self.board_lock(&scope, board_id);
        let _guard = lock.lock();
        let (current, _) = storage::read_board_file(&path)?;
        let expected_rev =
            resolve_optional_expected_revision(req.expected_revision, if_match_revision)?;
        if let Some(expected) = expected_rev {
            if expected != current.revision {
                return Err(CanvasBoardError::RevisionConflict {
                    current_revision: current.revision,
                    board: current.clone(),
                    message: format!("Board is at revision {}, not {expected}.", current.revision),
                });
            }
        }
        let (next, region) = claim_region_on_document(&current, caller, req)?;
        storage::write_board_atomic(&path, &next)?;
        drop(_guard);
        self.broadcast_update(&scope, board_id, &next);
        Ok(ClaimRegionResponse {
            id: board_id.to_string(),
            scope,
            revision: next.revision,
            region,
            board: next,
        })
    }

    pub fn apply_ops(
        &self,
        svc: &ServiceContext,
        caller: &CanvasCaller,
        board_id: &str,
        expected_scope: Option<&AppScope>,
        if_match_revision: Option<u64>,
        req: ApplyOpsRequest,
    ) -> Result<CanvasBoardEnvelope, CanvasBoardError> {
        let expected =
            resolve_required_expected_revision(req.expected_revision, if_match_revision)?;
        let (scope, path) = self.locate_authorized_board(svc, caller, board_id, expected_scope)?;
        let lock = self.board_lock(&scope, board_id);
        let _guard = lock.lock();
        let (current, _) = storage::read_board_file(&path)?;
        if expected != current.revision {
            return Err(CanvasBoardError::RevisionConflict {
                current_revision: current.revision,
                board: current.clone(),
                message: format!("Board is at revision {}, not {expected}.", current.revision),
            });
        }
        let next = apply_ops_to_document(&current, caller, &req.ops)?;
        storage::write_board_atomic(&path, &next)?;
        drop(_guard);
        self.broadcast_update(&scope, board_id, &next);
        Ok(CanvasBoardEnvelope {
            id: board_id.to_string(),
            scope,
            revision: next.revision,
            board: next,
        })
    }
}

pub fn parse_if_match_revision(headers: &HeaderMap) -> Result<Option<u64>, CanvasBoardError> {
    let Some(val) = headers.get(header::IF_MATCH) else {
        return Ok(None);
    };
    let text = val
        .to_str()
        .map_err(|_| CanvasBoardError::BadRequest("Invalid If-Match header".into()))?
        .trim();
    let unquoted = text
        .strip_prefix("W/")
        .unwrap_or(text)
        .trim()
        .trim_matches('"');
    let rev = unquoted.parse::<u64>().map_err(|_| {
        CanvasBoardError::BadRequest("If-Match header must be a numeric revision".into())
    })?;
    Ok(Some(rev))
}

fn resolve_required_expected_revision(
    body_rev: Option<u64>,
    header_rev: Option<u64>,
) -> Result<u64, CanvasBoardError> {
    match (body_rev, header_rev) {
        (Some(a), Some(b)) if a != b => Err(CanvasBoardError::BadRequest(
            "expected_revision and If-Match header disagree".into(),
        )),
        (Some(rev), _) | (None, Some(rev)) => Ok(rev),
        (None, None) => Err(CanvasBoardError::BadRequest(
            "expected_revision or If-Match header is required".into(),
        )),
    }
}

fn resolve_optional_expected_revision(
    body_rev: Option<u64>,
    header_rev: Option<u64>,
) -> Result<Option<u64>, CanvasBoardError> {
    match (body_rev, header_rev) {
        (Some(a), Some(b)) if a != b => Err(CanvasBoardError::BadRequest(
            "expected_revision and If-Match header disagree".into(),
        )),
        (Some(rev), _) | (None, Some(rev)) => Ok(Some(rev)),
        (None, None) => Ok(None),
    }
}

fn map_app_error(err: super::types::WorkspaceAppError) -> CanvasBoardError {
    match err {
        super::types::WorkspaceAppError::Forbidden(msg)
        | super::types::WorkspaceAppError::OwnerOnly(msg) => CanvasBoardError::Forbidden(msg),
        super::types::WorkspaceAppError::NotFound(msg) => CanvasBoardError::NotFound(msg),
        super::types::WorkspaceAppError::BadRequest(msg) => CanvasBoardError::BadRequest(msg),
        other => CanvasBoardError::Internal(other.to_string()),
    }
}

impl ServiceContext {
    pub fn canvas_boards(&self) -> &CanvasBoardsService {
        self.ext_or_init(CanvasBoardsService::new)
    }
}

#[cfg(test)]
mod tests;
