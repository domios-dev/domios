use std::collections::HashSet;
use std::path::PathBuf;

use crate::html_preview::{self, read_local_preview_file_guarded};
use crate::references::path_key;
use crate::{PreviewPolicy, PreviewRoots};

#[test]
fn prod_policy_previews_passive_media_from_dev_and_own_provisioned_workspaces_only() {
    let temp = tempfile::tempdir().unwrap();
    let home = html_preview::preview_test_root(temp.path());
    let prod_data = home.join(".domios");
    let dev_data = home.join(".domios-dev");
    let legacy_data = home.join(".codeterm-dev");
    let pads = prod_data.join("runtime/agent-pads");
    let own_pad = pads.join("4c25e56b");
    let ssh_dir = home.join(".ssh");
    let tab_workspace = home.join("repo");
    for dir in [&own_pad, &ssh_dir, &tab_workspace] {
        std::fs::create_dir_all(dir).unwrap();
    }

    let dev_review = dev_data.join("provisioned-workspaces/video-studio/docs/review");
    let allowed_images = [
        dev_review.join("board-dark.png"),
        dev_review.join("board-light.png"),
        dev_review.join("board-diff.PNG"),
        prod_data.join("provisioned-workspaces/other/preview.webp"),
        legacy_data.join("provisioned-workspaces/legacy/shot.jpg"),
    ];
    let allowed_media = [
        dev_data.join("provisioned-workspaces/video-studio/out/demo.mp4"),
        dev_data.join("provisioned-workspaces/video-studio/audio/voice.wav"),
        dev_data.join("provisioned-workspaces/video-studio/models/scene.glb"),
    ];
    let configured_denied =
        dev_data.join("provisioned-workspaces/video-studio/restricted/secret.png");
    let refused_private = [
        dev_data.join("config.json"),
        dev_data.join("logs/x.png"),
        dev_data.join("provisioned-workspaces/direct.png"),
        dev_data.join("provisioned-workspaces-backup/video-studio/x.png"),
        dev_data.join("provisioned-workspaces/w/.env.png"),
        dev_data.join("provisioned-workspaces/w/secrets/a.png"),
        dev_data.join("provisioned-workspaces/w/api_token.mp3"),
        dev_data.join("provisioned-workspaces/w/.domios/leak.png"),
        configured_denied.clone(),
        ssh_dir.join("key.png"),
    ];
    let refused_non_media = [
        dev_data.join("provisioned-workspaces/video-studio/notes.md"),
        dev_data.join("provisioned-workspaces/video-studio/index.html"),
        dev_data.join("provisioned-workspaces/video-studio/data.json"),
        dev_data.join("provisioned-workspaces/video-studio/vector.svg"),
    ];
    let unreferenced = dev_review.join("unreferenced.png");
    let outside = home.join("external/leak.png");

    for path in allowed_images
        .iter()
        .chain(&allowed_media)
        .chain(&refused_private)
        .chain(&refused_non_media)
        .chain([&unreferenced, &outside])
    {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, b"fixture").unwrap();
    }

    let traversal = dev_data.join("provisioned-workspaces/video-studio/../../logs/x.png");
    let symlink_escape = dev_data.join("provisioned-workspaces/video-studio/alias/escape.png");
    #[cfg(unix)]
    std::os::unix::fs::symlink(dev_data.join("logs"), symlink_escape.parent().unwrap()).unwrap();

    let refs: HashSet<String> = allowed_images
        .iter()
        .chain(&allowed_media)
        .chain(&refused_private)
        .chain(&refused_non_media)
        .chain([&traversal, &symlink_escape])
        .map(|path| path_key(path))
        .collect();

    let policy = PreviewPolicy::for_context(
        refs,
        PreviewRoots {
            configured: vec![configured_denied],
            private: vec![prod_data.clone()],
            uploads: Vec::new(),
            own_pad: Some(own_pad),
            agent_pads: Some(pads),
            workspace: Some(tab_workspace),
            ssh: Some(ssh_dir),
        },
    )
    .unwrap();

    for path in &allowed_images {
        let raw = path.to_str().unwrap();
        let slash_path = raw.replace('\\', "/");
        for form in [raw, slash_path.as_str()] {
            assert!(
                html_preview::read_local_image_file(form, &policy).is_ok(),
                "image preview should allow {form}"
            );
            assert_eq!(
                html_preview::read_image_artifact_file(form, &policy, 7).unwrap(),
                b"fixture",
                "image artifact preview should allow {form}"
            );
            assert!(
                html_preview::open_passive_media_file(form, &policy).is_ok(),
                "passive media should allow {form}"
            );
        }
        #[cfg(windows)]
        {
            let upper = slash_path.to_ascii_uppercase();
            assert!(
                html_preview::read_local_image_file(&upper, &policy).is_ok(),
                "case-insensitive image preview should allow {upper}"
            );
            assert!(
                html_preview::open_passive_media_file(&upper, &policy).is_ok(),
                "case-insensitive passive media should allow {upper}"
            );
        }
        assert!(
            html_preview::read_artifact_file(raw, &policy, 100).is_err(),
            "raw artifact read should stay refused for {raw}"
        );
        assert!(
            read_local_preview_file_guarded(raw, "document", |requested, canonical| {
                policy.authorize(requested, canonical)
            })
            .is_err(),
            "document read should stay refused for {raw}"
        );
        assert!(
            policy.authorize_write(path, None).is_err(),
            "write-back should stay refused for {raw}"
        );
    }

    for path in &allowed_media {
        let raw = path.to_str().unwrap();
        assert!(
            html_preview::open_passive_media_file(raw, &policy).is_ok(),
            "passive media should allow {raw}"
        );
        assert!(
            html_preview::read_image_artifact_file(raw, &policy, 100).is_err(),
            "image artifact read should refuse non-image {raw}"
        );
        assert!(
            html_preview::read_artifact_file(raw, &policy, 100).is_err(),
            "document/raw artifact read should refuse {raw}"
        );
    }

    for path in refused_private.iter().chain(&refused_non_media).chain([
        &unreferenced,
        &traversal,
        &symlink_escape,
    ]) {
        let raw = path.to_str().unwrap();
        assert!(
            html_preview::read_local_image_file(raw, &policy).is_err(),
            "image preview must refuse {raw}"
        );
        assert!(
            html_preview::read_image_artifact_file(raw, &policy, 100).is_err(),
            "image artifact preview must refuse {raw}"
        );
        assert!(
            html_preview::open_passive_media_file(raw, &policy).is_err(),
            "passive media must refuse {raw}"
        );
        assert!(
            html_preview::read_artifact_file(raw, &policy, 100).is_err(),
            "artifact read must refuse {raw}"
        );
    }

    let escapes: [PathBuf; 4] = [
        outside.canonicalize().unwrap(),
        dev_data.join("logs/x.png").canonicalize().unwrap(),
        prod_data
            .join("provisioned-workspaces/other/preview.webp")
            .canonicalize()
            .unwrap(),
        dev_data
            .join("provisioned-workspaces/w/secrets/a.png")
            .canonicalize()
            .unwrap(),
    ];
    for escaped in &escapes {
        assert!(
            policy
                .authorize_image(&allowed_images[0], Some(escaped))
                .is_err(),
            "canonical escape to {} must be refused for image",
            escaped.display()
        );
        assert!(
            policy
                .authorize_passive_media(&allowed_images[0], Some(escaped))
                .is_err(),
            "canonical escape to {} must be refused for passive media",
            escaped.display()
        );
    }
    let non_media_target = refused_non_media[0].canonicalize().unwrap();
    assert!(
        policy
            .authorize_image(&allowed_images[0], Some(&non_media_target))
            .is_err(),
        "canonical target with non-media extension must be refused"
    );
    assert!(
        policy
            .authorize_passive_media(&allowed_images[0], Some(&non_media_target))
            .is_err(),
        "canonical target with non-media extension must be refused"
    );
}
