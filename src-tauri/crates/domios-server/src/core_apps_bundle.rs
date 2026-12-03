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

    fn collect_embedded_paths(dir: &Dir<'static>, prefix: &str, out: &mut Vec<String>) {
        for file in dir.files() {
            let name = file
                .path()
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or_default();
            let rel = if prefix.is_empty() {
                name.to_string()
            } else {
                format!("{prefix}/{name}")
            };
            out.push(rel);
        }
        for sub in dir.dirs() {
            let name = sub
                .path()
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or_default();
            let next = if prefix.is_empty() {
                name.to_string()
            } else {
                format!("{prefix}/{name}")
            };
            collect_embedded_paths(sub, &next, out);
        }
    }

    #[test]
    fn embedded_canvas_contains_only_built_output_and_no_sources() {
        install();
        let canvas_dir = CORE_APP_FILES
            .dirs()
            .find(|dir| dir.path().file_name().and_then(|s| s.to_str()) == Some("canvas"))
            .expect("embedded canvas core app directory");
        let mut paths = Vec::new();
        collect_embedded_paths(canvas_dir, "", &mut paths);
        paths.sort();

        assert!(
            paths.iter().any(|p| p == "index.html"),
            "expected built index.html in embedded canvas files: {paths:?}"
        );
        assert!(
            paths.iter().any(|p| p == "domios-app.json"),
            "expected domios-app.json in embedded canvas files: {paths:?}"
        );
        assert!(
            paths.iter().any(|p| p == "SKILL.md"),
            "expected SKILL.md in embedded canvas files: {paths:?}"
        );
        assert!(
            paths.iter().any(|p| p.starts_with("assets/")),
            "expected built assets/* in embedded canvas files: {paths:?}"
        );
        for forbidden in ["src/", "node_modules/", ".test.", ".spec."] {
            assert!(
                !paths.iter().any(|p| p.contains(forbidden)),
                "forbidden source/test path {forbidden:?} leaked into embedded canvas bundle: {paths:?}"
            );
        }
        assert!(
            !paths
                .iter()
                .any(|p| p.ends_with(".ts") || p.ends_with(".tsx")),
            "TypeScript source leaked into embedded canvas bundle: {paths:?}"
        );
        let (_, html_bytes, _) =
            codeterm_service_core::service::workspace_apps::core_apps::resolve_core_asset(
                "canvas",
                "index.html",
                None,
            )
            .expect("canvas index.html");
        let html = std::str::from_utf8(html_bytes).expect("utf-8 index.html");
        assert!(
            !html.contains("/src/main.tsx"),
            "embedded canvas index.html points at unbuilt /src/main.tsx"
        );
    }
}
