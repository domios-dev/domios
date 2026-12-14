use super::*;
use std::cell::{Cell, RefCell};

type Blocked = BTreeMap<String, RefusalReason>;

fn policy() -> ProviderAccountsConfig {
    let mut policy = ProviderAccountsConfig::default();
    policy.order.push("work".into());
    policy.profiles.insert("work".into(), Default::default());
    policy
}

fn blocked(entries: &[(&str, RefusalReason)]) -> Blocked {
    entries
        .iter()
        .map(|(id, reason)| ((*id).to_owned(), reason.clone()))
        .collect()
}

fn at_limit(resets_at_ms: u64) -> RefusalReason {
    RefusalReason::AtLimit {
        resets_at_ms: Some(resets_at_ms),
    }
}

/// Chooses with credentials that never changed outside Domios.
fn choose_unchanged(
    explicit: bool,
    starting: &str,
    when: WhenSignedOut,
    entries: &[(&str, RefusalReason)],
) -> Result<String, (String, RefusalReason)> {
    choose(
        &policy(),
        starting,
        explicit,
        when,
        || blocked(entries),
        |_| {},
    )
    .unwrap()
}

#[test]
fn a_signed_out_account_opens_for_an_owner_and_is_refused_for_the_background() {
    use RefusalReason::SignedOut;
    let all = [(IMPLICIT_ACCOUNT, SignedOut), ("work", SignedOut)];
    for explicit in [false, true] {
        assert_eq!(
            choose_unchanged(explicit, "work", WhenSignedOut::OpenTab, &all),
            Ok("work".into())
        );
        assert!(matches!(
            choose_unchanged(explicit, "work", WhenSignedOut::Refuse, &all),
            Err((_, SignedOut))
        ));
    }
    // An eligible account still comes first, unless the owner named the signed-out one.
    let usual = [(IMPLICIT_ACCOUNT, SignedOut)];
    assert_eq!(
        choose_unchanged(false, IMPLICIT_ACCOUNT, WhenSignedOut::OpenTab, &usual),
        Ok("work".into())
    );
    assert_eq!(
        choose_unchanged(true, IMPLICIT_ACCOUNT, WhenSignedOut::OpenTab, &usual),
        Ok(IMPLICIT_ACCOUNT.into())
    );
}

#[test]
fn limits_and_removal_refuse_every_launch_with_their_own_reason() {
    for when in [WhenSignedOut::OpenTab, WhenSignedOut::Refuse] {
        assert_eq!(
            choose_unchanged(
                false,
                IMPLICIT_ACCOUNT,
                when,
                &[(IMPLICIT_ACCOUNT, at_limit(9)), ("work", at_limit(4))],
            ),
            Err(("work".into(), at_limit(4)))
        );
        assert_eq!(
            choose_unchanged(true, "work", when, &[("work", RefusalReason::Removing)]),
            Err(("work".into(), RefusalReason::Removing))
        );
    }
}

#[test]
fn a_remembered_signed_out_state_is_read_again_before_it_decides() {
    for when in [WhenSignedOut::OpenTab, WhenSignedOut::Refuse] {
        let remembered = RefCell::new(blocked(&[
            (IMPLICIT_ACCOUNT, RefusalReason::SignedOut),
            ("work", at_limit(4)),
        ]));
        let checks = Cell::new(0);
        let choice = choose(
            &policy(),
            IMPLICIT_ACCOUNT,
            false,
            when,
            || remembered.borrow().clone(),
            |account| {
                checks.set(checks.get() + 1);
                remembered.borrow_mut().remove(account);
            },
        )
        .unwrap();
        assert_eq!(choice, Ok(IMPLICIT_ACCOUNT.into()));
        assert_eq!(checks.get(), 1);
    }
}

#[test]
fn an_account_found_signed_in_but_at_its_limit_is_not_opened_for_sign_in() {
    let reason = RefCell::new(RefusalReason::SignedOut);
    let choice = choose(
        &policy(),
        "work",
        true,
        WhenSignedOut::OpenTab,
        || blocked(&[("work", reason.borrow().clone())]),
        |_| *reason.borrow_mut() = at_limit(4),
    )
    .unwrap();
    assert_eq!(choice, Err(("work".into(), at_limit(4))));
}

#[test]
fn a_hot_path_refuses_without_reading_the_credentials() {
    let choice = choose(
        &policy(),
        IMPLICIT_ACCOUNT,
        true,
        WhenSignedOut::RefuseWithoutWaiting,
        || blocked(&[(IMPLICIT_ACCOUNT, RefusalReason::SignedOut)]),
        |_| panic!("the hot path must not wait for a probe"),
    )
    .unwrap();
    assert_eq!(
        choice,
        Err((IMPLICIT_ACCOUNT.into(), RefusalReason::SignedOut))
    );
}
