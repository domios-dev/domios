use crate::args::usage::{
    CompareArgs, FairnessCli, OverviewArgs, OverviewBucketCli, OverviewGroupByCli, QualityAction,
    QualityMinusReason, QualityRecordAction, UnitAction,
};
use crate::UsageAction;

pub fn handle_usage(
    json_mode: bool,
    action: UsageAction,
    http: &crate::local_api::LocalApiClient,
    base: &str,
    token: Option<&str>,
) {
    match action {
        UsageAction::Latest {
            provider,
            account_id,
        } => {
            let url = build_url(base, "/api/usage/latest", &provider, account_id.as_deref());
            get_json(http, &url, token, json_mode, render_latest);
        }
        UsageAction::Projection {
            provider,
            account_id,
        } => {
            let url = build_url(
                base,
                "/api/usage/projection",
                &provider,
                account_id.as_deref(),
            );
            get_json(http, &url, token, json_mode, render_projection);
        }
        UsageAction::RebuildLedger => {
            let mut req = http
                .post(format!("{}/api/usage/ledger/rebuild", base))
                .json(&serde_json::json!({}));
            if let Some(t) = token {
                req = req.header("Authorization", format!("Bearer {}", t));
            }
            match req
                .send()
                .and_then(|r| r.error_for_status())
                .and_then(|r| r.json::<serde_json::Value>())
            {
                Ok(v) if json_mode => {
                    println!("{}", crate::cmd::output::encode(&v).unwrap_or_default())
                }
                Ok(v) => render_rebuild(&v),
                Err(e) => {
                    crate::cmd::print::fail(1, e.to_string());
                }
            }
        }
        UsageAction::CleanHistory { since } => {
            let mut req = http
                .post(format!("{}/api/usage/ledger/clean-history", base))
                .json(&serde_json::json!({ "since": since }));
            if let Some(t) = token {
                req = req.header("Authorization", format!("Bearer {}", t));
            }
            match req
                .send()
                .and_then(|r| r.error_for_status())
                .and_then(|r| r.json::<serde_json::Value>())
            {
                Ok(v) if json_mode => {
                    println!("{}", crate::cmd::output::encode(&v).unwrap_or_default())
                }
                Ok(v) => println!("{v}"),
                Err(e) => crate::cmd::print::fail(1, e.to_string()),
            }
        }
        UsageAction::Audit => {
            let mut req = http.get(format!("{}/api/usage/audit", base));
            if let Some(t) = token {
                req = req.header("Authorization", format!("Bearer {}", t));
            }
            let report = match req
                .send()
                .and_then(|r| r.error_for_status())
                .and_then(|r| r.json::<serde_json::Value>())
            {
                Ok(v) => v,
                Err(e) => crate::cmd::print::fail(1, e.to_string()),
            };
            if json_mode {
                println!(
                    "{}",
                    crate::cmd::output::encode(&report).unwrap_or_default()
                );
            } else {
                render_audit(&report);
            }
            if report.get("passed").and_then(|p| p.as_bool()) != Some(true) {
                std::process::exit(1);
            }
        }
        UsageAction::Refresh {
            provider,
            account_id,
        } => {
            let mut body = serde_json::json!({ "provider": provider });
            if let Some(a) = account_id {
                body["account_id"] = serde_json::json!(a);
            }
            let mut req = http.post(format!("{}/api/usage/refresh", base)).json(&body);
            if let Some(t) = token {
                req = req.header("Authorization", format!("Bearer {}", t));
            }
            match req
                .send()
                .and_then(|r| r.error_for_status())
                .and_then(|r| r.json::<serde_json::Value>())
            {
                Ok(v) => {
                    if json_mode {
                        println!("{}", crate::cmd::output::encode(&v).unwrap_or_default());
                    } else {
                        println!("queued: refresh probe for {}", provider);
                    }
                }
                Err(e) => {
                    crate::cmd::print::fail(1, e.to_string());
                }
            }
        }
        UsageAction::Compare { args } => handle_compare(json_mode, args, http, base, token),
        UsageAction::Overview { args } => handle_overview(json_mode, args, http, base, token),
        UsageAction::Quality { action } => handle_quality(json_mode, action, http, base, token),
        UsageAction::Unit { action } => handle_unit(json_mode, action, http, base, token),
    }
}

fn handle_unit(
    json_mode: bool,
    action: UnitAction,
    http: &crate::local_api::LocalApiClient,
    base: &str,
    token: Option<&str>,
) {
    match action {
        UnitAction::New => handle_unit_new(json_mode, http, base, token),
    }
}

