use include_dir::{include_dir, Dir};

include!(concat!(env!("OUT_DIR"), "/core_app_hashes.rs"));
static CORE_APP_FILES: Dir<'static> = include_dir!("$OUT_DIR/bundled_core_apps");

pub fn install() {
    codeterm_service_core::service::workspace_apps::core_apps::install(
        CORE_APP_HASHES,
        &CORE_APP_FILES,
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_core_app_hashes_match_extracted_bytes() {
        install();
        let tmp = tempfile::tempdir().unwrap();
        CORE_APP_FILES.extract(tmp.path()).unwrap();
        assert!(
            CORE_APP_HASHES.iter().any(|(slug, _)| *slug == "canvas"),
            "expected real apps/canvas core app to be embedded"
        );
        for (slug, expected) in CORE_APP_HASHES {
            assert_eq!(expected.len(), 64);
            assert_eq!(
                codeterm_service_core::service::workspace_apps::core_apps::hash_core_app_dir(
                    &tmp.path().join(slug)
                )
                .unwrap(),
                *expected
            );
            assert_eq!(
                codeterm_service_core::service::workspace_apps::core_apps::lookup_hash(slug),
                Some(*expected)
            );
            let desc =
                codeterm_service_core::service::workspace_apps::core_apps::find_descriptor_by_slug(
                    slug,
                )
                .unwrap_or_else(|| panic!("embedded core app '{slug}' failed descriptor parse"));
            let (ct, bytes, is_html) =
                codeterm_service_core::service::workspace_apps::core_apps::resolve_core_asset(
                    slug,
                    &desc.entry,
                    None,
                )
                .unwrap_or_else(|| panic!("embedded core app '{slug}' missing entry asset"));
            assert_eq!(ct, "text/html; charset=utf-8");
            assert!(is_html);
            assert!(!bytes.is_empty());
        }
    }
}
