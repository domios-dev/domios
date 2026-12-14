use super::project::overview_fold::{inaccurate_units, jev_unit_splits, owner_unit_bounces};
use super::*;
use std::collections::{BTreeMap, BTreeSet};

const MINUTE_MS: u64 = 60_000;

#[allow(clippy::too_many_arguments)]
fn fact(
    provider: &str,
    model: &str,
    effort: &str,
    role: &str,
    workspace: &str,
    plan: &str,
    unit: &str,
    turns: u64,
    stamp: Option<f64>,
) -> TokenAggregateRow {
    TokenAggregateRow {
        bucket: 0,
        provider: provider.into(),
        model: Some(model.into()),
        workspace_id: Some(workspace.into()),
        team_id: Some("team-1".into()),
        plan_id: Some(plan.into()),
        role: Some(role.into()),
        effort: Some(effort.into()),
        work_unit_id: Some(unit.into()),
        quota_stamped_turns: if stamp.is_some() { turns } else { 0 },
        quota_pct_sum: stamp.unwrap_or(0.0) * turns as f64,
        quota_stamped_tokens: if stamp.is_some() { turns * 110 } else { 0 },
        duration_ms: turns * MINUTE_MS,
        turns,
        input_tokens: turns * 100,
        uncached_input_tokens: turns * 40,
        output_tokens: turns * 10,
        fact_ts_ms: Vec::new(),
    }
}

fn fixture() -> Vec<TokenAggregateRow> {
    vec![
        fact(
            "prov-a",
            "m1",
            "high",
            "worker",
            "ws-1",
            "pl-team",
            "u1",
            2,
            Some(10.0),
        ),
        fact(
            "prov-a",
            "m1",
            "low",
            "worker",
            "ws-1",
            "pl-team",
            "u1",
            1,
            Some(10.0),
        ),
        fact(
            "prov-a",
            "m1",
            "high",
            "worker",
            "ws-1",
            "pl-team",
            "u2",
            3,
            Some(20.0),
        ),
        fact(
            "prov-a",
            "m2",
            "high",
            "planner",
            "ws-2",
            "pl-solo",
            "u3",
            2,
            Some(20.0),
        ),
        fact(
            "prov-b", "m3", "medium", "worker", "ws-1", "pl-team", "u4", 4, None,
        ),
    ]
}

fn project_facts(
    group_by: AnalyticsGroupBy,
    rows: Vec<TokenAggregateRow>,
    fold: Option<TaskFoldInput<'_>>,
) -> AnalyticsSnapshot {
    let ledger = recorded(
        coverage_from(Some(START), Some(START), Some(START)),
        rows,
        Vec::new(),
    );
    let buckets = buckets();
    let directory = directory();
    project_snapshot(&ProjectionInput {
        query: &query(group_by),
        buckets: &buckets,
        directory: &directory,
        ledger: &ledger,
        allowance: &[],
        now: NOW,
        task_fold: fold,
    })
    .expect("an in-scope query projects")
}

fn walk(rows: &[GroupRow], visit: &mut impl FnMut(&GroupRow)) {
    for row in rows {
        visit(row);
        walk(&row.children, visit);
    }
}

fn unit_minutes(row: &GroupRow) -> f64 {
    let metrics = row
        .task_metrics
        .as_ref()
        .expect("a node with turns has units");
    metrics.mean_minutes_per_task * metrics.tasks as f64
}

const ALL_GROUPS: [AnalyticsGroupBy; 6] = [
    AnalyticsGroupBy::ProviderModel,
    AnalyticsGroupBy::Role,
    AnalyticsGroupBy::Workspace,
    AnalyticsGroupBy::Team,
    AnalyticsGroupBy::Plan,
    AnalyticsGroupBy::TaskKind,
];