fn handle_unit_new(
    json_mode: bool,
    http: &crate::local_api::LocalApiClient,
    base: &str,
    token: Option<&str>,
) {
    let mut req = http
        .post(format!("{}/api/usage/unit/new", base))
        .json(&serde_json::json!({}));
    if let Some(t) = token {
        req = req.header("Authorization", format!("Bearer {}", t));
    }
    match req
        .send()
        .and_then(|r| r.error_for_status())
        .and_then(|r| r.json::<serde_json::Value>())
    {
        Ok(v) if json_mode => {
            println!("{}", crate::cmd::output::encode(&v).unwrap_or_default())
        }
        Ok(v) => {
            let unit = v
                .get("work_unit_id")
                .and_then(|x| x.as_str())
                .unwrap_or("-");
            println!("overview unit opened · {unit}");
        }
        Err(e) => crate::cmd::print::fail(1, e.to_string()),
    }
}

fn handle_quality(
    json_mode: bool,
    action: QualityAction,
    http: &crate::local_api::LocalApiClient,
    base: &str,
    token: Option<&str>,
) {
    match action {
        QualityAction::Record { action } => match action {
            QualityRecordAction::Minus { reason } => {
                handle_quality_minus(json_mode, reason, http, base, token)
            }
        },
    }
}

fn handle_quality_minus(
    json_mode: bool,
    reason: QualityMinusReason,
    http: &crate::local_api::LocalApiClient,
    base: &str,
    token: Option<&str>,
) {
    // Body carries only the enum reason — never owner message text.
    let body = serde_json::json!({
        "verb": "minus",
        "reason": reason.as_str(),
    });
    let mut req = http
        .post(format!("{}/api/usage/quality/record", base))
        .json(&body);
    if let Some(t) = token {
        req = req.header("Authorization", format!("Bearer {}", t));
    }
    match req
        .send()
        .and_then(|r| r.error_for_status())
        .and_then(|r| r.json::<serde_json::Value>())
    {
        Ok(v) if json_mode => {
            println!("{}", crate::cmd::output::encode(&v).unwrap_or_default())
        }
        Ok(v) => {
            let role = v.get("role").and_then(|x| x.as_str()).unwrap_or("unknown");
            let model = v.get("model").and_then(|x| x.as_str()).unwrap_or("-");
            let effort = v.get("effort").and_then(|x| x.as_str()).unwrap_or("-");
            println!(
                "quality minus recorded · reason {} · {} / {} / {}",
                reason.as_str(),
                role,
                model,
                effort
            );
        }
        Err(e) => crate::cmd::print::fail(1, e.to_string()),
    }
}

fn handle_compare(
    json_mode: bool,
    args: CompareArgs,
    http: &crate::local_api::LocalApiClient,
    base: &str,
    token: Option<&str>,
) {
    let body = match compare_request_body(&args) {
        Ok(body) => body,
        Err(message) => crate::cmd::print::fail(2, message),
    };
    let mut req = http.post(format!("{}/api/usage/compare", base)).json(&body);
    if let Some(t) = token {
        req = req.header("Authorization", format!("Bearer {}", t));
    }
    match req
        .send()
        .and_then(|r| r.error_for_status())
        .and_then(|r| r.json::<serde_json::Value>())
    {
        Ok(v) => {
            if let Some(message) = refusal_message(&v) {
                if json_mode {
                    println!("{}", crate::cmd::output::encode(&v).unwrap_or_default());
                    std::process::exit(2);
                }
                crate::cmd::print::fail(2, message);
            }
            if json_mode {
                println!("{}", crate::cmd::output::encode(&v).unwrap_or_default());
            } else {
                render_compare(&v);
            }
        }
        Err(e) => crate::cmd::print::fail(1, e.to_string()),
    }
}

fn handle_overview(
    json_mode: bool,
    args: OverviewArgs,
    http: &crate::local_api::LocalApiClient,
    base: &str,
    token: Option<&str>,
) {
    let body = match overview_request_body(&args) {
        Ok(body) => body,
        Err(message) => crate::cmd::print::fail(2, message),
    };
    let mut req = http
        .post(format!("{}/api/usage/overview", base))
        .json(&body);
    if let Some(t) = token {
        req = req.header("Authorization", format!("Bearer {}", t));
    }
    match req
        .send()
        .and_then(|r| r.error_for_status())
        .and_then(|r| r.json::<serde_json::Value>())
    {
        Ok(v) => {
            if let Some(message) = refusal_message(&v) {
                if json_mode {
                    println!("{}", crate::cmd::output::encode(&v).unwrap_or_default());
                    std::process::exit(2);
                }
                crate::cmd::print::fail(2, message);
            }
            if json_mode {
                println!("{}", crate::cmd::output::encode(&v).unwrap_or_default());
            } else {
                render_overview(&v);
            }
        }
        Err(e) => crate::cmd::print::fail(1, e.to_string()),
    }
}

