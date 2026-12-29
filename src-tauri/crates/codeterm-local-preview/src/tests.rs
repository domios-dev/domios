use super::*;
use crate::html_preview::read_local_preview_file_guarded;
use codeterm_types::agent::chat_types::{ChatAttachment, ChatMsg};
use references::{path_key, referenced_paths};
use std::path::PathBuf;

#[test]
fn gallery_references_authorize_each_image_without_bypassing_private_path_policy() {
    let temp = tempfile::tempdir().unwrap();
    let root = crate::html_preview::preview_test_root(temp.path());
    let allowed = root.join("allowed image.png");
    let second = root.join("second.png");
    let denied = root.join("private");
    let private_image = denied.join("secret.png");
    std::fs::create_dir(&denied).unwrap();
    std::fs::write(&allowed, b"image").unwrap();
    std::fs::write(&second, b"second").unwrap();
    std::fs::write(&private_image, b"private").unwrap();
    let messages = vec![ChatMsg {
        content: artifact_directive::serialize_artifact(
            "image",
            &[
                allowed.to_string_lossy().into(),
                second.to_string_lossy().into(),
                private_image.to_string_lossy().into(),
            ],
        )
        .unwrap(),
        ..Default::default()
    }];
    let references = referenced_paths(&messages, None);
    assert_eq!(
        references,
        [&allowed, &second, &private_image]
            .map(|path| path_key(path))
            .into()
    );
    let policy = PreviewPolicy::new(references, &[denied]).unwrap();
    assert!(policy.authorize(&allowed, Some(&allowed)).is_ok());
    assert!(policy.authorize(&second, Some(&second)).is_ok());
    assert_eq!(
        policy
            .authorize(&private_image, Some(&private_image))
            .unwrap_err(),
        "Preview path is private"
    );
    let read = |path: &std::path::Path| {
        read_local_preview_file_guarded(path.to_str().unwrap(), "image", |path, canonical| {
            policy.authorize(path, canonical)
        })
    };
    assert_eq!(
        read(&allowed).unwrap().data,
        "data:image/png;base64,aW1hZ2U="
    );
    assert_eq!(
        read(&second).unwrap().data,
        "data:image/png;base64,c2Vjb25k"
    );
    assert_eq!(read(&private_image).unwrap_err(), "Preview path is private");
    let combined = PathBuf::from(format!("{} {}", allowed.display(), private_image.display()));
    assert_eq!(
        policy.authorize(&combined, None).unwrap_err(),
        "Preview path is not referenced"
    );
}

#[test]
fn refusal_diagnostics_use_fixed_reasons_without_error_details() {
    for (error, reason) in [
        ("Preview path is private", "private_path"),
        ("Preview path is not referenced", "unreferenced"),
        (
            "Unable to resolve preview file: sensitive-path",
            "resolve_failed",
        ),
        (
            "Unable to open preview file: sensitive-path",
            "secure_open_failed",
        ),
        ("unexpected sensitive-path", "preview_failed"),
    ] {
        assert_eq!(crate::html_preview::refusal_reason(error), reason);
    }
}

#[test]
fn own_pad_policy_allows_only_referenced_nonsecret_descendants() {
    let temp = tempfile::tempdir().unwrap();
    let home = crate::html_preview::preview_test_root(temp.path());
    let data = home.join(".domios");
    let pad = data.join("runtime/agent-pads/owner");
    std::fs::create_dir_all(&pad).unwrap();
    let image = pad.join("hush/image.png");
    let document = pad.join("notes/report.md");
    let foreign = data.join("runtime/agent-pads/foreign/image.png");
    let secret = pad.join("secrets/auth.json");
    let store = data.join("secrets/store.json");
    let configured = pad.join("private");
    let configured_file = configured.join("report.md");
    let ordinary = home.join("project/report.md");
    let prefix_sibling = data.join("runtime/agent-pads/owner-extra/image.png");
    let paths = [
        &image,
        &document,
        &foreign,
        &secret,
        &store,
        &configured_file,
        &ordinary,
        &prefix_sibling,
    ];
    for path in paths {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, b"fixture").unwrap();
    }
    let policy = PreviewPolicy::new(
        paths.into_iter().map(|p| path_key(p)).collect(),
        std::slice::from_ref(&data),
    )
    .unwrap()
    .with_own_pad(&pad.join("notes/.."), &[configured])
    .unwrap();
    for path in [&image, &document, &ordinary] {
        for raw in [path_key(path), path_key(path).replace('/', "\\")] {
            assert!(
                policy
                    .authorize(
                        std::path::Path::new(&raw),
                        Some(&path.canonicalize().unwrap())
                    )
                    .is_ok(),
                "{raw}"
            );
        }
    }
    for path in [
        &foreign,
        &secret,
        &store,
        &configured_file,
        &prefix_sibling,
        &pad.join("unreferenced.md"),
    ] {
        let canonical = path.canonicalize().ok();
        assert!(
            policy.authorize(path, canonical.as_deref()).is_err(),
            "{}",
            path.display()
        );
    }
    for escaped in [&foreign, &secret, &ordinary] {
        assert!(policy
            .authorize(&image, Some(&escaped.canonicalize().unwrap()))
            .is_err());
    }
    assert!(PreviewPolicy::new(Default::default(), &[])
        .unwrap()
        .with_own_pad(&pad.join("missing"), &[])
        .is_err());
    #[cfg(windows)]
    assert!(policy
        .authorize(
            std::path::Path::new(&image.to_string_lossy().to_uppercase()),
            Some(&image.canonicalize().unwrap())
        )
        .is_ok());
}

