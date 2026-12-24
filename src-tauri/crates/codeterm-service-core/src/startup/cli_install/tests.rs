use super::file_sha256;
use std::io::Write;

/// Stands in for the registry writer. With this wired in there is no code
/// path from a test to `HKCU\Environment` at all.
#[derive(Default)]
struct RecordingUserPath {
    added: std::sync::Mutex<Vec<std::path::PathBuf>>,
}

impl RecordingUserPath {
    fn added(&self) -> Vec<std::path::PathBuf> {
        self.added.lock().unwrap().clone()
    }
}

impl super::UserPathWriter for RecordingUserPath {
    fn add_dir(&self, dir: &std::path::Path) {
        self.added.lock().unwrap().push(dir.to_path_buf());
    }
}

#[test]
fn the_staged_plain_cli_name_wins_over_a_leftover_triple_named_copy() {
    let names = super::bundled_cli_resource_names();
    assert_eq!(names[0], format!("cli/{}", super::cli_bin_name()));
}

#[test]
fn startup_bundled_cli_never_overwrites_dev_cli() {
    assert!(!super::should_install_bundled_cli(true));
    assert!(super::should_install_bundled_cli(false));
}

#[cfg(windows)]
fn write_pe(path: &std::path::Path, machine: u16) {
    let mut bytes = vec![0u8; 0x86];
    bytes[..2].copy_from_slice(b"MZ");
    bytes[0x3c..0x40].copy_from_slice(&(0x80u32).to_le_bytes());
    bytes[0x80..0x84].copy_from_slice(b"PE\0\0");
    bytes[0x84..0x86].copy_from_slice(&machine.to_le_bytes());
    std::fs::write(path, bytes).unwrap();
}

#[cfg(windows)]
#[test]
fn bundled_cli_rejects_foreign_windows_architecture() {
    let dir = tempfile::tempdir().unwrap();
    let x64 = dir.path().join("x64.exe");
    let arm64 = dir.path().join("arm64.exe");
    write_pe(&x64, 0x8664);
    write_pe(&arm64, 0xaa64);

    #[cfg(target_arch = "x86_64")]
    {
        assert!(super::bundled_cli_matches_host(&x64));
        assert!(!super::bundled_cli_matches_host(&arm64));
    }
    #[cfg(target_arch = "aarch64")]
    {
        assert!(!super::bundled_cli_matches_host(&x64));
        assert!(super::bundled_cli_matches_host(&arm64));
    }
}

#[test]
fn hash_distinguishes_same_size_different_content() {
    let dir = tempfile::tempdir().unwrap();
    let a = dir.path().join("a.bin");
    let b = dir.path().join("b.bin");
    // Two files of identical length but different content — exactly the v1.1.5/1.1.6 failure mode that defeated the old size-only skip.
    std::fs::File::create(&a)
        .unwrap()
        .write_all(&[0u8; 64])
        .unwrap();
    std::fs::File::create(&b)
        .unwrap()
        .write_all(&[1u8; 64])
        .unwrap();
    let ha = file_sha256(&a).expect("hash a");
    let hb = file_sha256(&b).expect("hash b");
    assert_eq!(
        std::fs::metadata(&a).unwrap().len(),
        std::fs::metadata(&b).unwrap().len()
    );
    assert_ne!(
        ha, hb,
        "same-size files with different content must hash differently"
    );
}

