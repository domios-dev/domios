use super::*;

#[tokio::test]
async fn owner_opens_unnamed_images_pdf_and_markdown_outside_the_tabs_workspace() {
    let fixture = Fixture::new();
    let workspace = fixture.root.join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    fixture
        .state
        .svc
        .mux
        .write()
        .get_tab_mut(&fixture.owner)
        .unwrap()
        .cwd = Some(workspace.to_string_lossy().into_owned());
    let guest_key = fixture.isolated_peer();
    let guest_auth = format!(
        "Bearer {}",
        codeterm_service_core::mesh::crown::sign_request_with_origin(
            &guest_key,
            "preview-peer",
            AuthenticatedOrigin::Owner,
        )
        .unwrap()
    );
    for (name, kind, bytes) in [
        ("elsewhere/unnamed.png", "image", png()),
        (
            "elsewhere/unnamed.pdf",
            "document",
            b"%PDF-1.4\n%%EOF\n".to_vec(),
        ),
        ("elsewhere/unnamed.md", "document", b"# Unnamed".to_vec()),
        (
            "elsewhere/page.html",
            "page",
            b"<main>Unnamed</main>".to_vec(),
        ),
    ] {
        let path = fixture.write(name, bytes);
        let response = fixture.read(&fixture.owner, &path, kind).await;
        assert_eq!(response.status(), StatusCode::OK, "{name}");
        assert_headers(&response);
        assert!(!json(response).await["data"].as_str().unwrap().is_empty());
        assert_eq!(
            fixture
                .read_as_tab(&fixture.owner, &path, kind)
                .await
                .status(),
            StatusCode::NOT_FOUND,
            "tab: {name}"
        );
        let response = fixture
            .post(
                &fixture.owner,
                "read",
                serde_json::json!({"path":path,"kind":kind}),
                Some(&guest_auth),
            )
            .await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "guest: {name}");
        #[cfg(windows)]
        for raw in [
            format!("/{}", path.to_string_lossy().replace('\\', "/")),
            format!(
                "file:///{}",
                path.to_string_lossy()
                    .replace('\\', "/")
                    .replace(' ', "%20")
            ),
        ] {
            let response = fixture
                .post(
                    &fixture.owner,
                    "read",
                    serde_json::json!({"path":raw,"kind":kind}),
                    Some("Bearer preview-test-token"),
                )
                .await;
            assert_eq!(response.status(), StatusCode::OK, "{raw}");
        }
    }
    let path = fixture.write("elsewhere/no message.md", "Unreferenced");
    let checked = fixture
        .post(
            &fixture.owner,
            "check",
            serde_json::json!({"paths":[path]}),
            Some("Bearer preview-test-token"),
        )
        .await;
    assert_eq!(json(checked).await["paths"], serde_json::json!([path]));
    let prepared = fixture
        .post(
            &fixture.owner,
            "prepare",
            serde_json::json!({}),
            Some("Bearer preview-test-token"),
        )
        .await;
    assert_eq!(json(prepared).await["state"], "ready");
}

#[tokio::test]
async fn owner_still_cannot_preview_secret_stores_network_or_device_paths() {
    let fixture = Fixture::new();
    for name in [
        ".ssh/key.md",
        ".aws/config",
        ".env",
        ".env.production",
        "archive.p12",
        "vault.kdbx",
        ".mozilla/profile/cookies.sqlite",
        ".config/secrets.json",
        "AppData/Local/Google/Chrome/User Data/Default/Login Data",
        "AppData/Roaming/Mozilla/Firefox/Profiles/owner/logins.json",
        "Library/Application Support/Firefox/Profiles/owner/logins.json",
        "AppData/Local/Chromium/User Data/Default/History",
        "AppData/Local/Microsoft/Edge/User Data/Default/Login Data",
        "AppData/Local/BraveSoftware/Brave-Browser/User Data/Default/Login Data",
        "AppData/Roaming/Opera Software/Opera Stable/Login Data",
        "AppData/Local/Vivaldi/User Data/Default/Login Data",
        "AppData/Local/Packages/TheBrowserCompany.Arc_abc/LocalCache/Local/Arc/User Data/Login Data",
        "Library/Safari/History.db",
        "Library/Application Support/Arc/User Data/Default/Login Data",
        "AppData/Roaming/Thunderbird/Profiles/owner/logins.json",
        "AppData/Roaming/Bitwarden/data.json",
        "AppData/Roaming/KeePassXC/settings.ini",
    ] {
        let path = fixture.write(name, "private");
        let response = fixture.read(&fixture.owner, &path, "document").await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "{name}");
        assert_eq!(
            json(response).await["error"]["code"],
            "preview_private",
            "{name}"
        );
    }
    for path in [
        "Downloads/picture.png",
        "AppData/Local/Temp/picture.png",
        "AppData/Local/agent-scratch/picture.png",
    ] {
        let path = fixture.write(path, png());
        assert_eq!(
            fixture.read(&fixture.owner, &path, "image").await.status(),
            StatusCode::OK
        );
    }
    let secret = fixture.state_data_secret();
    std::fs::create_dir_all(secret.parent().unwrap()).unwrap();
    std::fs::write(&secret, "private").unwrap();
    assert_eq!(
        fixture
            .read(&fixture.owner, &secret, "document")
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
    for path in [
        r"\\server\share\picture.png",
        "file://server/share/picture.png",
        "//server/share/picture.png",
        "file:////server/share/picture.png",
        "file:///C:/NUL.png",
        "/B:/AUX.txt",
    ] {
        let response = fixture
            .post(
                &fixture.owner,
                "read",
                serde_json::json!({"path":path,"kind":"document"}),
                Some("Bearer preview-test-token"),
            )
            .await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
        assert_eq!(
            json(response).await["error"]["code"],
            "preview_bad_path",
            "{path}"
        );
    }
}

#[tokio::test]
async fn owner_reads_ordinary_local_directory_links_without_granting_a_tab_the_same_escape() {
    let fixture = Fixture::new();
    let target = fixture.write("local-target/report.md", "linked local document");
    let alias = fixture.root.join("local-link");
    directory_link(target.parent().unwrap(), &alias);
    let requested = alias.join("report.md");
    let response = fixture.read(&fixture.owner, &requested, "document").await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(json(response).await["data"], "linked local document");
    fixture.reference(&fixture.owner, &requested);
    assert_eq!(
        fixture
            .read_as_tab(&fixture.owner, &requested, "document")
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
}