#[test]
fn overview_parents_equal_the_sum_of_their_children_for_every_group_by() {
    for group_by in ALL_GROUPS {
        let snapshot = project_facts(group_by, fixture(), None);
        let blocks = &snapshot.tokens;
        walk(&blocks.groups, &mut |row| {
            let metrics = row.task_metrics.as_ref().expect("every node has units");
            assert!(
                metrics.mean_minutes_per_task > 0.0,
                "time follows the turns"
            );
            if row.children.is_empty() {
                return;
            }
            let sum = |pick: fn(&Totals) -> u64| -> u64 {
                row.children.iter().map(|child| pick(&child.totals)).sum()
            };
            assert_eq!(sum(|t| t.turns), row.totals.turns);
            assert_eq!(sum(|t| t.new_input), row.totals.new_input);
            assert_eq!(sum(|t| t.generated), row.totals.generated);
            assert_eq!(sum(|t| t.read_from_cache), row.totals.read_from_cache);
            let child_minutes: f64 = row.children.iter().map(unit_minutes).sum();
            assert!((child_minutes - unit_minutes(row)).abs() < 1e-9);
            let child_tasks: u64 = row
                .children
                .iter()
                .map(|child| child.task_metrics.as_ref().unwrap().tasks)
                .sum();
            let largest = row
                .children
                .iter()
                .map(|child| child.task_metrics.as_ref().unwrap().tasks)
                .max()
                .unwrap();
            assert!(metrics.tasks <= child_tasks && metrics.tasks >= largest);
            assert!(row.key.reason != Some(KeyReason::EffortNotReported));
        });
        let overall: u64 = blocks.groups.iter().map(|row| row.totals.turns).sum();
        assert_eq!(blocks.totals.map(|totals| totals.turns), Some(overall));
        assert!(!blocks.normalized_groups.is_empty());
    }
}

#[test]
fn overview_n_counts_a_unit_once_per_node_even_across_efforts() {
    let snapshot = project_facts(AnalyticsGroupBy::ProviderModel, fixture(), None);
    let provider_a = &snapshot.tokens.groups[0];
    assert_eq!(provider_a.key.id.as_deref(), Some("prov-a"));
    let tasks = |row: &GroupRow| row.task_metrics.as_ref().unwrap().tasks;
    assert_eq!(tasks(provider_a), 3, "u1, u2, u3");
    let m1 = provider_a
        .children
        .iter()
        .find(|row| row.key.id.as_deref() == Some("m1"))
        .unwrap();
    assert_eq!(tasks(m1), 2, "u1 ran under two efforts but counts once");
    let leaf_tasks: Vec<_> = m1.children.iter().map(tasks).collect();
    assert_eq!(
        leaf_tasks.iter().sum::<u64>(),
        3,
        "u1 counts per effort leaf"
    );
    let high = m1
        .children
        .iter()
        .find(|row| row.key.id.as_deref() == Some("high"))
        .unwrap();
    let metrics = high.task_metrics.as_ref().unwrap();
    assert_eq!(
        metrics.median_rounds_per_task, 2.5,
        "median of u1's 2 and u2's 3 rounds"
    );
    assert!((metrics.mean_minutes_per_task - 2.5).abs() < 1e-9);
    assert_eq!(metrics.rounds_total, 5, "u1's 2 and u2's 3 rounds sum");
    assert!(
        (metrics.minutes_total - metrics.mean_minutes_per_task * metrics.tasks as f64).abs() < 1e-9
    );
}

#[test]
fn overview_side_session_response_adds_tokens_but_no_task_to_its_model() {
    let rows = vec![
        fact(
            "prov-a",
            "opus",
            "high",
            "orchestrator",
            "ws-1",
            "pl-team",
            "u1",
            3,
            None,
        ),
        fact(
            "prov-a",
            "haiku",
            "high",
            "orchestrator",
            "ws-1",
            "pl-team",
            "u1",
            1,
            None,
        ),
    ];
    let snapshot = project_facts(AnalyticsGroupBy::ProviderModel, rows, None);
    let provider = &snapshot.tokens.groups[0];
    assert_eq!(provider.task_metrics.as_ref().unwrap().tasks, 1);
    assert_eq!(
        provider.totals.turns, 4,
        "the side response keeps its tokens"
    );
    let side = provider
        .children
        .iter()
        .find(|row| row.key.id.as_deref() == Some("haiku"))
        .unwrap();
    assert!(
        side.task_metrics.is_none(),
        "no phantom task for the side model"
    );
    assert_eq!(side.totals.turns, 1);
}

#[test]
fn overview_role_labels_share_one_mapping() {
    assert_eq!(role_label("general_agent"), "Main");
    assert_eq!(role_label("cartographer"), "Cartographer");
}