#[test]
fn references_come_only_from_directives_and_structured_file_records() {
    let temp = tempfile::tempdir().unwrap();
    let root = crate::html_preview::preview_test_root(temp.path());
    let directive = root.join("directive.md");
    let attachment = root.join("attachment.png");
    let diff = root.join("changed.txt");
    let thumbnail = root.join("thumbnail.png");
    let arbitrary = root.join("unreferenced.md");
    let messages = vec![ChatMsg {
        content: format!(
            "Mention {} in prose\n<ds-document src=\"{}\" />",
            arbitrary.display(),
            directive.display()
        ),
        attachments: Some(vec![ChatAttachment {
            path: Some(attachment.to_string_lossy().into()),
            ..Default::default()
        }]),
        file_diffs: Some(serde_json::json!([{ "path": "changed.txt" }])),
        tool_rich_result: Some(serde_json::json!({ "kind": "image", "path": thumbnail })),
        ..Default::default()
    }];
    let paths = referenced_paths(&messages, root.to_str());
    for path in [directive, attachment, diff, thumbnail] {
        assert!(paths.contains(&path_key(&path)));
    }
    assert!(!paths.contains(&path_key(&arbitrary)));
    assert_eq!(paths.len(), 4);
}

#[test]
fn tool_locations_authorize_only_checked_local_references() {
    let temp = tempfile::tempdir().unwrap();
    let root = crate::html_preview::preview_test_root(temp.path());
    let image = root.join("z4.png");
    let other = root.join("q8.png");
    let secret = root.join(".ssh/k2.png");
    std::fs::create_dir_all(secret.parent().unwrap()).unwrap();
    for path in [&image, &other, &secret] {
        std::fs::write(path, b"v7").unwrap();
    }
    let messages = [
        ChatMsg {
            kind: "tool_call".into(),
            tool_locations: Some(serde_json::json!([
                {"path":"z4.png", "line":3},
                {"path":secret},
                {"path":"file://foreign/q8.png"},
                {"path":false},
            ])),
            ..Default::default()
        },
        ChatMsg {
            kind: "assistant".into(),
            tool_locations: Some(serde_json::json!([{"path":"q8.png"}])),
            ..Default::default()
        },
    ];
    let paths = referenced_paths(&messages, root.to_str());
    assert!(paths.contains(&path_key(&image)));
    assert!(!paths.contains(&path_key(&other)));
    let policy = PreviewPolicy::new(paths, &[]).unwrap();
    assert!(policy
        .authorize(&image, Some(&image.canonicalize().unwrap()))
        .is_ok());
    assert!(policy
        .authorize(&other, Some(&other.canonicalize().unwrap()))
        .is_err());
    assert!(policy
        .authorize(&secret, Some(&secret.canonicalize().unwrap()))
        .is_err());
}

#[test]
fn rejects_secret_directories_credential_files_and_configured_roots() {
    let temp = tempfile::tempdir().unwrap();
    let root = crate::html_preview::preview_test_root(temp.path());
    let configured = root.join("private");
    for relative in [
        ".ssh/key.txt",
        ".domios-dev/log.txt",
        ".domios/token.txt",
        ".codeterm-dev/log.txt",
        ".codeterm/token.txt",
        ".aws/config.json",
        ".env.txt",
        "credentials.json",
        "api-token.txt",
        "private/note.md",
    ] {
        let path = root.join(relative);
        let policy =
            PreviewPolicy::new([path_key(&path)].into(), std::slice::from_ref(&configured))
                .unwrap();
        assert!(policy.authorize(&path, None).is_err(), "{relative}");
    }
    let path = root.join("public/note.md");
    let policy = PreviewPolicy::new([path_key(&path)].into(), &[configured]).unwrap();
    assert!(policy.authorize(&path, None).is_ok());
}

#[test]
fn references_do_not_authorize_prefixes_siblings_or_other_tabs() {
    let temp = tempfile::tempdir().unwrap();
    let root = crate::html_preview::preview_test_root(temp.path());
    let own = root.join("own.md");
    let other = root.join("other.md");
    let policy = PreviewPolicy::new([path_key(&own)].into(), &[]).unwrap();
    assert!(policy.authorize(&own, None).is_ok());
    assert!(policy.authorize(&other, None).is_err());
    assert!(policy.authorize(&root.join("own.md.extra"), None).is_err());
    assert!(PreviewPolicy::new(Default::default(), &[])
        .unwrap()
        .authorize(&own, None)
        .is_err());
}

#[test]
fn invalid_configured_secret_paths_fail_closed() {
    assert!(PreviewPolicy::new(Default::default(), &[PathBuf::from("relative")]).is_err());
}