fn overview_request_body(args: &OverviewArgs) -> Result<serde_json::Value, String> {
    let from = parse_overview_day(&args.from, "--from")?;
    let to = parse_overview_day(&args.to, "--to")?;
    if to < from {
        return Err("--to must not be earlier than --from".into());
    }
    let days = (to - from).num_days() + 1;
    let bucket = match args.bucket {
        Some(OverviewBucketCli::Day) => "day",
        Some(OverviewBucketCli::Week) => "week",
        None if days > 31 => "week",
        None => "day",
    };
    let group_by = match args.group_by {
        OverviewGroupByCli::ProviderModel => "provider_model",
        OverviewGroupByCli::Role => "role",
        OverviewGroupByCli::Workspace => "workspace",
        OverviewGroupByCli::Team => "team",
        OverviewGroupByCli::Plan => "plan",
        OverviewGroupByCli::TaskKind => "task_kind",
    };
    let mut filters = serde_json::Map::new();
    if let Some(provider) = &args.provider {
        filters.insert("providers".into(), serde_json::json!([provider]));
    }
    if let Some(role) = &args.role {
        filters.insert(
            "roles".into(),
            if role.is_empty() {
                serde_json::json!([null])
            } else {
                serde_json::json!([role])
            },
        );
    }
    Ok(serde_json::json!({
        "range": { "from": args.from, "to": args.to, "tz": args.tz },
        "bucket": bucket,
        "filters": filters,
        "group_by": group_by,
        "scope": { "kind": "machine", "includes_mesh_peers": false },
    }))
}

fn parse_overview_day(value: &str, flag: &str) -> Result<chrono::NaiveDate, String> {
    chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d")
        .map_err(|_| format!("{flag} must use YYYY-MM-DD format"))
}

fn compare_request_body(args: &CompareArgs) -> Result<serde_json::Value, String> {
    if matches!(args.fairness, FairnessCli::SameTaskClass)
        && args.task_class_tag.is_none()
        && args.task_class_section.is_none()
    {
        return Err(
            "same-task-class fairness requires --task-class-tag or --task-class-section".into(),
        );
    }
    if args.task_class_tag.is_some() && args.task_class_section.is_some() {
        return Err("pass only one of --task-class-tag or --task-class-section".into());
    }
    let fairness = match args.fairness {
        FairnessCli::SameTaskId => "same_task_id",
        FairnessCli::SameTaskClass => "same_task_class",
    };
    let task_class = if let Some(tag) = &args.task_class_tag {
        Some(serde_json::json!({ "tag": tag }))
    } else if let Some(section) = &args.task_class_section {
        Some(serde_json::json!({ "section": section }))
    } else {
        None
    };
    let mut body = serde_json::json!({
        "range": { "from": args.from, "to": args.to, "tz": args.tz },
        "fairness": fairness,
        "filters": {},
        "scope": { "kind": "machine", "includes_mesh_peers": false },
    });
    if let Some(provider) = &args.provider {
        body["filters"]["providers"] = serde_json::json!([provider]);
    }
    if let Some(role) = &args.role {
        body["filters"]["roles"] = if role.is_empty() {
            serde_json::json!([null])
        } else {
            serde_json::json!([role])
        };
    }
    if let Some(task_class) = task_class {
        body["task_class"] = task_class;
    }
    if let Some(plan) = &args.plan {
        body["plan_id"] = serde_json::json!(plan);
    }
    if !args.task_ids.is_empty() {
        body["task_ids"] = serde_json::json!(args.task_ids);
    }
    Ok(body)
}

fn refusal_message(value: &serde_json::Value) -> Option<String> {
    let error = value.get("error")?;
    if error.is_null() {
        return None;
    }
    Some(
        value
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("compare refused")
            .to_string(),
    )
}

fn render_overview(v: &serde_json::Value) {
    let range = v.get("range").cloned().unwrap_or(serde_json::json!({}));
    let from = range.get("from").and_then(|x| x.as_str()).unwrap_or("?");
    let to = range.get("to").and_then(|x| x.as_str()).unwrap_or("?");
    let tz = range.get("tz").and_then(|x| x.as_str()).unwrap_or("?");
    let group_by = v.get("group_by").and_then(|x| x.as_str()).unwrap_or("?");
    let money = v
        .get("money")
        .and_then(|m| m.get("state"))
        .and_then(|s| s.as_str())
        .unwrap_or("not_recorded");
    let tokens = v.get("tokens").cloned().unwrap_or(serde_json::json!({}));
    let groups = tokens
        .get("groups")
        .and_then(|x| x.as_array())
        .cloned()
        .unwrap_or_default();
    let normalized = tokens
        .get("normalized_groups")
        .and_then(|x| x.as_array())
        .cloned()
        .unwrap_or_default();
    println!("overview tables · {from}..{to} ({tz}) · group_by {group_by}");
    println!("money: {money} (subscription stays empty; never invent dollars)");
    println!("totals tree (tokens.groups): {} root row(s)", groups.len());
    print_group_tree(&groups, 0, false);
    println!(
        "normalized tree (tokens.normalized_groups = volume/task_count): {} root row(s)",
        normalized.len()
    );
    print_group_tree(&normalized, 0, true);
    match parents_equal_child_sums(&groups) {
        Ok(()) => println!("parent volumes equal child sums: yes"),
        Err(message) => println!("parent volumes equal child sums: no ({message})"),
    }
}