#[test]
fn overview_quota_uses_stamped_facts_and_reports_coverage() {
    let snapshot = project_facts(AnalyticsGroupBy::ProviderModel, fixture(), None);
    let quota = |provider: &str| {
        snapshot
            .tokens
            .groups
            .iter()
            .find(|row| row.key.id.as_deref() == Some(provider))
            .and_then(|row| row.task_metrics.as_ref())
            .map(|metrics| metrics.median_quota_per_task)
    };
    assert!(matches!(quota("prov-a"), Some(Some(share)) if share > 0.0));
    let coverage = |provider: &str| {
        snapshot
            .tokens
            .groups
            .iter()
            .find(|row| row.key.id.as_deref() == Some(provider))
            .and_then(|row| row.task_metrics.as_ref())
            .map(|metrics| metrics.quota_coverage)
    };
    assert_eq!(coverage("prov-a"), Some(1.0));
    assert_eq!(coverage("prov-b"), Some(0.0));
    let total = |provider: &str| {
        snapshot
            .tokens
            .groups
            .iter()
            .find(|row| row.key.id.as_deref() == Some(provider))
            .and_then(|row| row.task_metrics.as_ref())
            .map(|metrics| metrics.quota_total)
    };
    assert!(matches!(total("prov-a"), Some(Some(sum)) if sum > 0.0));
    assert_eq!(total("prov-b"), Some(None), "no stamped fact: no total");
    assert_eq!(
        quota("prov-b"),
        Some(None),
        "coverage zero stays unknown, never a zero share"
    );

    let mut rows = fixture();
    rows[3].quota_stamped_turns = 0;
    rows[3].quota_pct_sum = 0.0;
    rows[3].quota_stamped_tokens = 0;
    let snapshot = project_facts(AnalyticsGroupBy::ProviderModel, rows, None);
    let provider_a = &snapshot.tokens.groups[0];
    let provider_metrics = provider_a.task_metrics.as_ref().unwrap();
    assert!(provider_metrics.median_quota_per_task.is_some());
    assert!(provider_metrics.quota_coverage > 0.0 && provider_metrics.quota_coverage < 1.0);
    let m1 = provider_a
        .children
        .iter()
        .find(|row| row.key.id.as_deref() == Some("m1"))
        .unwrap();
    assert!(m1
        .task_metrics
        .as_ref()
        .unwrap()
        .median_quota_per_task
        .is_some());
}

#[test]
fn overview_ignores_rows_without_a_unit_for_n_but_keeps_their_volume() {
    let mut rows = fixture();
    rows[4].work_unit_id = None;
    let snapshot = project_facts(AnalyticsGroupBy::ProviderModel, rows, None);
    let provider_b = snapshot
        .tokens
        .groups
        .iter()
        .find(|row| row.key.id.as_deref() == Some("prov-b"))
        .unwrap();
    assert_eq!(provider_b.totals.turns, 4);
    assert!(provider_b.task_metrics.is_none());
}

fn bounce(task: &str) -> BounceTaskRow {
    BounceTaskRow {
        task_id: task.into(),
        role: Some("orchestrator".into()),
        provider: "prov-a".into(),
        work_unit_id: Some(task.into()),
        ..Default::default()
    }
}

fn minus(unit: &str) -> QualityMinusRow {
    QualityMinusRow {
        provider: "prov-a".into(),
        work_unit_id: Some(unit.into()),
        ..Default::default()
    }
}

#[test]
fn first_pass_ok_counts_each_missed_unit_once() {
    // u1 bounced twice and self-minused, u2 self-minus only, u3 clean, u4 bounce only.
    let bounces = [bounce("u1"), bounce("u1"), bounce("u4")];
    let minuses = [minus("u1"), minus("u2")];
    let kinds = BTreeMap::new();
    let fold = TaskFoldInput {
        bounces: &bounces,
        owner_units: &[],
        quality_minuses: &minuses,
        task_kinds: &kinds,
        use_jev: false,
    };
    let snapshot = project_facts(AnalyticsGroupBy::ProviderModel, fixture(), Some(fold));
    let metrics = |id: &str| {
        snapshot
            .tokens
            .groups
            .iter()
            .find(|row| row.key.id.as_deref() == Some(id))
            .and_then(|row| row.task_metrics.clone())
            .unwrap()
    };
    let a = metrics("prov-a");
    assert_eq!((a.tasks, a.first_pass_ok), (3, 1));
    let b = metrics("prov-b");
    assert_eq!((b.tasks, b.first_pass_ok), (1, 0));
}

