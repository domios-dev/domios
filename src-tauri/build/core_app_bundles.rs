use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};

const MANIFEST_FILE: &str = "domios-app.json";

const TEXT_EXTENSIONS: &[&str] = &[
    "html", "htm", "js", "mjs", "cjs", "ts", "tsx", "jsx", "css", "json", "jsonc", "md", "mdx",
    "txt", "yml", "yaml", "toml", "svg",
];

const SKIP_NAMES: &[&str] = &[
    ".DS_Store",
    "Thumbs.db",
    "desktop.ini",
    "target",
    "__tests__",
];

pub fn generate_core_app_bundles(manifest_dir: &Path) {
    let repo_root = manifest_dir
        .parent()
        .expect("CARGO_MANIFEST_DIR has no parent");
    let apps_root = repo_root.join("apps");
    let catalog_path = repo_root.join("core-apps.json");
    let catalog: serde_json::Value =
        serde_json::from_slice(&fs::read(&catalog_path).expect("read core-apps.json"))
            .expect("parse core-apps.json");
    let declared: Vec<String> = ["apps", "studios"]
        .iter()
        .flat_map(|key| {
            catalog[*key]
                .as_array()
                .expect("core app catalog array")
                .iter()
                .map(|slug| {
                    let slug = slug.as_str().expect("core app catalog slug");
                    assert!(is_valid_slug(slug), "invalid core app slug {slug:?}");
                    slug.to_string()
                })
        })
        .collect();
    let mut declared_sorted = declared.clone();
    declared_sorted.sort();
    declared_sorted.dedup();
    assert_eq!(
        declared.len(),
        declared_sorted.len(),
        "duplicate core app in catalog"
    );
    println!("cargo:rerun-if-changed={}", catalog_path.display());

    let out_dir = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR not set"));
    let embed_root = out_dir.join("bundled_core_apps");
    // Wipe + recreate so removed files or retired core apps never linger between builds.
    let _ = fs::remove_dir_all(&embed_root);
    fs::create_dir_all(&embed_root).expect("mkdir bundled_core_apps");

    let mut entries: Vec<(String, String)> = Vec::new();
    if apps_root.is_dir() {
        for child in fs::read_dir(&apps_root).expect("read apps dir") {
            let child = child.expect("read apps entry");
            let path = child.path();
            if !path.is_dir() || !path.join(MANIFEST_FILE).is_file() {
                continue;
            }
            let slug = path
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_string();
            if slug.starts_with('.') {
                continue;
            }
            let _entry = verify_core_app_manifest(&path, &slug);
            let dist_dir = path.join("dist");

            let mut files = Vec::new();
            files.push((MANIFEST_FILE.to_string(), path.join(MANIFEST_FILE)));
            let skill_path = path.join("SKILL.md");
            if skill_path.is_file() {
                files.push(("SKILL.md".to_string(), skill_path));
            }
            collect_files(&dist_dir, &dist_dir, &mut files);
            files.sort_by(|a, b| a.0.as_bytes().cmp(b.0.as_bytes()));

            let hash = hash_collected_files(&files);
            entries.push((slug.clone(), hash));

            let dst_root = embed_root.join(&slug);
            fs::create_dir_all(&dst_root).expect("mkdir bundled core app dir");
            println!(
                "cargo:rerun-if-changed={}",
                path.join(MANIFEST_FILE).display()
            );
            println!("cargo:rerun-if-changed={}", dist_dir.display());
            for (rel_path, abs_path) in &files {
                let dst = dst_root.join(rel_path);
                if let Some(parent) = dst.parent() {
                    fs::create_dir_all(parent).expect("mkdir bundled core app asset parent");
                }
                fs::copy(abs_path, &dst).unwrap_or_else(|e| {
                    panic!(
                        "copy core app file {} into {}: {e}",
                        abs_path.display(),
                        dst.display()
                    )
                });
                println!("cargo:rerun-if-changed={}", abs_path.display());
            }
        }
    }

    for slug in catalog["studios"].as_array().expect("studios array") {
        let slug = slug.as_str().expect("studio slug");
        let source = repo_root.join("apps-src").join(slug);
        let payload = source.join("core-dist");
        let manifest = source.join(MANIFEST_FILE);
        let source_manifest = fs::read(&manifest).expect("read studio manifest");
        let value: serde_json::Value =
            serde_json::from_slice(&source_manifest).expect("parse studio manifest");
        assert_eq!(
            value["slug"].as_str(),
            Some(slug),
            "studio manifest slug mismatch"
        );
        assert_eq!(
            fs::read(payload.join(MANIFEST_FILE))
                .expect("missing studio payload; run npm run build:core-apps"),
            source_manifest,
            "stale studio manifest; run npm run build:core-apps"
        );
        assert!(
            payload.join("index.html").is_file() && payload.join("dist/server/index.mjs").is_file(),
            "missing studio runtime; run npm run build:core-apps"
        );
        let mut files = Vec::new();
        collect_files(&payload, &payload, &mut files);
        files.sort_by(|a, b| a.0.as_bytes().cmp(b.0.as_bytes()));
        entries.push((slug.to_string(), hash_collected_files(&files)));
        let dst_root = embed_root.join(slug);
        for (rel_path, abs_path) in &files {
            let dst = dst_root.join(rel_path);
            if let Some(parent) = dst.parent() {
                fs::create_dir_all(parent).expect("mkdir studio asset parent");
            }
            fs::copy(abs_path, &dst)
                .unwrap_or_else(|e| panic!("copy studio asset {}: {e}", abs_path.display()));
            println!("cargo:rerun-if-changed={}", abs_path.display());
        }
        println!("cargo:rerun-if-changed={}", manifest.display());
        println!("cargo:rerun-if-changed={}", payload.display());
    }

    entries.sort_by(|a, b| a.0.cmp(&b.0));
    let embedded: Vec<_> = entries.iter().map(|(slug, _)| slug.clone()).collect();
    assert_eq!(
        embedded, declared_sorted,
        "embedded core apps differ from core-apps.json"
    );
    write_table(&out_dir, &entries);
    println!("cargo:rerun-if-changed={}", apps_root.display());
}