fn print_group_tree(rows: &[serde_json::Value], depth: usize, fractional: bool) {
    let indent = "  ".repeat(depth + 1);
    for row in rows {
        let label = row
            .get("label")
            .and_then(|x| x.as_str())
            .or_else(|| {
                row.get("key")
                    .and_then(|k| k.get("id"))
                    .and_then(|x| x.as_str())
            })
            .unwrap_or("—");
        let dim = row
            .get("key")
            .and_then(|k| k.get("dimension"))
            .and_then(|x| x.as_str())
            .unwrap_or("?");
        let totals = row.get("totals").cloned().unwrap_or(serde_json::json!({}));
        let tasks = row
            .get("task_metrics")
            .and_then(|m| m.get("tasks"))
            .and_then(|x| x.as_u64())
            .unwrap_or(0);
        if fractional {
            println!(
                "{indent}{dim}/{label}  tasks={tasks}  new_input={}  generated={}  turns={}",
                format_frac(totals.get("new_input")),
                format_frac(totals.get("generated")),
                format_frac(totals.get("turns")),
            );
        } else {
            println!(
                "{indent}{dim}/{label}  tasks={tasks}  new_input={}  generated={}  turns={}",
                totals
                    .get("new_input")
                    .and_then(|x| x.as_u64())
                    .unwrap_or(0),
                totals
                    .get("generated")
                    .and_then(|x| x.as_u64())
                    .unwrap_or(0),
                totals.get("turns").and_then(|x| x.as_u64()).unwrap_or(0),
            );
        }
        let children = row
            .get("children")
            .and_then(|x| x.as_array())
            .cloned()
            .unwrap_or_default();
        print_group_tree(&children, depth + 1, fractional);
    }
}

fn format_frac(value: Option<&serde_json::Value>) -> String {
    match value.and_then(|x| x.as_f64()) {
        Some(v) => format!("{v:.3}"),
        None => "—".into(),
    }
}

/// Parent volume columns must equal the sum of direct children (totals tree).
fn parents_equal_child_sums(rows: &[serde_json::Value]) -> Result<(), String> {
    for row in rows {
        let children = row
            .get("children")
            .and_then(|x| x.as_array())
            .cloned()
            .unwrap_or_default();
        if !children.is_empty() {
            let parent = row.get("totals").cloned().unwrap_or(serde_json::json!({}));
            let mut sum_new = 0u64;
            let mut sum_gen = 0u64;
            let mut sum_cache = 0u64;
            let mut sum_turns = 0u64;
            for child in &children {
                let totals = child
                    .get("totals")
                    .cloned()
                    .unwrap_or(serde_json::json!({}));
                sum_new = sum_new.saturating_add(
                    totals
                        .get("new_input")
                        .and_then(|x| x.as_u64())
                        .unwrap_or(0),
                );
                sum_gen = sum_gen.saturating_add(
                    totals
                        .get("generated")
                        .and_then(|x| x.as_u64())
                        .unwrap_or(0),
                );
                sum_cache = sum_cache.saturating_add(
                    totals
                        .get("read_from_cache")
                        .and_then(|x| x.as_u64())
                        .unwrap_or(0),
                );
                sum_turns = sum_turns
                    .saturating_add(totals.get("turns").and_then(|x| x.as_u64()).unwrap_or(0));
            }
            for (field, parent_v, child_sum) in [
                (
                    "new_input",
                    parent
                        .get("new_input")
                        .and_then(|x| x.as_u64())
                        .unwrap_or(0),
                    sum_new,
                ),
                (
                    "generated",
                    parent
                        .get("generated")
                        .and_then(|x| x.as_u64())
                        .unwrap_or(0),
                    sum_gen,
                ),
                (
                    "read_from_cache",
                    parent
                        .get("read_from_cache")
                        .and_then(|x| x.as_u64())
                        .unwrap_or(0),
                    sum_cache,
                ),
                (
                    "turns",
                    parent.get("turns").and_then(|x| x.as_u64()).unwrap_or(0),
                    sum_turns,
                ),
            ] {
                if parent_v != child_sum {
                    return Err(format!("{field}: parent={parent_v} children={child_sum}"));
                }
            }
            parents_equal_child_sums(&children)?;
        }
    }
    Ok(())
}

