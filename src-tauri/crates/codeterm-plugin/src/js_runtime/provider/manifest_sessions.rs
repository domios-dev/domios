//! Manifest-driven session discovery for plugins that declare `sessions.*`
//! without exporting `enumerateSessions` / `findSession`.

use std::path::{Component, Path, PathBuf};

use serde_json::{json, Value};

use super::super::PluginManifest;
use super::wire::{encode_cwd_dashed, session_description_head};
use super::JsProvider;
use crate::provider::{self, SessionMetadata};

#[derive(serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
struct SessionDescription {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    project_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    summary: Option<String>,
}

impl<'de> serde::Deserialize<'de> for SessionDescription {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = <Value as serde::Deserialize>::deserialize(deserializer)?;
        let text = |key| value.get(key).and_then(Value::as_str).map(str::to_owned);
        Ok(Self {
            project_path: text("projectPath"),
            title: text("title"),
            summary: text("summary"),
        })
    }
}

pub(super) fn export_protocol_contracts(
    config: &ts_rs::Config,
) -> Result<(), Box<dyn std::error::Error>> {
    use ts_rs::TS;
    SessionDescription::export_all(config)?;
    Ok(())
}

fn is_session_stem(stem: &str) -> bool {
    stem.len() >= 32 && stem.contains('-')
}

