use std::path::PathBuf;

pub(crate) mod model_copies;
pub(super) mod pad_shares;
pub mod reference_inventory;
pub use pad_shares::PadAttachments;

use crate::service::local_preview::html_preview::{
    check_local_preview_files_guarded, read_local_preview_file_guarded, LocalPreviewFile,
    LocalPreviewFiles,
};

use codeterm_local_preview::PreviewPolicy;
pub use codeterm_local_preview::{html_preview, references};

pub const SESSION_CHANGED: &str = "Preview session changed";

pub(crate) fn agent_pad_root(svc: &super::ServiceContext, tab_id: &str) -> Option<PathBuf> {
    svc.mux.read().get_tab(tab_id)?;
    let pad = super::agent_pad::AgentPad::open(&svc.agent_pad_data_dir, tab_id).ok()?;
    let root = html_preview::resolve_local_path(pad.path()).ok()?;
    let pads = html_preview::resolve_local_path(pad.path().parent()?).ok()?;
    (root.parent() == Some(pads.as_path()) && root.file_name()?.to_str()? == tab_id).then_some(root)
}

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub(super) struct TabAuthority {
    backing: crate::multiplexer::types::TabBacking,
    provider: Option<String>,
    session: Option<String>,
    nonce: Option<String>,
    cwd: Option<String>,
}

fn tab_authority(svc: &super::ServiceContext, tab_id: &str) -> Result<TabAuthority, String> {
    let mux = svc.mux.read();
    let tab = mux.get_tab(tab_id).ok_or("Tab not found")?;
    Ok(TabAuthority {
        backing: tab.backing.clone(),
        provider: tab.agent_type.clone(),
        session: tab.agent_session_id.clone(),
        nonce: tab.session_binding_nonce.clone(),
        cwd: tab.cwd.clone(),
    })
}

/// Read authority derived from the authenticated caller.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum OwnFiles {
    /// The owner's own client.
    Open,
    /// The tab reading itself.
    Itself,
    ReferencedOnly,
}

/// Pictures the host recorded for this chat when it delivered them; transcript text grants none.
fn viewer_images(
    svc: &super::ServiceContext,
    tab_id: &str,
    own_files: OwnFiles,
) -> std::collections::HashSet<String> {
    match own_files {
        OwnFiles::Open => svc.granted_images(tab_id),
        // A Neighbor's concierge, or its child, reading itself is not the owner.
        OwnFiles::Itself if !svc.is_neighbor_tab(tab_id) => svc.granted_images(tab_id),
        _ => Default::default(),
    }
}

/// Own files skip the reference inventory, so neither its size nor its state can refuse them.
fn viewer_policy(
    svc: &super::ServiceContext,
    tab_id: &str,
    own_files: OwnFiles,
    configured: &[String],
    paths: &[String],
) -> Result<PreviewPolicy, String> {
    if own_files == OwnFiles::Open {
        tab_authority(svc, tab_id)?;
        return artifact_policy(svc, Some(tab_id), Default::default(), configured)
            .map(PreviewPolicy::with_owner_files);
    }
    if own_files != OwnFiles::ReferencedOnly {
        let authority = tab_authority(svc, tab_id)?;
        let policy =
            artifact_policy(svc, Some(tab_id), Default::default(), configured)?.with_own_files();
        if policy.owns_all(paths) {
            if authority != tab_authority(svc, tab_id)? {
                return Err(SESSION_CHANGED.into());
            }
            return Ok(policy);
        }
    }
    tab_policy(svc, tab_id, own_files, configured, paths)
}

