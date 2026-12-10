//! `domios plugin <id> <verb> --mesh PEER`: the same RPC, answered by the peer.

use crate::mesh_cli::rpc::MeshRpcClient;
use crate::mesh_cli::{with_answering_peer, AnsweringPeer};
use serde_json::Value;

pub(crate) fn handle_pass(client: &mut MeshRpcClient, json: bool, parts: Vec<String>) {
    let wants_json_text = parts
        .iter()
        .take_while(|part| part.as_str() != "--")
        .any(|part| part == "--json");
    // No `sessionId`: a local tab or worker id names nothing on the peer.
    let result = super::pass_request(parts)
        .and_then(|(method, params)| super::send_pass(client, &method, params));
    let value = match result {
        Ok(value) => value,
        Err(error) => crate::cmd::print::fail(
            1,
            format!("plugin verb on mesh peer '{}': {error}", client.target()),
        ),
    };
    let peer = client.answered_by();
    if json {
        let value = with_answering_peer(value, peer);
        println!("{}", crate::cmd::output::encode(&value).unwrap());
        return;
    }
    if let Some(peer) = peer {
        eprintln!("answered by {} ({})", peer.instance_name, peer.short_id());
    }
    if wants_json_text {
        super::print_human(&stamp_result_text(value, peer));
    } else {
        super::print_human(&value);
    }
}

// A verb's own `--json` is a plugin argument, so the peer identity has to travel
// inside the JSON text the plugin returns.
fn stamp_result_text(mut value: Value, peer: Option<&AnsweringPeer>) -> Value {
    let stamped = value["result"]
        .as_str()
        .and_then(|text| serde_json::from_str::<Value>(text).ok())
        .filter(Value::is_object)
        .map(|object| with_answering_peer(object, peer).to_string());
    if let Some(text) = stamped {
        value["result"] = text.into();
    }
    value
}
