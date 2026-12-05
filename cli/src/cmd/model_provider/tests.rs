use super::*;

struct Client {
    calls: Vec<(String, Value)>,
}
impl RpcClient for Client {
    fn call_detailed(
        &mut self,
        method: &str,
        params: Option<Value>,
    ) -> Result<Value, crate::client::SocketCallError> {
        self.calls.push((method.into(), params.unwrap()));
        Ok(json!({"models":["fixture-model"]}))
    }
}

#[test]
fn model_provider_stdin_rpc_and_json_result_do_not_echo_the_key() {
    let mut client = Client { calls: vec![] };
    let key = ["opaque", "rpc", "fixture"].join("-");
    let result = run(
        &mut client,
        ModelProviderAction::Add {
            name: "demo".into(),
            kind: EndpointKind::OpenaiCompatible,
            base_url: "http://localhost:1234/v1".into(),
            secret: Some("slot".into()),
            models: vec!["fixture-model".into()],
        },
        format!("{key}\r\n").as_bytes(),
    )
    .unwrap();
    assert_eq!(client.calls.len(), 1);
    assert_eq!(client.calls[0].0, "model_provider.add");
    let wire: Value = serde_json::from_str(include_str!(
        "../../../../tests/fixtures/model-provider/add.json"
    ))
    .unwrap();
    assert!(client.calls[0].1 == wire);
    assert_eq!(
        serde_json::to_string(&result).unwrap(),
        r#"{"models":["fixture-model"]}"#
    );
    assert!(!result.to_string().contains(&key));
}

#[test]
fn model_provider_no_auth_add_does_not_read_stdin() {
    struct Unread;
    impl Read for Unread {
        fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
            panic!("stdin read")
        }
    }
    let mut client = Client { calls: vec![] };
    run(
        &mut client,
        ModelProviderAction::Add {
            name: "blackstar-llama".into(),
            kind: EndpointKind::OpenaiCompatible,
            base_url: "http://127.0.0.1:18084/v1".into(),
            secret: None,
            models: vec!["qwen4-35b-a3b".into()],
        },
        Unread,
    )
    .unwrap();
    assert_eq!(client.calls[0].0, "model_provider.add_no_auth");
    assert!(client.calls[0].1.get("value").is_none());
    assert!(client.calls[0].1["provider"].get("secretName").is_none());
}

#[test]
fn model_provider_non_add_commands_do_not_read_stdin() {
    struct Unread;
    impl Read for Unread {
        fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
            panic!("stdin read");
        }
    }
    let mut client = Client { calls: vec![] };
    for action in [
        ModelProviderAction::List,
        ModelProviderAction::Remove {
            name: "demo".into(),
        },
        ModelProviderAction::Test {
            name: "demo".into(),
        },
        ModelProviderAction::Preset {
            action: ModelPresetAction::List,
        },
        ModelProviderAction::Preset {
            action: ModelPresetAction::Remove {
                name: "demo".into(),
            },
        },
        ModelProviderAction::Preset {
            action: ModelPresetAction::Add {
                name: "demo".into(),
                model: "endpoint/model".into(),
                prompt: "opaque".into(),
                temperature: Some(0.2),
                top_p: None,
                steps: Some(12),
            },
        },
    ] {
        run(&mut client, action, Unread).unwrap();
    }
    assert_eq!(
        client.calls,
        vec![
            ("model_provider.list".into(), json!({})),
            ("model_provider.remove".into(), json!({"name":"demo"})),
            ("model_provider.test".into(), json!({"name":"demo"})),
            ("model_provider.preset.list".into(), json!({})),
            (
                "model_provider.preset.remove".into(),
                json!({"name":"demo"})
            ),
            (
                "model_provider.preset.add".into(),
                json!({"preset":{"name":"demo","model":"endpoint/model","prompt":"opaque","params":{"temperature":0.2,"steps":12}}})
            ),
        ]
    );
}
#[test]
fn model_provider_stdin_is_bounded_and_removes_only_line_endings() {
    assert_eq!(read_key(" opaque\r\n".as_bytes()).unwrap(), " opaque");
    assert!(read_key("\r\n".as_bytes()).is_err());
    assert!(read_key("x".repeat(65537).as_bytes()).is_err());
}
#[test]
fn model_provider_add_wire_keeps_key_out_of_provider_config() {
    let key = ["opaque", "fixture"].join("-");
    let (method, params) = add_request(
        "demo".into(),
        EndpointKind::Anthropic,
        "https://example.com".into(),
        "slot".into(),
        vec![],
        key.clone(),
    );
    assert_eq!(method, "model_provider.add");
    assert_eq!(params["value"], key);
    assert!(!params["provider"].to_string().contains(&key));
}
