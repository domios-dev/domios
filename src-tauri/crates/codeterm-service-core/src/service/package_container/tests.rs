use serde::{Deserialize, Serialize};

use super::format::{pack_package, read_package};
use super::*;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct SampleMeta {
    name: String,
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for &b in bytes {
        crc ^= u32::from(b);
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xedb8_8320 & mask);
        }
    }
    !crc
}

pub(crate) fn build_raw_zip(entries: &[(&str, &[u8], u32)]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut central = Vec::new();
    for &(name, data, unix_mode) in entries {
        let name_bytes = name.as_bytes();
        let offset = out.len() as u32;
        let checksum = crc32(data);
        let len = data.len() as u32;

        out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&checksum.to_le_bytes());
        out.extend_from_slice(&len.to_le_bytes());
        out.extend_from_slice(&len.to_le_bytes());
        out.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(name_bytes);
        out.extend_from_slice(data);

        central.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        central.extend_from_slice(&((3u16 << 8) | 20u16).to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&checksum.to_le_bytes());
        central.extend_from_slice(&len.to_le_bytes());
        central.extend_from_slice(&len.to_le_bytes());
        central.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&(unix_mode << 16).to_le_bytes());
        central.extend_from_slice(&offset.to_le_bytes());
        central.extend_from_slice(name_bytes);
    }

    let cd_offset = out.len() as u32;
    let cd_size = central.len() as u32;
    out.extend_from_slice(&central);

    out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}

#[test]
fn round_trip_both_kinds_and_reject_cross_kind_mismatch() {
    for kind in [PackageKind::App, PackageKind::Plugin] {
        let meta = SampleMeta {
            name: format!("sample-{}", kind.label()),
        };
        let files = vec![
            ("nested/data.bin".to_string(), vec![0, 1, 2, 255]),
            ("entry.txt".to_string(), b"hello".to_vec()),
        ];
        let skill = Some(b"# Sample Skill\nDetails.\n".to_vec());

        let (packed, bytes) =
            pack_package(kind, meta.clone(), "1.24.0", files, skill.clone(), &[]).expect("pack");
        assert_eq!(packed.manifest.format, PACKAGE_FORMAT_VERSION);
        assert_eq!(packed.manifest.kind, kind);

        let unpacked: PackedPackage<SampleMeta> =
            read_package(&bytes, kind, &[]).expect("round-trip read");
        assert_eq!(unpacked.manifest, packed.manifest);
        assert_eq!(unpacked.files, packed.files);
        assert_eq!(unpacked.skill_md, skill);
        assert_eq!(unpacked.file_hash, packed.file_hash);

        let other_kind = match kind {
            PackageKind::App => PackageKind::Plugin,
            PackageKind::Plugin => PackageKind::App,
        };
        let err = read_package::<SampleMeta>(&bytes, other_kind, &[]).unwrap_err();
        assert!(
            matches!(err, PackageError::InvalidPackage(ref msg) if msg.contains(kind.label())),
            "cross-kind must be refused, got {err:?}"
        );
    }
}

#[test]
fn one_byte_tamper_is_refused_for_both_kinds() {
    for kind in [PackageKind::App, PackageKind::Plugin] {
        let (packed, _bytes) = pack_package(
            kind,
            SampleMeta {
                name: "integrity".into(),
            },
            "1.24.0",
            vec![("payload.txt".into(), b"OriginalPayload".to_vec())],
            None,
            &[],
        )
        .expect("pack");
        let manifest_json = serde_json::to_vec(&packed.manifest).unwrap();

        // Flip a single byte inside payload.txt while keeping the ZIP CRC valid.
        let mut tampered_payload = b"OriginalPayload".to_vec();
        tampered_payload[0] ^= 0x01;
        let tampered_zip = build_raw_zip(&[
            (PACKAGE_MANIFEST_FILE, &manifest_json, 0o100644),
            ("files/payload.txt", &tampered_payload, 0o100644),
        ]);
        let err = read_package::<SampleMeta>(&tampered_zip, kind, &[]).unwrap_err();
        assert!(
            matches!(err, PackageError::InvalidPackage(ref msg) if msg.contains("content_hash")),
            "1-byte tamper for {kind:?} must fail content_hash, got {err:?}"
        );
    }
}

