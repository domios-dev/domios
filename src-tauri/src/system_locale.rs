//! Native OS UI locale detection for desktop webviews.
//!
//! WKWebView on macOS can clamp `navigator.languages` to the app bundle's declared
//! localizations (`CFBundleLocalizations`), and WebView2 / WebKitGTK can diverge from
//! the user's OS display language. This command reads the OS preferred UI language
//! directly on each load (uncached, so OS changes apply on the next load).

#[tauri::command]
pub(crate) async fn get_system_locale() -> Option<String> {
    tokio::task::spawn_blocking(platform_system_locale)
        .await
        .ok()
        .flatten()
}

#[cfg(target_os = "windows")]
fn platform_system_locale() -> Option<String> {
    const MUI_LANGUAGE_NAME: u32 = 0x0000_0008;

    #[link(name = "kernel32")]
    extern "system" {
        fn GetUserPreferredUILanguages(
            dw_flags: u32,
            pul_num_languages: *mut u32,
            pwsz_languages_buffer: *mut u16,
            pcch_languages_buffer: *mut u32,
        ) -> i32;
    }

    let mut num_languages: u32 = 0;
    let mut buf_len: u32 = 0;
    let ok = unsafe {
        GetUserPreferredUILanguages(
            MUI_LANGUAGE_NAME,
            &mut num_languages,
            std::ptr::null_mut(),
            &mut buf_len,
        )
    };
    if ok == 0 || buf_len == 0 {
        return None;
    }

    let mut buffer = vec![0u16; buf_len as usize];
    let ok = unsafe {
        GetUserPreferredUILanguages(
            MUI_LANGUAGE_NAME,
            &mut num_languages,
            buffer.as_mut_ptr(),
            &mut buf_len,
        )
    };
    if ok == 0 {
        return None;
    }

    first_win32_multi_sz(&buffer)
}

#[cfg(target_os = "macos")]
fn platform_system_locale() -> Option<String> {
    use core_foundation::{
        base::TCFType,
        string::{CFString, CFStringRef},
    };
    use std::ffi::c_void;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFPreferencesAnyApplication: CFStringRef;
        fn CFPreferencesAppSynchronize(application_id: CFStringRef) -> u8;
        fn CFLocaleCopyPreferredLanguages() -> *const c_void;
        fn CFArrayGetCount(the_array: *const c_void) -> isize;
        fn CFArrayGetValueAtIndex(the_array: *const c_void, idx: isize) -> *const c_void;
        fn CFRelease(cf: *const c_void);
    }

    // Refresh cfprefsd cache so OS language changes made while Domios runs take effect on next load.
    unsafe {
        CFPreferencesAppSynchronize(kCFPreferencesAnyApplication);
    }

    let languages = unsafe { CFLocaleCopyPreferredLanguages() };
    if languages.is_null() {
        return None;
    }
    let result = unsafe {
        if CFArrayGetCount(languages) > 0 {
            let first = CFArrayGetValueAtIndex(languages, 0) as CFStringRef;
            if first.is_null() {
                None
            } else {
                let tag = CFString::wrap_under_get_rule(first).to_string();
                let trimmed = tag.trim();
                (!trimmed.is_empty()).then(|| trimmed.to_owned())
            }
        } else {
            None
        }
    };
    unsafe { CFRelease(languages) };
    result
}

#[cfg(all(unix, not(target_os = "macos")))]
fn platform_system_locale() -> Option<String> {
    select_posix_locale(|name| std::env::var(name).ok())
}

#[cfg(not(any(target_os = "windows", unix)))]
fn platform_system_locale() -> Option<String> {
    None
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn first_win32_multi_sz(buffer: &[u16]) -> Option<String> {
    let end = buffer
        .iter()
        .position(|&unit| unit == 0)
        .unwrap_or(buffer.len());
    if end == 0 {
        return None;
    }
    let text = String::from_utf16_lossy(&buffer[..end]);
    let trimmed = text.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

#[cfg(any(all(unix, not(target_os = "macos")), test))]
pub(crate) fn normalize_posix_locale(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let without_encoding = trimmed.split('.').next().unwrap_or(trimmed);
    let base = without_encoding
        .split('@')
        .next()
        .unwrap_or(without_encoding)
        .trim();
    if base.is_empty() || base.eq_ignore_ascii_case("C") || base.eq_ignore_ascii_case("POSIX") {
        return None;
    }
    Some(base.replace('_', "-"))
}

#[cfg(any(all(unix, not(target_os = "macos")), test))]
pub(crate) fn select_posix_locale<F>(read_env: F) -> Option<String>
where
    F: Fn(&str) -> Option<String>,
{
    let non_empty = |name: &str| {
        read_env(name).and_then(|value| {
            let trimmed = value.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_owned())
        })
    };

    let base_raw = non_empty("LC_ALL")
        .or_else(|| non_empty("LC_MESSAGES"))
        .or_else(|| non_empty("LANG"));

    if let Some(ref raw) = base_raw {
        let stripped = raw
            .split('.')
            .next()
            .unwrap_or(raw)
            .split('@')
            .next()
            .unwrap_or(raw)
            .trim();
        if stripped.eq_ignore_ascii_case("C") || stripped.eq_ignore_ascii_case("POSIX") {
            return None;
        }
    }

    if let Some(language_list) = non_empty("LANGUAGE") {
        for entry in language_list.split(':') {
            if let Some(tag) = normalize_posix_locale(entry) {
                return Some(tag);
            }
        }
    }

    base_raw.as_deref().and_then(normalize_posix_locale)
}

#[cfg(test)]
mod tests;
