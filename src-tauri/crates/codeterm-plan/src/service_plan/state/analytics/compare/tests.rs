use std::collections::BTreeMap;

use codeterm_usage::contract::BillingMode;

use super::*;

fn task(id: &str, tags: &[&str], sections: &[&str]) -> CompareTaskMeta {
    CompareTaskMeta {
        task_id: id.into(),
        tags: tags.iter().map(|value| (*value).into()).collect(),
        section_ids: sections.iter().map(|value| (*value).into()).collect(),
    }
}

fn attempt(
    task_id: &str,
    tab_id: &str,
    provider: &str,
    model: &str,
    effort: Option<&str>,
    assigned: u64,
    closed: u64,
) -> CompareAttemptRow {
    CompareAttemptRow {
        task_id: task_id.into(),
        tab_id: tab_id.into(),
        plan_id: Some("pl-compare".into()),
        workspace_id: Some("ws-compare".into()),
        provider: Some(provider.into()),
        model: Some(model.into()),
        reasoning_effort: effort.map(str::to_string),
        actual_reasoning_effort: effort.map(str::to_string),
        role: Some("worker".into()),
        assigned_at: Some(assigned),
        closed_at: Some(closed),
        reported_at: None,
    }
}

fn tokens(
    task_id: &str,
    tab_id: &str,
    provider: &str,
    model: &str,
    input: u64,
    output: u64,
) -> CompareTokenRow {
    CompareTokenRow {
        task_id: task_id.into(),
        tab_id: tab_id.into(),
        provider: provider.into(),
        model: Some(model.into()),
        role: Some("worker".into()),
        input_tokens: input,
        output_tokens: output,
    }
}

fn quota(provider: &str, weekly: Option<f32>, mode: BillingMode) -> ProviderCompareQuota {
    ProviderCompareQuota {
        provider: provider.into(),
        weekly_pct: weekly,
        billing_mode: mode,
    }
}

fn query(fairness: FairnessMode, class: Option<TaskClassKey>) -> CompareQuery {
    CompareQuery {
        fairness,
        task_class: class,
        filters: CompareFilters::default(),
    }
}

fn window(grok_tokens: u64) -> BTreeMap<String, u64> {
    let mut map = BTreeMap::new();
    map.insert("grok".into(), grok_tokens);
    map
}

#[test]
fn compare_single_task_multi_cell_emits_task_card_rows() {
    let tasks = [task("task_a", &["work:backend"], &["sec_v0"])];
    let attempts = [
        attempt(
            "task_a",
            "tab-high",
            "grok",
            "grok-4.5",
            Some("high"),
            1_000,
            1_000 + 120_000,
        ),
        attempt(
            "task_a",
            "tab-low",
            "grok",
            "grok-4.5",
            Some("low"),
            2_000,
            2_000 + 60_000,
        ),
        attempt(
            "task_a",
            "tab-high-2",
            "grok",
            "grok-4.5",
            Some("high"),
            3_000,
            3_000 + 180_000,
        ),
    ];
    let token_rows = [
        tokens("task_a", "tab-high", "grok", "grok-4.5", 100, 40),
        tokens("task_a", "tab-low", "grok", "grok-4.5", 50, 20),
        tokens("task_a", "tab-high-2", "grok", "grok-4.5", 80, 30),
    ];
    let quotas = [quota("grok", Some(40.0), BillingMode::Subscription)];
    let window_tokens = window(500);
    let q = query(FairnessMode::SameTaskId, None);
    let snapshot = project_compare(&CompareInput {
        query: &q,
        tasks: &tasks,
        attempts: &attempts,
        tokens: &token_rows,
        quotas: &quotas,
        window_provider_tokens: &window_tokens,
    })
    .unwrap();

    assert_eq!(snapshot.task_cards.len(), 1);
    let card = &snapshot.task_cards[0];
    assert_eq!(card.task_id, "task_a");
    assert_eq!(card.rows.len(), 2);

    let high = card
        .rows
        .iter()
        .find(|row| row.cell.effort.as_deref() == Some("high"))
        .unwrap();
    assert_eq!(high.metrics.rounds, 2);
    assert_eq!(high.metrics.tokens_in, 180);
    assert_eq!(high.metrics.tokens_out, 70);
    assert!((high.metrics.minutes - 5.0).abs() < f64::EPSILON);
    assert!(matches!(
        high.metrics.quota_share,
        QuotaShareMetric::Value { .. }
    ));
    assert!(matches!(
        high.metrics.money,
        MoneyMetric::Empty {
            reason: MoneyEmptyReason::SubscriptionBilling
        }
    ));

    let low = card
        .rows
        .iter()
        .find(|row| row.cell.effort.as_deref() == Some("low"))
        .unwrap();
    assert_eq!(low.metrics.rounds, 1);
    assert_eq!(low.metrics.tokens_in, 50);
    assert_eq!(low.metrics.tokens_out, 20);
}