#[test]
fn refresh_installs_then_skips_then_reinstalls_on_change() {
    use std::io::Write;
    let home = tempfile::tempdir().unwrap();
    let data_dir = home.path().join(".domios");
    let srcdir = tempfile::tempdir().unwrap();
    let src = srcdir.path().join("codeterm");
    let user_path = RecordingUserPath::default();
    std::fs::File::create(&src)
        .unwrap()
        .write_all(b"v1.5.6-binary")
        .unwrap();

    // First refresh installs the CLI.
    assert!(super::refresh_installed_cli_with(&src, home.path(), &data_dir, &user_path).unwrap());
    let dest = data_dir.join("bin").join(super::cli_bin_name());
    assert!(dest.exists());
    assert_eq!(std::fs::read(&dest).unwrap(), b"v1.5.6-binary");
    let alias = data_dir.join("bin").join(if cfg!(windows) {
        "domios.exe"
    } else {
        "domios"
    });
    assert_eq!(
        std::fs::read(&alias).unwrap(),
        std::fs::read(&dest).unwrap()
    );
    std::fs::remove_file(&alias).unwrap();

    // Same content → up-to-date, no reinstall.
    assert!(!super::refresh_installed_cli_with(&src, home.path(), &data_dir, &user_path).unwrap());

    assert_eq!(
        std::fs::read(&alias).unwrap(),
        std::fs::read(&dest).unwrap()
    );

    // New release with same name but different content → reinstall.
    std::fs::File::create(&src)
        .unwrap()
        .write_all(b"v1.5.7-binary-with-report-to")
        .unwrap();
    assert!(super::refresh_installed_cli_with(&src, home.path(), &data_dir, &user_path).unwrap());
    assert_eq!(
        std::fs::read(&dest).unwrap(),
        b"v1.5.7-binary-with-report-to"
    );

    assert_eq!(
        std::fs::read(&alias).unwrap(),
        std::fs::read(&dest).unwrap()
    );

    // The registry is never reached: every prod-dest refresh hands the bin
    // directory to the seam and nothing else.
    assert_eq!(
        user_path.added(),
        vec![
            data_dir.join("bin"),
            data_dir.join("bin"),
            data_dir.join("bin")
        ],
        "each refresh must hand exactly the installed bin directory to the seam"
    );
}

#[test]
fn refresh_dev_instance_installs_into_data_dir_not_prod() {
    use std::io::Write;
    let home = tempfile::tempdir().unwrap();
    let data_dir = home.path().join(".domios-dev-phase-c-linux");
    let srcdir = tempfile::tempdir().unwrap();
    let src = srcdir.path().join("codeterm");
    std::fs::File::create(&src)
        .unwrap()
        .write_all(b"dev-instance-binary")
        .unwrap();

    let user_path = RecordingUserPath::default();
    assert!(super::refresh_installed_cli_with(&src, home.path(), &data_dir, &user_path).unwrap());

    let dev_dest = data_dir.join("bin").join(super::cli_bin_name());
    let prod_dest = home
        .path()
        .join(".domios")
        .join("bin")
        .join(super::cli_bin_name());
    assert_eq!(std::fs::read(&dev_dest).unwrap(), b"dev-instance-binary");
    let primary = data_dir
        .join("bin")
        .join(format!("domios{}", std::env::consts::EXE_SUFFIX));
    assert_eq!(std::fs::read(&primary).unwrap(), b"dev-instance-binary");
    assert!(
        !prod_dest.exists(),
        "dev/named instance CLI refresh must not write prod bin"
    );
    // Companion to the seam assertion above: a non-prod destination reaches
    // the seam with nothing, so a writer that records unconditionally fails.
    assert!(
        user_path.added().is_empty(),
        "a dev/named instance must never touch the persistent user PATH"
    );
}

#[test]
fn hash_returns_none_on_missing_file() {
    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("does-not-exist.bin");
    assert!(file_sha256(&missing).is_none());
}