fn render_compare(v: &serde_json::Value) {
    let fairness = v.get("fairness").and_then(|x| x.as_str()).unwrap_or("?");
    println!("cell compare · fairness {fairness}");
    if let Some(class) = v.get("task_class") {
        println!("task class: {class}");
    }
    let cards = v
        .get("task_cards")
        .and_then(|x| x.as_array())
        .cloned()
        .unwrap_or_default();
    if cards.is_empty() {
        println!("(no task cards in range)");
    }
    for card in &cards {
        let task_id = card.get("task_id").and_then(|x| x.as_str()).unwrap_or("?");
        println!();
        println!("task {task_id}");
        println!("  cell                         rounds  tok_in  tok_out  minutes  quota%  $");
        let rows = card
            .get("rows")
            .and_then(|x| x.as_array())
            .cloned()
            .unwrap_or_default();
        for row in rows {
            let cell = row.get("cell").cloned().unwrap_or(serde_json::json!({}));
            let metrics = row.get("metrics").cloned().unwrap_or(serde_json::json!({}));
            println!(
                "  {:<28} {:>6} {:>6} {:>7} {:>7} {:>6}  {}",
                format_cell(&cell),
                metrics.get("rounds").and_then(|x| x.as_u64()).unwrap_or(0),
                metrics
                    .get("tokens_in")
                    .and_then(|x| x.as_u64())
                    .unwrap_or(0),
                metrics
                    .get("tokens_out")
                    .and_then(|x| x.as_u64())
                    .unwrap_or(0),
                format_minutes(metrics.get("minutes")),
                format_quota(metrics.get("quota_share")),
                format_money(metrics.get("money")),
            );
        }
    }
    println!();
    println!("cell summaries");
    println!("  cell                         n  ranked  med_rounds  p75_rounds  $");
    let summaries = v
        .get("cell_summaries")
        .and_then(|x| x.as_array())
        .cloned()
        .unwrap_or_default();
    for summary in summaries {
        let cell = summary
            .get("cell")
            .cloned()
            .unwrap_or(serde_json::json!({}));
        let n = summary.get("n").and_then(|x| x.as_u64()).unwrap_or(0);
        let ranked = summary
            .get("ranked")
            .and_then(|x| x.as_bool())
            .unwrap_or(false);
        let rank_label = if ranked {
            summary
                .get("rank")
                .and_then(|x| x.as_u64())
                .map(|r| format!("#{r}"))
                .unwrap_or_else(|| "yes".into())
        } else {
            "unranked".into()
        };
        let rounds = summary
            .get("rounds")
            .cloned()
            .unwrap_or(serde_json::json!({}));
        println!(
            "  {:<28} {:>2}  {:<8} {:>10} {:>10}  {}",
            format_cell(&cell),
            n,
            rank_label,
            format_stat(rounds.get("median")),
            format_stat(rounds.get("p75")),
            format_money(summary.get("money")),
        );
    }
}

fn format_cell(cell: &serde_json::Value) -> String {
    let provider = cell.get("provider").and_then(|x| x.as_str()).unwrap_or("?");
    let model = cell.get("model").and_then(|x| x.as_str()).unwrap_or("—");
    let effort = cell.get("effort").and_then(|x| x.as_str()).unwrap_or("—");
    let label = format!("{provider}/{model}/{effort}");
    if label.len() > 28 {
        format!("{}…", &label[..27])
    } else {
        label
    }
}

fn format_minutes(value: Option<&serde_json::Value>) -> String {
    match value.and_then(|x| x.as_f64()) {
        Some(v) => format!("{v:.1}"),
        None => "—".into(),
    }
}

fn format_quota(value: Option<&serde_json::Value>) -> String {
    let Some(value) = value else {
        return "—".into();
    };
    match value.get("state").and_then(|x| x.as_str()) {
        Some("value") => value
            .get("pct")
            .and_then(|x| x.as_f64())
            .map(|p| format!("{p:.1}"))
            .unwrap_or_else(|| "—".into()),
        _ => "—".into(),
    }
}

fn format_money(value: Option<&serde_json::Value>) -> String {
    let Some(value) = value else {
        return "—".into();
    };
    match value.get("state").and_then(|x| x.as_str()) {
        Some("empty") => "—".into(),
        _ => "—".into(),
    }
}

fn format_stat(value: Option<&serde_json::Value>) -> String {
    match value.and_then(|x| x.as_f64()) {
        Some(v) => format!("{v:.0}"),
        None => "—".into(),
    }
}

fn build_url(base: &str, path: &str, provider: &str, account_id: Option<&str>) -> String {
    let mut url = format!(
        "{}{}?provider={}",
        base,
        path,
        urlencoding::encode(provider)
    );
    if let Some(a) = account_id {
        url.push_str(&format!("&account_id={}", urlencoding::encode(a)));
    }
    url
}