#[test]
fn compare_subscription_leaves_money_empty_and_n_below_three_unranked() {
    let tasks = [task("t1", &["cls"], &[]), task("t2", &["cls"], &[])];
    let attempts = [
        attempt("t1", "a1", "grok", "m", Some("high"), 0, 60_000),
        attempt("t2", "a2", "grok", "m", Some("high"), 0, 120_000),
    ];
    let token_rows = [
        tokens("t1", "a1", "grok", "m", 10, 5),
        tokens("t2", "a2", "grok", "m", 20, 5),
    ];
    let quotas = [quota("grok", Some(25.0), BillingMode::Subscription)];
    let window_tokens = window(100);
    let q = query(
        FairnessMode::SameTaskClass,
        Some(TaskClassKey::Tag("cls".into())),
    );
    let snapshot = project_compare(&CompareInput {
        query: &q,
        tasks: &tasks,
        attempts: &attempts,
        tokens: &token_rows,
        quotas: &quotas,
        window_provider_tokens: &window_tokens,
    })
    .unwrap();

    assert_eq!(snapshot.task_cards.len(), 2);
    assert!(snapshot.task_cards.iter().all(|card| {
        card.rows.iter().all(|row| {
            matches!(
                row.metrics.money,
                MoneyMetric::Empty {
                    reason: MoneyEmptyReason::SubscriptionBilling
                }
            )
        })
    }));

    assert_eq!(snapshot.cell_summaries.len(), 1);
    let summary = &snapshot.cell_summaries[0];
    assert_eq!(summary.n, 2);
    assert!(!summary.ranked);
    assert_eq!(summary.rank, None);
    assert_eq!(summary.rounds.n, 2);
    assert_eq!(summary.rounds.median, 1.0);
    assert_eq!(summary.minutes.median, 1.0);
    assert_eq!(summary.minutes.p75, 2.0);
    assert!(matches!(
        summary.money,
        MoneyMetric::Empty {
            reason: MoneyEmptyReason::SubscriptionBilling
        }
    ));
}

#[test]
fn compare_missing_weekly_pct_leaves_quota_share_empty() {
    let tasks = [task("t1", &[], &[])];
    let attempts = [attempt("t1", "a1", "grok", "m", Some("low"), 0, 60_000)];
    let token_rows = [tokens("t1", "a1", "grok", "m", 10, 5)];
    let quotas = [quota("grok", None, BillingMode::Subscription)];
    let window_tokens = window(100);
    let q = query(FairnessMode::SameTaskId, None);
    let snapshot = project_compare(&CompareInput {
        query: &q,
        tasks: &tasks,
        attempts: &attempts,
        tokens: &token_rows,
        quotas: &quotas,
        window_provider_tokens: &window_tokens,
    })
    .unwrap();
    let row = &snapshot.task_cards[0].rows[0];
    assert!(matches!(
        row.metrics.quota_share,
        QuotaShareMetric::Empty {
            reason: QuotaShareEmptyReason::WeeklyPctMissing
        }
    ));
}