fn tab_policy(
    svc: &super::ServiceContext,
    tab_id: &str,
    own_files: OwnFiles,
    configured: &[String],
    paths: &[String],
) -> Result<PreviewPolicy, String> {
    let started = std::time::Instant::now();
    let authority = tab_authority(svc, tab_id)?;
    let mut generated = std::collections::HashSet::new();
    for path in paths {
        if model_copies::lookup(svc, tab_id, path, &authority)? {
            generated.insert(references::path_key(std::path::Path::new(path)));
        }
    }
    let granted = viewer_images(svc, tab_id, own_files);
    let authority_us = started.elapsed().as_micros();
    let transcript_started = std::time::Instant::now();
    let mut unsettled = None;
    let references = if !generated.is_empty() && generated.len() == paths.len() {
        generated.into()
    } else {
        match reference_inventory::lookup(svc, tab_id) {
            Ok(Some(mut references)) => {
                let missing = paths.iter().any(|path| {
                    let key = references::path_key(std::path::Path::new(path));
                    !generated.contains(&key)
                        && !references.contains(&key)
                        && !granted.contains(&key)
                });
                if missing {
                    match reference_inventory::catch_up_if_grown(svc, tab_id) {
                        Ok(Some(updated)) => references = updated,
                        Ok(None) => {}
                        Err(error) => unsettled = Some(error),
                    }
                }
                if generated.is_empty() {
                    references
                } else {
                    generated.extend(references.iter().cloned());
                    generated.into()
                }
            }
            Ok(None) => {
                let (messages, _) = super::tab_chat::tab_chat_snapshot(svc, tab_id, 0)?;
                generated.extend(references::referenced_paths(
                    &messages,
                    authority.cwd.as_deref(),
                ));
                generated.into()
            }
            Err(error) => {
                unsettled = Some(error);
                generated.into()
            }
        }
    };
    let transcript_us = transcript_started.elapsed().as_micros();
    let binding_started = std::time::Instant::now();
    if authority != tab_authority(svc, tab_id)? {
        return Err(SESSION_CHANGED.into());
    }
    let binding_us = binding_started.elapsed().as_micros();
    let policy_started = std::time::Instant::now();
    let count = references.len();
    let mut policy = artifact_policy(svc, Some(tab_id), Default::default(), configured)?
        .with_reference_inventory(references)
        .with_unsettled_inventory(unsettled)
        .with_owner_images(granted);
    if own_files != OwnFiles::ReferencedOnly {
        policy = policy.with_own_files();
    }
    log::debug!(
        "[preview.policy] tab={} authority_us={} references_us={} binding_us={} roots_us={} total_us={} references={}",
        tab_id, authority_us, transcript_us, binding_us,
        policy_started.elapsed().as_micros(), started.elapsed().as_micros(), count
    );
    Ok(policy)
}

pub(super) fn artifact_policy(
    svc: &super::ServiceContext,
    tab_id: Option<&str>,
    references: std::collections::HashSet<String>,
    configured: &[String],
) -> Result<PreviewPolicy, String> {
    let agent_pads = svc.agent_pad_data_dir.join("runtime").join("agent-pads");
    codeterm_local_preview::PreviewPolicy::for_context(
        references,
        codeterm_local_preview::PreviewRoots {
            configured: configured.iter().map(PathBuf::from).collect(),
            private: [crate::paths::data_dir(), svc.agent_pad_data_dir.clone()]
                .iter()
                .map(|path| {
                    PathBuf::from(crate::paths::strip_verbatim_prefix(&path.to_string_lossy()))
                })
                .collect(),
            uploads: std::iter::once(crate::service::web_access::uploads_dir())
                .chain(["chat", "images", "files"].map(crate::attachments::bucket_dir))
                .collect(),
            own_pad: tab_id.and_then(|tab| agent_pad_root(svc, tab)),
            agent_pads: tab_id.map(|_| {
                PathBuf::from(crate::paths::strip_verbatim_prefix(
                    &agent_pads.to_string_lossy(),
                ))
            }),
            workspace: tab_id
                .and_then(|tab| svc.mux.read().get_tab(tab).and_then(|tab| tab.cwd.clone()))
                .map(PathBuf::from),
            ssh: dirs::home_dir().map(|home| home.join(".ssh")),
        },
    )
}

pub fn read(
    svc: &super::ServiceContext,
    tab_id: &str,
    own_files: OwnFiles,
    configured: &[String],
    path: &str,
    kind: &str,
) -> Result<LocalPreviewFile, String> {
    let paths = [path.to_owned()];
    // Whether the chat names the file decides here, so the reference index is needed.
    let needs_reference = own_files != OwnFiles::Open
        && kind == "document"
        && html_preview::is_text_media(std::path::Path::new(path));
    let policy = if needs_reference {
        tab_policy(svc, tab_id, own_files, configured, &paths)
    } else {
        viewer_policy(svc, tab_id, own_files, configured, &paths)
    };
    read_with(policy, path, kind)
}

pub fn read_owner_share(
    svc: &super::ServiceContext,
    tab_id: &str,
    configured: &[String],
    path: &str,
    kind: &str,
    canvas: Option<&str>,
) -> Result<Option<LocalPreviewFile>, String> {
    pad_shares::read(svc, tab_id, configured, path, kind, canvas)
}

/// Reads an item of a `<ds-canvas src>` file: the tab must reference the canvas, and the item
/// must be one the canvas names, unless the item is one of the tab's own files.
pub fn read_canvas_item(
    svc: &super::ServiceContext,
    tab_id: &str,
    own_files: OwnFiles,
    configured: &[String],
    canvas: &str,
    path: &str,
    kind: &str,
) -> Result<LocalPreviewFile, String> {
    let policy = canvas_policy(svc, tab_id, own_files, configured, canvas);
    read_with(policy, path, kind)
}

