use super::*;
use codeterm_plugin::agent_runtime::MAX_RUNTIME_BATCH;

fn context() -> RuntimeContext {
    RuntimeContext {
        epoch: 1,
        binding_nonce: "own-launch".into(),
        thread_id: Some("own-session".into()),
        cwd: "/own".into(),
        claimed_sends: ["head", "member"]
            .into_iter()
            .map(|send| codeterm_plugin::agent_runtime::ClaimedSend {
                send_id: send.into(),
                thread_id: "own-session".into(),
                input: codeterm_plugin::agent_runtime::TurnInput {
                    text: "opaque".into(),
                    attachments: Vec::new(),
                },
            })
            .collect(),
        ..Default::default()
    }
}

#[test]
fn digest_links_follow_bounded_claim_eligibility_and_cannot_reappear_after_retirement() {
    let mut context = context();
    let mut maps = RuntimeMaps::default();
    maps.sync_active_turn(&context);
    maps.remember_digest("head", vec!["member".into()]);
    context
        .claimed_sends
        .retain(|claim| claim.send_id != "head");
    maps.sync_active_turn(&context);
    assert_eq!(maps.take_digest("head"), vec!["member".to_string()]);
    assert!(maps.digest_members("head").is_empty());

    maps.remember_digest("head", vec!["member".into()]);
    maps.forget_input_claim("head");
    assert_eq!(maps.digest_members("head").len(), 1);
    maps.retire_digest_claim("member");
    assert!(maps.digest_members("head").is_empty());
    maps.remember_digest("head", vec!["member".into()]);
    let mut foreign = context.clone();
    foreign.binding_nonce = "other-launch".into();
    maps.retire_digests(&foreign);
    assert_eq!(maps.digest_members("head").len(), 1);
    maps.retire_digests(&context);
    maps.remember_digest("head", vec!["member".into()]);
    assert!(maps.digest_members("head").is_empty());

    context.epoch += 1;
    maps.sync_active_turn(&context);
    let mut previous: Option<String> = None;
    for index in 0..MAX_RUNTIME_BATCH + 1 {
        if let Some(head) = previous.take() {
            maps.retire_digest_claim(&head);
        }
        let head = format!("head-{index}");
        let member = format!("member-{index}");
        context.claimed_sends[0].send_id = member.clone();
        maps.sync_active_turn(&context);
        maps.remember_digest(&head, vec![member]);
        assert_eq!(maps.digest_members.len(), 1);
        previous = Some(head);
    }
    foreign = context.clone();
    foreign.thread_id = Some("other-session".into());
    maps.sync_active_turn(&foreign);
    assert!(maps.digest_members.is_empty());
}
