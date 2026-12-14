use super::*;
use crate::service::agent_runtime::engine::sync_fixture::{
    sdk_subscription_general_fixture, RUNTIME_FIXTURE_SOURCE,
};
use serde_json::json;

fn reported(mode: &str, subject: Option<&str>, key: Option<&str>) -> Value {
    json!({
        "billingMode": mode, "billingSubject": subject, "declinableKey": key,
        "cliAuth": "authenticated", "sdkAuth": "authorized", "allowedForInference": true,
    })
}

#[test]
fn an_answer_is_about_one_account_and_one_key() {
    let asked = reported("api", Some("person+key1"), Some("key1"));
    let answer = |method: &str, keep| BillingAnswer {
        method: method.into(),
        binding: binding_for(&asked, keep),
    };
    let use_key = answer("api", false);
    let keep_sign_in = answer("subscription", true);
    let next_key = reported("api", Some("person+key2"), Some("key2"));
    let key_set_aside = reported("subscription", None, Some("key1"));
    for (answer, authority, confirmed) in [
        (&use_key, &asked, Some("api")),
        (&use_key, &next_key, None),
        (&keep_sign_in, &key_set_aside, Some("subscription")),
        (&keep_sign_in, &next_key, Some("subscription")),
    ] {
        assert_eq!(
            confirmed_for(Some(answer), Some(authority)).as_deref(),
            confirmed,
            "{answer:?} {authority}"
        );
    }
}

#[test]
fn only_a_tab_that_waits_for_the_question_takes_an_answer_from_another_tab() {
    let (_fixture, tab, _peer, _cleanup) = sdk_subscription_general_fixture(RUNTIME_FIXTURE_SOURCE);
    let session = engine::for_tab(&tab).unwrap();
    assert!(!waits_for_answer(&session));
    session.login.lock().auth_authority.as_mut().unwrap()["billingConfirmationRequired"] =
        true.into();
    assert!(waits_for_answer(&session));
}