#[test]
fn distinct_case_and_separator_paths_do_not_gain_reference_authority() {
    let temp = tempfile::tempdir().unwrap();
    let root = crate::html_preview::preview_test_root(temp.path());
    let referenced = root.join("Owned.md");
    let other = root.join("owned.md");
    let policy = PreviewPolicy::new([path_key(&referenced)].into(), &[]).unwrap();
    #[cfg(windows)]
    assert!(policy.authorize(&other, None).is_ok());
    #[cfg(not(windows))]
    assert!(policy.authorize(&other, None).is_err());
    assert!(policy
        .authorize(&root.join("unreferenced.md"), None)
        .is_err());
    let secret = root.join(".ssh/key.txt");
    assert!(policy.authorize(&referenced, Some(&secret)).is_err());
}

#[test]
fn directives_inside_fenced_examples_do_not_authorize_files() {
    let temp = tempfile::tempdir().unwrap();
    let root = crate::html_preview::preview_test_root(temp.path());
    let example = root.join("example.md");
    let actual = root.join("actual.md");
    let messages = vec![ChatMsg {
        content: format!(
            "```text\n<ds-document src=\"{}\" />\n```\n<ds-document src='{}' />",
            example.display(),
            actual.display()
        ),
        ..Default::default()
    }];
    assert_eq!(
        referenced_paths(&messages, None),
        [path_key(&actual)].into()
    );
}

#[test]
fn source_text_still_requires_its_own_tab_reference() {
    let temp = tempfile::tempdir().unwrap();
    let root = crate::html_preview::preview_test_root(temp.path());
    let owned = root.join("owned.ts");
    let other = root.join("other.ts");
    std::fs::write(&owned, "const owned = 1;").unwrap();
    std::fs::write(&other, "const other = 2;").unwrap();
    let messages = vec![ChatMsg {
        file_diffs: Some(serde_json::json!([{ "path": "owned.ts" }])),
        ..Default::default()
    }];
    let policy = PreviewPolicy::new(referenced_paths(&messages, root.to_str()), &[]).unwrap();
    let read = |path: &std::path::Path| {
        read_local_preview_file_guarded(path.to_str().unwrap(), "document", |path, canonical| {
            policy.authorize(path, canonical)
        })
    };
    assert_eq!(read(&owned).unwrap().data, "const owned = 1;");
    assert_eq!(read(&other).unwrap_err(), "Preview path is not referenced");
}

#[test]
fn uploaded_artifacts_preview_before_send_without_exposing_private_files() {
    let temp = tempfile::tempdir().unwrap();
    let root = crate::html_preview::preview_test_root(temp.path());
    let private = root.join(".domios-dev");
    let uploads = private.join("uploads");
    std::fs::create_dir_all(&uploads).unwrap();
    let image = uploads.join("uploaded.png");
    std::fs::write(&image, b"image").unwrap();
    let token = private.join("token.txt");
    std::fs::write(&token, b"private").unwrap();
    let policy = PreviewPolicy::new(Default::default(), &[private])
        .unwrap()
        .with_uploads(&uploads, &[])
        .unwrap();
    assert!(policy.authorize(&image, None).is_ok());
    assert!(read_local_preview_file_guarded(
        image.to_str().unwrap(),
        "image",
        |path, canonical| policy.authorize(path, canonical)
    )
    .is_ok());
    assert!(policy
        .authorize(&image, Some(&image.canonicalize().unwrap()))
        .is_ok());
    assert!(policy
        .authorize(&token, Some(&token.canonicalize().unwrap()))
        .is_err());
    assert!(policy
        .authorize(&image, Some(&token.canonicalize().unwrap()))
        .is_err());
    assert!(policy
        .authorize(&uploads.join("nested/image.png"), Some(&image))
        .is_err());
    let restricted = PreviewPolicy::new(Default::default(), &[])
        .unwrap()
        .with_uploads(&uploads, &[uploads.clone()])
        .unwrap();
    assert!(restricted
        .authorize(&image, Some(&image.canonicalize().unwrap()))
        .is_err());
}

#[test]
fn inline_markers_authorize_exact_paths_without_routed_or_fenced_prose() {
    let temp = tempfile::tempdir().unwrap();
    let root = crate::html_preview::preview_test_root(temp.path());
    let image = root.join("inline.png");
    std::fs::write(&image, b"image").unwrap();
    let hidden = root.join("hidden.png");
    let messages = vec![ChatMsg {
        content: format!("before <domios type=\"attachment\" kind=\"image\" path=\"{}\" label=\"image1\" /> after\n<domios from=\"tab\" path=\"{}\">\n```\n<domios type=\"attachment\" path=\"{}\" />\n```", image.display(), hidden.display(), hidden.display()),
        ..Default::default()
    }];
    let paths = referenced_paths(&messages, None);
    assert_eq!(paths, [path_key(&image)].into());
    let policy = PreviewPolicy::new(paths, &[]).unwrap();
    assert!(read_local_preview_file_guarded(
        image.to_str().unwrap(),
        "image",
        |path, canonical| policy.authorize(path, canonical)
    )
    .is_ok());
    assert!(policy.authorize(&hidden, None).is_err());
}

