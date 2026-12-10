use crate::args::plugin::{PluginAction, PluginChannelAction};
use crate::{Cli, Commands};
use clap::Parser;
use std::io::Cursor;

fn parse_plugin(args: &[&str]) -> PluginAction {
    let mut argv = vec!["codeterm", "plugin"];
    argv.extend_from_slice(args);
    match Cli::try_parse_from(argv)
        .expect("plugin args parse")
        .command
    {
        Commands::Plugin { action } => action,
        _ => panic!("expected plugin command"),
    }
}

#[test]
fn plugin_config_secret_parses_field_without_value() {
    assert!(matches!(
        parse_plugin(&["config", "demo", "--secret", "SERVICE_TOKEN"]),
        PluginAction::Config {
            secret: Some(field),
            ..
        } if field == "SERVICE_TOKEN"
    ));
    assert!(Cli::try_parse_from([
        "codeterm",
        "plugin",
        "config",
        "demo",
        "--secret",
        "SERVICE_TOKEN",
        "--set",
        "enabled=true",
    ])
    .is_err());
}

#[test]
fn plugin_config_secret_requires_nonterminal_nonempty_stdin() {
    let mut terminal_input = Cursor::new(&b""[..]);
    let terminal_error =
        codeterm_plugins::PluginSecretValue::read_from(&mut terminal_input, true).unwrap_err();
    assert!(terminal_error.contains("terminal"));

    let mut empty_input = Cursor::new(&b"\r\n"[..]);
    let empty_error =
        codeterm_plugins::PluginSecretValue::read_from(&mut empty_input, false).unwrap_err();
    assert!(empty_error.contains("no secret"));

    let mut piped_input = Cursor::new(&b"fixture\r\n"[..]);
    let value = codeterm_plugins::PluginSecretValue::read_from(&mut piped_input, false).unwrap();
    assert!(!format!("{value:?}").contains("fixture"));
}

#[test]
fn plugin_subcommands_parse() {
    match parse_plugin(&[
        "install",
        "--from-dir",
        "./provider-demo",
        "--id-override",
        "demo",
    ]) {
        PluginAction::Install {
            from_dir,
            id_override,
            ..
        } => {
            assert_eq!(from_dir.as_deref(), Some("./provider-demo"));
            assert_eq!(id_override.as_deref(), Some("demo"));
        }
        _ => panic!("expected plugin install"),
    }

    let cli = Cli::try_parse_from(["codeterm", "plugin", "list", "--json"])
        .expect("plugin list --json parses");
    assert!(cli.json);
    assert!(matches!(
        cli.command,
        Commands::Plugin {
            action: PluginAction::List
        }
    ));

    assert!(matches!(
        parse_plugin(&["update-system", "codex"]),
        PluginAction::UpdateSystem { id: Some(id) } if id == "codex"
    ));
    assert!(matches!(
        parse_plugin(&["system-update", "codex"]),
        PluginAction::UpdateSystem { id: Some(id) } if id == "codex"
    ));

    match parse_plugin(&[
        "channel",
        "add",
        "https://example.invalid/channel.git",
        "--name",
        "example",
    ]) {
        PluginAction::Channel {
            command: PluginChannelAction::Add { url, name },
        } => {
            assert_eq!(url, "https://example.invalid/channel.git");
            assert_eq!(name.as_deref(), Some("example"));
        }
        _ => panic!("expected plugin channel add"),
    }

    assert!(matches!(
        parse_plugin(&["channel", "diff", "example"]),
        PluginAction::Channel { command: PluginChannelAction::Diff { name: Some(name) } }
            if name == "example"
    ));

    assert!(matches!(
        parse_plugin(&["channel", "ensure-default"]),
        PluginAction::Channel {
            command: PluginChannelAction::EnsureDefault
        }
    ));

    assert!(matches!(
        parse_plugin(&["channel", "remove", "codeterm-core", "--force"]),
        PluginAction::Channel {
            command: PluginChannelAction::Remove { name, force: true }
        } if name == "codeterm-core"
    ));

    assert!(matches!(
        parse_plugin(&["receiver-target", "receiver"]),
        PluginAction::ReceiverTarget { id, set: None, clear: false } if id == "receiver"
    ));

    // `validate`, `export`, and `import` must resolve as built-in verbs, not `<id> <verb>` passthrough.
    assert!(matches!(
        parse_plugin(&["validate", "./provider-demo"]),
        PluginAction::Validate { dir } if dir == "./provider-demo"
    ));

    assert!(matches!(
        parse_plugin(&["export", "my-plugin", "--out", "out.dompl"]),
        PluginAction::Export { id, out: Some(path) } if id == "my-plugin" && path == "out.dompl"
    ));

    assert!(matches!(
        parse_plugin(&["import", "./my-plugin.dompl"]),
        PluginAction::Import { file, accept: false } if file == "./my-plugin.dompl"
    ));

    assert!(matches!(
        parse_plugin(&["import", "./my-plugin.dompl", "--accept"]),
        PluginAction::Import { file, accept: true } if file == "./my-plugin.dompl"
    ));
}

