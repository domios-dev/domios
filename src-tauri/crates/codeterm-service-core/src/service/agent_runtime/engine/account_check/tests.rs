use super::*;

async fn enter_as(checks: &Checks, folder: &str, tab: &str) -> Option<Entry> {
    join(checks.clone(), "account".into(), folder.into(), tab.into()).await
}

async fn lead(checks: &Checks, folder: &str) -> Lead {
    match enter_as(checks, folder, "lead").await {
        Some(Entry::Lead(lead)) => lead.begin(),
        _ => panic!("expected to check"),
    }
}

async fn shared(checks: &Checks, folder: &str) -> Value {
    match enter_as(checks, folder, "other").await {
        Some(Entry::Shared(answer)) => answer,
        _ => panic!("expected another tab's answer"),
    }
}

#[tokio::test]
async fn tabs_that_start_together_share_one_check_and_its_answer() {
    let checks = Checks::default();
    let first = lead(&checks, "folder").await;
    let answer = json!({"cliAuth": "authenticated"});
    let ((), answers) = tokio::join!(
        async {
            tokio::task::yield_now().await;
            first.finish(Some(&answer));
        },
        futures_util::future::join_all((0..8).map(|_| shared(&checks, "folder"))),
    );
    assert_eq!(answers, vec![answer; 8]);
    assert!(checks.0.lock().is_empty());
    // A finished check is never reused for a later send.
    lead(&checks, "folder").await;
}

#[tokio::test]
async fn a_check_that_hangs_or_fails_frees_every_waiting_tab_and_the_next_one_checks_again() {
    let checks = Checks::default();
    for unread in [None, Some(json!({"cliAuth": "unknown"}))] {
        let first = lead(&checks, "folder").await;
        let ((), answers) = tokio::join!(
            async {
                tokio::task::yield_now().await;
                match unread {
                    Some(unread) => first.finish(Some(&unread)),
                    None => drop(first),
                }
            },
            futures_util::future::join_all((0..8).map(|_| shared(&checks, "folder"))),
        );
        assert_eq!(answers, vec![failed(); 8]);
        lead(&checks, "folder")
            .await
            .finish(Some(&json!({"cliAuth": "authenticated"})));
    }
}

#[tokio::test]
async fn folders_check_a_few_at_a_time_and_a_failure_frees_the_line() {
    let checks = Checks::default();
    let mut leads = Vec::new();
    for folder in ["a", "b", "c"] {
        leads.push(lead(&checks, folder).await);
    }
    let (waiting, ()) = tokio::join!(enter_as(&checks, "d", "lead"), async {
        tokio::task::yield_now().await;
        leads
            .pop()
            .unwrap()
            .finish(Some(&json!({"cliAuth": "authenticated"})));
    },);
    let Some(Entry::Lead(next)) = waiting else {
        panic!("a free place starts the next check");
    };
    leads.push(next.begin());
    let (answer, _other) = tokio::join!(shared(&checks, "e"), async {
        tokio::task::yield_now().await;
        drop(leads.pop());
    });
    assert_eq!(answer, failed());
    // Another account never waits for this one.
    assert!(matches!(
        join(checks.clone(), "other".into(), "a".into(), "lead".into()).await,
        Some(Entry::Lead(_))
    ));
}

#[tokio::test]
async fn a_tab_closed_while_it_waits_is_no_failure_for_the_others() {
    let checks = Checks::default();
    let answer = json!({"cliAuth": "authenticated"});
    // Ready to check, but closed before it began: the next waiting tab checks instead.
    let Some(Entry::Lead(closed)) = enter_as(&checks, "folder", "closed").await else {
        panic!("the first tab checks");
    };
    let (next, ()) = tokio::join!(enter_as(&checks, "folder", "next"), async {
        tokio::task::yield_now().await;
        drop(closed);
    });
    assert!(matches!(next, Some(Entry::Lead(_))));
    drop(next);

    // Closed in the line for a place: the tab behind it still gets its turn.
    let mut leads = Vec::new();
    for folder in ["a", "b", "c"] {
        leads.push(lead(&checks, folder).await);
    }
    let mut closed = Box::pin(enter_as(&checks, "d", "closed"));
    assert!(futures_util::poll!(&mut closed).is_pending());
    let mut behind = Box::pin(enter_as(&checks, "e", "behind"));
    assert!(futures_util::poll!(&mut behind).is_pending());
    drop(closed);
    assert!(futures_util::poll!(&mut behind).is_pending());
    leads.pop().unwrap().finish(Some(&answer));
    assert!(matches!(behind.await, Some(Entry::Lead(_))));
}

#[tokio::test]
async fn a_tab_never_waits_for_its_own_check() {
    let checks = Checks::default();
    let _first = lead(&checks, "folder").await;
    assert!(enter_as(&checks, "folder", "lead").await.is_none());
}