#[test]
fn native_attachment_buckets_preview_before_send_with_configured_denials() {
    let temp = tempfile::tempdir().unwrap();
    let root = crate::html_preview::preview_test_root(temp.path());
    let chat = root.join("codeterm-chat");
    let images = root.join("codeterm-images");
    for bucket in [&chat, &images] {
        std::fs::create_dir_all(bucket).unwrap();
    }
    let policy = PreviewPolicy::new(Default::default(), &[])
        .unwrap()
        .with_uploads(&chat, &[])
        .unwrap()
        .with_uploads(&images, &[])
        .unwrap();
    for bucket in [&chat, &images] {
        let image = bucket.join("image.png");
        std::fs::write(&image, b"image").unwrap();
        assert!(read_local_preview_file_guarded(
            image.to_str().unwrap(),
            "image",
            |path, canonical| policy.authorize(path, canonical)
        )
        .is_ok());
    }
    let denied = PreviewPolicy::new(Default::default(), &[])
        .unwrap()
        .with_uploads(&chat, &[chat.clone()])
        .unwrap();
    assert!(denied.authorize(&chat.join("image.png"), None).is_err());
    assert!(policy.authorize(&root.join("other.png"), None).is_err());
}

#[test]
fn referenced_evidence_uploads_bypass_only_the_data_root_denial() {
    let temp = tempfile::tempdir().unwrap();
    let data = temp.path().join("data");
    let screenshots = data.join("runtime/agent-pads/owner/screenshots");
    std::fs::create_dir_all(&screenshots).unwrap();
    let image = screenshots.join("snip-s1-1.png");
    std::fs::write(&image, b"the captured snip bytes").unwrap();
    let sibling = screenshots.join("unreferenced.png");
    std::fs::write(&sibling, b"other bytes").unwrap();
    let arbitrary = data.join("config.json");
    std::fs::write(&arbitrary, b"private").unwrap();
    let policy = PreviewPolicy::new([path_key(&image)].into(), std::slice::from_ref(&data))
        .unwrap()
        .with_referenced_uploads(&screenshots, &[])
        .unwrap();

    let preview =
        read_local_preview_file_guarded(image.to_str().unwrap(), "image", |path, canonical| {
            policy.authorize(path, canonical)
        })
        .unwrap();
    assert_eq!(
        preview.data,
        "data:image/png;base64,dGhlIGNhcHR1cmVkIHNuaXAgYnl0ZXM="
    );
    assert!(
        policy.authorize(&sibling, None).is_err(),
        "an unreferenced sibling stays unavailable"
    );
    assert!(
        policy.authorize(&arbitrary, None).is_err(),
        "other data-dir files stay private"
    );
}

#[test]
fn shared_context_policy_preserves_upload_and_own_pad_exceptions_and_private_roots() {
    let temp = tempfile::tempdir().unwrap();
    let canonical = temp.path().canonicalize().unwrap();
    let text = canonical.to_string_lossy();
    let root = PathBuf::from(text.strip_prefix(r"\\?\").unwrap_or(&text));
    let data = root.join(".domios");
    let pads = data.join("runtime/agent-pads");
    let own = pads.join("owner");
    let foreign = pads.join("foreign");
    let uploads: Vec<_> = ["uploads", "chat", "images", "files"]
        .map(|bucket| data.join(bucket))
        .into();
    for dir in uploads.iter().chain([&own, &foreign]) {
        std::fs::create_dir_all(dir).unwrap();
    }
    let allowed: Vec<_> = uploads
        .iter()
        .map(|dir| dir.join("screenshot.png"))
        .chain([
            own.join("report.md"),
            root.join("temp.txt"),
            root.join("repo/src.rs"),
        ])
        .collect();
    let denied = [
        foreign.join("report.md"),
        own.join(".env"),
        data.join("config.json"),
    ];
    for file in allowed.iter().chain(&denied) {
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, b"fixture").unwrap();
    }
    let configured = uploads[0].join("private.png");
    std::fs::write(&configured, b"private").unwrap();
    let paths: Vec<_> = allowed.iter().chain(&denied).chain([&configured]).collect();
    let policy = PreviewPolicy::for_context(
        paths.iter().map(|file| path_key(file)).collect(),
        PreviewRoots {
            configured: vec![configured.clone()],
            private: vec![data, pads],
            uploads,
            own_pad: Some(own),
            agent_pads: None,
            workspace: None,
            ssh: None,
        },
    )
    .unwrap();
    for file in &allowed {
        assert_eq!(
            html_preview::read_artifact_file(file.to_str().unwrap(), &policy, 100).unwrap(),
            b"fixture"
        );
        let picture = html_preview::is_media_extension(&html_preview::extension(file));
        assert!(read_local_preview_file_guarded(
            file.to_str().unwrap(),
            if picture { "image" } else { "document" },
            |requested, canonical| policy.authorize(requested, canonical)
        )
        .is_ok());
    }
    for file in denied.iter().chain([&configured]) {
        assert_eq!(
            html_preview::read_artifact_file(file.to_str().unwrap(), &policy, 100).unwrap_err(),
            "Preview path is private"
        );
        assert_eq!(
            read_local_preview_file_guarded(
                file.to_str().unwrap(),
                "document",
                |requested, canonical| policy.authorize(requested, canonical)
            )
            .unwrap_err(),
            "Preview path is private"
        );
    }
}

#[test]
fn referenced_foreign_pad_images_are_readable_only_through_image_previews() {
    let temp = tempfile::tempdir().unwrap();
    let root = html_preview::preview_test_root(temp.path());
    let data = root.join(".domios");
    let pads = data.join("runtime/agent-pads");
    let own = pads.join("owner");
    let foreign = pads.join("foreign");
    let allowed = ["PNG", "jpg", "jpeg", "gif", "webp", "svg"]
        .map(|ext| foreign.join(format!("screenshots/image.{ext}")));
    let configured = foreign.join("restricted.png");
    let denied = [
        foreign.join("report.md"),
        foreign.join("state.json"),
        foreign.join(".ssh/image.png"),
        configured.clone(),
        pads.join("unscoped.png"),
        data.join("runtime/image.png"),
        data.join("runtime/agent-pads-backup/foreign/image.png"),
    ];
    let own_document = own.join("report.md");
    let unreferenced = foreign.join("unreferenced.png");
    let outside = root.join("external/image.png");
    for path in allowed
        .iter()
        .chain(&denied)
        .chain([&own_document, &unreferenced, &outside])
    {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, b"fixture").unwrap();
    }
    let traversal = foreign.join("../../image.png");
    let alias = foreign.join("alias/image.png");
    #[cfg(unix)]
    std::os::unix::fs::symlink(outside.parent().unwrap(), alias.parent().unwrap()).unwrap();
    let policy = PreviewPolicy::for_context(
        allowed
            .iter()
            .chain(&denied)
            .chain([&own_document, &traversal, &alias])
            .map(|path| path_key(path))
            .collect(),
        PreviewRoots {
            configured: vec![configured],
            private: vec![data],
            uploads: Vec::new(),
            own_pad: Some(own),
            agent_pads: Some(pads),
            workspace: Some(foreign),
            ssh: None,
        },
    )
    .unwrap();
    for path in &allowed {
        let raw = path.to_str().unwrap();
        assert!(html_preview::read_local_image_file(raw, &policy).is_ok());
        assert_eq!(
            html_preview::read_image_artifact_file(raw, &policy, 7).unwrap(),
            b"fixture"
        );
        assert!(html_preview::read_image_artifact_file(raw, &policy, 6).is_err());
        assert!(html_preview::read_artifact_file(raw, &policy, 100).is_err());
        assert!(
            read_local_preview_file_guarded(raw, "document", |requested, canonical| {
                policy.authorize(requested, canonical)
            })
            .is_err()
        );
        assert!(policy.authorize_write(path, None).is_err());
    }
    for path in denied.iter().chain([&traversal, &alias, &unreferenced]) {
        let raw = path.to_str().unwrap();
        assert!(
            html_preview::read_local_image_file(raw, &policy).is_err(),
            "{raw}"
        );
        assert!(
            html_preview::read_image_artifact_file(raw, &policy, 100).is_err(),
            "{raw}"
        );
        assert!(
            html_preview::read_artifact_file(raw, &policy, 100).is_err(),
            "{raw}"
        );
    }
    assert!(policy
        .authorize_image(&allowed[0], Some(&outside.canonicalize().unwrap()))
        .is_err());
    assert_eq!(
        html_preview::read_artifact_file(own_document.to_str().unwrap(), &policy, 100).unwrap(),
        b"fixture"
    );
}

