use super::*;
use serde_json::json;

#[test]
fn launch_user_agent_matches_real_chrome_across_all_three_oses() {
    assert_eq!(
        launch_user_agent("158.0.8127.89", HostOs::Windows, BrowserFamily::Chrome).as_deref(),
        Some("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36")
    );
    assert_eq!(
        launch_user_agent("158.0.8127.89", HostOs::MacOs, BrowserFamily::Chrome).as_deref(),
        Some("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36")
    );
    assert_eq!(
        launch_user_agent("158.0.8127.89", HostOs::Linux, BrowserFamily::Chromium).as_deref(),
        Some("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36")
    );
    assert_eq!(
        launch_user_agent("158.0.4370.45", HostOs::Windows, BrowserFamily::Edge).as_deref(),
        Some("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0")
    );
    assert_eq!(
        launch_user_agent("", HostOs::Linux, BrowserFamily::Chrome),
        None
    );
    assert_eq!(
        launch_user_agent("not-a-version", HostOs::Windows, BrowserFamily::Chrome),
        None
    );
}

#[test]
fn family_for_binary_detects_configured_edge_and_defaults_to_chrome() {
    assert_eq!(
        family_for_binary(
            BrowserFamily::Configured,
            Path::new("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")
        ),
        BrowserFamily::Edge
    );
    assert_eq!(
        family_for_binary(
            BrowserFamily::Configured,
            Path::new("/usr/bin/microsoft-edge-stable")
        ),
        BrowserFamily::Edge
    );
    assert_eq!(
        family_for_binary(
            BrowserFamily::Configured,
            Path::new("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge")
        ),
        BrowserFamily::Edge
    );
    assert_eq!(
        family_for_binary(BrowserFamily::Configured, Path::new("/opt/cft/chrome")),
        BrowserFamily::Chrome
    );
    assert_eq!(
        family_for_binary(BrowserFamily::Chromium, Path::new("/usr/bin/chromium")),
        BrowserFamily::Chromium
    );
}

#[test]
fn chrome_identity_derives_consistent_ua_and_metadata_on_all_three_oses() {
    let cases = [
        (
            HostIdentity {
                os: HostOs::Windows,
                arch: HostArch::X86_64,
                platform_version: "19.0.0".into(),
            },
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.0.0 Safari/537.36",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
            "Windows",
            "19.0.0",
            "x86",
            "64",
        ),
        (
            HostIdentity {
                os: HostOs::MacOs,
                arch: HostArch::Arm64,
                platform_version: "15.3.1".into(),
            },
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.8127.89 Safari/537.36",
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
            "macOS",
            "15.3.1",
            "arm",
            "64",
        ),
        (
            HostIdentity {
                os: HostOs::Linux,
                arch: HostArch::X86_64,
                platform_version: "6.8.0".into(),
            },
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
            "Linux",
            "6.8.0",
            "x86",
            "64",
        ),
    ];

    for (host, raw_ua, expected_ua, platform, platform_version, arch, bitness) in cases {
        let browser = BrowserVersionInfo {
            product: "HeadlessChrome/158.0.8127.89".into(),
            user_agent: raw_ua.into(),
        };
        let identity = chrome_identity(&browser, &host).unwrap();
        assert_eq!(identity.user_agent, expected_ua);
        let wire = serde_json::to_value(&identity).unwrap();
        assert!(wire.get("acceptLanguage").is_none());
        assert_eq!(wire["userAgent"], expected_ua);
        assert_eq!(
            wire["userAgentMetadata"],
            json!({
                "brands": [
                    { "brand": "Chromium", "version": "158" },
                    { "brand": "Not.A/Brand", "version": "24" },
                    { "brand": "Google Chrome", "version": "158" }
                ],
                "fullVersionList": [
                    { "brand": "Chromium", "version": "158.0.8127.89" },
                    { "brand": "Not.A/Brand", "version": "24.0.0.0" },
                    { "brand": "Google Chrome", "version": "158.0.8127.89" }
                ],
                "fullVersion": "158.0.8127.89",
                "platform": platform,
                "platformVersion": platform_version,
                "architecture": arch,
                "bitness": bitness,
                "model": "",
                "mobile": false,
                "wow64": false
            })
        );
    }
}

#[test]
fn chrome_identity_handles_edge_32bit_and_empty_ua_fallback() {
    let host = HostIdentity {
        os: HostOs::Windows,
        arch: HostArch::X86,
        platform_version: "10.0.0".into(),
    };
    let edge = chrome_identity(
        &BrowserVersionInfo {
            product: "Edg/158.0.4370.45".into(),
            user_agent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0".into(),
        },
        &host,
    )
    .unwrap();
    assert_eq!(
        edge.user_agent,
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0"
    );
    assert_eq!(edge.user_agent_metadata.architecture, "x86");
    assert_eq!(edge.user_agent_metadata.bitness, "32");
    assert!(edge
        .user_agent_metadata
        .brands
        .iter()
        .any(|entry| entry.brand == "Microsoft Edge" && entry.version == "158"));
    assert!(edge
        .user_agent_metadata
        .full_version_list
        .iter()
        .any(|entry| entry.brand == "Microsoft Edge" && entry.version == "158.0.4370.45"));

    let fallback = chrome_identity(
        &BrowserVersionInfo {
            product: "Chrome/141.0.7390.54".into(),
            user_agent: String::new(),
        },
        &HostIdentity {
            os: HostOs::MacOs,
            arch: HostArch::Arm32,
            platform_version: String::new(),
        },
    )
    .unwrap();
    assert_eq!(
        fallback.user_agent,
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36"
    );
    assert_eq!(fallback.user_agent_metadata.architecture, "arm");
    assert_eq!(fallback.user_agent_metadata.bitness, "32");
    assert_eq!(
        chrome_identity(
            &BrowserVersionInfo {
                product: "Firefox/130.0".into(),
                user_agent: String::new(),
            },
            &host,
        ),
        None
    );
}

