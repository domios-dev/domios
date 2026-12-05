//! `mem graph hubs`: the capped, clustered hub report, read from the local DB.

use codeterm_mem_store::hubs::{hub_report, HubQuery};

use crate::cmd::graph_mutate::{open_readonly_conn, print_or_exit};
use crate::cmd::print::CliError;

pub fn hubs_json(
    conn: &rusqlite::Connection,
    query: HubQuery,
) -> Result<serde_json::Value, String> {
    let report = hub_report(conn, query).map_err(|e| e.to_string())?;
    serde_json::to_value(report).map_err(|e| e.to_string())
}

const PAGE_BYTES: usize = 2_500;

fn collect_records(value: &serde_json::Value, path: &str, records: &mut Vec<serde_json::Value>) {
    match value {
        serde_json::Value::Object(map) if !map.is_empty() => {
            for (key, child) in map {
                let escaped = key.replace('~', "~0").replace('/', "~1");
                collect_records(child, &format!("{path}/{escaped}"), records);
            }
        }
        serde_json::Value::Array(items) if !items.is_empty() => {
            for (index, child) in items.iter().enumerate() {
                collect_records(child, &format!("{path}/{index}"), records);
            }
        }
        _ => records.push(serde_json::json!({"path": path, "value": value})),
    }
}

fn hub_page(value: &serde_json::Value, page: usize) -> Result<serde_json::Value, String> {
    let serialized = serde_json::to_vec(value).map_err(|e| e.to_string())?;
    let fingerprint = serialized.iter().fold(0xcbf29ce484222325u64, |hash, byte| {
        (hash ^ u64::from(*byte)).wrapping_mul(0x100000001b3)
    });
    let mut records = Vec::new();
    collect_records(value, "", &mut records);
    let mut pages: Vec<Vec<serde_json::Value>> = vec![Vec::new()];
    let mut size = 0;
    for record in records {
        let bytes = serde_json::to_vec(&record).map_err(|e| e.to_string())?.len() + 1;
        if bytes > PAGE_BYTES {
            return Err("a hub report field exceeds the page size".to_string());
        }
        if size + bytes > PAGE_BYTES {
            pages.push(Vec::new());
            size = 0;
        }
        pages
            .last_mut()
            .ok_or_else(|| "hub page allocation failed".to_string())?
            .push(record);
        size += bytes;
    }
    let total = pages.len();
    if page >= total {
        return Err(format!(
            "hub page {page} is out of range; total pages: {total}"
        ));
    }
    Ok(serde_json::json!({
        "page": page,
        "fingerprint": format!("{fingerprint:016x}"),
        "total_pages": total,
        "next_page": if page + 1 < total { Some(page + 1) } else { None },
        "records": &pages[page],
    }))
}

pub fn run_hubs(
    threshold: u32,
    limit: u32,
    sample: u32,
    page: Option<usize>,
    db_path: Option<&str>,
) -> ! {
    let query = HubQuery {
        threshold,
        limit,
        sample,
    };
    print_or_exit(
        open_readonly_conn(db_path).and_then(|conn| {
            hubs_json(&conn, query)
                .and_then(|value| match page {
                    Some(index) => hub_page(&value, index),
                    None => Ok(value),
                })
                .map_err(CliError::new)
        }),
    );
}

#[cfg(test)]
mod tests;
