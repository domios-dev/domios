use super::*;
use serde_json::json;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

#[tokio::test]
async fn compact_sends_absolute_expiry_and_accepts_legacy_success() {
    let (host, peer) = tokio::io::duplex(8192);
    let (read, write) = tokio::io::split(host);
    let client = rpc::Client::attach(read, write);
    let limit = Duration::from_secs(30);
    let deadline = Instant::now() + Duration::from_secs(3);
    let wall_before = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    let call = RpcCall {
        target: None,
        method: "session/compact".into(),
        params: json!({"threadId":"own"}),
    };
    let send = request(&client, &call, Arc::new(|| Ok(())), limit, deadline, "tab");
    let respond = async {
        let mut peer = BufReader::new(peer);
        let mut line = String::new();
        peer.read_line(&mut line).await.unwrap();
        let request: Value = serde_json::from_str(&line).unwrap();
        let params = &request["params"];
        assert_eq!(params["threadId"], "own");
        let expiry = u128::from(params["hostCompactExpiresAtMs"].as_u64().unwrap());
        assert!(expiry > wall_before.as_millis());
        assert!(expiry <= wall_before.as_millis() + 3_000);
        assert!(params.get("hostCompactOperationId").is_none());
        let response = json!({"id":request["id"],"result":{"ok":true,"compacted":true}});
        peer.write_all(format!("{response}\n").as_bytes())
            .await
            .unwrap();
    };
    let (reply, ()) = tokio::join!(send, respond);
    assert_eq!(reply.unwrap().unwrap(), json!({"ok":true,"compacted":true}));
}