fn canvas_policy(
    svc: &super::ServiceContext,
    tab_id: &str,
    own_files: OwnFiles,
    configured: &[String],
    canvas: &str,
) -> Result<PreviewPolicy, String> {
    if own_files == OwnFiles::Open {
        return viewer_policy(svc, tab_id, own_files, configured, &[canvas.to_owned()]);
    }
    tab_policy(svc, tab_id, own_files, configured, &[canvas.to_owned()]).and_then(|policy| {
        let board = policy.location(canvas);
        let file = read_local_preview_file_guarded(&board, "canvas", |path, canonical| {
            policy.authorize(path, canonical)
        })?;
        let items = codeterm_local_preview::artifact_directive::canvas_file_paths(&file.data)
            .ok_or("Canvas file is not a valid canvas")?;
        // Being an own file opens the board itself; only a referenced board vouches for outside items.
        if policy
            .authorize_referenced(&html_preview::checked_path(canvas)?, None)
            .is_err()
        {
            return Ok(policy);
        }
        Ok(policy.with_canvas_items(items))
    })
}

pub fn open_passive_media(
    svc: &super::ServiceContext,
    tab_id: &str,
    own_files: OwnFiles,
    configured: &[String],
    path: &str,
) -> Result<html_preview::PassiveMediaSource, String> {
    let policy = viewer_policy(svc, tab_id, own_files, configured, &[path.to_owned()])?;
    html_preview::open_passive_media_file(&policy.location(path), &policy)
}

pub fn open_canvas_passive_media(
    svc: &super::ServiceContext,
    tab_id: &str,
    own_files: OwnFiles,
    configured: &[String],
    canvas: &str,
    path: &str,
) -> Result<html_preview::PassiveMediaSource, String> {
    let policy = canvas_policy(svc, tab_id, own_files, configured, canvas)?;
    html_preview::open_passive_media_file(&policy.location(path), &policy)
}

pub fn open_owner_share_passive_media(
    svc: &super::ServiceContext,
    tab_id: &str,
    configured: &[String],
    path: &str,
    canvas: Option<&str>,
) -> Result<Option<html_preview::PassiveMediaSource>, String> {
    pad_shares::open_passive_media(svc, tab_id, configured, path, canvas)
}

pub(crate) fn read_with_policy(
    policy: PreviewPolicy,
    path: &str,
    kind: &str,
) -> Result<LocalPreviewFile, String> {
    read_with(Ok(policy), path, kind)
}

fn read_with(
    policy: Result<PreviewPolicy, String>,
    path: &str,
    kind: &str,
) -> Result<LocalPreviewFile, String> {
    let result = policy.and_then(|policy| {
        let named = path;
        let path = policy.location(named);
        let path = path.as_str();
        if kind == "image-original" {
            return html_preview::read_original_image_file(
                path,
                &policy,
                super::image_attachments::MAX_SOURCE_BYTES,
            );
        }
        if kind == "image" {
            let source = std::path::Path::new(path);
            if matches!(
                super::image_attachments::extension(source).as_str(),
                "gif" | "webp" | "svg"
            ) {
                return html_preview::read_local_image_file(path, &policy);
            }
            return super::image_attachments::preview(source, || {
                html_preview::read_image_artifact_file(
                    path,
                    &policy,
                    super::image_attachments::MAX_SOURCE_BYTES,
                )
            });
        }
        read_local_preview_file_guarded(path, kind, |path, canonical| {
            if matches!(kind, "document" | "pdf-info") {
                policy.authorize_document(named, path, canonical)
            } else {
                policy.authorize(path, canonical)
            }
        })
    });
    if let Err(error) = &result {
        log::debug!(
            "[local-preview] file refused: {}",
            html_preview::refusal_reason(error)
        );
    }
    result
}

pub fn check(
    svc: &super::ServiceContext,
    tab_id: &str,
    own_files: OwnFiles,
    configured: &[String],
    paths: Vec<String>,
) -> Result<LocalPreviewFiles, String> {
    if paths.is_empty() {
        tab_authority(svc, tab_id)?;
        return Ok(check_local_preview_files_guarded(paths, |_, _| {
            Err("No preview paths".into())
        }));
    }
    let policy = viewer_policy(svc, tab_id, own_files, configured, &paths)?;
    let count = paths.len();
    let started = std::time::Instant::now();
    let located: Vec<_> = paths.iter().map(|path| policy.location(path)).collect();
    let mut result = check_local_preview_files_guarded(located.clone(), |path, canonical| {
        policy.authorize(path, canonical)
    });
    let readable: std::collections::HashSet<_> = result.paths.drain(..).collect();
    // Guarded by the read of each kind, not by `readable`, which leaves videos out.
    result.media = html_preview::inspect_preview_media(&paths, &located, &policy);
    result.paths = paths
        .into_iter()
        .zip(located)
        .filter(|(_, located)| readable.contains(located))
        .map(|(path, _)| path)
        .collect();
    log::debug!(
        "[preview.files] tab={} count={} elapsed_us={}",
        tab_id,
        count,
        started.elapsed().as_micros()
    );
    Ok(result)
}