#[test]
fn resource_hint_is_private_and_refreshed_for_the_installed_cli() {
    use codeterm_types::server_bootstrap::{CliResourceHint, CLI_RESOURCE_HINT_FILE};
    let home = tempfile::tempdir().unwrap();
    let data = home.path().join("data");
    let resources = home.path().join("resources");
    std::fs::create_dir_all(resources.join("cli")).unwrap();
    let source = resources.join("cli/codeterm");
    let writer = RecordingUserPath::default();
    std::fs::write(&source, b"first").unwrap();
    super::refresh_installed_cli_with(&source, home.path(), &data, &writer).unwrap();
    let hint_path = data.join("bin").join(CLI_RESOURCE_HINT_FILE);
    let first: CliResourceHint =
        serde_json::from_slice(&std::fs::read(&hint_path).unwrap()).unwrap();
    assert_eq!(first.resources, resources.canonicalize().unwrap());
    assert_eq!(first.cli_sha256, file_sha256(&source).unwrap());
    assert!(codeterm_util::private_file::owner_only(&hint_path).unwrap());
    std::fs::write(&source, b"second").unwrap();
    super::refresh_installed_cli_with(&source, home.path(), &data, &writer).unwrap();
    let second: CliResourceHint =
        serde_json::from_slice(&std::fs::read(&hint_path).unwrap()).unwrap();
    assert_eq!(second.resources, first.resources);
    assert_ne!(second.cli_sha256, first.cli_sha256);
    assert_eq!(second.cli_sha256, file_sha256(&source).unwrap());
    std::fs::remove_file(&hint_path).unwrap();
    assert!(!super::refresh_installed_cli_with(&source, home.path(), &data, &writer).unwrap());
    assert!(hint_path.is_file());
}

#[derive(Clone, Copy)]
enum FailStep {
    Copy,
    LinkAlias,
    WriteHint,
}

struct FailingSwapOps {
    fail_on: FailStep,
}

impl super::SwapOps for FailingSwapOps {
    fn copy(&self, from: &std::path::Path, to: &std::path::Path) -> std::io::Result<u64> {
        if matches!(self.fail_on, FailStep::Copy) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "injected copy failure",
            ));
        }
        super::FsSwapOps.copy(from, to)
    }

    fn rename(&self, from: &std::path::Path, to: &std::path::Path) -> std::io::Result<()> {
        super::FsSwapOps.rename(from, to)
    }

    fn link_alias(&self, binary: &std::path::Path, alias: &std::path::Path) -> std::io::Result<()> {
        if matches!(self.fail_on, FailStep::LinkAlias) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "injected alias failure",
            ));
        }
        super::FsSwapOps.link_alias(binary, alias)
    }

    fn write_hint(&self, path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
        if matches!(self.fail_on, FailStep::WriteHint) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "injected hint failure",
            ));
        }
        super::FsSwapOps.write_hint(path, bytes)
    }
}

struct FixedVersionProbe {
    installed: &'static str,
    bundled: &'static str,
}

impl super::CliVersionProbe for FixedVersionProbe {
    fn installed_version(&self, _dest: &std::path::Path, _alias: &std::path::Path) -> String {
        self.installed.to_string()
    }

    fn bundled_version(&self, _src: &std::path::Path) -> String {
        self.bundled.to_string()
    }
}

fn owned_swap_leftovers(bin_dir: &std::path::Path) -> Vec<std::path::PathBuf> {
    std::fs::read_dir(bin_dir)
        .unwrap()
        .flatten()
        .filter(|entry| {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            (name.starts_with(super::SWAP_OLD_PREFIX) || name.starts_with(super::SWAP_STAGE_PREFIX))
                && entry
                    .file_type()
                    .is_ok_and(|ft| ft.is_file() || ft.is_symlink())
        })
        .map(|entry| entry.path())
        .collect()
}

fn read_hint(bin_dir: &std::path::Path) -> codeterm_types::server_bootstrap::CliResourceHint {
    let hint_path = bin_dir.join(codeterm_types::server_bootstrap::CLI_RESOURCE_HINT_FILE);
    serde_json::from_slice(&std::fs::read(hint_path).unwrap()).unwrap()
}