#[test]
fn first_pass_ok_equals_tasks_without_misses() {
    let snapshot = project_facts(AnalyticsGroupBy::ProviderModel, fixture(), None);
    let a = snapshot.tokens.groups[0].task_metrics.as_ref().unwrap();
    assert_eq!(a.first_pass_ok, a.tasks);
}

#[test]
fn task_kind_groups_by_work_tag_then_model_then_effort() {
    let mut rows = fixture();
    rows.push(fact(
        "prov-a",
        "m1",
        "high",
        "general_agent",
        "ws-1",
        "pl-team",
        "tab:t1",
        1,
        None,
    ));
    let kinds = BTreeMap::from([
        ("u1".to_string(), "backend".to_string()),
        ("u2".to_string(), "backend".to_string()),
        ("u3".to_string(), "docs".to_string()),
    ]);
    let fold = TaskFoldInput {
        bounces: &[],
        owner_units: &[],
        quality_minuses: &[],
        task_kinds: &kinds,
        use_jev: false,
    };
    let snapshot = project_facts(AnalyticsGroupBy::TaskKind, rows, Some(fold));
    let kind = |id: &str| {
        snapshot
            .tokens
            .groups
            .iter()
            .find(|row| row.key.id.as_deref() == Some(id))
            .unwrap_or_else(|| panic!("kind {id} present"))
    };
    let backend = kind("backend");
    assert_eq!(backend.key.dimension, Dimension::TaskKind);
    assert_eq!(backend.task_metrics.as_ref().unwrap().tasks, 2);
    assert_eq!(backend.children[0].key.dimension, Dimension::Model);
    assert_eq!(
        backend.children[0].children[0].key.dimension,
        Dimension::Effort
    );
    assert_eq!(kind("docs").task_metrics.as_ref().unwrap().tasks, 1);
    // u4 (no tag) and the tab unit share the unset cohort.
    assert_eq!(kind("unset").task_metrics.as_ref().unwrap().tasks, 2);
}

#[test]
fn work_kind_reads_only_the_validated_work_tag() {
    let tags = |list: &[&str]| list.iter().map(|t| t.to_string()).collect::<Vec<_>>();
    assert_eq!(
        work_kind_from_tags(&tags(&["area:plan", "work:backend"])),
        Some("backend".into())
    );
    assert_eq!(
        work_kind_from_tags(&tags(&["work:nonsense", "topic"])),
        None
    );
    assert_eq!(work_kind_from_tags(&tags(&["area:plan"])), None);
}

fn signal(
    id: &str,
    tab: &str,
    ts: u64,
    unit: &str,
    continuity: Option<TaskContinuity>,
    bounce: bool,
) -> OwnerMessageUnit {
    OwnerMessageUnit {
        unit_id: format!("owner:{id}"),
        tab_id: tab.into(),
        role: Some("orchestrator".into()),
        ts,
        work_unit_id: Some(unit.into()),
        jev_judgment: continuity.map(|continuity| JevUnitJudgment {
            bounce: Some(bounce),
            continuity: Some(continuity),
        }),
        ..Default::default()
    }
}

fn keys(set: BTreeSet<String>) -> Vec<String> {
    set.into_iter().collect()
}

#[test]
fn agent_boundary_alone_charges_nothing_without_jev() {
    let units = [
        signal("1", "t", 1, "u1", Some(TaskContinuity::New), true),
        signal("2", "t", 2, "u2", None, false),
    ];
    assert!(owner_unit_bounces(&units, false).is_empty());
}

#[test]
fn jev_bounce_alone_lands_on_the_split_unit() {
    let units = [
        signal("1", "t", 1, "u1", Some(TaskContinuity::New), false),
        signal("2", "t", 2, "u1", Some(TaskContinuity::New), true),
    ];
    assert_eq!(keys(owner_unit_bounces(&units, true)), ["u1#jev:owner:2"]);
}

#[test]
fn jev_same_without_agent_open_continues_the_previous_unit() {
    let units = [
        signal("1", "t", 1, "u1", Some(TaskContinuity::New), false),
        signal("2", "t", 2, "u1", Some(TaskContinuity::Same), true),
    ];
    assert_eq!(keys(owner_unit_bounces(&units, true)), ["u1"]);
}

