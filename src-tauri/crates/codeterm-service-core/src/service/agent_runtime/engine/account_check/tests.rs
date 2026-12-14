use super::*;

async fn lead(checks: &Checks, folder: &str) -> Lead {
    match join(checks.clone(), "account".into(), folder.into()).await {
        Entry::Lead(lead) => lead,
        Entry::Shared(answer) => panic!("expected to check, got {answer}"),
    }
}

async fn shared(checks: &Checks, folder: &str) -> Value {
    match join(checks.clone(), "account".into(), folder.into()).await {
        Entry::Shared(answer) => answer,
        Entry::Lead(_) => panic!("expected another tab's answer"),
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
    let (waiting, ()) = tokio::join!(join(checks.clone(), "account".into(), "d".into()), async {
        tokio::task::yield_now().await;
        leads
            .pop()
            .unwrap()
            .finish(Some(&json!({"cliAuth": "authenticated"})));
    },);
    let Entry::Lead(next) = waiting else {
        panic!("a free place starts the next check");
    };
    leads.push(next);
    let (answer, _other) = tokio::join!(shared(&checks, "e"), async {
        tokio::task::yield_now().await;
        drop(leads.pop());
    });
    assert_eq!(answer, failed());
    // Another account never waits for this one.
    assert!(matches!(
        join(checks.clone(), "other".into(), "a".into()).await,
        Entry::Lead(_)
    ));
}
