use std::path::{Path, PathBuf};

use crate::html_preview::{self, read_local_preview_file_guarded};
use crate::references::path_key;
use crate::{PreviewPolicy, PreviewRoots};

struct Layout {
    _temp: tempfile::TempDir,
    home: PathBuf,
    pads: PathBuf,
    own_pad: PathBuf,
    workspace: PathBuf,
    configured: PathBuf,
}

impl Layout {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let home = html_preview::preview_test_root(temp.path());
        let pads = home.join(".domios/runtime/agent-pads");
        let workspace = home.join("repo");
        let layout = Self {
            own_pad: pads.join("owner"),
            configured: workspace.join("restricted"),
            _temp: temp,
            home,
            pads,
            workspace,
        };
        for dir in [&layout.own_pad, &layout.workspace] {
            std::fs::create_dir_all(dir).unwrap();
        }
        layout
    }

    fn write(&self, path: PathBuf) -> PathBuf {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, b"fixture").unwrap();
        path
    }

    fn policy(&self, references: &[&Path]) -> PreviewPolicy {
        PreviewPolicy::for_context(
            references.iter().map(|path| path_key(path)).collect(),
            PreviewRoots {
                configured: vec![self.configured.clone()],
                private: vec![self.home.join(".domios")],
                uploads: Vec::new(),
                own_pad: Some(self.own_pad.clone()),
                agent_pads: Some(self.pads.clone()),
                workspace: Some(self.workspace.clone()),
                ssh: Some(self.home.join(".ssh")),
            },
        )
        .unwrap()
    }
}

fn read(policy: &PreviewPolicy, path: &Path) -> Result<(), String> {
    read_local_preview_file_guarded(path.to_str().unwrap(), "document", |path, canonical| {
        policy.authorize(path, canonical)
    })
    .map(drop)
}

#[test]
fn own_pad_and_workspace_files_open_without_a_reference_but_stay_unwritable() {
    let layout = Layout::new();
    let policy = layout.policy(&[]).with_own_files();
    for path in [
        layout.write(layout.own_pad.join("shots/before.png")),
        layout.write(layout.workspace.join("out/after.png")),
    ] {
        assert!(policy.owns_all(&[path.to_string_lossy().into_owned()]));
        assert!(read(&policy, &path).is_ok(), "{}", path.display());
        assert!(html_preview::open_passive_media_file(path.to_str().unwrap(), &policy).is_ok());
        assert!(read(&layout.policy(&[]), &path).is_err());
        let canonical = path.canonicalize().unwrap();
        assert!(policy.authorize_write(&path, Some(&canonical)).is_err());
    }
}

#[test]
fn own_files_never_cover_secrets_private_roots_foreign_pads_or_escapes() {
    let layout = Layout::new();
    let policy = layout.policy(&[]).with_own_files();
    for path in [
        layout.own_pad.join("api-token.png"),
        layout.own_pad.join("secrets/shot.png"),
        layout.workspace.join(".env"),
        layout.workspace.join("credentials.json"),
        layout.configured.join("shot.png"),
        layout.pads.join("foreign/shot.png"),
        layout.pads.join("owner-extra/shot.png"),
        layout.home.join(".domios/config.json"),
        layout.home.join(".ssh/shot.png"),
        layout.home.join("elsewhere/shot.png"),
    ] {
        let path = layout.write(path);
        assert!(!policy.owns_all(&[path.to_string_lossy().into_owned()]));
        assert_eq!(
            read(&policy, &path).unwrap_err(),
            "Preview path is not referenced",
            "{}",
            path.display()
        );
        // A file inside an own root that resolves elsewhere is an escape, whatever its name.
        let inside = layout.own_pad.join("alias.png");
        assert!(policy
            .authorize(&inside, Some(&path.canonicalize().unwrap()))
            .is_err());
    }
    let traversal = format!("{}/../foreign/shot.png", layout.own_pad.display());
    assert!(!policy.owns_all(std::slice::from_ref(&traversal)));
    assert!(read(&policy, Path::new(&traversal)).is_err());
}

#[test]
fn refusals_tell_a_missing_own_file_from_an_unsettled_or_foreign_one() {
    let layout = Layout::new();
    let outside = layout.write(layout.home.join("elsewhere/shot.png"));
    let policy = layout
        .policy(&[])
        .with_own_files()
        .with_unsettled_inventory(Some("indexing".into()));
    assert!(read(&policy, &layout.own_pad.join("gone.png"))
        .unwrap_err()
        .starts_with("Unable to resolve preview file:"));
    assert_eq!(read(&policy, &outside).unwrap_err(), "indexing");
    assert_eq!(
        read(&policy, &layout.pads.join("foreign/gone.png")).unwrap_err(),
        "indexing",
        "the existence of another agent's file is not revealed"
    );
}