#[test]
fn cleanup_removes_only_owned_swap_leftovers() {
    let home = tempfile::tempdir().unwrap();
    let data_dir = home.path().join("data");
    let resources = home.path().join("resources");
    std::fs::create_dir_all(resources.join("cli")).unwrap();
    let src = resources.join("cli").join(super::cli_bin_name());
    std::fs::write(&src, b"v1-binary").unwrap();
    let writer = RecordingUserPath::default();

    assert!(super::refresh_installed_cli_with(&src, home.path(), &data_dir, &writer).unwrap());

    let bin_dir = data_dir.join("bin");
    let owned_old = bin_dir.join(format!("{}codeterm.exe-deadbeef", super::SWAP_OLD_PREFIX));
    let owned_stage = bin_dir.join(format!("{}codeterm.exe-cafebabe", super::SWAP_STAGE_PREFIX));
    let foreign_old = bin_dir.join("domios.exe.old");
    let foreign_tool = bin_dir.join("custom-tool.exe");
    let owned_named_dir = bin_dir.join(format!("{}user-dir", super::SWAP_OLD_PREFIX));
    std::fs::write(&owned_old, b"old-swap").unwrap();
    std::fs::write(&owned_stage, b"aborted-stage").unwrap();
    std::fs::write(&foreign_old, b"user-backup").unwrap();
    std::fs::write(&foreign_tool, b"user-tool").unwrap();
    std::fs::create_dir_all(&owned_named_dir).unwrap();

    assert!(!super::refresh_installed_cli_with(&src, home.path(), &data_dir, &writer).unwrap());

    assert!(
        !owned_old.exists(),
        "owned old swap leftover must be removed"
    );
    assert!(
        !owned_stage.exists(),
        "owned staging leftover must be removed"
    );
    assert!(foreign_old.is_file(), "unrelated .old file must stay");
    assert!(foreign_tool.is_file(), "unrelated user binary must stay");
    assert!(
        owned_named_dir.is_dir(),
        "directories must never be deleted by leftover cleanup"
    );
}

#[test]
fn rollback_restores_old_cli_and_hint_when_alias_placement_is_blocked() {
    let home = tempfile::tempdir().unwrap();
    let data_dir = home.path().join("data");
    let res_v1 = home.path().join("v1/resources");
    let res_v2 = home.path().join("v2/resources");
    std::fs::create_dir_all(res_v1.join("cli")).unwrap();
    std::fs::create_dir_all(res_v2.join("cli")).unwrap();
    let src_v1 = res_v1.join("cli").join(super::cli_bin_name());
    let src_v2 = res_v2.join("cli").join(super::cli_bin_name());
    std::fs::write(&src_v1, b"cli-version-1.24.8").unwrap();
    std::fs::write(&src_v2, b"cli-version-1.25.0").unwrap();
    let writer = RecordingUserPath::default();

    assert!(super::refresh_installed_cli_with(&src_v1, home.path(), &data_dir, &writer).unwrap());
    let bin_dir = data_dir.join("bin");
    let dest = bin_dir.join(super::cli_bin_name());
    let alias = bin_dir.join(super::cli_alias_name());
    let v1_sha = file_sha256(&src_v1).unwrap();

    // Blocking the alias path with a directory forces alias placement to fail after `dest` is swapped.
    std::fs::remove_file(&alias).unwrap();
    std::fs::create_dir(&alias).unwrap();

    let err = super::refresh_installed_cli_with(&src_v2, home.path(), &data_dir, &writer)
        .expect_err("blocked alias must fail refresh");
    let _ = err;

    assert_eq!(
        std::fs::read(&dest).unwrap(),
        b"cli-version-1.24.8",
        "dest binary must roll back to v1 when alias step fails"
    );
    let hint = read_hint(&bin_dir);
    assert_eq!(
        hint.cli_sha256, v1_sha,
        "cli-resources.json must still match v1 after rollback"
    );
    assert_eq!(hint.resources, res_v1.canonicalize().unwrap());
    assert!(owned_swap_leftovers(&bin_dir).is_empty());
}

