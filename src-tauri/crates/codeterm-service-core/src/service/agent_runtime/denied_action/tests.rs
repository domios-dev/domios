use super::*;
use crate::service::agent_runtime::engine::sync_fixture;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

const CONTROL: &str = r#"
module.exports = {
  runtimePlan(ctx, op) {
    return {action:{kind:'request',call:{method:'fixture/control',params:op}},state:null};
  },
  runtimeResponse(ctx, op, state, reply) {
    if (reply.kind === 'error') return {kind:'refused',reason:{code:'provider_refused',message:reply.error.message},beforeAcceptance:true};
    return {kind:'complete',result:{kind:'done'},events:[]};
  },
  runtimeReduce() { return {state:null,events:[]}; }
};
"#;

fn row(input: Value) -> ChatMsg {
    ChatMsg {
        id: "row".into(),
        kind: "system".into(),
        system_subtype: Some("action_denied".into()),
        tool_input: Some(input),
        ..ChatMsg::default()
    }
}

fn request(tab: &str, message_id: &str) -> Request {
    let session = engine::for_tab(tab).unwrap();
    let context = session.context.lock();
    Request {
        action: Action::ApproveDenied,
        thread_id: context.thread_id.clone().unwrap(),
        binding_nonce: context.binding_nonce.clone(),
        epoch: context.epoch,
        message_id: message_id.into(),
    }
}

#[test]
fn the_client_names_a_row_and_cannot_bring_its_own_approval() {
    let mut value = json!({"action":"approveDenied","threadId":"root","bindingNonce":"nonce",
        "epoch":3,"messageId":"row"});
    assert!(serde_json::from_value::<Request>(value.clone()).is_ok());
    value["approval"] = json!({});
    assert!(serde_json::from_value::<Request>(value).is_err());
}

#[test]
fn a_row_gives_its_approval_once_and_only_a_refusal_gives_it_back() {
    let approval = json!({"threadId":"child","event":{"id":"review","status":"denied"}});
    let mut denied = row(json!({"title":"opaque","approval":approval}));
    assert_eq!(claim(&mut denied), Ok(approval.clone()));
    assert_eq!(claim(&mut denied), Err(ALREADY));
    settle(&mut denied, true);
    assert_eq!(claim(&mut denied), Ok(approval));
    settle(&mut denied, false);
    assert_eq!(claim(&mut denied), Err(ALREADY));
    assert_eq!(denied.tool_input.as_ref().unwrap()["unconfirmed"], true);

    assert_eq!(claim(&mut row(json!({"title":"opaque"}))), Err(GONE));
    let mut other = row(json!({"approval":{}}));
    other.system_subtype = Some("other".into());
    assert_eq!(claim(&mut other), Err(GONE));
}

#[tokio::test]
async fn two_windows_reach_the_agent_once_with_the_hosts_own_description() {
    let (fixture, tab, peer, _cleanup) = sync_fixture::runtime_fixture_with(CONTROL);
    let session = engine::for_tab(&tab).unwrap();
    let approval = json!({"threadId":"child","event":{"id":"review"}});
    session
        .cache
        .lock()
        .reconcile_live(row(json!({"title":"opaque","approval":approval})), 1);
    assert_eq!(
        operate(&fixture.service, &tab, request(&tab, "missing")).await,
        Err(GONE.into())
    );

    let mut peer = BufReader::new(peer);
    for (reply, accepted) in [
        (json!({"error":{"code":-32602,"message":"opaque"}}), false),
        (json!({"result":{}}), true),
    ] {
        let server = async {
            let mut line = String::new();
            tokio::time::timeout(std::time::Duration::from_secs(5), peer.read_line(&mut line))
                .await
                .expect("approveDenied request must reach the agent")
                .unwrap();
            let sent: Value = serde_json::from_str(&line).unwrap();
            let mut reply = reply;
            reply["id"] = sent["id"].clone();
            peer.get_mut()
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .unwrap();
            sent
        };
        let (first, sent) = tokio::join!(
            operate(&fixture.service, &tab, request(&tab, "row")),
            server
        );
        assert_eq!(sent["params"]["value"]["approval"], approval);
        if accepted {
            assert!(first.is_ok(), "{first:?}");
        } else {
            assert_eq!(
                first,
                Err(RuntimeFailure::Refused("opaque".into()).to_string())
            );
        }
    }
    assert_eq!(
        operate(&fixture.service, &tab, request(&tab, "row")).await,
        Err(ALREADY.into())
    );
}