fn verify_core_app_manifest(app_dir: &Path, slug: &str) -> String {
    assert!(
        is_valid_slug(slug),
        "core app folder {} has invalid slug {:?}",
        app_dir.display(),
        slug
    );
    let manifest_path = app_dir.join(MANIFEST_FILE);
    let raw = fs::read(&manifest_path)
        .unwrap_or_else(|e| panic!("read {}: {e}", manifest_path.display()));
    let value: serde_json::Value = serde_json::from_slice(&raw)
        .unwrap_or_else(|e| panic!("parse {}: {e}", manifest_path.display()));
    if let Some(declared) = value.get("slug").and_then(serde_json::Value::as_str) {
        assert_eq!(
            declared,
            slug,
            "core app folder {} declares slug={:?} in {} — must match folder name {:?}",
            app_dir.display(),
            declared,
            MANIFEST_FILE,
            slug
        );
    }
    let entry = value
        .get("entry")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("index.html");
    assert!(
        !entry.is_empty()
            && !entry.starts_with('/')
            && !entry.contains('\\')
            && !entry
                .split('/')
                .any(|seg| seg.is_empty() || seg == "." || seg == ".."),
        "core app {} declares invalid entry {:?}",
        slug,
        entry
    );
    let dist_dir = app_dir.join("dist");
    let dist_entry = dist_dir.join(entry);
    assert!(
        dist_dir.is_dir() && dist_entry.is_file(),
        "Core app '{slug}' is missing its built output at apps/{slug}/dist/{entry}; run `npm run build:core-apps` before building."
    );
    entry.to_string()
}

fn is_valid_slug(slug: &str) -> bool {
    let bytes = slug.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return false;
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
    {
        return false;
    }
    let upper = slug.to_ascii_uppercase();
    !matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn collect_files(root: &Path, cur: &Path, out: &mut Vec<(String, PathBuf)>) {
    for entry in fs::read_dir(cur).unwrap_or_else(|e| panic!("read {}: {e}", cur.display())) {
        let entry = entry.expect("read core app dir entry");
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str.starts_with('.') || SKIP_NAMES.iter().any(|skip| *skip == name_str) {
            continue;
        }
        let path = entry.path();
        let ft = entry.file_type().expect("read core app file type");
        assert!(
            !ft.is_symlink(),
            "symlink not allowed inside core app bundle: {}",
            path.display()
        );
        if ft.is_dir() {
            collect_files(root, &path, out);
        } else if ft.is_file() {
            let rel = path
                .strip_prefix(root)
                .expect("core app file outside root")
                .to_string_lossy()
                .replace('\\', "/");
            out.push((rel, path));
        }
    }
}

fn hash_collected_files(files: &[(String, PathBuf)]) -> String {
    let mut outer = Sha256::new();
    for (rel_path, abs_path) in files {
        let raw = fs::read(abs_path).unwrap_or_else(|e| panic!("read {}: {e}", abs_path.display()));
        let content = if is_text(rel_path) {
            normalise_line_endings(&raw)
        } else {
            raw
        };
        let mut inner = Sha256::new();
        inner.update(rel_path.as_bytes());
        inner.update([0u8]);
        inner.update(&content);
        outer.update(inner.finalize());
    }
    hex_encode(&outer.finalize())
}

fn is_text(rel_path: &str) -> bool {
    rel_path
        .rsplit_once('.')
        .map(|(_, ext)| TEXT_EXTENSIONS.iter().any(|t| t.eq_ignore_ascii_case(ext)))
        .unwrap_or(false)
}

fn normalise_line_endings(raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(raw.len());
    let mut i = 0;
    while i < raw.len() {
        let b = raw[i];
        if b == b'\r' {
            out.push(b'\n');
            if i + 1 < raw.len() && raw[i + 1] == b'\n' {
                i += 2;
            } else {
                i += 1;
            }
        } else {
            out.push(b);
            i += 1;
        }
    }
    out
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn write_table(out_dir: &Path, entries: &[(String, String)]) {
    let dest = out_dir.join("core_app_hashes.rs");
    let mut body = String::new();
    body.push_str("// Auto-generated by build.rs — do not edit.\n");
    body.push_str("pub static CORE_APP_HASHES: &[(&str, &str)] = &[\n");
    for (slug, hash) in entries {
        body.push_str(&format!("    ({slug:?}, {hash:?}),\n"));
    }
    body.push_str("];\n");
    fs::write(&dest, body).expect("write core_app_hashes.rs");
}
