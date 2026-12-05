use serde_json::Value;

use crate::args::canvas::CanvasAction;

pub(super) fn str_field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

fn format_scope(scope: Option<&Value>) -> String {
    let Some(scope) = scope else {
        return "-".to_string();
    };
    match str_field(scope, "kind") {
        Some("tab") => match str_field(scope, "tab_id") {
            Some(id) => format!("tab:{id}"),
            None => "tab".to_string(),
        },
        Some("team") => match str_field(scope, "team_id") {
            Some(id) => format!("team:{id}"),
            None => "team".to_string(),
        },
        Some("general") => "general".to_string(),
        _ => "-".to_string(),
    }
}

fn item_author(item: &Value) -> &str {
    item.get("author")
        .and_then(|a| str_field(a, "label").or_else(|| str_field(a, "tab_id")))
        .unwrap_or("-")
}

fn find_item<'a>(envelope: &'a Value, item_id: Option<&str>) -> Option<&'a Value> {
    let items = envelope
        .get("board")
        .and_then(|b| b.get("items"))
        .and_then(Value::as_array)?;
    match item_id {
        Some(target) => items
            .iter()
            .find(|item| str_field(item, "id") == Some(target)),
        None => items.last(),
    }
}

fn format_item_mutation_summary(
    verb: &str,
    envelope: &Value,
    target_id: Option<&str>,
) -> Vec<String> {
    let board_id = str_field(envelope, "id").unwrap_or("-");
    let revision = envelope
        .get("revision")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    if let Some(item) = find_item(envelope, target_id) {
        let item_id = str_field(item, "id").or(target_id).unwrap_or("-");
        let kind = str_field(item, "kind").unwrap_or("-");
        let region = str_field(item, "region").unwrap_or("-");
        let author = item_author(item);
        vec![format!(
            "{verb}  board_id: {board_id}  revision: {revision}  item_id: {item_id}  kind: {kind}  region: {region}  author: {author}"
        )]
    } else {
        let item_id = target_id.unwrap_or("-");
        vec![format!(
            "{verb}  board_id: {board_id}  revision: {revision}  item_id: {item_id}"
        )]
    }
}

