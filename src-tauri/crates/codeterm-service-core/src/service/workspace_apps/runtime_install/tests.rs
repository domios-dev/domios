use super::*;

#[test]
fn installer_commands_are_platform_specific_and_user_scoped() {
    let windows = installer_command("windows").unwrap();
    assert!(windows.contains("Schniz.fnm"));
    assert!(windows.contains("--scope user"));
    for platform in ["macos", "linux"] {
        let command = installer_command(platform).unwrap();
        assert!(command.contains("$HOME/.domios/node-nvm"));
        assert!(command.contains("nvm install 22"));
        assert!(command.contains("PROFILE=/dev/null"));
    }
    assert!(installer_command("unknown").is_none());
}