#[test]
fn browser_version_reply_and_cli_version_parsers_handle_real_formats() {
    assert_eq!(
        parse_browser_version_reply(&json!({
            "product": "Chrome/158.0.8127.89",
            "userAgent": "Mozilla/5.0 ... HeadlessChrome/158.0.0.0 Safari/537.36"
        })),
        Some(BrowserVersionInfo {
            product: "Chrome/158.0.8127.89".into(),
            user_agent: "Mozilla/5.0 ... HeadlessChrome/158.0.0.0 Safari/537.36".into(),
        })
    );
    assert_eq!(parse_browser_version_reply(&json!({})), None);

    assert_eq!(
        parse_version_output("Google Chrome 158.0.8127.89 \n").as_deref(),
        Some("158.0.8127.89")
    );
    assert_eq!(
        parse_version_output("Chromium 141.0.7390.54 snap").as_deref(),
        Some("141.0.7390.54")
    );
    assert_eq!(
        parse_version_output("Microsoft Edge 158.0.4370.45").as_deref(),
        Some("158.0.4370.45")
    );
    assert_eq!(parse_version_output("no version here"), None);
}

#[test]
fn plist_and_pe_version_parsers_extract_exact_product_version() {
    let plist = r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>Google Chrome</string>
  <key>CFBundleShortVersionString</key>
  <string>158.0.8127.89</string>
</dict>
</plist>"#;
    assert_eq!(
        parse_plist_string_value(plist, "CFBundleShortVersionString").as_deref(),
        Some("158.0.8127.89")
    );
    assert_eq!(parse_plist_string_value(plist, "MissingKey"), None);

    let mut rsrc = Vec::new();
    rsrc.extend_from_slice(&[0u8; 16]);
    rsrc.extend_from_slice(VS_VERSION_INFO_UTF16LE);
    rsrc.extend_from_slice(&[0u8; 4]);
    rsrc.extend_from_slice(&VS_FIXEDFILEINFO_SIG);
    rsrc.extend_from_slice(&0x0001_0000_u32.to_le_bytes());
    rsrc.extend_from_slice(&((158_u32 << 16) | 0).to_le_bytes());
    rsrc.extend_from_slice(&((8127_u32 << 16) | 89).to_le_bytes());
    rsrc.extend_from_slice(&((158_u32 << 16) | 0).to_le_bytes());
    rsrc.extend_from_slice(&((8127_u32 << 16) | 89).to_le_bytes());
    assert_eq!(
        parse_pe_product_version_from_rsrc(&rsrc).as_deref(),
        Some("158.0.8127.89")
    );

    let temp = tempfile::tempdir().unwrap();
    let pe_path = temp.path().join("fake-chrome.exe");
    let mut pe = vec![0u8; 512];
    pe[0..2].copy_from_slice(b"MZ");
    pe[60..64].copy_from_slice(&128_u32.to_le_bytes());
    pe[128..132].copy_from_slice(b"PE\0\0");
    pe[128 + 6..128 + 8].copy_from_slice(&1_u16.to_le_bytes());
    pe[128 + 20..128 + 22].copy_from_slice(&0_u16.to_le_bytes());
    let sec = 128 + 24;
    pe[sec..sec + 5].copy_from_slice(b".rsrc");
    pe[sec + 16..sec + 20].copy_from_slice(&(rsrc.len() as u32).to_le_bytes());
    pe[sec + 20..sec + 24].copy_from_slice(&256_u32.to_le_bytes());
    pe[256..256 + rsrc.len()].copy_from_slice(&rsrc);
    std::fs::write(&pe_path, pe).unwrap();
    assert_eq!(
        read_pe_product_version(&pe_path).as_deref(),
        Some("158.0.8127.89")
    );
}

#[test]
fn host_platform_version_parsers_normalize_windows_macos_and_linux() {
    assert_eq!(windows_ua_platform_version("10.0.26100.10068"), "19.0.0");
    assert_eq!(windows_ua_platform_version("10.0.22631.4037"), "15.0.0");
    assert_eq!(windows_ua_platform_version("10.0.22000.2538"), "13.0.0");
    assert_eq!(windows_ua_platform_version("10.0.19045.4894"), "10.0.0");
    assert_eq!(windows_ua_platform_version("invalid"), "");

    assert_eq!(macos_ua_platform_version("15.3.1"), "15.3.1");
    assert_eq!(macos_ua_platform_version("15.3"), "15.3.0");
    assert_eq!(macos_ua_platform_version("invalid"), "");

    assert_eq!(linux_ua_platform_version("6.8.0-45-generic\n"), "6.8.0");
    assert_eq!(linux_ua_platform_version("6.12"), "6.12.0");
    assert_eq!(linux_ua_platform_version("invalid"), "");
}