#[test]
fn rollback_restores_cli_alias_and_hint_on_later_step_failure() {
    for fail_on in [FailStep::LinkAlias, FailStep::WriteHint] {
        let home = tempfile::tempdir().unwrap();
        let data_dir = home.path().join("data");
        let res_v1 = home.path().join("v1/resources");
        let res_v2 = home.path().join("v2/resources");
        std::fs::create_dir_all(res_v1.join("cli")).unwrap();
        std::fs::create_dir_all(res_v2.join("cli")).unwrap();
        let src_v1 = res_v1.join("cli").join(super::cli_bin_name());
        let src_v2 = res_v2.join("cli").join(super::cli_bin_name());
        std::fs::write(&src_v1, b"cli-version-1.24.8").unwrap();
        std::fs::write(&src_v2, b"cli-version-1.25.0").unwrap();
        let writer = RecordingUserPath::default();

        assert!(
            super::refresh_installed_cli_with(&src_v1, home.path(), &data_dir, &writer).unwrap()
        );
        let bin_dir = data_dir.join("bin");
        let dest = bin_dir.join(super::cli_bin_name());
        let alias = bin_dir.join(super::cli_alias_name());
        let v1_sha = file_sha256(&src_v1).unwrap();

        let ops = FailingSwapOps { fail_on };
        assert!(super::refresh_installed_cli_with_ops(
            &src_v2,
            home.path(),
            &data_dir,
            &writer,
            &ops
        )
        .is_err());

        assert_eq!(std::fs::read(&dest).unwrap(), b"cli-version-1.24.8");
        assert_eq!(std::fs::read(&alias).unwrap(), b"cli-version-1.24.8");
        let hint = read_hint(&bin_dir);
        assert_eq!(hint.cli_sha256, v1_sha);
        assert_eq!(hint.resources, res_v1.canonicalize().unwrap());
        assert!(owned_swap_leftovers(&bin_dir).is_empty());
    }
}

#[test]
fn failed_cli_update_emits_one_visible_notice_naming_both_versions() {
    use crate::multiplexer::state::MultiplexerState;
    use crate::notification::store::NotificationSeverity;
    use crate::service::test_fixture::ServiceFixture;

    assert_eq!(
        super::parse_cli_version_output("domios 1.24.8\n"),
        Some("1.24.8".into())
    );
    assert_eq!(
        super::parse_cli_version_output("codeterm 1.25.0\r\n"),
        Some("1.25.0".into())
    );
    assert_eq!(
        super::parse_cli_version_output("v1.25.1"),
        Some("1.25.1".into())
    );
    assert_eq!(super::parse_cli_version_output("error: failed"), None);

    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let home = tempfile::tempdir().unwrap();
    let data_dir = home.path().join("data");
    let res_v2 = home.path().join("v2/resources");
    std::fs::create_dir_all(res_v2.join("cli")).unwrap();
    let src_v2 = res_v2.join("cli").join(super::cli_bin_name());
    std::fs::write(&src_v2, b"cli-version-1.25.0").unwrap();
    let writer = RecordingUserPath::default();
    let versions = FixedVersionProbe {
        installed: "1.24.8",
        bundled: "1.25.0",
    };
    let failing_ops = FailingSwapOps {
        fail_on: FailStep::Copy,
    };

    assert!(super::refresh_bundled_cli_at_with(
        &fixture.service,
        &src_v2,
        home.path(),
        &data_dir,
        &writer,
        &failing_ops,
        &versions,
    )
    .is_err());

    {
        let store = fixture.service.notif.lock();
        let notices = store.list(false);
        assert_eq!(notices.len(), 1, "failure must emit one visible notice");
        let notice = notices[0];
        assert_eq!(notice.severity, NotificationSeverity::Warning);
        assert_eq!(notice.sticky, Some(true));
        assert!(
            notice.title.contains("1.24.8") && notice.title.contains("1.25.0"),
            "notice title must name both versions: {}",
            notice.title
        );
        let body = notice.body.as_deref().unwrap_or_default();
        assert!(
            body.contains("1.24.8") && body.contains("1.25.0"),
            "notice body must name both versions: {}",
            body
        );
    }
    let created_count = || {
        fixture
            .ui
            .0
            .lock()
            .iter()
            .filter(|(event, _)| event == "notification-created")
            .count()
    };
    assert_eq!(created_count(), 1);

    // Repeating the same failure must not duplicate the visible notice.
    assert!(super::refresh_bundled_cli_at_with(
        &fixture.service,
        &src_v2,
        home.path(),
        &data_dir,
        &writer,
        &failing_ops,
        &versions,
    )
    .is_err());
    assert_eq!(fixture.service.notif.lock().list(false).len(), 1);
    assert_eq!(created_count(), 1);

    // A later successful install clears the failure notice.
    assert!(super::refresh_bundled_cli_at_with(
        &fixture.service,
        &src_v2,
        home.path(),
        &data_dir,
        &writer,
        &super::FsSwapOps,
        &versions,
    )
    .unwrap());
    assert!(fixture.service.notif.lock().list(false).is_empty());
}

