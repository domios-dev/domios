use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::multiplexer::types::TaskBinding;

fn tab() -> Tab {
    let (mux, id) = MultiplexerState::new();
    mux.get_tab(&id).unwrap().clone()
}

#[test]
fn refusal_separates_an_account_change_from_other_authority() {
    let expected = tab();
    assert!(changed(&expected, &expected).is_empty());

    let mut account = expected.clone();
    account.restorable_launch.account_id = Some("other".into());
    assert_eq!(changed(&expected, &account), [ACCOUNT]);
    assert!(!refusal(&[ACCOUNT]).contains("the account is unchanged"));

    let mut task = expected.clone();
    task.task_binding = Some(TaskBinding::default());
    task.session_binding_nonce = Some("newer".into());
    let names = changed(&expected, &task);
    assert_eq!(names, ["launch nonce", "task"]);
    let message = refusal(&names);
    assert!(message.starts_with("launch_account_source_changed: launch nonce, task changed"));
    assert!(message.contains("the account is unchanged"));
}
