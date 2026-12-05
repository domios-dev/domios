use clap::CommandFactory;
use serde_json::{json, Value};

use super::view::{parse_rect, render_board_view, ViewOptions};
use super::{
    invalid_arg, parse_json_response, resolve_expected_revision, transport_err, CanvasApiTransport,
};
use crate::args::canvas::CanvasAction;
use crate::cmd::print::CliError;
use crate::Cli;

fn ordered_sources(args: &[String]) -> Result<Vec<Value>, CliError> {
    let matches = Cli::command()
        .try_get_matches_from(args)
        .map_err(|e| invalid_arg(e.to_string()))?;
    let layout = matches
        .subcommand_matches("canvas")
        .and_then(|m| m.subcommand_matches("layout"))
        .ok_or_else(|| invalid_arg("Expected canvas layout arguments."))?;
    let mut inputs = Vec::new();
    for key in ["line", "file"] {
        if let (Some(indices), Some(values)) =
            (layout.indices_of(key), layout.get_many::<String>(key))
        {
            inputs.extend(
                indices
                    .zip(values)
                    .map(|(index, value)| (index, key, value)),
            );
        }
    }
    inputs.sort_by_key(|(index, _, _)| *index);
    let mut sources = Vec::new();
    let mut line_number = 0;
    for (_, kind, value) in inputs {
        if kind == "line" {
            line_number += 1;
            sources
                .push(json!({"label": format!("--line {line_number}"), "line": 1, "text": value}));
        } else {
            let text = std::fs::read_to_string(value)
                .map_err(|e| invalid_arg(format!("Cannot read layout file '{value}': {e}")))?;
            for (index, text) in text.lines().enumerate() {
                sources.push(json!({"label": value, "line": index + 1, "text": text}));
            }
        }
    }
    Ok(sources)
}

pub(super) fn execute_layout(
    api: &dyn CanvasApiTransport,
    action: &CanvasAction,
    args: &[String],
) -> Result<Value, CliError> {
    let CanvasAction::Layout {
        board_id,
        region,
        frame,
        gap,
        distribute,
        dry_run,
        reapply,
        force,
        revision,
        ..
    } = action
    else {
        return Err(invalid_arg("Expected canvas layout action."));
    };
    let sources = ordered_sources(args)?;
    if !*reapply
        && sources
            .iter()
            .all(|s| s["text"].as_str().unwrap_or("").trim().is_empty())
    {
        return Err(invalid_arg(
            "Provide at least one nonblank --line or --file, or use --reapply.",
        ));
    }
    if gap.is_some_and(|v| !v.is_finite()) {
        return Err(invalid_arg("--gap must be finite."));
    }
    let expected = resolve_expected_revision(api, board_id, *revision)?;
    let mut body = json!({"expected_revision": expected, "dry_run": dry_run, "reapply": reapply, "force": force});
    if !*reapply {
        body["sources"] = json!(sources);
    }
    if let Some(region) = region {
        body["region_id"] = json!(region);
    }
    if let Some(frame) = frame {
        let rect = parse_rect(frame).map_err(|mut error| {
            error.message = error.message.replace("--rect", "--frame");
            error
        })?;
        body["frame"] = rect.to_json();
    }
    if let Some(gap) = gap {
        body["default_gap"] = json!(gap);
    }
    if distribute.is_some() {
        body["distribute_equal"] = json!(true);
    }
    let path = format!(
        "/api/canvas/boards/{}/layout",
        urlencoding::encode(board_id)
    );
    let response = api
        .send("POST", &path, Some(&body))
        .map_err(transport_err)?;
    let mut result = parse_json_response(response, Some(board_id), *revision)?;
    if *dry_run {
        let opts = ViewOptions {
            region: region.clone(),
            viewer_tab_id: crate::nonempty_env("CODETERM_TAB_ID"),
            ..ViewOptions::default()
        };
        for (field, output) in [("before", "before_view"), ("board", "after_view")] {
            let board = result.get(field).cloned().ok_or_else(|| {
                CliError::new(format!("Layout response did not include {field}."))
            })?;
            let envelope = json!({"id": result["id"], "scope": result["scope"], "revision": board["revision"], "board": board});
            let rendered = render_board_view(&envelope, &opts)?;
            result[output] = json!({"lines": rendered.lines, "view": rendered.json});
        }
    }
    Ok(result)
}

fn parse_placement(raw: &str) -> Result<Value, CliError> {
    let mut parts = raw.split_whitespace();
    let relation = parts
        .next()
        .ok_or_else(|| invalid_arg("--place requires a relation and region."))?;
    let (direction, region_id) = relation
        .split_once(':')
        .ok_or_else(|| invalid_arg("--place must look like right-of:design gap:80."))?;
    let direction = match direction {
        "right-of" => "right_of",
        "left-of" => "left_of",
        "above" => "above",
        "below" => "below",
        _ => {
            return Err(invalid_arg(
                "--place relation must be right-of, left-of, above, or below.",
            ))
        }
    };
    if region_id.is_empty() {
        return Err(invalid_arg("--place requires a region ID."));
    }
    let mut result = json!({"relation": direction, "region_id": region_id});
    if let Some(gap) = parts.next() {
        let value = gap
            .strip_prefix("gap:")
            .and_then(|v| v.parse::<f64>().ok())
            .filter(|v| v.is_finite())
            .ok_or_else(|| {
                invalid_arg("--place gap must be a finite number, for example gap:80.")
            })?;
        result["gap"] = json!(value);
    }
    if parts.next().is_some() {
        return Err(invalid_arg("Unexpected text in --place."));
    }
    Ok(result)
}

pub(super) fn create_region(
    api: &dyn CanvasApiTransport,
    action: &CanvasAction,
) -> Result<Value, CliError> {
    let CanvasAction::Region {
        board_id,
        create: Some(name),
        w,
        h,
        place,
        line,
        revision,
        ..
    } = action
    else {
        return Err(invalid_arg("Expected a new region."));
    };
    if [*w, *h]
        .into_iter()
        .flatten()
        .any(|value| !value.is_finite())
    {
        return Err(invalid_arg(
            "Region width and height must be finite numbers.",
        ));
    }
    let mut body = json!({"name": name});
    if let Some(w) = w {
        body["w"] = json!(w);
    }
    if let Some(h) = h {
        body["h"] = json!(h);
    }
    if let Some(place) = place {
        body["place"] = parse_placement(place)?;
    }
    if let Some(line) = line {
        body["source"] = json!({"label":"--line 1","line":1,"text":line});
    }
    let path = format!(
        "/api/canvas/boards/{}/regions/place",
        urlencoding::encode(board_id)
    );
    for attempt in 0..3 {
        body["expected_revision"] = json!(resolve_expected_revision(api, board_id, *revision)?);
        let response = api
            .send("POST", &path, Some(&body))
            .map_err(transport_err)?;
        let conflict = response.status == 409
            && serde_json::from_str::<Value>(&response.body)
                .ok()
                .and_then(|v| v.get("error").and_then(Value::as_str).map(str::to_owned))
                .as_deref()
                == Some("revision_conflict");
        if conflict && revision.is_none() && attempt < 2 {
            continue;
        }
        return parse_json_response(response, Some(board_id), *revision);
    }
    unreachable!("bounded creation attempts return on the last response")
}