#[test]
fn jev_same_never_merges_away_an_agent_opened_unit() {
    // Signal 2 arrived after the agent opened u2; Jev Same must not fold u2 into u1,
    // and a later signal continuing u2 targets u2.
    let units = [
        signal("1", "t", 1, "u1", Some(TaskContinuity::New), false),
        signal("2", "t", 2, "u2", Some(TaskContinuity::Same), false),
        signal("3", "t", 3, "u2", Some(TaskContinuity::Same), true),
    ];
    assert_eq!(keys(owner_unit_bounces(&units, true)), ["u2"]);
}

#[test]
fn agent_and_jev_agreeing_on_a_boundary_count_one_unit() {
    let units = [
        signal("1", "t", 1, "u1", Some(TaskContinuity::New), false),
        signal("2", "t", 2, "u2", Some(TaskContinuity::New), true),
    ];
    assert_eq!(keys(owner_unit_bounces(&units, true)), ["u2"]);
}

#[test]
fn agent_minus_and_jev_bounce_on_one_unit_count_once() {
    let units = [signal("1", "t", 1, "u1", Some(TaskContinuity::New), true)];
    let minuses = [minus("u1")];
    let kinds = BTreeMap::new();
    let fold = TaskFoldInput {
        bounces: &[],
        owner_units: &units,
        quality_minuses: &minuses,
        task_kinds: &kinds,
        use_jev: true,
    };
    assert_eq!(keys(inaccurate_units(&fold)), ["u1"]);
}

fn split_keys(units: &[OwnerMessageUnit], use_jev: bool) -> Vec<(u64, String)> {
    jev_unit_splits(units, use_jev)
        .into_iter()
        .map(|split| (split.at_ms, split.key))
        .collect()
}

#[test]
fn jev_new_splits_the_agent_unit_at_the_signal_time() {
    let units = [
        signal("1", "t", 10, "u1", Some(TaskContinuity::New), false),
        signal("2", "t", 20, "u1", Some(TaskContinuity::New), false),
        signal("3", "t", 30, "u1", Some(TaskContinuity::Same), false),
    ];
    assert_eq!(
        split_keys(&units, true),
        [(20_000, "u1#jev:owner:2".to_string())]
    );
}

#[test]
fn jev_off_or_agent_open_never_splits() {
    let units = [
        signal("1", "t", 10, "u1", Some(TaskContinuity::New), false),
        signal("2", "t", 20, "u1", Some(TaskContinuity::New), false),
    ];
    assert!(split_keys(&units, false).is_empty());
    let opened = [
        signal("1", "t", 10, "u1", Some(TaskContinuity::New), false),
        signal("2", "t", 20, "u2", Some(TaskContinuity::New), false),
        signal("3", "t", 30, "u2", Some(TaskContinuity::Same), false),
    ];
    assert!(split_keys(&opened, true).is_empty());
}

#[test]
fn minus_after_a_split_lands_on_the_derived_unit_once() {
    let units = [
        signal("1", "t", 10, "u1", Some(TaskContinuity::New), false),
        signal("2", "t", 20, "u1", Some(TaskContinuity::New), true),
    ];
    let mut late = minus("u1");
    late.tab_id = "t".into();
    late.ts = 25;
    let mut early = minus("u1");
    early.tab_id = "t".into();
    early.ts = 15;
    let minuses = [late, early];
    let kinds = BTreeMap::new();
    let fold = TaskFoldInput {
        bounces: &[],
        owner_units: &units,
        quality_minuses: &minuses,
        task_kinds: &kinds,
        use_jev: true,
    };
    assert_eq!(keys(inaccurate_units(&fold)), ["u1", "u1#jev:owner:2"]);
}