impl JsProvider {
    pub(super) fn manifest_enumerate_sessions(&self) -> Vec<SessionMetadata> {
        let Some((root, dot_ext)) = self.manifest_session_store() else {
            return Vec::new();
        };
        let Ok(entries) = crate::provider_account::read_directory(&root) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for entry in entries.flatten() {
            if !entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false) {
                continue;
            }
            let Ok(files) = crate::provider_account::read_directory(entry.path()) else {
                continue;
            };
            for f in files.flatten() {
                let name = f.file_name().to_string_lossy().to_string();
                let Some(stem) = name.strip_suffix(&dot_ext) else {
                    continue;
                };
                if is_session_stem(stem) {
                    out.push(self.manifest_session_metadata(stem, &f.path()));
                }
            }
        }
        out
    }

    pub(super) fn manifest_enumerate_sessions_for_search(&self) -> Vec<SessionMetadata> {
        let Some((root, dot_ext)) = self.manifest_session_store() else {
            return Vec::new();
        };
        let config = self
            .manifest
            .sessions
            .as_ref()
            .and_then(|sessions| sessions.search_files.as_ref());
        let search_root = match config.and_then(|config| config.root_subdir.as_deref()) {
            Some(subdir) => {
                let subdir = Path::new(subdir);
                if !subdir
                    .components()
                    .all(|part| matches!(part, Component::Normal(_)))
                {
                    return Vec::new();
                }
                root.join(subdir)
            }
            None => root,
        };
        let directory_depth = config
            .map(|config| {
                config
                    .directory_depth
                    .min(MAX_SESSION_SEARCH_DIRECTORY_DEPTH)
            })
            .unwrap_or(1);
        let file_stem_regex = match config.and_then(|config| config.file_stem_regex.as_deref()) {
            Some(pattern) => match regex::Regex::new(pattern) {
                Ok(regex) => Some(regex),
                Err(_) => return Vec::new(),
            },
            None => None,
        };
        let mut files = Vec::new();
        collect_session_files(&search_root, directory_depth, &mut files);
        let mut sessions: Vec<_> = files
            .into_iter()
            .filter_map(|path| {
                let name = path.file_name()?.to_string_lossy();
                let stem = name.strip_suffix(&dot_ext)?;
                let session_id = match file_stem_regex.as_ref() {
                    Some(regex) => regex.captures(stem)?.get(1)?.as_str().to_string(),
                    None if is_session_stem(stem) => stem.to_string(),
                    None => return None,
                };
                let metadata = std::fs::metadata(&path).ok()?;
                Some(SessionMetadata {
                    session_id: session_id.clone(),
                    provider: self.manifest.id.clone(),
                    project_path: None,
                    title: None,
                    summary: None,
                    file_path: path.to_string_lossy().to_string(),
                    transcript_path: None,
                    created_ts: provider::fs_time_to_unix(metadata.created().ok()),
                    modified_ts: provider::fs_time_to_unix(metadata.modified().ok()),
                })
            })
            .collect();
        sessions.sort_by_key(|session| std::cmp::Reverse(session.modified_ts.unwrap_or(0)));
        sessions
    }

    pub(super) fn js_session_store_signal(
        &self,
        session_id: &str,
    ) -> Option<crate::session_locator::SessionStoreSignal> {
        use crate::session_locator::SessionStoreSignal;
        if self.has_js("sessionStorePath") {
            let store = PathBuf::from(
                self.try_call::<Option<String>>("sessionStorePath", &[])
                    .flatten()?,
            );
            let directory = store.parent()?.to_path_buf();
            return self
                .vm
                .can_read_path(&directory)
                .then(|| SessionStoreSignal {
                    needle: store
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .into(),
                    directory,
                    recursive: false,
                });
        }
        let subdir = self
            .manifest
            .sessions
            .as_ref()?
            .search_files
            .as_ref()
            .and_then(|search| search.root_subdir.clone());
        let root = self.manifest_read_session_root()?;
        Some(SessionStoreSignal {
            directory: subdir.map_or_else(|| root.clone(), |subdir| root.join(subdir)),
            needle: session_id.to_string(),
            recursive: true,
        })
    }

    pub(super) fn manifest_find_session(&self, session_id: &str) -> Option<SessionMetadata> {
        if !crate::session_evidence::valid_session_id(session_id) || !is_session_stem(session_id) {
            return None;
        }
        let (root, dot_ext) = self.manifest_session_store()?;
        let file_name = format!("{session_id}{dot_ext}");
        crate::session_locator::locate(&root, session_id, &file_name)
            .map(|path| self.manifest_session_metadata(session_id, &path))
    }

    fn manifest_session_store(&self) -> Option<(PathBuf, String)> {
        let cfg = self.manifest.sessions.as_ref()?;
        let root = self.manifest_read_session_root()?;
        Some((root, format!(".{}", cfg.file_extension)))
    }

    fn manifest_read_session_root(&self) -> Option<PathBuf> {
        let root = self.manifest_session_root()?;
        self.check_session_root_read(root)
    }

    fn manifest_session_root(&self) -> Option<PathBuf> {
        let cfg = self.manifest.sessions.as_ref()?;
        let overridden = match &cfg.root_environment {
            Some(environment) => {
                if !self.vm.can_read_environment(&environment.variable) {
                    log::debug!(
                        "[session-store] provider={} root selector denied: {}",
                        self.manifest.id,
                        environment.variable
                    );
                    return None;
                }
                environment.resolve(crate::provider_account::environment(&environment.variable))
            }
            None => None,
        };
        if cfg.root_environment.as_ref().is_some_and(|environment| {
            crate::provider_account::environment_is_selected(&environment.variable)
        }) && overridden.is_none()
        {
            log::debug!(
                "[session-store] provider={} selected root selector is unresolved",
                self.manifest.id
            );
            return None;
        }
        overridden.or_else(|| PluginManifest::expand_home(&cfg.root_dir))
    }

    fn check_session_root_read(&self, root: PathBuf) -> Option<PathBuf> {
        if !self.vm.can_read_path(&root) {
            log::debug!(
                "[session-store] provider={} root read denied: {}",
                self.manifest.id,
                root.display()
            );
            return None;
        }
        Some(root)
    }

    fn manifest_session_metadata(&self, stem: &str, file_path: &Path) -> SessionMetadata {
        let meta = std::fs::metadata(file_path).ok();
        let session = SessionMetadata {
            session_id: stem.to_string(),
            provider: self.manifest.id.clone(),
            project_path: None,
            title: None,
            summary: None,
            file_path: file_path.to_string_lossy().to_string(),
            transcript_path: crate::session_evidence::stored_transcript_path(stem)
                .map(|p| p.to_string_lossy().to_string()),
            created_ts: meta
                .as_ref()
                .and_then(|m| provider::fs_time_to_unix(m.created().ok())),
            modified_ts: meta
                .as_ref()
                .and_then(|m| provider::fs_time_to_unix(m.modified().ok())),
        };
        self.manifest_describe_session(&session)
    }

    pub(super) fn manifest_describe_session(&self, session: &SessionMetadata) -> SessionMetadata {
        let extra: Option<SessionDescription> = self.try_call(
            "describeSession",
            &[
                json!(&session.file_path),
                json!(session_description_head(Path::new(&session.file_path))),
            ],
        );
        SessionMetadata {
            project_path: extra
                .as_ref()
                .and_then(|d| d.project_path.clone())
                .or_else(|| session.project_path.clone()),
            title: extra
                .as_ref()
                .and_then(|d| d.title.clone())
                .or_else(|| session.title.clone()),
            summary: extra
                .as_ref()
                .and_then(|d| d.summary.clone())
                .or_else(|| session.summary.clone()),
            ..session.clone()
        }
    }
}

const MAX_SESSION_SEARCH_DIRECTORY_DEPTH: usize = 8;
const MAX_ENUMERATED_SESSION_FILES: usize = 10_000;

