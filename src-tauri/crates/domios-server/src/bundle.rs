use include_dir::{include_dir, Dir};

include!(concat!(env!("OUT_DIR"), "/system_plugin_hashes.rs"));
include!(concat!(env!("OUT_DIR"), "/core_app_hashes.rs"));
static FILES: Dir<'static> = include_dir!("$OUT_DIR/bundled_plugins");
static CORE_APP_FILES: Dir<'static> = include_dir!("$OUT_DIR/bundled_core_apps");

pub fn install() {
    codeterm_plugin::bundled::install(SYSTEM_PLUGIN_HASHES, &FILES);
    codeterm_service_core::service::workspace_apps::core_apps::install(
        CORE_APP_HASHES,
        &CORE_APP_FILES,
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_bundle_hashes_match_extracted_bytes() {
        install();
        let tmp = tempfile::tempdir().unwrap();
        FILES.extract(tmp.path()).unwrap();
        assert!(!SYSTEM_PLUGIN_HASHES.is_empty());
        for (id, expected) in SYSTEM_PLUGIN_HASHES {
            assert_eq!(
                codeterm_plugin::bundle_hash::hash_bundle(&tmp.path().join(id)).unwrap(),
                *expected
            );
            assert_eq!(codeterm_plugin::system_plugins::lookup(id), Some(*expected));
        }
    }

    #[test]
    fn generated_core_app_hashes_match_extracted_bytes() {
        install();
        let tmp = tempfile::tempdir().unwrap();
        CORE_APP_FILES.extract(tmp.path()).unwrap();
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
        }
    }
}