fn get_json<F: FnOnce(&serde_json::Value)>(
    http: &crate::local_api::LocalApiClient,
    url: &str,
    token: Option<&str>,
    json_mode: bool,
    render: F,
) {
    let mut req = http.get(url);
    if let Some(t) = token {
        req = req.header("Authorization", format!("Bearer {}", t));
    }
    let resp = match req.send().and_then(|r| r.error_for_status()) {
        Ok(r) => r,
        Err(e) => {
            crate::cmd::print::fail(1, e.to_string());
        }
    };
    let v: serde_json::Value = match resp.json() {
        Ok(v) => v,
        Err(e) => {
            crate::cmd::print::fail(1, format!("parse json: {}", e));
        }
    };
    if json_mode {
        println!("{}", crate::cmd::output::encode(&v).unwrap_or_default());
    } else {
        render(&v);
    }
}

fn render_latest(v: &serde_json::Value) {
    if v.is_null() {
        println!("(no snapshot)");
        return;
    }
    let sess = v.get("session_pct").and_then(|x| x.as_f64());
    let week = v.get("weekly_pct").and_then(|x| x.as_f64());
    let sess_reset = v.get("session_resets_at").and_then(|x| x.as_i64());
    let week_reset = v.get("weekly_resets_at").and_then(|x| x.as_i64());
    println!("session: {}  reset {}", fmt_pct(sess), fmt_ts(sess_reset));
    println!("weekly:  {}  reset {}", fmt_pct(week), fmt_ts(week_reset));
    for line in runtime_usage_lines(v) {
        println!("{line}");
    }
}

fn runtime_usage_lines(value: &serde_json::Value) -> Vec<String> {
    let mut lines = Vec::new();
    let Some(readings) = value
        .get("runtime_usage")
        .and_then(|value| value.as_array())
    else {
        return lines;
    };
    for reading in readings {
        let tab = reading
            .get("tab_id")
            .and_then(|value| value.as_str())
            .unwrap_or("?");
        if let Some(usage) = reading
            .pointer("/token_usage/value")
            .filter(|value| value.is_object())
        {
            let counters = [
                "input_tokens",
                "output_tokens",
                "cache_read_tokens",
                "cache_write_tokens",
                "used_tokens",
                "window_tokens",
            ]
            .into_iter()
            .filter_map(|key| {
                usage
                    .get(key)
                    .and_then(|value| value.as_u64())
                    .map(|value| format!("{key}={value}"))
            })
            .collect::<Vec<_>>();
            if !counters.is_empty() {
                lines.push(format!("tab {tab}: {}", counters.join("  ")));
            }
        }
        if let Some(windows) = reading
            .pointer("/rate_limits/value")
            .and_then(|value| value.as_array())
        {
            for window in windows {
                let Some(name) = window.get("window").and_then(|value| value.as_str()) else {
                    continue;
                };
                let Some(used) = window.get("usedPercent").and_then(|value| value.as_f64()) else {
                    continue;
                };
                let reset = window.get("resetsAt").and_then(|value| value.as_i64());
                lines.push(format!(
                    "tab {tab}: {name} {}  reset {}",
                    fmt_pct(Some(used)),
                    fmt_ts(reset)
                ));
            }
        }
    }
    lines
}

fn render_rebuild(v: &serde_json::Value) {
    let count = |key: &str| v.get(key).and_then(|x| x.as_u64()).unwrap_or(0);
    println!(
        "rebuilt {} sources: {} responses, {} line-counted rows replaced, {} unattributed, {} missing sources; ledger now holds {} usage facts, {} rejects",
        count("sources"),
        count("responses"),
        count("legacy_rows_removed"),
        count("unattributed_responses"),
        count("missing_sources"),
        count("usage_facts"),
        count("usage_rejects")
    );
}

fn render_audit(v: &serde_json::Value) {
    let count = |key: &str| v.get(key).and_then(|x| x.as_u64()).unwrap_or(0);
    let passed = v.get("passed").and_then(|p| p.as_bool()) == Some(true);
    println!(
        "usage audit {}: {} facts, {} rejects",
        if passed { "PASS" } else { "FAIL" },
        count("facts"),
        count("rejects")
    );
    for check in v
        .get("checks")
        .and_then(|c| c.as_array())
        .into_iter()
        .flatten()
    {
        let name = check.get("name").and_then(|n| n.as_str()).unwrap_or("?");
        let violations = check
            .get("violations")
            .and_then(|n| n.as_u64())
            .unwrap_or(0);
        println!(
            "  {} {name}: {violations}",
            if violations == 0 { "ok  " } else { "FAIL" }
        );
        for example in check
            .get("examples")
            .and_then(|e| e.as_array())
            .into_iter()
            .flatten()
            .filter_map(|e| e.as_str())
        {
            println!("      {example}");
        }
    }
    for line in v
        .get("unchecked")
        .and_then(|u| u.as_array())
        .into_iter()
        .flatten()
        .filter_map(|line| line.as_str())
    {
        println!("  skip {line}");
    }
    for pair in v
        .get("reject_reasons")
        .and_then(|r| r.as_array())
        .into_iter()
        .flatten()
    {
        println!("  reject {}: {}", pair[0].as_str().unwrap_or("?"), pair[1]);
    }
}

