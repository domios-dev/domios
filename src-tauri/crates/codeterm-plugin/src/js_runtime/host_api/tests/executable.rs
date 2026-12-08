use super::*;

#[test]
fn can_exec_accepts_full_path_by_basename() {
    use crate::js_runtime::manifest::{PermissionsConfig, SubprocessPermission};
    let perms = PermissionsConfig {
        subprocess: SubprocessPermission {
            allow: vec!["ffmpeg".into(), "whisper-cli".into()],
        },
        ..Default::default()
    };
    let sb =
        PluginSandbox::restricted(vec![], vec![]).with_identity_and_perms("transcriber", &perms);

    assert!(sb.can_exec("ffmpeg"));
    assert!(sb.can_exec("whisper-cli"));
    assert!(sb.can_exec("/Users/user/.domios/transcriber/bin/ffmpeg"));
    assert!(sb.can_exec("/opt/homebrew/bin/ffmpeg"));
    assert!(sb.can_exec("/Users/user/.domios/transcriber/bin/whisper-cli"));
    assert!(!sb.can_exec("rm"));
    assert!(!sb.can_exec("/bin/rm"));
    assert!(!sb.can_exec("/usr/bin/ffmpeg-evil"));
}

#[cfg(windows)]
#[test]
fn can_exec_matches_windows_exe_only_for_extensionless_allow_entries() {
    use crate::js_runtime::manifest::{PermissionsConfig, SubprocessPermission};
    let permissions = PermissionsConfig {
        subprocess: SubprocessPermission {
            allow: vec![
                "codeterm".into(),
                "explicit.exe".into(),
                "script.cmd".into(),
                r"C:\approved\pinned".into(),
            ],
        },
        ..Default::default()
    };
    let sandbox = PluginSandbox::restricted(vec![], vec![])
        .with_identity_and_perms("native-tools", &permissions);
    for binary in [
        "codeterm",
        "codeterm.exe",
        "codeterm.EXE",
        r"C:\Domios\bin\CoDeTeRm.ExE",
        "explicit.exe",
        "script.cmd",
    ] {
        assert!(sandbox.can_exec(binary), "{binary}");
    }
    for binary in [
        "codeterm.cmd",
        "codeterm.exe.cmd",
        "codeterm.exe.exe",
        "codeterm-evil.exe",
        "explicit",
        "script.cmd.exe",
        r"C:\elsewhere\pinned.exe",
    ] {
        assert!(!sandbox.can_exec(binary), "{binary}");
    }
}

#[cfg(not(windows))]
#[test]
fn can_exec_preserves_literal_executable_extensions_off_windows() {
    use crate::js_runtime::manifest::{PermissionsConfig, SubprocessPermission};
    let permissions = PermissionsConfig {
        subprocess: SubprocessPermission {
            allow: vec!["codeterm".into()],
        },
        ..Default::default()
    };
    let sandbox = PluginSandbox::restricted(vec![], vec![])
        .with_identity_and_perms("native-tools", &permissions);
    assert!(sandbox.can_exec("/instance/bin/codeterm"));
    assert!(!sandbox.can_exec("/instance/bin/codeterm.exe"));
    assert!(!sandbox.can_exec("/instance/bin/CODETERM.EXE"));
}
