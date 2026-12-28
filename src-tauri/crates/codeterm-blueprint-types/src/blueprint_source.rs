use crate::blueprint_github::{GithubProbe, GithubResource};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceLifecycle {
    pub finished: bool,
    pub change_key: Option<String>,
}

impl SourceLifecycle {
    fn new(finished: bool, content: &Value) -> Self {
        Self {
            finished,
            change_key: Some(format!(
                "{:x}",
                Sha256::digest(content.to_string().as_bytes())
            )),
        }
    }
}

pub struct SourceReading {
    pub lifecycle: Option<SourceLifecycle>,
    pub state: String,
    pub summary: String,
    pub output: Value,
}

pub fn github_reading(
    probe: &GithubProbe,
    mut value: Value,
) -> Result<Option<SourceReading>, String> {
    if probe.resource == GithubResource::PrChecks {
        return pr_checks_reading(value).map(Some);
    }
    if probe.resource == GithubResource::Runners {
        let pages = match &value {
            Value::Array(pages) => pages.clone(),
            Value::Object(_) => vec![value.clone()],
            _ => return Err("invalid GitHub runners response".into()),
        };
        let mut online = 0;
        for page in pages {
            let runners = page
                .get("runners")
                .and_then(Value::as_array)
                .ok_or("GitHub runners response has no runners array")?;
            for runner in runners {
                if !matches!(runner["status"].as_str(), Some("online" | "offline"))
                    || !runner["labels"].is_array()
                {
                    return Err("invalid GitHub runner status or labels".into());
                }
                let matches = probe.label.as_ref().is_none_or(|label| {
                    label == "*"
                        || runner
                            .get("labels")
                            .and_then(Value::as_array)
                            .is_some_and(|labels| {
                                labels.iter().any(|entry| {
                                    entry["name"]
                                        .as_str()
                                        .is_some_and(|name| name.eq_ignore_ascii_case(label))
                                })
                            })
                });
                if matches && runner["status"] == "online" {
                    online += 1;
                }
            }
        }
        let state = if online > 0 { "online" } else { "offline" };
        return Ok(Some(SourceReading {
            lifecycle: None,
            state: state.into(),
            summary: format!("{state} · {online} online"),
            output: json!({"state":state,"online_count":online,"label":probe.label}),
        }));
    }
    let status = value
        .get("status")
        .and_then(Value::as_str)
        .ok_or("GitHub run response has no status")?
        .to_string();
    let jobs = value
        .get("jobs")
        .and_then(Value::as_array)
        .ok_or("GitHub run response has no jobs array")?;
    let mut failed_jobs: Vec<_> = jobs
        .iter()
        .filter(|job| {
            matches!(
                job["conclusion"].as_str(),
                Some("failure" | "timed_out" | "cancelled" | "action_required" | "startup_failure")
            )
        })
        .filter_map(|job| job["name"].as_str())
        .collect();
    failed_jobs.sort_unstable();
    let failing = status != "completed" && !failed_jobs.is_empty();
    let names = failed_jobs.join(", ");
    let state = if status == "completed" {
        "done"
    } else if failing {
        "failing"
    } else {
        "pending"
    };
    let summary = if failing {
        format!("failing · {names}")
    } else {
        format!(
            "{status} · {}",
            value["conclusion"].as_str().unwrap_or("pending")
        )
    };
    let failed_jobs = failed_jobs
        .iter()
        .map(|name| Value::String((*name).into()))
        .collect::<Vec<_>>();
    value["source_state"] = state.into();
    value["failed_jobs"] = failed_jobs.into();
    Ok(Some(SourceReading {
        lifecycle: Some(SourceLifecycle::new(
            status == "completed",
            &json!({"state":state,"summary":summary}),
        )),
        state: state.into(),
        summary,
        output: value,
    }))
}

fn pr_checks_reading(mut value: Value) -> Result<SourceReading, String> {
    let checks = value["statusCheckRollup"]
        .as_array()
        .ok_or("GitHub PR response has no statusCheckRollup array")?;
    let mut pending = checks.is_empty();
    let mut failed = Vec::new();
    let mut normalized = Vec::new();
    for check in checks {
        let name = check["name"]
            .as_str()
            .or_else(|| check["context"].as_str())
            .ok_or("GitHub PR check has no name or context")?;
        let conclusion = if check["status"].as_str().is_some() {
            if check["status"] != "COMPLETED" {
                pending = true;
            }
            check["conclusion"]
                .as_str()
                .unwrap_or("")
                .to_ascii_lowercase()
        } else {
            match check["state"].as_str() {
                Some("SUCCESS") => "success".into(),
                Some("FAILURE" | "ERROR") => "failure".into(),
                Some("PENDING" | "EXPECTED") => {
                    pending = true;
                    String::new()
                }
                _ => return Err("GitHub PR check has no known status or state".into()),
            }
        };
        if !matches!(conclusion.as_str(), "success" | "neutral" | "skipped" | "") {
            failed.push(name.to_string());
        }
        if conclusion.is_empty() {
            pending = true;
        }
        normalized.push(json!({"name":name,"conclusion":conclusion}));
    }
    failed.sort();
    let state = if !pending {
        "done"
    } else if failed.is_empty() {
        "pending"
    } else {
        "failing"
    };
    let summary = if failed.is_empty() {
        state.to_string()
    } else {
        format!("{state} · {}", failed.join(", "))
    };
    let lifecycle = SourceLifecycle::new(!pending, &json!({"state":state,"failed":failed}));
    value["source_state"] = state.into();
    value["checks"] = normalized.into();
    value["failed_checks"] = json!(failed);
    Ok(SourceReading {
        lifecycle: Some(lifecycle),
        state: state.into(),
        summary,
        output: value,
    })
}

#[cfg(test)]
mod tests;
