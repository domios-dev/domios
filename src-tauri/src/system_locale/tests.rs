use super::*;

#[test]
fn parses_first_entry_of_win32_multi_sz_buffer() {
    let mut units: Vec<u16> = "ru-RU".encode_utf16().collect();
    units.push(0);
    units.extend("en-US".encode_utf16());
    units.push(0);
    units.push(0);
    assert_eq!(first_win32_multi_sz(&units).as_deref(), Some("ru-RU"));
    assert_eq!(first_win32_multi_sz(&[0, 0]), None);
    assert_eq!(first_win32_multi_sz(&[]), None);
}

#[test]
fn normalizes_posix_locale_tags() {
    assert_eq!(
        normalize_posix_locale("ru_RU.UTF-8").as_deref(),
        Some("ru-RU")
    );
    assert_eq!(
        normalize_posix_locale("de_DE.UTF-8@euro").as_deref(),
        Some("de-DE")
    );
    assert_eq!(normalize_posix_locale("uk_UA").as_deref(), Some("uk-UA"));
    assert_eq!(normalize_posix_locale("C.UTF-8"), None);
    assert_eq!(normalize_posix_locale("POSIX"), None);
    assert_eq!(normalize_posix_locale("   "), None);
}

#[test]
fn selects_posix_locale_with_gettext_precedence() {
    let env = |pairs: &[(&str, &str)]| {
        let map: std::collections::HashMap<&str, &str> = pairs.iter().copied().collect();
        select_posix_locale(|key| map.get(key).map(|v| (*v).to_owned()))
    };

    assert_eq!(
        env(&[("LANG", "en_US.UTF-8"), ("LANGUAGE", "ru_RU:en_US")]).as_deref(),
        Some("ru-RU"),
    );
    assert_eq!(env(&[("LC_ALL", "C"), ("LANGUAGE", "ru_RU")]), None);
    assert_eq!(
        env(&[("LC_ALL", "uk_UA.UTF-8"), ("LANG", "ru_RU.UTF-8")]).as_deref(),
        Some("uk-UA"),
    );
    assert_eq!(
        env(&[("LC_MESSAGES", "ru_RU.UTF-8"), ("LANG", "en_GB.UTF-8")]).as_deref(),
        Some("ru-RU"),
    );
    assert_eq!(env(&[]), None);
}

#[test]
fn registered_native_commands_match_allow_native_shell_permission() {
    let manifest_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let reg_src = std::fs::read_to_string(manifest_dir.join("src/command_registration.rs"))
        .expect("read command_registration.rs");
    let start = reg_src
        .find("tauri::generate_handler![")
        .expect("generate_handler! macro");
    let body = &reg_src[start + "tauri::generate_handler![".len()..];
    let end = body.find("])").expect("end of generate_handler!");
    let mut registered: Vec<String> = body[..end]
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with("//") && !line.starts_with("#["))
        .filter_map(|line| {
            line.trim_end_matches(',')
                .rsplit("::")
                .next()
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .map(ToOwned::to_owned)
        })
        .collect();
    registered.sort();

    let perm_src = std::fs::read_to_string(manifest_dir.join("permissions/native-shell.toml"))
        .expect("read permissions/native-shell.toml");
    let allow_start = perm_src.find("commands.allow").expect("commands.allow");
    let bracket_start = perm_src[allow_start..].find('[').expect("allow [") + allow_start + 1;
    let bracket_end = perm_src[bracket_start..].find(']').expect("allow ]") + bracket_start;
    let mut allowed: Vec<String> = perm_src[bracket_start..bracket_end]
        .lines()
        .filter_map(|line| {
            let trimmed = line.trim().trim_end_matches(',');
            trimmed
                .strip_prefix('"')
                .and_then(|rest| rest.strip_suffix('"'))
                .map(ToOwned::to_owned)
        })
        .collect();
    allowed.sort();

    assert!(
        registered.iter().any(|cmd| cmd == "get_system_locale"),
        "get_system_locale must be registered"
    );
    assert_eq!(
        allowed, registered,
        "permissions/native-shell.toml commands.allow must match command_registration.rs"
    );

    for rel in [
        "capabilities/default.json",
        "src/app_windows.rs",
        "src/app_surfaces.rs",
        "src/screenshot/overlay.rs",
    ] {
        let content = std::fs::read_to_string(manifest_dir.join(rel)).expect(rel);
        assert!(
            content.contains("\"allow-native-shell\""),
            "{rel} must grant allow-native-shell so initI18n can call get_system_locale"
        );
    }
}
