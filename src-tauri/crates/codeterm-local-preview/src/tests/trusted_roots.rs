use std::path::{Path, PathBuf};

use crate::html_preview::{self, checked_path, read_local_preview_file_guarded};
use crate::references::path_key;
use crate::{PreviewPolicy, PreviewRoots};

fn check_roots(home: &Path, parents: bool) {
    let data = home.join(".domios");
    let pads = data.join("runtime/agent-pads");
    let pad = pads.join("owner");
    let workspace = home.join("project");
    let uploads = data.join("uploads");
    let evidence_data = home.join("artifact-data");
    let evidence = evidence_data.join("evidence");
    let configured = home.join("private");
    let ssh = home.join(".ssh");
    let provisioned = home.join(".domios-dev/provisioned-workspaces/studio/image.png");
    let allowed = [
        pad.join("report.md"),
        workspace.join("report.md"),
        uploads.join("paste.md"),
        evidence.join("review.md"),
    ];
    let refused = [
        data.join("config.json"),
        data.join("evidence/review.md"),
        evidence_data.join("other.md"),
        configured.join("hidden.png"),
        ssh.join("key.png"),
    ];
    for root in [
        &data,
        &pads,
        &pad,
        &workspace,
        &uploads,
        &evidence,
        &evidence_data,
        &configured,
        &ssh,
    ] {
        std::fs::create_dir_all(root.join("notes")).unwrap();
    }
    for path in allowed.iter().chain(&refused).chain([&provisioned]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, b"fixture").unwrap();
    }
    let root = |path: &PathBuf| {
        if parents {
            path.join("notes/..")
        } else {
            path.clone()
        }
    };
    let policy = PreviewPolicy::for_context(
        allowed
            .iter()
            .chain(&refused)
            .chain([&provisioned])
            .map(|path| path_key(path))
            .collect(),
        PreviewRoots {
            configured: vec![root(&configured)],
            private: vec![root(&data), root(&evidence_data)],
            uploads: vec![root(&uploads)],
            own_pad: Some(root(&pad)),
            agent_pads: Some(root(&pads)),
            workspace: Some(root(&workspace)),
            ssh: Some(root(&ssh)),
        },
    )
    .unwrap()
    .with_own_files()
    .with_referenced_uploads(&root(&evidence), &[root(&configured)])
    .unwrap();
    for (index, path) in allowed.iter().enumerate() {
        assert!(policy.authorize(path, None).is_ok(), "{}", path.display());
        assert!(
            policy
                .authorize(path, Some(&path.canonicalize().unwrap()))
                .is_ok(),
            "{}",
            path.display()
        );
        if index < 2 {
            let located = policy.location(path.to_str().unwrap());
            assert!(
                read_local_preview_file_guarded(&located, "document", |requested, canonical| {
                    policy.authorize(requested, canonical)
                })
                .is_ok(),
                "{}",
                path.display()
            );
        }
    }
    assert!(policy.authorize_image(&provisioned, None).is_ok());
    assert!(policy
        .authorize_image(&provisioned, Some(&provisioned.canonicalize().unwrap()))
        .is_ok());
    for path in &refused {
        assert!(policy.authorize(path, None).is_err(), "{}", path.display());
        assert!(
            policy
                .authorize(path, Some(&path.canonicalize().unwrap()))
                .is_err(),
            "{}",
            path.display()
        );
    }
    assert!(checked_path(&pad.join("notes/../report.md").to_string_lossy()).is_err());
    assert!(PreviewPolicy::new(Default::default(), &[configured.join("missing/..")]).is_err());
    let image = home.join("Pictures/unnamed.png");
    std::fs::create_dir_all(image.parent().unwrap()).unwrap();
    std::fs::write(&image, b"fixture").unwrap();
    let owner = policy.with_owner_files();
    let located = owner.location(image.to_str().unwrap());
    assert_eq!(
        html_preview::read_image_artifact_file(&located, &owner, 7).unwrap(),
        b"fixture"
    );
    assert!(owner.authorize(&ssh.join("key.png"), None).is_err());
}

#[test]
fn daemon_roots_resolve_parent_components_without_weakening_requested_paths() {
    let temp = tempfile::tempdir().unwrap();
    check_roots(&html_preview::preview_test_root(temp.path()), true);
}

#[cfg(unix)]
#[test]
fn local_home_links_keep_own_pad_workspace_and_private_root_policy() {
    let temp = tempfile::tempdir().unwrap();
    let root = html_preview::preview_test_root(temp.path());
    let actual = root.join("volume/home");
    std::fs::create_dir_all(&actual).unwrap();
    let alias = root.join("home");
    std::os::unix::fs::symlink(&actual, &alias).unwrap();
    check_roots(&alias, false);
}
