use super::*;

#[test]
fn mesh_stop_preserves_the_explicit_cli_origin() {
    let command =
        <crate::Cli as clap::Parser>::try_parse_from(["domios", "tab", "stop", "--tab", "target"])
            .unwrap()
            .command;
    let (method, path, body) = cli_command_to_api(&command);
    assert_eq!(method, "POST");
    assert_eq!(path, "/api/tabs/target/stop");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&body.unwrap()).unwrap(),
        serde_json::json!({"agent":true})
    );
}