fn parse_with_lifted_mesh(argv: &[&str]) -> Result<Cli, String> {
    let mut cli = Cli::try_parse_from(argv).expect("plugin verb parses");
    let Commands::Plugin { action } = &mut cli.command else {
        panic!("expected plugin command");
    };
    action.lift_mesh_target(&mut cli.mesh)?;
    Ok(cli)
}

#[test]
fn plugin_verb_mesh_target_is_relayed_wherever_it_is_written() {
    for argv in [
        &[
            "domios", "plugin", "opaque", "verb", "--json", "--mesh", "peer",
        ][..],
        &[
            "domios",
            "plugin",
            "opaque",
            "verb",
            "--mesh=peer",
            "--json",
        ][..],
        &[
            "domios", "plugin", "opaque", "--mesh", "peer", "verb", "--json",
        ][..],
        &[
            "domios", "--mesh", "peer", "plugin", "opaque", "verb", "--json",
        ][..],
    ] {
        let cli = parse_with_lifted_mesh(argv).unwrap();

        assert_eq!(cli.mesh.as_deref(), Some("peer"), "{argv:?}");
        assert!(!crate::transport::should_dispatch_direct_local(
            &cli.command,
            cli.mesh.as_deref()
        ));
        assert!(crate::mesh_cli::is_socket_relayed(&cli.command));
        let Commands::Plugin {
            action: PluginAction::Pass(parts),
        } = cli.command
        else {
            panic!("expected plugin verb");
        };
        assert_eq!(parts, ["opaque", "verb", "--json"], "{argv:?}");
    }
}

#[test]
fn plugin_verb_refuses_an_unusable_mesh_target() {
    for argv in [
        &["domios", "plugin", "opaque", "verb", "--mesh"][..],
        &["domios", "plugin", "opaque", "verb", "--mesh="][..],
        &["domios", "plugin", "opaque", "verb", "--mesh", "--json"][..],
        &[
            "domios", "--mesh", "one", "plugin", "opaque", "verb", "--mesh", "two",
        ][..],
    ] {
        assert!(parse_with_lifted_mesh(argv).is_err(), "{argv:?}");
    }
}

#[test]
fn mesh_after_the_separator_stays_a_plugin_argument() {
    let cli =
        parse_with_lifted_mesh(&["domios", "plugin", "opaque", "verb", "--", "--mesh", "kept"])
            .unwrap();

    assert!(cli.mesh.is_none());
    let Commands::Plugin {
        action: PluginAction::Pass(parts),
    } = cli.command
    else {
        panic!("expected plugin verb");
    };
    assert_eq!(parts, ["opaque", "verb", "--", "--mesh", "kept"]);
}

#[test]
fn pebble_receiver_target_cli_parses_set_and_clear_but_not_both() {
    assert!(matches!(
        parse_plugin(&["receiver-target", "receiver", "--set", "tab-1"]),
        PluginAction::ReceiverTarget { set: Some(tab), clear: false, .. } if tab == "tab-1"
    ));
    assert!(matches!(
        parse_plugin(&["receiver-target", "receiver", "--clear"]),
        PluginAction::ReceiverTarget {
            set: None,
            clear: true,
            ..
        }
    ));
    assert!(Cli::try_parse_from([
        "codeterm",
        "plugin",
        "receiver-target",
        "receiver",
        "--set",
        "tab-1",
        "--clear",
    ])
    .is_err());
}