#[test]
fn compare_ranks_only_cells_with_at_least_three_tasks() {
    let tasks = [
        task("t1", &["cls"], &[]),
        task("t2", &["cls"], &[]),
        task("t3", &["cls"], &[]),
        task("t4", &["cls"], &[]),
    ];
    let mut attempts = Vec::new();
    let mut token_rows = Vec::new();
    for (index, task_id) in ["t1", "t2", "t3", "t4"].into_iter().enumerate() {
        let high_tab = format!("h{index}");
        attempts.push(attempt(
            task_id,
            &high_tab,
            "grok",
            "m",
            Some("high"),
            0,
            60_000 * (index as u64 + 1),
        ));
        token_rows.push(tokens(task_id, &high_tab, "grok", "m", 10, 5));
        if index < 2 {
            let low_tab = format!("l{index}");
            attempts.push(attempt(
                task_id,
                &low_tab,
                "grok",
                "m",
                Some("low"),
                0,
                30_000,
            ));
            token_rows.push(tokens(task_id, &low_tab, "grok", "m", 4, 1));
        }
    }
    let quotas = [quota("grok", Some(50.0), BillingMode::Api)];
    let window_tokens = window(200);
    let q = query(
        FairnessMode::SameTaskClass,
        Some(TaskClassKey::Tag("cls".into())),
    );
    let snapshot = project_compare(&CompareInput {
        query: &q,
        tasks: &tasks,
        attempts: &attempts,
        tokens: &token_rows,
        quotas: &quotas,
        window_provider_tokens: &window_tokens,
    })
    .unwrap();

    let high = snapshot
        .cell_summaries
        .iter()
        .find(|row| row.cell.effort.as_deref() == Some("high"))
        .unwrap();
    assert_eq!(high.n, 4);
    assert!(high.ranked);
    assert_eq!(high.rank, Some(1));

    let low = snapshot
        .cell_summaries
        .iter()
        .find(|row| row.cell.effort.as_deref() == Some("low"))
        .unwrap();
    assert_eq!(low.n, 2);
    assert!(!low.ranked);
    assert_eq!(low.rank, None);

    assert!(matches!(
        high.money,
        MoneyMetric::Empty {
            reason: MoneyEmptyReason::RatePathMissing
        }
    ));
}

#[test]
fn compare_same_task_class_excludes_cross_class_and_refuses_empty_mix() {
    let tasks = [
        task("keep", &["backend"], &["sec_a"]),
        task("drop", &["frontend"], &["sec_b"]),
    ];
    let attempts = [
        attempt("keep", "k1", "grok", "m", Some("high"), 0, 60_000),
        attempt("drop", "d1", "grok", "m", Some("high"), 0, 60_000),
    ];
    let token_rows = [
        tokens("keep", "k1", "grok", "m", 10, 1),
        tokens("drop", "d1", "grok", "m", 10, 1),
    ];
    let quotas = [quota("grok", Some(10.0), BillingMode::Unknown)];
    let window_tokens = window(50);
    let q = query(
        FairnessMode::SameTaskClass,
        Some(TaskClassKey::Tag("backend".into())),
    );
    let snapshot = project_compare(&CompareInput {
        query: &q,
        tasks: &tasks,
        attempts: &attempts,
        tokens: &token_rows,
        quotas: &quotas,
        window_provider_tokens: &window_tokens,
    })
    .unwrap();
    assert_eq!(snapshot.task_cards.len(), 1);
    assert_eq!(snapshot.task_cards[0].task_id, "keep");

    let foreign_only = [task("drop", &["frontend"], &["sec_b"])];
    let err = project_compare(&CompareInput {
        query: &q,
        tasks: &foreign_only,
        attempts: &attempts,
        tokens: &token_rows,
        quotas: &quotas,
        window_provider_tokens: &window_tokens,
    })
    .unwrap_err();
    assert_eq!(err.error, CompareRefusalKind::CrossClassMix);

    let missing_class = query(FairnessMode::SameTaskClass, None);
    let err = project_compare(&CompareInput {
        query: &missing_class,
        tasks: &tasks,
        attempts: &attempts,
        tokens: &token_rows,
        quotas: &quotas,
        window_provider_tokens: &window_tokens,
    })
    .unwrap_err();
    assert_eq!(err.error, CompareRefusalKind::FairnessClassRequired);
}