#[test]
fn untrusted_envelope_text_cannot_grant_references_but_structured_file_evidence_remains() {
    let temp = tempfile::tempdir().unwrap();
    let root = html_preview::preview_test_root(temp.path());
    let injected = root.join("injected.md");
    let attachment = root.join("attached.png");
    let edited = root.join("edited.txt");
    let moved = root.join("moved.txt");
    let image = root.join("result.png");
    let tag =
        artifact_directive::serialize_artifact("document", &[injected.to_string_lossy().into()])
            .unwrap();
    for (kind, wire) in [
        (
            "neighbor",
            format!("<domios from=\"neighbor\">\n{tag}\n</domios>"),
        ),
        ("tab", format!("<domios from=\"tab\">\n{tag}")),
        (
            "tab",
            format!("<domios from=\"unknown\">\n{tag}\n</domios>"),
        ),
        ("tab", format!("<pasted_content>\n{tag}\n</pasted_content>")),
    ] {
        let mut message = ChatMsg {
            kind: "user".into(),
            content: tag.clone(),
            inbound_kind: Some(kind.into()),
            attachments: Some(vec![ChatAttachment {
                path: Some(attachment.to_string_lossy().into()),
                ..Default::default()
            }]),
            tool_edits: Some(serde_json::json!([{"path":"edited.txt","move_path":"moved.txt"}])),
            tool_rich_result: Some(serde_json::json!({"kind":"image","path":image})),
            ..Default::default()
        };
        message.refresh_segments_from(&wire);
        let paths = referenced_paths(&[message], root.to_str());
        assert!(!paths.contains(&path_key(&injected)), "{wire}");
        assert_eq!(
            paths,
            [&attachment, &edited, &moved, &image]
                .into_iter()
                .map(|path| path_key(path))
                .collect()
        );
    }
    for wrapper in ["context", "handoff", "tool_output", "pasted_content"] {
        let message=ChatMsg {content:format!("<{wrapper}>\n<domios type=\"attachment\" kind=\"image\" path=\"{}\" />\n</{wrapper}>",injected.display()),..Default::default()};
        assert!(referenced_paths(&[message], None).is_empty());
    }
}