#[test]
fn split_units_add_tasks_and_keep_row_totals_equal_to_the_sum() {
    let rows = vec![
        fact(
            "prov-a",
            "m1",
            "high",
            "orchestrator",
            "ws-1",
            "pl",
            "u1",
            2,
            Some(10.0),
        ),
        fact(
            "prov-a",
            "m1",
            "high",
            "orchestrator",
            "ws-1",
            "pl",
            "u1#jev:owner:2",
            3,
            Some(20.0),
        ),
    ];
    let one = project_facts(AnalyticsGroupBy::ProviderModel, rows[..1].to_vec(), None);
    let both = project_facts(AnalyticsGroupBy::ProviderModel, rows, None);
    let before = one.tokens.groups[0].task_metrics.clone().unwrap();
    let after = both.tokens.groups[0].task_metrics.clone().unwrap();
    assert_eq!((before.tasks, before.rounds_total), (1, 2));
    assert_eq!((after.tasks, after.rounds_total), (2, 5));
    assert_eq!(both.tokens.groups[0].totals.turns, 5);
    assert!((after.minutes_total - 5.0).abs() < 1e-9);
}

fn unit_with_facts(ts_ms: &[u64]) -> super::project::overview_fold::UnitAcc {
    let mut acc = super::project::overview_fold::UnitAcc::default();
    let mut row = fact("p", "m", "high", "worker", "ws", "pl", "u", 1, None);
    row.fact_ts_ms = ts_ms.to_vec();
    acc.add_row(&row, &BTreeMap::new());
    acc
}

#[test]
fn series_buckets_stack_by_the_active_group_by_root() {
    let kinds = BTreeMap::from([
        ("u1".to_string(), "backend".to_string()),
        ("u3".to_string(), "docs".to_string()),
    ]);
    let fold = TaskFoldInput {
        bounces: &[],
        owner_units: &[],
        quality_minuses: &[],
        task_kinds: &kinds,
        use_jev: false,
    };
    for group_by in ALL_GROUPS {
        let task_fold = (group_by == AnalyticsGroupBy::TaskKind).then_some(fold);
        let snapshot = project_facts(group_by, fixture(), task_fold);
        let roots: BTreeSet<&GroupKey> =
            snapshot.tokens.groups.iter().map(|row| &row.key).collect();
        assert!(!roots.is_empty(), "{group_by:?} has Breakdown tops");
        let mut seen = BTreeSet::new();
        for bucket in &snapshot.tokens.series {
            let Some(totals) = bucket.totals else {
                assert!(bucket.groups.is_empty());
                continue;
            };
            let mut sum = Totals::default();
            for group in &bucket.groups {
                assert!(
                    roots.contains(&group.key),
                    "{group_by:?} series key matches a tokens.groups root"
                );
                seen.insert(&group.key);
                sum.new_input = sum.new_input.saturating_add(group.totals.new_input);
                sum.generated = sum.generated.saturating_add(group.totals.generated);
                sum.read_from_cache = sum
                    .read_from_cache
                    .saturating_add(group.totals.read_from_cache);
                sum.turns = sum.turns.saturating_add(group.totals.turns);
            }
            assert_eq!(
                sum, totals,
                "{group_by:?} series segments sum to the bucket"
            );
        }
        assert_eq!(seen, roots, "{group_by:?} series covers every root");
    }
}

#[test]
fn wall_minutes_median_skips_idle_gaps_and_single_fact_units() {
    use super::project::overview_fold::metrics_from_units;
    let min = MINUTE_MS;
    let mut units = BTreeMap::new();
    // 3 min of work, a 30 min owner wait (not counted), then 2 more minutes: 5.
    units.insert(
        "a".to_string(),
        unit_with_facts(&[0, 3 * min, 33 * min, 35 * min]),
    );
    // 1 min span.
    units.insert("b".to_string(), unit_with_facts(&[10 * min, 11 * min]));
    // One fact has no span: skipped, never a zero that drags the median down.
    units.insert("c".to_string(), unit_with_facts(&[50 * min]));
    let metrics = metrics_from_units(&units, 3, &BTreeSet::new());
    assert_eq!(
        metrics.median_wall_minutes_per_task,
        Some(3.0),
        "median of 5 and 1"
    );
    assert!(
        (metrics.mean_minutes_per_task - 1.0).abs() < 1e-9,
        "model time unchanged"
    );

    let only_single: BTreeMap<_, _> = [("c".to_string(), unit_with_facts(&[7]))].into();
    assert_eq!(
        metrics_from_units(&only_single, 1, &BTreeSet::new()).median_wall_minutes_per_task,
        None
    );
    let none = metrics_from_units(&BTreeMap::new(), 0, &BTreeSet::new());
    assert_eq!(none.median_wall_minutes_per_task, None);
}