#[cfg(windows)]
mod windows_live_swap_tests {
    use super::super as cli_install;
    use super::*;
    use std::io::{BufRead, BufReader, Read};
    use std::process::{Child, Command, Stdio};
    use std::sync::mpsc;
    use std::time::Duration;

    const HOLDER_ENV: &str = "CODETERM_CLI_SWAP_TEST_HELPER";
    const HOLDER_READY: &str = "CLI_SWAP_HOLDER_READY";

    #[test]
    fn cli_swap_holder_helper() {
        if std::env::var_os(HOLDER_ENV).is_none() {
            return;
        }
        println!("{HOLDER_READY}");
        std::io::stdout().flush().unwrap();
        let _ = std::io::stdin().read(&mut [0u8; 1]);
    }

    struct RunningCliHolder {
        child: Child,
        stdout_drain: Option<std::thread::JoinHandle<()>>,
    }

    impl RunningCliHolder {
        fn spawn(exe: &std::path::Path) -> Self {
            let mut command = Command::new(exe);
            command
                .args([
                    "--exact",
                    "startup::cli_install::tests::windows_live_swap_tests::cli_swap_holder_helper",
                    "--nocapture",
                ])
                .env(HOLDER_ENV, "1")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped());
            crate::process_util::no_window_std(&mut command);
            let mut child = command.spawn().expect("spawn live CLI holder");
            let stdout = child.stdout.take().expect("holder stdout");
            let (tx, rx) = mpsc::channel();
            // Keep draining stdout until EOF so libtest's summary print on exit never hits BrokenPipe.
            let stdout_drain = std::thread::spawn(move || {
                let mut ready = Some(tx);
                for line in BufReader::new(stdout).lines() {
                    let Ok(line) = line else {
                        break;
                    };
                    if line.contains(HOLDER_READY) {
                        if let Some(tx) = ready.take() {
                            let _ = tx.send(());
                        }
                    }
                }
            });
            let holder = Self {
                child,
                stdout_drain: Some(stdout_drain),
            };
            rx.recv_timeout(Duration::from_secs(10))
                .expect("holder reported ready");
            holder
        }

        fn is_running(&mut self) -> bool {
            self.child.try_wait().unwrap().is_none()
        }