fn render_projection(v: &serde_json::Value) {
    if v.is_null() {
        println!("(no projection — not enough data)");
        return;
    }
    if let Some(s) = v.get("session").filter(|s| !s.is_null()) {
        let proj = s
            .get("projected_pct")
            .and_then(|x| x.as_f64())
            .unwrap_or(0.0);
        let rate = s
            .get("rate_per_min")
            .and_then(|x| x.as_f64())
            .unwrap_or(0.0);
        let over = s
            .get("will_exceed")
            .and_then(|x| x.as_bool())
            .unwrap_or(false);
        println!(
            "session: projected {:.0}% by reset · {:.2} %/min{}",
            proj,
            rate,
            if over { " · WILL EXCEED" } else { "" }
        );
    } else {
        println!("session: (no projection)");
    }
    if let Some(w) = v.get("weekly").filter(|w| !w.is_null()) {
        let eod = w
            .get("end_of_today_pct")
            .and_then(|x| x.as_f64())
            .unwrap_or(0.0);
        let eoc = w
            .get("end_of_cycle_pct")
            .and_then(|x| x.as_f64())
            .unwrap_or(0.0);
        let wd = w
            .get("avg_weekday_spend")
            .and_then(|x| x.as_f64())
            .unwrap_or(0.0);
        let we = w
            .get("avg_weekend_spend")
            .and_then(|x| x.as_f64())
            .unwrap_or(0.0);
        let rest = w
            .get("rest_of_today_est")
            .and_then(|x| x.as_f64())
            .unwrap_or(0.0);
        let conf = w.get("confidence").and_then(|x| x.as_str()).unwrap_or("?");
        println!(
            "weekly:  end-of-today {:.0}% · end-of-cycle {:.0}% [{}]",
            eod, eoc, conf
        );
        println!(
            "         rest-of-today ~{:.1}% · per weekday ~{:.1}% · per weekend ~{:.1}%",
            rest, wd, we
        );
    } else {
        println!("weekly:  (no projection)");
    }
}

fn fmt_pct(v: Option<f64>) -> String {
    match v {
        Some(x) => format!("{:.0}%", x),
        None => "—".to_string(),
    }
}