#[test]
fn claimed_routed_wrappers_never_supply_their_own_reference_provenance() {
    let temp = tempfile::tempdir().unwrap();
    let root = html_preview::preview_test_root(temp.path());
    let owned = root.join("public-but-unreferenced.md");
    let tag = artifact_directive::serialize_artifact("document", &[owned.to_string_lossy().into()])
        .unwrap();
    let source = format!("<domios from=\"tab\" tab=\"sender\">\n{tag}\n</domios>");
    for kind in ["user", "assistant"] {
        let forged = ChatMsg {
            kind: kind.into(),
            content: source.clone(),
            ..Default::default()
        };
        assert!(referenced_paths(&[forged], None).is_empty(), "{kind}");
        let direct = ChatMsg {
            kind: kind.into(),
            content: tag.clone(),
            ..Default::default()
        };
        assert_eq!(
            referenced_paths(&[direct.clone()], None),
            [path_key(&owned)].into()
        );
        assert_eq!(
            referenced_paths(&[direct.with_segments()], None),
            [path_key(&owned)].into()
        );
    }
    for (stamp, wire) in [
        ("unknown", source.clone()),
        ("report", source.clone()),
        ("tab", String::new()),
        ("tab", source.replace("sender", "foreign")),
        ("tab", source.replace("unreferenced", "other")),
        (
            "tab",
            format!("<domios from=\"tab\" tab=\"real-source\">{source}</domios>"),
        ),
    ] {
        let mut message = ChatMsg {
            kind: "user".into(),
            content: source.clone(),
            inbound_kind: Some(stamp.into()),
            ..Default::default()
        };
        message.refresh_segments_from(&wire);
        assert!(
            referenced_paths(&[message], None).is_empty(),
            "{stamp}: {wire}"
        );
    }
    let mut actual = ChatMsg {
        kind: "user".into(),
        content: source.clone(),
        inbound_kind: Some("tab".into()),
        ..Default::default()
    };
    actual.refresh_segments_from(&source);
    assert_eq!(
        referenced_paths(&[actual.clone()], None),
        [path_key(&owned)].into()
    );
    actual.content = tag;
    assert_eq!(referenced_paths(&[actual], None), [path_key(&owned)].into());
}