fn collect_session_files(root: &Path, directory_depth: usize, files: &mut Vec<PathBuf>) {
    if files.len() >= MAX_ENUMERATED_SESSION_FILES {
        return;
    }
    let Ok(entries) = crate::provider_account::read_directory(root) else {
        return;
    };
    for entry in entries.flatten() {
        if files.len() >= MAX_ENUMERATED_SESSION_FILES {
            break;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if directory_depth == 0 {
            if file_type.is_file() {
                files.push(entry.path());
            }
        } else if file_type.is_dir() {
            collect_session_files(&entry.path(), directory_depth - 1, files);
        }
    }
}

impl JsProvider {
    pub(super) fn sessions_dir(&self, cwd: &str) -> Option<PathBuf> {
        let cfg = self.manifest.sessions.as_ref()?;
        let root = self.manifest_read_session_root()?;
        Some(Self::manifest_project_dir(&root, cwd, cfg.cwd_encoding))
    }

    fn manifest_project_dir(
        root: &Path,
        cwd: &str,
        encoding: super::super::CwdEncoding,
    ) -> PathBuf {
        let leaf = match encoding {
            super::super::CwdEncoding::DashEncoded => {
                encode_cwd_dashed(&codeterm_paths::canonical_cwd(cwd))
            }
            super::super::CwdEncoding::None => cwd.to_string(),
        };
        root.join(leaf)
    }

    pub(super) fn manifest_session_exists(&self, cwd: &str, session_id: &str) -> Option<bool> {
        let cfg = self.manifest.sessions.as_ref()?;
        let root = self.manifest_session_root()?;
        let root = crate::provider_account::exact_session_read_root(&self.manifest.id, &root)?;
        let root = self.check_session_root_read(root)?;
        let filename = format!("{session_id}.{}", cfg.file_extension);
        let exists =
            |path: &Path| crate::session_evidence::exact_transcript_exists(&root, path, &filename);
        Some(
            crate::session_evidence::stored_transcript_path(session_id)
                .is_some_and(|path| exists(&path))
                || exists(
                    &Self::manifest_project_dir(&root, cwd, cfg.cwd_encoding).join(&filename),
                ),
        )
    }

    pub(super) fn owned_session_model_identity_path(
        &self,
        cwd: &str,
        session_id: &str,
    ) -> Option<PathBuf> {
        if !self.has_js("sessionModelIdentityPath") {
            return self
                .native()
                .and_then(|provider| provider.session_model_identity_path(cwd, session_id));
        }
        let path = self.try_call::<Option<String>>(
            "sessionModelIdentityPath",
            &[json!(cwd), json!(session_id)],
        )??;
        self.permitted_session_path(PathBuf::from(path))
    }

    pub(super) fn permitted_session_path(&self, path: PathBuf) -> Option<PathBuf> {
        let root = self.manifest_read_session_root()?.canonicalize().ok()?;
        let path = path.canonicalize().ok()?;
        (path.starts_with(root) && self.vm.can_read_path(&path) && path.is_file()).then_some(path)
    }

    pub(super) fn owned_session_file_path(&self, cwd: &str, session_id: &str) -> Option<PathBuf> {
        self.owned_session_file_path_checked(cwd, session_id)
            .ok()
            .flatten()
    }

    pub(super) fn owned_session_file_path_checked(
        &self,
        cwd: &str,
        session_id: &str,
    ) -> Result<Option<PathBuf>, String> {
        if super::super::vm::has_method(&self.vm, "sessionFilePath") {
            return super::super::vm::call_json::<Option<String>>(
                &self.vm,
                "sessionFilePath",
                &[json!(cwd), json!(session_id)],
            )
            .map(|path| path.map(PathBuf::from))
            .map_err(|error| {
                let code = match &error {
                    super::super::vm::VmError::OffRuntimeRequired => {
                        "session_path_runtime_placement"
                    }
                    _ => "session_path_dispatch_failed",
                };
                let error = format!("{code}: {error}");
                log::error!(
                    "[plugin {}] sessionFilePath failed: {error}",
                    self.manifest.id
                );
                error
            });
        }
        let Some(cfg) = self.manifest.sessions.as_ref() else {
            return Ok(None);
        };
        Ok(self
            .sessions_dir(cwd)
            .map(|root| root.join(format!("{}.{}", session_id, cfg.file_extension))))
    }
}

impl JsProvider {
    pub(super) fn js_describe_session_for_search(
        &self,
        session: &SessionMetadata,
    ) -> SessionMetadata {
        use crate::provider::AgentProvider;
        let described = if self.has_js("describeSession") {
            self.manifest_describe_session(session)
        } else if self.has_js("findSession") {
            self.find_session(&session.session_id)
                .map(|described| SessionMetadata {
                    project_path: described.project_path,
                    title: described.title,
                    summary: described.summary,
                    ..session.clone()
                })
                .unwrap_or_else(|| session.clone())
        } else {
            session.clone()
        };
        SessionMetadata {
            transcript_path: described.transcript_path.clone().or_else(|| {
                crate::session_evidence::stored_transcript_path(&described.session_id)
                    .map(|path| path.to_string_lossy().to_string())
            }),
            ..described
        }
    }
}