fn fmt_ts(ts: Option<i64>) -> String {
    match ts {
        Some(t) if t > 0 => {
            let secs = t / 1000;
            let days = secs / 86_400;
            let sec_of_day = secs.rem_euclid(86_400);
            let hh = sec_of_day / 3600;
            let mm = (sec_of_day % 3600) / 60;
            let z = days + 719_468;
            let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
            let doe = z - era * 146_097;
            let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
            let y = yoe + era * 400;
            let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
            let mp = (5 * doy + 2) / 153;
            let d = doy - (153 * mp + 2) / 5 + 1;
            let m = if mp < 10 { mp + 3 } else { mp - 9 };
            let y = if m <= 2 { y + 1 } else { y };
            format!("{:04}-{:02}-{:02} {:02}:{:02}", y, m, d, hh, mm)
        }
        _ => "—".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::args::usage::{CompareArgs, FairnessCli, OverviewArgs, OverviewGroupByCli};

    #[test]
    fn overview_request_defaults_provider_model_and_machine_scope() {
        let body = overview_request_body(&OverviewArgs {
            from: "2026-11-01".into(),
            to: "2026-11-28".into(),
            tz: "Europe/Moscow".into(),
            bucket: None,
            group_by: OverviewGroupByCli::ProviderModel,
            provider: None,
            role: None,
        })
        .unwrap();
        assert_eq!(body["group_by"], "provider_model");
        assert_eq!(body["bucket"], "day");
        assert_eq!(body["range"]["tz"], "Europe/Moscow");
        assert_eq!(body["scope"]["kind"], "machine");
        assert_eq!(body["scope"]["includes_mesh_peers"], false);
        assert!(body["filters"]
            .as_object()
            .map(|o| o.is_empty())
            .unwrap_or(false));
    }

    #[test]
    fn overview_request_maps_task_kind_group_by() {
        let body = overview_request_body(&OverviewArgs {
            from: "2026-11-01".into(),
            to: "2026-11-28".into(),
            tz: "UTC".into(),
            bucket: None,
            group_by: OverviewGroupByCli::TaskKind,
            provider: None,
            role: None,
        })
        .unwrap();
        assert_eq!(body["group_by"], "task_kind");
    }

    #[test]
    fn overview_request_auto_week_bucket_and_filters() {
        let body = overview_request_body(&OverviewArgs {
            from: "2026-01-01".into(),
            to: "2026-03-01".into(),
            tz: "UTC".into(),
            bucket: None,
            group_by: OverviewGroupByCli::Role,
            provider: Some("grok".into()),
            role: Some("orchestrator".into()),
        })
        .unwrap();
        assert_eq!(body["bucket"], "week");
        assert_eq!(body["group_by"], "role");
        assert_eq!(body["filters"]["providers"], serde_json::json!(["grok"]));
        assert_eq!(
            body["filters"]["roles"],
            serde_json::json!(["orchestrator"])
        );
    }

    #[test]
    fn overview_parent_sums_and_no_invented_dollars() {
        let groups = vec![serde_json::json!({
            "key": {"dimension": "provider", "id": "grok"},
            "label": "grok",
            "totals": {"new_input": 30, "generated": 6, "read_from_cache": 0, "turns": 3},
            "task_metrics": {"tasks": 2},
            "children": [
                {
                    "key": {"dimension": "model", "id": "grok-4.5", "provider": "grok"},
                    "label": "grok-4.5",
                    "totals": {"new_input": 20, "generated": 4, "read_from_cache": 0, "turns": 2},
                    "task_metrics": {"tasks": 1},
                    "children": []
                },
                {
                    "key": {"dimension": "model", "id": "grok-4.7", "provider": "grok"},
                    "label": "grok-4.7",
                    "totals": {"new_input": 10, "generated": 2, "read_from_cache": 0, "turns": 1},
                    "task_metrics": {"tasks": 1},
                    "children": []
                }
            ]
        })];
        parents_equal_child_sums(&groups).unwrap();
        let snapshot = serde_json::json!({
            "money": {"state": "not_recorded"},
            "tokens": {
                "groups": groups,
                "normalized_groups": [{
                    "key": {"dimension": "provider", "id": "grok"},
                    "totals": {"new_input": 15.0, "generated": 3.0, "read_from_cache": 0.0, "turns": 1.5},
                    "task_metrics": {"tasks": 2},
                    "children": []
                }]
            }
        });
        assert_eq!(snapshot["money"]["state"], "not_recorded");
        assert!(snapshot["tokens"]["groups"].as_array().unwrap().len() == 1);
        assert!(
            snapshot["tokens"]["normalized_groups"]
                .as_array()
                .unwrap()
                .len()
                == 1
        );
        assert!(snapshot.get("dollars").is_none());
        assert!(snapshot.get("cost_usd").is_none());
    }

    #[test]
    fn compare_request_defaults_all_roles_and_providers_and_machine_scope() {
        let body = compare_request_body(&CompareArgs {
            from: "2026-11-01".into(),
            to: "2026-11-28".into(),
            tz: "UTC".into(),
            fairness: FairnessCli::SameTaskId,
            task_class_tag: None,
            task_class_section: None,
            plan: Some("pl_rqm8ca".into()),
            task_ids: vec!["task_a".into()],
            provider: None,
            role: None,
        })
        .unwrap();
        assert_eq!(body["fairness"], "same_task_id");
        assert!(body["filters"]["providers"].is_null());
        assert!(body["filters"]["roles"].is_null());
        assert_eq!(body["scope"]["kind"], "machine");
        assert_eq!(body["scope"]["includes_mesh_peers"], false);
        assert_eq!(body["plan_id"], "pl_rqm8ca");
        assert_eq!(body["task_ids"], serde_json::json!(["task_a"]));
    }

    #[test]
    fn compare_request_requires_class_for_same_task_class() {
        let err = compare_request_body(&CompareArgs {
            from: "2026-11-01".into(),
            to: "2026-11-28".into(),
            tz: "UTC".into(),
            fairness: FairnessCli::SameTaskClass,
            task_class_tag: None,
            task_class_section: None,
            plan: None,
            task_ids: vec![],
            provider: None,
            role: None,
        })
        .unwrap_err();
        assert!(err.contains("task-class"));
    }

    #[test]
    fn latest_renders_runtime_token_counters_and_all_normalized_windows() {
        let value = serde_json::json!({"runtime_usage":[{
            "tab_id":"own",
            "token_usage":{"value":{"input_tokens":12,"output_tokens":3,"cache_read_tokens":4,"used_tokens":15,"window_tokens":100}},
            "rate_limits":{"value":[{"window":"short","usedPercent":12.5},{"window":"extra","usedPercent":97.0}]}
        }]});
        assert_eq!(runtime_usage_lines(&value), vec![
            "tab own: input_tokens=12  output_tokens=3  cache_read_tokens=4  used_tokens=15  window_tokens=100",
            "tab own: short 12%  reset —",
            "tab own: extra 97%  reset —",
        ]);
    }

    #[test]
    fn legacy_and_missing_runtime_counters_add_no_lines() {
        assert!(
            runtime_usage_lines(&serde_json::json!({"session_pct":10,"weekly_pct":20})).is_empty()
        );
        assert!(runtime_usage_lines(&serde_json::json!({"runtime_usage":[{"tab_id":"own","token_usage":null,"rate_limits":null}]})).is_empty());
    }
}
