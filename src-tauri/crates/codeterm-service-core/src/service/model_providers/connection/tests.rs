use super::*;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;

fn provider(base_url: String) -> ModelProviderDefinition {
    ModelProviderDefinition {
        id: "demo".into(),
        kind: EndpointKind::OpenaiCompatible,
        base_url,
        models: vec![],
        key_env: None,
        name: None,
        secret_name: None,
    }
}

#[test]
fn model_provider_real_check_authenticates_and_returns_models() {
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/v1", server.local_addr().unwrap());
    let key = ["opaque", "network", "fixture"].join("-");
    let expected = key.clone();
    let serving = std::thread::spawn(move || {
        let (mut stream, _) = server.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut lines = vec![];
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            if line == "\r\n" {
                break;
            }
            lines.push(line);
        }
        assert_eq!(lines[0], "GET /v1/models HTTP/1.1\r\n");
        assert!(lines
            .iter()
            .any(|line| line.trim() == format!("authorization: Bearer {expected}")));
        let body = r#"{"data":[{"id":"local-model"}]}"#;
        write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
    });
    assert_eq!(
        test(&provider(endpoint), &SecretString::from(key)).unwrap(),
        vec!["local-model"]
    );
    serving.join().unwrap();
}

#[test]
fn model_provider_no_auth_check_sends_no_credentials() {
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/v1", server.local_addr().unwrap());
    let serving = std::thread::spawn(move || {
        let (mut stream, _) = server.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            if line == "\r\n" {
                break;
            }
            assert!(!line.to_ascii_lowercase().starts_with("authorization:"));
            assert!(!line.to_ascii_lowercase().starts_with("x-api-key:"));
        }
        let body = r#"{"data":[{"id":"qwen4-35b-a3b"}]}"#;
        write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
    });
    assert_eq!(
        test_no_auth(&provider(endpoint)).unwrap(),
        vec!["qwen4-35b-a3b"]
    );
    serving.join().unwrap();
}

#[test]
fn model_provider_real_check_times_out_without_polling_or_retry() {
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}", server.local_addr().unwrap());
    let (release, wait) = std::sync::mpsc::channel();
    let serving = std::thread::spawn(move || {
        let (stream, _) = server.accept().unwrap();
        wait.recv_timeout(Duration::from_secs(2)).unwrap();
        drop(stream);
    });
    let result = test_with_deadline(
        &provider(endpoint),
        Some(&SecretString::from("opaque")),
        Duration::from_millis(100),
    );
    release.send(()).unwrap();
    serving.join().unwrap();
    assert_eq!(result.unwrap_err(), ModelProviderError::Timeout);
}
#[test]
fn model_provider_model_response_is_typed_and_deduplicated() {
    assert_eq!(
        parse_models(br#"{"data":[{"id":"b"},{"id":"a"},{"id":"b"}]}"#).unwrap(),
        vec!["a", "b"]
    );
    for bytes in [
        br#"{"data":[]}"#.as_slice(),
        br#"{"data":[{"name":"a"}]}"#,
        b"invalid",
    ] {
        assert_eq!(
            parse_models(bytes).unwrap_err(),
            ModelProviderError::InvalidResponse
        );
    }
}
#[test]
fn model_provider_urls_cannot_carry_credentials() {
    for url in [
        "file:///tmp/a",
        "https://user:password@example.com",
        "https://example.com?key=a",
        "https://example.com#key",
    ] {
        assert_eq!(
            validate_url(url).unwrap_err(),
            ModelProviderError::InvalidRequest
        );
    }
    assert!(validate_url("http://127.0.0.1:1234/v1").is_ok());
    assert!(validate_loopback("http://127.0.0.1:1234/v1").is_ok());
    assert!(validate_loopback("https://example.com/v1").is_err());
}
