use include_dir::{include_dir, Dir};

include!(concat!(env!("OUT_DIR"), "/system_plugin_hashes.rs"));
static FILES: Dir<'static> = include_dir!("$OUT_DIR/bundled_plugins");

pub fn install() {
    codeterm_plugin::bundled::install(SYSTEM_PLUGIN_HASHES, &FILES);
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

    fn sha256_lf_normalized(raw: &[u8]) -> String {
        use sha2::{Digest, Sha256};

        let mut normalized = Vec::with_capacity(raw.len());
        let mut i = 0;
        while i < raw.len() {
            if raw[i] == b'\r' {
                normalized.push(b'\n');
                if i + 1 < raw.len() && raw[i + 1] == b'\n' {
                    i += 2;
                } else {
                    i += 1;
                }
            } else {
                normalized.push(raw[i]);
                i += 1;
            }
        }
        let digest = Sha256::digest(&normalized);
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let mut out = String::with_capacity(64);
        for byte in digest {
            out.push(HEX[(byte >> 4) as usize] as char);
            out.push(HEX[(byte & 0x0f) as usize] as char);
        }
        out
    }

    fn assert_no_forbidden_sdk_platform_entries(dir: &std::path::Path) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let entry = entry.unwrap();
            let name = entry.file_name();
            let name = name.to_string_lossy();
            assert!(
                !name.starts_with("claude-agent-sdk-"),
                "embedded plugin contains forbidden platform binary package: {}",
                entry.path().display()
            );
            if entry.path().is_dir() {
                assert_no_forbidden_sdk_platform_entries(&entry.path());
            }
        }
    }

    #[test]
    fn embedded_sdk_runtime_plugins_include_host_and_vendor_bundle() {
        let tmp = tempfile::tempdir().unwrap();
        FILES.extract(tmp.path()).unwrap();
        let mut checked = 0usize;
        for (id, _) in SYSTEM_PLUGIN_HASHES {
            let plugin_dir = tmp.path().join(id);
            let manifest: serde_json::Value =
                serde_json::from_slice(&std::fs::read(plugin_dir.join("plugin.json")).unwrap())
                    .unwrap();
            let Some(sdk) = manifest
                .pointer("/capabilities/agentRuntime/sdkRuntime")
                .and_then(|v| v.as_object())
            else {
                continue;
            };
            checked += 1;
            assert_no_forbidden_sdk_platform_entries(&plugin_dir);
            let script_rel = sdk["bundleScript"].as_str().unwrap();
            let script_path = plugin_dir.join(script_rel);
            assert!(script_path.is_file(), "missing embedded {script_rel}");
            let script_dir = script_path.parent().unwrap();
            assert!(
                script_dir.join("rerank.mjs").is_file(),
                "missing embedded rerank.mjs for {id}"
            );
            let vendor_dir = script_dir.join("vendor");
            let vendor_manifest: serde_json::Value = serde_json::from_slice(
                &std::fs::read(vendor_dir.join("claude-agent-sdk.manifest.json")).unwrap(),
            )
            .unwrap();
            assert_eq!(vendor_manifest["schema"], 1);
            assert_eq!(vendor_manifest["package"], sdk["sdkPackage"]);
            assert_eq!(vendor_manifest["version"], sdk["sdkVersion"]);
            assert_eq!(
                vendor_manifest["minHostRuntimeVersion"],
                sdk["minHostRuntimeVersion"]
            );
            let entry = vendor_manifest["entry"].as_str().unwrap();
            let bundle_bytes = std::fs::read(vendor_dir.join(entry)).unwrap();
            assert!(!bundle_bytes.is_empty());
            assert_eq!(
                sha256_lf_normalized(&bundle_bytes),
                vendor_manifest["sha256"].as_str().unwrap()
            );
        }
        assert!(
            checked >= 1,
            "expected at least one embedded SDK runtime plugin"
        );
    }
}
