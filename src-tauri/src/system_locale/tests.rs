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
    assert_eq!(normalize_posix_locale("ru_RU.UTF-8").as_deref(), Some("ru-RU"));
    assert_eq!(normalize_posix_locale("de_DE.UTF-8@euro").as_deref(), Some("de-DE"));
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