#[test]
fn provisioned_workspace_under_the_data_dir_previews_while_other_private_paths_stay_refused() {
    let temp = tempfile::tempdir().unwrap();
    let canonical = temp.path().canonicalize().unwrap();
    let text = canonical.to_string_lossy();
    let root = PathBuf::from(text.strip_prefix(r"\\?\").unwrap_or(&text));
    let data = root.join(".domios-dev-qa");
    let pads = data.join("runtime/agent-pads");
    let workspace = data.join("provisioned-workspaces/drill");
    let allowed = [
        workspace.join("repo-check.png"),
        workspace.join("src/diagram.svg"),
    ];
    let other_image = data.join("provisioned-workspaces/other/image.png");
    let denied = [
        workspace.join(".env"),
        workspace.join("secrets/key.png"),
        data.join("config.json"),
        pads.join("foreign/report.md"),
        data.join("provisioned-workspaces/other/report.md"),
    ];
    for file in allowed.iter().chain(&denied).chain([&other_image]) {
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, b"fixture").unwrap();
    }
    let unreferenced = workspace.join("unreferenced.png");
    std::fs::write(&unreferenced, b"fixture").unwrap();
    let policy = |workspace: PathBuf| {
        PreviewPolicy::for_context(
            allowed
                .iter()
                .chain(&denied)
                .chain([&other_image])
                .map(|file| path_key(file))
                .collect(),
            PreviewRoots {
                configured: Vec::new(),
                private: vec![data.clone(), pads.clone()],
                uploads: Vec::new(),
                own_pad: None,
                agent_pads: None,
                workspace: Some(workspace),
                ssh: None,
            },
        )
        .unwrap()
    };
    let scoped = policy(workspace.clone());
    let read = |policy: &PreviewPolicy, file: &PathBuf| {
        let picture = html_preview::is_media_extension(&html_preview::extension(file));
        read_local_preview_file_guarded(
            file.to_str().unwrap(),
            if picture { "image" } else { "document" },
            |requested, canonical| policy.authorize(requested, canonical),
        )
    };
    for file in &allowed {
        assert!(read(&scoped, file).is_ok(), "{} previews", file.display());
    }
    for file in &denied {
        assert_eq!(
            read(&scoped, file).unwrap_err(),
            "Preview path is private",
            "{}",
            file.display()
        );
    }
    assert!(
        html_preview::read_local_image_file(other_image.to_str().unwrap(), &scoped).is_ok(),
        "passive media in another provisioned workspace previews as image"
    );
    assert!(
        html_preview::open_passive_media_file(other_image.to_str().unwrap(), &scoped).is_ok(),
        "passive media in another provisioned workspace opens as passive media"
    );
    assert_eq!(
        read(&scoped, &other_image).unwrap_err(),
        "Preview path is private",
        "ordinary reads outside the tab's own workspace stay refused"
    );
    assert!(
        read(&scoped, &unreferenced).is_err(),
        "unreferenced workspace files stay refused"
    );
    // A workspace that contains the data dir grants nothing beyond the ordinary policy.
    let broad = policy(root.clone());
    for file in allowed.iter().chain(&denied) {
        assert_eq!(
            read(&broad, file).unwrap_err(),
            "Preview path is private",
            "{}",
            file.display()
        );
    }
}

mod own_files;
mod provisioned_workspace;
mod routed_images;
mod trusted_roots;

#[test]
fn pasted_attachment_markers_never_grant_references_with_or_without_provider_segments() {
    let temp = tempfile::tempdir().unwrap();
    let root = html_preview::preview_test_root(temp.path());
    let hidden = root.join("unregistered-model.jpg");
    let direct = root.join("direct.jpg");
    let marker = |path: &std::path::Path| {
        format!(
            "<domios type=\"attachment\" kind=\"image\" path=\"{}\" />",
            artifact_directive::escape_attribute(&path.to_string_lossy())
        )
    };
    let tag = marker(&hidden);
    let outside = marker(&direct);
    for source in [
        format!("<pasted_content>{tag}</pasted_content>"),
        format!("<pasted_content id=\"own\">{tag}</pasted_content>"),
        format!("<pasted_content id=\"own\">{tag}</pasted_content id=\"own\">"),
        format!("<pasted_content>caption {tag}</pasted_content>"),
        format!("<pasted_content>\n{tag}\n</pasted_content>"),
        format!("<pasted_content>{tag} {tag}</pasted_content>"),
    ] {
        let raw = ChatMsg {
            kind: "user".into(),
            content: source.clone(),
            ..Default::default()
        };
        for row in [raw.clone(), raw.with_segments()] {
            assert!(referenced_paths(&[row], None).is_empty(), "{source}");
        }
    }
    let source = format!("<pasted_content>{tag}</pasted_content>\n{outside}");
    for row in [
        ChatMsg {
            kind: "user".into(),
            content: source.clone(),
            ..Default::default()
        },
        ChatMsg {
            kind: "user".into(),
            content: source,
            ..Default::default()
        }
        .with_segments(),
    ] {
        assert_eq!(referenced_paths(&[row], None), [path_key(&direct)].into());
    }
}

#[test]
fn canvas_file_items_authorize_through_the_board_and_write_back_skips_upload_buckets() {
    let temp = tempfile::tempdir().unwrap();
    let root = crate::html_preview::preview_test_root(temp.path());
    let private = root.join("private");
    let uploads = root.join("uploads");
    std::fs::create_dir_all(&private).unwrap();
    std::fs::create_dir_all(&uploads).unwrap();
    let board = root.join("board.canvas.json");
    let item = root.join("shot.png");
    let hidden = private.join("hidden.png");
    let secret = root.join("token.png");
    let other = root.join("other.png");
    for path in [&item, &hidden, &secret, &other] {
        std::fs::write(path, b"image").unwrap();
    }
    let body = serde_json::json!({"format": "domios.canvas/2", "items": [
        {"kind": "image", "src": item.to_string_lossy()},
        {"kind": "image", "src": hidden.to_string_lossy()},
        {"kind": "image", "src": secret.to_string_lossy()},
    ]})
    .to_string();
    std::fs::write(&board, &body).unwrap();
    let messages = vec![ChatMsg {
        content: artifact_directive::serialize_file_card(
            "canvas",
            &[board.to_string_lossy().into()],
            Some("compare"),
        )
        .unwrap(),
        ..Default::default()
    }];
    let references = referenced_paths(&messages, None);
    assert_eq!(references, [path_key(&board)].into());
    let policy = PreviewPolicy::new(references, std::slice::from_ref(&private)).unwrap();
    assert!(policy.authorize(&board, None).is_ok());
    assert_eq!(
        policy.authorize(&item, None).unwrap_err(),
        "Preview path is not referenced"
    );
    let items = artifact_directive::canvas_file_paths(&body).unwrap();
    let policy = policy.with_canvas_items(items);
    assert!(policy.authorize(&item, Some(&item)).is_ok());
    for refused in [&hidden, &secret] {
        assert_eq!(
            policy.authorize(refused, Some(refused)).unwrap_err(),
            "Preview path is private"
        );
    }
    assert_eq!(
        policy.authorize(&other, None).unwrap_err(),
        "Preview path is not referenced"
    );
    assert!(policy
        .authorize_write(&board, Some(&board.canonicalize().unwrap()))
        .is_ok());
    let delivered = uploads.join("board.canvas.json");
    std::fs::write(&delivered, &body).unwrap();
    let buckets = PreviewPolicy::new(Default::default(), &[])
        .unwrap()
        .with_uploads(&uploads, &[])
        .unwrap();
    let canonical = delivered.canonicalize().unwrap();
    assert!(buckets.authorize(&delivered, Some(&canonical)).is_ok());
    assert_eq!(
        buckets
            .authorize_write(&delivered, Some(&canonical))
            .unwrap_err(),
        "Preview path is not writable"
    );
}

#[test]
fn passive_media_mime_allowlist_covers_all_passive_types_and_refuses_active_html_and_svg() {
    for (name, expected) in [
        ("a.mp3", "audio/mpeg"),
        ("a.wav", "audio/wav"),
        ("a.ogg", "audio/ogg"),
        ("a.m4a", "audio/mp4"),
        ("a.weba", "audio/webm"),
        ("a.flac", "audio/flac"),
        ("v.mp4", "video/mp4"),
        ("v.m4v", "video/mp4"),
        ("v.webm", "video/webm"),
        ("v.mov", "video/quicktime"),
        ("m.glb", "model/gltf-binary"),
        ("i.png", "image/png"),
        ("i.jpg", "image/jpeg"),
        ("i.jpeg", "image/jpeg"),
        ("i.gif", "image/gif"),
        ("i.webp", "image/webp"),
        ("i.avif", "image/avif"),
        ("i.bmp", "image/bmp"),
    ] {
        let mime = crate::html_preview::passive_media_mime(std::path::Path::new(name));
        assert_eq!(mime, Some(expected), "{name}");
        assert!(
            crate::html_preview::is_passive_media_mime(expected),
            "{expected}"
        );
    }
    for active in [
        "page.html",
        "page.htm",
        "icon.svg",
        "app.js",
        "note.md",
        "scene.gltf",
    ] {
        assert_eq!(
            crate::html_preview::passive_media_mime(std::path::Path::new(active)),
            None,
            "{active}"
        );
    }
    for mime in [
        "text/html",
        "text/html; charset=utf-8",
        "image/svg+xml",
        "application/javascript",
    ] {
        assert!(!crate::html_preview::is_passive_media_mime(mime), "{mime}");
    }
}

#[test]
fn passive_media_policy_allows_own_pad_cross_tab_pad_and_host_dirs_while_blocking_secrets_and_svg()
{
    let temp = tempfile::tempdir().unwrap();
    let home = crate::html_preview::preview_test_root(temp.path());
    let data = home.join(".domios");
    let agent_pads = data.join("runtime/agent-pads");
    let own_pad = agent_pads.join("tab-a");
    let other_pad = agent_pads.join("tab-b");
    let ssh_dir = home.join(".ssh");
    let host_dir = home.join("domios-promo");
    for dir in [&own_pad, &other_pad, &ssh_dir, &host_dir] {
        std::fs::create_dir_all(dir).unwrap();
    }

    let own_audio = own_pad.join("clips/voice.wav");
    let cross_video = other_pad.join("renders/demo.mp4");
    let cross_glb = other_pad.join("models/bot.glb");
    let cross_png = other_pad.join("shots/before.png");
    let cross_svg = other_pad.join("shots/vector.svg");
    let host_video = host_dir.join("promo.mp4");
    let host_html = host_dir.join("index.html");
    let host_empty = host_dir.join("empty.mp3");
    let ssh_png = ssh_dir.join("key.png");
    let env_png = host_dir.join(".env.png");
    let token_mp3 = host_dir.join("api_token.mp3");
    let domios_secret = data.join("secrets/leak.png");
    let root_pad_file = agent_pads.join("direct.mp3");
    let unreferenced = host_dir.join("unreferenced.mp4");

    for (path, bytes) in [
        (&own_audio, b"RIFF".as_slice()),
        (&cross_video, b"ftyp".as_slice()),
        (&cross_glb, b"glTF".as_slice()),
        (&cross_png, b"PNG!".as_slice()),
        (&cross_svg, b"<svg/>".as_slice()),
        (&host_video, b"mp4!".as_slice()),
        (&host_html, b"<html/>".as_slice()),
        (&host_empty, b"".as_slice()),
        (&ssh_png, b"ssh!".as_slice()),
        (&env_png, b"env!".as_slice()),
        (&token_mp3, b"tok!".as_slice()),
        (&domios_secret, b"sec!".as_slice()),
        (&root_pad_file, b"root".as_slice()),
        (&unreferenced, b"none".as_slice()),
    ] {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, bytes).unwrap();
    }

    let refs: std::collections::HashSet<String> = [
        &own_audio,
        &cross_video,
        &cross_glb,
        &cross_png,
        &cross_svg,
        &host_video,
        &host_html,
        &host_empty,
        &ssh_png,
        &env_png,
        &token_mp3,
        &domios_secret,
        &root_pad_file,
    ]
    .into_iter()
    .map(|p| path_key(p))
    .collect();

    let policy = PreviewPolicy::for_context(
        refs,
        PreviewRoots {
            configured: Vec::new(),
            private: vec![data.clone()],
            uploads: Vec::new(),
            own_pad: Some(own_pad),
            agent_pads: Some(agent_pads),
            workspace: Some(host_dir),
            ssh: Some(ssh_dir),
        },
    )
    .unwrap();

    for (path, expected_mime) in [
        (&own_audio, "audio/wav"),
        (&cross_video, "video/mp4"),
        (&cross_glb, "model/gltf-binary"),
        (&cross_png, "image/png"),
        (&host_video, "video/mp4"),
    ] {
        let mut opened =
            crate::html_preview::open_passive_media_file(path.to_str().unwrap(), &policy)
                .unwrap_or_else(|e| panic!("expected {} to open: {e}", path.display()));
        assert_eq!(opened.mime, expected_mime);
        assert_eq!(opened.size, 4);
        assert_eq!(opened.read_exact_at(1, 2).unwrap().len(), 2);
    }

    for refused in [
        &cross_svg,
        &host_html,
        &host_empty,
        &ssh_png,
        &env_png,
        &token_mp3,
        &domios_secret,
        &root_pad_file,
        &unreferenced,
    ] {
        assert!(
            crate::html_preview::open_passive_media_file(refused.to_str().unwrap(), &policy)
                .is_err(),
            "expected {} to be refused",
            refused.display()
        );
    }
}