        fn stop(mut self) {
            drop(self.child.stdin.take());
            let status = self.child.wait().expect("holder exit");
            if let Some(drain) = self.stdout_drain.take() {
                let _ = drain.join();
            }
            assert!(status.success(), "holder exited cleanly: {status}");
        }
    }

    impl Drop for RunningCliHolder {
        fn drop(&mut self) {
            drop(self.child.stdin.take());
            if self.child.try_wait().ok().flatten().is_none() {
                let _ = self.child.kill();
                let _ = self.child.wait();
            }
            if let Some(drain) = self.stdout_drain.take() {
                let _ = drain.join();
            }
        }
    }

    fn copy_runnable_exe(dest: &std::path::Path, trailing_marker: &[u8]) {
        std::fs::create_dir_all(dest.parent().unwrap()).unwrap();
        std::fs::copy(std::env::current_exe().unwrap(), dest).unwrap();
        if !trailing_marker.is_empty() {
            let mut file = std::fs::OpenOptions::new().append(true).open(dest).unwrap();
            file.write_all(trailing_marker).unwrap();
        }
    }

    #[test]
    fn windows_replaces_cli_and_alias_while_running_copy_holds_target() {
        let home = tempfile::tempdir().unwrap();
        let data_dir = home.path().join("data");
        let res_v1 = home.path().join("v1/resources");
        let res_v2 = home.path().join("v2/resources");
        let src_v1 = res_v1.join("cli/codeterm.exe");
        let src_v2 = res_v2.join("cli/codeterm.exe");
        copy_runnable_exe(&src_v1, b"domios-cli-v1.24.8");
        copy_runnable_exe(&src_v2, b"domios-cli-v1.25.0");
        let v2_sha = file_sha256(&src_v2).unwrap();
        let writer = RecordingUserPath::default();

        assert!(
            cli_install::refresh_installed_cli_with(&src_v1, home.path(), &data_dir, &writer)
                .unwrap()
        );
        let bin_dir = data_dir.join("bin");
        let dest = bin_dir.join("codeterm.exe");
        let alias = bin_dir.join("domios.exe");

        // Run the installed alias (hard-linked to codeterm.exe), matching `domios system supervise`.
        let mut holder = RunningCliHolder::spawn(&alias);

        assert!(
            cli_install::refresh_installed_cli_with(&src_v2, home.path(), &data_dir, &writer)
                .unwrap(),
            "swap must succeed while domios.exe is actively running"
        );
        assert!(
            holder.is_running(),
            "running supervisor process must never be stopped"
        );
        assert_eq!(file_sha256(&dest).as_deref(), Some(v2_sha.as_str()));
        assert_eq!(file_sha256(&alias).as_deref(), Some(v2_sha.as_str()));
        let hint = read_hint(&bin_dir);
        assert_eq!(hint.cli_sha256, v2_sha);
        assert_eq!(hint.resources, res_v2.canonicalize().unwrap());

        // Verify the newly placed alias actually runs while the old copy is still alive.
        let new_runner = RunningCliHolder::spawn(&alias);
        new_runner.stop();
        assert!(holder.is_running());

        // While the old process holds the renamed-aside file, at least one owned leftover remains.
        assert!(
            !owned_swap_leftovers(&bin_dir).is_empty(),
            "running old binary must remain renamed aside until it exits"
        );

        // Once the old process exits, a later start removes the freed leftover.
        holder.stop();
        assert!(
            !cli_install::refresh_installed_cli_with(&src_v2, home.path(), &data_dir, &writer)
                .unwrap()
        );
        assert!(
            owned_swap_leftovers(&bin_dir).is_empty(),
            "freed swap leftovers must be removed on a later start"
        );
    }

    #[test]
    fn windows_cleanup_removes_freed_swap_leftovers_and_keeps_unrelated_files() {
        let home = tempfile::tempdir().unwrap();
        let data_dir = home.path().join("data");
        let res_v1 = home.path().join("v1/resources");
        let res_v2 = home.path().join("v2/resources");
        let src_v1 = res_v1.join("cli/codeterm.exe");
        let src_v2 = res_v2.join("cli/codeterm.exe");
        copy_runnable_exe(&src_v1, b"domios-cleanup-v1");
        copy_runnable_exe(&src_v2, b"domios-cleanup-v2");
        let writer = RecordingUserPath::default();

        assert!(
            cli_install::refresh_installed_cli_with(&src_v1, home.path(), &data_dir, &writer)
                .unwrap()
        );
        let bin_dir = data_dir.join("bin");
        let alias = bin_dir.join("domios.exe");
        let foreign_file = bin_dir.join("domios.exe.old");
        let foreign_tool = bin_dir.join("custom-tool.exe");
        std::fs::write(&foreign_file, b"user-backup").unwrap();
        std::fs::write(&foreign_tool, b"user-tool").unwrap();

        let mut holder = RunningCliHolder::spawn(&alias);
        assert!(
            cli_install::refresh_installed_cli_with(&src_v2, home.path(), &data_dir, &writer)
                .unwrap()
        );
        let leftovers_while_running = owned_swap_leftovers(&bin_dir);
        assert!(!leftovers_while_running.is_empty());

        // A start while the old process still runs leaves the locked leftover and does not fail.
        assert!(
            !cli_install::refresh_installed_cli_with(&src_v2, home.path(), &data_dir, &writer)
                .unwrap()
        );
        assert!(holder.is_running());
        assert!(!owned_swap_leftovers(&bin_dir).is_empty());

        // After exit, the next start removes the owned leftover and leaves unrelated files untouched.
        holder.stop();
        assert!(
            !cli_install::refresh_installed_cli_with(&src_v2, home.path(), &data_dir, &writer)
                .unwrap()
        );
        assert!(owned_swap_leftovers(&bin_dir).is_empty());
        assert_eq!(std::fs::read(&foreign_file).unwrap(), b"user-backup");
        assert_eq!(std::fs::read(&foreign_tool).unwrap(), b"user-tool");
    }

    #[test]
    fn windows_rollback_restores_running_cli_and_alias_on_later_step_failure() {
        let home = tempfile::tempdir().unwrap();
        let res_v1 = home.path().join("v1/resources");
        let res_v2 = home.path().join("v2/resources");
        let src_v1 = res_v1.join("cli/codeterm.exe");
        let src_v2 = res_v2.join("cli/codeterm.exe");
        copy_runnable_exe(&src_v1, b"domios-rollback-v1");
        copy_runnable_exe(&src_v2, b"domios-rollback-v2");
        let v1_sha = file_sha256(&src_v1).unwrap();

        for (idx, fail_on) in [FailStep::LinkAlias, FailStep::WriteHint]
            .into_iter()
            .enumerate()
        {
            let data_dir = home.path().join(format!("data-{idx}"));
            let writer = RecordingUserPath::default();

            assert!(cli_install::refresh_installed_cli_with(
                &src_v1,
                home.path(),
                &data_dir,
                &writer
            )
            .unwrap());
            let bin_dir = data_dir.join("bin");
            let dest = bin_dir.join("codeterm.exe");
            let alias = bin_dir.join("domios.exe");

            let mut holder = RunningCliHolder::spawn(&alias);
            let ops = FailingSwapOps { fail_on };
            assert!(cli_install::refresh_installed_cli_with_ops(
                &src_v2,
                home.path(),
                &data_dir,
                &writer,
                &ops
            )
            .is_err());

            assert!(
                holder.is_running(),
                "rollback must never stop the running supervisor"
            );
            assert_eq!(file_sha256(&dest).as_deref(), Some(v1_sha.as_str()));
            assert_eq!(file_sha256(&alias).as_deref(), Some(v1_sha.as_str()));
            let hint = read_hint(&bin_dir);
            assert_eq!(hint.cli_sha256, v1_sha);
            assert_eq!(hint.resources, res_v1.canonicalize().unwrap());
            assert!(owned_swap_leftovers(&bin_dir).is_empty());

            // The restored alias must still execute cleanly.
            let check_runner = RunningCliHolder::spawn(&alias);
            check_runner.stop();
            holder.stop();
        }
    }
}