pub(crate) fn render_human(action: &CanvasAction, value: &Value) -> Vec<String> {
    match action {
        CanvasAction::Focus { .. } | CanvasAction::Filter { .. } | CanvasAction::View { .. } => {
            Vec::new()
        }
        CanvasAction::Layout { dry_run, .. } => {
            if *dry_run {
                let mut lines = vec!["BEFORE:".to_string()];
                for key in ["before_view", "after_view"] {
                    if key == "after_view" {
                        lines.push("AFTER:".to_string());
                    }
                    if let Some(rows) = value
                        .get(key)
                        .and_then(|v| v.get("lines"))
                        .and_then(Value::as_array)
                    {
                        lines.extend(rows.iter().filter_map(Value::as_str).map(str::to_owned));
                    }
                }
                lines.push(format!(
                    "PROPOSED OPS: {}",
                    value.get("ops").unwrap_or(&Value::Null)
                ));
                lines
            } else {
                vec![format!(
                    "layout applied  board_id: {}  revision: {}",
                    str_field(value, "id").unwrap_or("-"),
                    value.get("revision").and_then(Value::as_u64).unwrap_or(0)
                )]
            }
        }
        CanvasAction::Create { .. } => {
            let board_id = str_field(value, "id").unwrap_or("-");
            let revision = value.get("revision").and_then(Value::as_u64).unwrap_or(0);
            let scope = format_scope(value.get("scope"));
            let title = value
                .get("board")
                .and_then(|b| str_field(b, "title"))
                .unwrap_or("(untitled)");
            let mut lines = vec![format!(
                "board_id: {board_id}  revision: {revision}  scope: {scope}  title: {title}"
            )];
            if let Some(app_id) = str_field(value, "app_id") {
                lines.push(format!("app_id: {app_id} (opened)"));
            }
            lines
        }
        CanvasAction::Open { .. } => {
            let app_id = str_field(value, "app_id").unwrap_or("-");
            let scope = format_scope(value.get("scope"));
            let mut parts = vec![format!("app_id: {app_id}"), format!("scope: {scope}")];
            if let Some(board_id) = str_field(value, "board_id") {
                parts.push(format!("board_id: {board_id}"));
            }
            if let Some(rev) = value.get("revision").and_then(Value::as_u64) {
                parts.push(format!("revision: {rev}"));
            }
            if value.get("reused").and_then(Value::as_bool) == Some(true) {
                parts.push("status: focused existing app".to_string());
            }
            vec![parts.join("  ")]
        }
        CanvasAction::Boards { .. } => {
            let Some(boards) = value.get("boards").and_then(Value::as_array) else {
                return vec!["(no canvas boards)".to_string()];
            };
            if boards.is_empty() {
                return vec!["(no canvas boards)".to_string()];
            }
            let mut lines = vec!["BOARD_ID\tSCOPE\tREV\tITEMS\tREGIONS\tTITLE".to_string()];
            for board in boards {
                let id = str_field(board, "id").unwrap_or("-");
                let scope = format_scope(board.get("scope"));
                let rev = board.get("revision").and_then(Value::as_u64).unwrap_or(0);
                let items = board.get("item_count").and_then(Value::as_u64).unwrap_or(0);
                let regions = board
                    .get("region_count")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let title = str_field(board, "title").unwrap_or(id);
                lines.push(format!(
                    "{id}\t{scope}\tr{rev}\t{items}\t{regions}\t{title}"
                ));
            }
            lines
        }
        CanvasAction::Delete { board_id } => vec![format!("deleted  board_id: {board_id}")],
        CanvasAction::Region { .. } => {
            let board_id = str_field(value, "id").unwrap_or("-");
            let revision = value.get("revision").and_then(Value::as_u64).unwrap_or(0);
            let region = value.get("region");
            let region_id = region.and_then(|r| str_field(r, "id")).unwrap_or("-");
            let name = region.and_then(|r| str_field(r, "name")).unwrap_or("-");
            let author = region
                .and_then(|r| str_field(r, "owner_label").or_else(|| str_field(r, "owner_tab_id")))
                .unwrap_or("-");
            let x = region
                .and_then(|r| r.get("x"))
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            let y = region
                .and_then(|r| r.get("y"))
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            let w = region
                .and_then(|r| r.get("w"))
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            let h = region
                .and_then(|r| r.get("h"))
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            vec![format!(
                "board_id: {board_id}  revision: {revision}  region: {region_id} ({name})  bounds: {x:.0},{y:.0} {w:.0}x{h:.0}  author: {author}"
            )]
        }
        CanvasAction::Add { id, .. } => format_item_mutation_summary("added", value, id.as_deref()),
        CanvasAction::Move { item_id, .. } => {
            format_item_mutation_summary("moved", value, Some(item_id.as_str()))
        }
        CanvasAction::Update { item_id, .. } => {
            format_item_mutation_summary("updated", value, Some(item_id.as_str()))
        }
        CanvasAction::Remove { item_id, .. } => {
            let board_id = str_field(value, "id").unwrap_or("-");
            let revision = value.get("revision").and_then(Value::as_u64).unwrap_or(0);
            vec![format!(
                "removed  board_id: {board_id}  revision: {revision}  item_id: {item_id}"
            )]
        }
        CanvasAction::List { .. } => {
            let board_id = str_field(value, "id").unwrap_or("-");
            let revision = value.get("revision").and_then(Value::as_u64).unwrap_or(0);
            let scope = format_scope(value.get("scope"));
            let board = value.get("board");
            let title = board
                .and_then(|b| str_field(b, "title"))
                .unwrap_or("(untitled)");
            let mut header = format!(
                "board_id: {board_id}  revision: {revision}  scope: {scope}  title: {title}"
            );
            if let Some(filter) = str_field(value, "region_filter") {
                header.push_str(&format!("  region: {filter}"));
            }
            let mut lines = vec![header];
            if let Some(regions) = board
                .and_then(|b| b.get("regions"))
                .and_then(Value::as_array)
                .filter(|r| !r.is_empty())
            {
                let rendered = regions
                    .iter()
                    .map(|reg| {
                        let rid = str_field(reg, "id").unwrap_or("-");
                        let rname = str_field(reg, "name").unwrap_or(rid);
                        let owner = str_field(reg, "owner_label")
                            .or_else(|| str_field(reg, "owner_tab_id"))
                            .unwrap_or("Owner");
                        format!("{rid} ({rname}, {owner})")
                    })
                    .collect::<Vec<_>>()
                    .join("; ");
                lines.push(format!("regions: {rendered}"));
            }
            let items = board
                .and_then(|b| b.get("items"))
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if items.is_empty() {
                lines.push("(no items)".to_string());
                return lines;
            }
            lines.push("ITEM_ID\tKIND\tREGION\tAUTHOR\tTITLE".to_string());
            for item in &items {
                let item_id = str_field(item, "id").unwrap_or("-");
                let kind = str_field(item, "kind").unwrap_or("-");
                let region = str_field(item, "region").unwrap_or("-");
                let author = item_author(item);
                let label = str_field(item, "title")
                    .or_else(|| str_field(item, "label"))
                    .or_else(|| str_field(item, "src"))
                    .or_else(|| str_field(item, "markdown"))
                    .unwrap_or("-");
                let short_label: String = label
                    .lines()
                    .next()
                    .unwrap_or("-")
                    .chars()
                    .take(60)
                    .collect();
                lines.push(format!(
                    "{item_id}\t{kind}\t{region}\t{author}\t{short_label}"
                ));
            }
            lines
        }
        CanvasAction::Export { .. } => {
            let board_id = str_field(value, "board_id").unwrap_or("-");
            let out = str_field(value, "out").unwrap_or("-");
            let bytes = value.get("bytes").and_then(Value::as_u64).unwrap_or(0);
            match value.get("revision").and_then(Value::as_u64) {
                Some(rev) => vec![format!(
                    "exported  board_id: {board_id}  revision: {rev}  out: {out}  bytes: {bytes}"
                )],
                None => vec![format!(
                    "exported  board_id: {board_id}  out: {out}  bytes: {bytes}"
                )],
            }
        }
    }
}