#[test]
fn zip_slip_symlink_absolute_and_windows_reserved_names_are_refused_for_both_kinds() {
    for kind in [PackageKind::App, PackageKind::Plugin] {
        let zip_slip = build_raw_zip(&[
            ("../evil.txt", b"pwn", 0o100644),
            (PACKAGE_MANIFEST_FILE, b"{}", 0o100644),
        ]);
        assert!(matches!(
            read_package::<SampleMeta>(&zip_slip, kind, &[]),
            Err(PackageError::InvalidPackage(_))
        ));

        let nested_zip_slip = build_raw_zip(&[
            ("files/sub/../../evil.txt", b"pwn", 0o100644),
            (PACKAGE_MANIFEST_FILE, b"{}", 0o100644),
        ]);
        assert!(matches!(
            read_package::<SampleMeta>(&nested_zip_slip, kind, &[]),
            Err(PackageError::InvalidPackage(_))
        ));

        let abs_zip = build_raw_zip(&[
            ("/etc/passwd", b"root:x", 0o100644),
            (PACKAGE_MANIFEST_FILE, b"{}", 0o100644),
        ]);
        assert!(matches!(
            read_package::<SampleMeta>(&abs_zip, kind, &[]),
            Err(PackageError::InvalidPackage(_))
        ));

        let symlink_zip = build_raw_zip(&[
            ("files/link.txt", b"/etc/passwd", 0o120777),
            (PACKAGE_MANIFEST_FILE, b"{}", 0o100644),
        ]);
        let err = read_package::<SampleMeta>(&symlink_zip, kind, &[]).unwrap_err();
        assert!(
            matches!(err, PackageError::InvalidPackage(ref m) if m.contains("link")),
            "symlink refusal for {kind:?}, got {err:?}"
        );

        for reserved in [
            "files/CON",
            "files/NUL.txt",
            "files/sub/COM1.js",
            "files/lpt9",
        ] {
            let reserved_zip = build_raw_zip(&[
                (reserved, b"x", 0o100644),
                (PACKAGE_MANIFEST_FILE, b"{}", 0o100644),
            ]);
            let err = read_package::<SampleMeta>(&reserved_zip, kind, &[]).unwrap_err();
            assert!(
                matches!(err, PackageError::InvalidPackage(_)),
                "reserved name '{reserved}' must be refused for {kind:?}, got {err:?}"
            );
        }
    }
}

#[test]
fn size_cap_and_file_count_cap_are_enforced_for_both_kinds() {
    for kind in [PackageKind::App, PackageKind::Plugin] {
        let huge = vec![0u8; PACKAGE_MAX_ARCHIVE_BYTES + 1];
        assert!(matches!(
            read_package::<SampleMeta>(&huge, kind, &[]),
            Err(PackageError::PayloadTooLarge(_))
        ));

        let oversized_entry = vec![b'a'; PACKAGE_MAX_ENTRY_BYTES + 1];
        assert!(matches!(
            pack_package(
                kind,
                SampleMeta { name: "big".into() },
                "1.24.0",
                vec![("big.bin".into(), oversized_entry)],
                None,
                &[],
            ),
            Err(PackageError::PayloadTooLarge(_))
        ));

        let too_many: Vec<(String, Vec<u8>)> = (0..=PACKAGE_MAX_FILES)
            .map(|i| (format!("f{i}.txt"), b"x".to_vec()))
            .collect();
        assert!(matches!(
            pack_package(
                kind,
                SampleMeta {
                    name: "many".into()
                },
                "1.24.0",
                too_many,
                None,
                &[],
            ),
            Err(PackageError::PayloadTooLarge(_))
        ));
    }
}
