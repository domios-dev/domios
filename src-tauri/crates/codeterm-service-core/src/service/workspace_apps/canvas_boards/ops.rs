use serde::{Deserialize, Deserializer};
use serde_json::{json, Map, Value};

use super::regions::{
    auto_place_item_in_region, auto_place_region, generate_region_id, validate_region_bounds,
    DEFAULT_REGION_H, DEFAULT_REGION_W,
};
use super::storage::{
    CanvasAuthor, CanvasBoardDocument, CanvasBoardError, CanvasRegion, CanvasView, MAX_BOARD_ITEMS,
    MAX_BOARD_REGIONS, MAX_BOARD_VIEWS,
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CanvasCaller {
    Owner,
    Tab { tab_id: String, label: String },
}

impl CanvasCaller {
    pub fn author(&self) -> CanvasAuthor {
        match self {
            Self::Owner => CanvasAuthor {
                tab_id: None,
                label: "Owner".to_string(),
            },
            Self::Tab { tab_id, label } => CanvasAuthor {
                tab_id: Some(tab_id.clone()),
                label: label.clone(),
            },
        }
    }

    pub fn tab_id(&self) -> Option<&str> {
        match self {
            Self::Owner => None,
            Self::Tab { tab_id, .. } => Some(tab_id.as_str()),
        }
    }

    pub fn label(&self) -> &str {
        match self {
            Self::Owner => "Owner",
            Self::Tab { label, .. } => label.as_str(),
        }
    }
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

#[derive(Clone, Debug, Deserialize)]
pub struct UpsertRegionInput {
    pub id: String,
    pub name: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    #[serde(default)]
    pub color: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ClaimRegionRequest {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default)]
    pub w: Option<f64>,
    #[serde(default)]
    pub h: Option<f64>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub expected_revision: Option<u64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum CanvasBoardOp {
    AddItem {
        item: Value,
        #[serde(default)]
        index: Option<usize>,
        #[serde(default)]
        region: Option<String>,
    },
    UpdateItem {
        id: String,
        #[serde(default)]
        markdown: Option<String>,
        #[serde(default)]
        html: Option<String>,
        #[serde(default)]
        src: Option<String>,
        #[serde(default, deserialize_with = "deserialize_double_option")]
        title: Option<Option<String>>,
        #[serde(default, deserialize_with = "deserialize_double_option")]
        label: Option<Option<String>>,
        #[serde(default, deserialize_with = "deserialize_double_option")]
        meta: Option<Option<String>>,
        #[serde(default, deserialize_with = "deserialize_double_option")]
        region: Option<Option<String>>,
        #[serde(default, deserialize_with = "deserialize_double_option")]
        baseline: Option<Option<f64>>,
    },
    MoveItem {
        id: String,
        #[serde(default, deserialize_with = "deserialize_double_option")]
        x: Option<Option<f64>>,
        #[serde(default, deserialize_with = "deserialize_double_option")]
        y: Option<Option<f64>>,
        #[serde(default, deserialize_with = "deserialize_double_option")]
        w: Option<Option<f64>>,
        #[serde(default, deserialize_with = "deserialize_double_option")]
        h: Option<Option<f64>>,
        #[serde(default, deserialize_with = "deserialize_double_option")]
        region: Option<Option<String>>,
        #[serde(default, deserialize_with = "deserialize_double_option")]
        baseline: Option<Option<f64>>,
    },
    RemoveItem {
        id: String,
    },
    UpsertRegion {
        region: UpsertRegionInput,
    },
    RemoveRegion {
        id: String,
    },
    SetTitle {
        title: Option<String>,
    },
    SetViews {
        views: Vec<CanvasView>,
    },
}

#[derive(Clone, Debug, Deserialize)]
pub struct ApplyOpsRequest {
    #[serde(default)]
    pub expected_revision: Option<u64>,
    pub ops: Vec<CanvasBoardOp>,
}

fn valid_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn region_denied(region: &CanvasRegion) -> CanvasBoardError {
    let owner_label = region
        .owner_label
        .clone()
        .or_else(|| region.owner_tab_id.clone())
        .unwrap_or_else(|| "Owner".to_string());
    CanvasBoardError::RegionOwnedByAnotherTab {
        owner_tab_id: region.owner_tab_id.clone(),
        owner_label: owner_label.clone(),
        message: format!(
            "Region '{}' is owned by {} and cannot be modified by another tab.",
            region.name, owner_label
        ),
    }
}

fn item_denied(
    owner_tab_id: Option<String>,
    owner_label: String,
    item_id: &str,
) -> CanvasBoardError {
    CanvasBoardError::RegionOwnedByAnotherTab {
        owner_tab_id,
        owner_label: owner_label.clone(),
        message: format!(
            "Item '{}' is owned by {} and cannot be modified by another tab.",
            item_id, owner_label
        ),
    }
}

pub(super) fn check_region_write_authority(
    caller: &CanvasCaller,
    region: &CanvasRegion,
) -> Result<(), CanvasBoardError> {
    match caller {
        CanvasCaller::Owner => Ok(()),
        CanvasCaller::Tab { tab_id, .. } => {
            if region.owner_tab_id.as_deref() == Some(tab_id.as_str()) {
                Ok(())
            } else {
                Err(region_denied(region))
            }
        }
    }
}

pub(super) fn check_item_write_authority(
    doc: &CanvasBoardDocument,
    caller: &CanvasCaller,
    item: &Value,
    item_id: &str,
) -> Result<(), CanvasBoardError> {
    let CanvasCaller::Tab { tab_id, .. } = caller else {
        return Ok(());
    };
    if let Some(region_id) = item.get("region").and_then(Value::as_str) {
        if let Some(region) = doc.regions.iter().find(|r| r.id == region_id) {
            if region.owner_tab_id.as_deref() != Some(tab_id.as_str()) {
                return Err(region_denied(region));
            }
            return Ok(());
        }
    }
    let author_tab = item
        .get("author")
        .and_then(|a| a.get("tab_id"))
        .and_then(Value::as_str);
    let author_label = item
        .get("author")
        .and_then(|a| a.get("label"))
        .and_then(Value::as_str)
        .unwrap_or("Owner")
        .to_string();
    if author_tab != Some(tab_id.as_str()) {
        return Err(item_denied(
            author_tab.map(str::to_owned),
            author_label,
            item_id,
        ));
    }
    Ok(())
}

fn ensure_agent_region<'a>(
    doc: &'a mut CanvasBoardDocument,
    tab_id: &str,
    label: &str,
) -> Result<&'a CanvasRegion, CanvasBoardError> {
    if let Some(index) = doc
        .regions
        .iter()
        .position(|r| r.owner_tab_id.as_deref() == Some(tab_id))
    {
        return Ok(&doc.regions[index]);
    }
    if doc.regions.len() >= MAX_BOARD_REGIONS {
        return Err(CanvasBoardError::BadRequest(format!(
            "Board already has the maximum of {MAX_BOARD_REGIONS} regions"
        )));
    }
    let id = generate_region_id(&doc.regions, label);
    let (x, y) = auto_place_region(&doc.regions, DEFAULT_REGION_W, DEFAULT_REGION_H);
    doc.regions.push(CanvasRegion {
        id,
        name: label.to_string(),
        owner_tab_id: Some(tab_id.to_string()),
        owner_label: Some(label.to_string()),
        x,
        y,
        w: DEFAULT_REGION_W,
        h: DEFAULT_REGION_H,
        color: None,
        layout: None,
    });
    Ok(doc.regions.last().expect("pushed region"))
}

fn same_region_name(a: &str, b: &str) -> bool {
    a.to_lowercase() == b.to_lowercase()
}

/// Resolves a caller-supplied region by id, then by name (the caller's own region wins).
fn find_region<'a>(
    regions: &'a [CanvasRegion],
    caller: &CanvasCaller,
    key: &str,
) -> Option<&'a CanvasRegion> {
    regions.iter().find(|r| r.id == key).or_else(|| {
        let mut named = regions.iter().filter(|r| same_region_name(&r.name, key));
        let own = named
            .clone()
            .find(|r| r.owner_tab_id.as_deref() == caller.tab_id());
        own.or_else(|| named.next())
    })
}

fn next_item_id(items: &[Value], prefix: &str) -> String {
    let mut n = 1usize;
    loop {
        let candidate = format!("{prefix}-{n}");
        if !items
            .iter()
            .any(|item| item.get("id").and_then(Value::as_str) == Some(candidate.as_str()))
        {
            return candidate;
        }
        n += 1;
    }
}

fn default_item_size(kind: &str) -> (f64, f64) {
    match kind {
        "image" => (480.0, 320.0),
        "html" => (480.0, 360.0),
        "page" => (640.0, 480.0),
        "document" => (480.0, 400.0),
        "note" => (320.0, 180.0),
        "audio" => (420.0, 110.0),
        "video" => (520.0, 340.0),
        "model3d" => (480.0, 360.0),
        "compare" => (520.0, 360.0),
        _ => (320.0, 200.0),
    }
}

fn set_baseline(obj: &mut Map<String, Value>, baseline: &Option<Option<f64>>) {
    match baseline {
        Some(Some(value)) => {
            obj.insert("baseline".into(), json!(value));
        }
        Some(None) => {
            obj.remove("baseline");
        }
        None => {}
    }
}

fn validate_baselines(doc: &CanvasBoardDocument) -> Result<(), CanvasBoardError> {
    for item in &doc.items {
        let Some(value) = item.get("baseline") else {
            continue;
        };
        let valid_kind = matches!(
            item.get("kind").and_then(Value::as_str),
            Some("note" | "html")
        );
        let valid = value
            .as_f64()
            .zip(item.get("h").and_then(Value::as_f64))
            .is_some_and(|(baseline, height)| {
                baseline.is_finite()
                    && height.is_finite()
                    && baseline >= 0.0
                    && baseline <= height
                    && (baseline * 1024.0).fract() == 0.0
            });
        if !valid_kind || !valid {
            return Err(CanvasBoardError::BadRequest(
                "Baseline must be a 1/1024 px-exact note or html offset within the item height"
                    .into(),
            ));
        }
    }
    Ok(())
}

fn apply_single_op(
    doc: &mut CanvasBoardDocument,
    caller: &CanvasCaller,
    op: &CanvasBoardOp,
) -> Result<(), CanvasBoardError> {
    match op {
        CanvasBoardOp::AddItem {
            item,
            index,
            region,
        } => {
            if doc.items.len() >= MAX_BOARD_ITEMS {
                return Err(CanvasBoardError::BadRequest(format!(
                    "Board may contain at most {MAX_BOARD_ITEMS} items"
                )));
            }
            let mut obj: Map<String, Value> = item
                .as_object()
                .cloned()
                .ok_or_else(|| CanvasBoardError::BadRequest("Item must be a JSON object".into()))?;
            let kind = obj
                .get("kind")
                .and_then(Value::as_str)
                .ok_or_else(|| CanvasBoardError::BadRequest("Item requires a kind".into()))?
                .to_string();
            let id = match obj.get("id").and_then(Value::as_str) {
                Some(raw) => {
                    if !valid_id(raw) {
                        return Err(CanvasBoardError::BadRequest(
                            "Item id must be 1 to 64 letters, digits, '_' or '-'".into(),
                        ));
                    }
                    raw.to_string()
                }
                None => next_item_id(&doc.items, if kind == "note" { "note" } else { "item" }),
            };
            if doc
                .items
                .iter()
                .any(|existing| existing.get("id").and_then(Value::as_str) == Some(id.as_str()))
            {
                return Err(CanvasBoardError::BadRequest(format!(
                    "Item id '{id}' already exists on this board"
                )));
            }
            obj.insert("id".to_string(), Value::String(id));

            // Stamp authenticated author strictly from caller identity; never trust caller input.
            let author_value = serde_json::to_value(caller.author())
                .map_err(|e| CanvasBoardError::Internal(format!("Encode author: {e}")))?;
            obj.insert("author".to_string(), author_value);

            let requested_region = region
                .clone()
                .or_else(|| obj.get("region").and_then(Value::as_str).map(str::to_owned));

            let target_region = match (caller, requested_region) {
                (CanvasCaller::Tab { tab_id, label }, None) => {
                    Some(ensure_agent_region(doc, tab_id, label)?.clone())
                }
                (_, Some(region_id)) => {
                    let found = find_region(&doc.regions, caller, &region_id)
                        .cloned()
                        .ok_or_else(|| {
                            CanvasBoardError::BadRequest(format!(
                                "Region '{region_id}' does not exist on this board"
                            ))
                        })?;
                    check_region_write_authority(caller, &found)?;
                    Some(found)
                }
                (CanvasCaller::Owner, None) => None,
            };

            if let Some(reg) = target_region {
                obj.insert("region".to_string(), Value::String(reg.id.clone()));
                if !obj.contains_key("x") && !obj.contains_key("y") {
                    let (def_w, def_h) = default_item_size(&kind);
                    let w = obj.get("w").and_then(Value::as_f64).unwrap_or(def_w);
                    let h = obj.get("h").and_then(Value::as_f64).unwrap_or(def_h);
                    let (px, py) = auto_place_item_in_region(&reg, &doc.items, w, h);
                    obj.insert("x".to_string(), json!(px));
                    obj.insert("y".to_string(), json!(py));
                }
            } else {
                obj.remove("region");
            }

            let pos = index.unwrap_or(doc.items.len()).min(doc.items.len());
            doc.items.insert(pos, Value::Object(obj));
            Ok(())
        }
        CanvasBoardOp::UpdateItem {
            id,
            markdown,
            html,
            src,
            title,
            label,
            meta,
            region,
            baseline,
        } => {
            let idx = doc
                .items
                .iter()
                .position(|item| item.get("id").and_then(Value::as_str) == Some(id.as_str()))
                .ok_or_else(|| CanvasBoardError::NotFound(format!("Item '{id}' not found")))?;
            check_item_write_authority(doc, caller, &doc.items[idx], id)?;
            if let Some(Some(new_region_id)) = region {
                let target = doc
                    .regions
                    .iter()
                    .find(|r| r.id == *new_region_id)
                    .ok_or_else(|| {
                        CanvasBoardError::BadRequest(format!(
                            "Region '{new_region_id}' does not exist on this board"
                        ))
                    })?;
                check_region_write_authority(caller, target)?;
            }
            let obj = doc.items[idx]
                .as_object_mut()
                .ok_or_else(|| CanvasBoardError::Internal("Corrupt item entry".into()))?;
            if let Some(text) = markdown {
                if obj.get("kind").and_then(Value::as_str) != Some("note") {
                    return Err(CanvasBoardError::BadRequest(
                        "Only note items accept markdown updates".into(),
                    ));
                }
                obj.insert("markdown".to_string(), Value::String(text.clone()));
            }
            if let Some(markup) = html {
                if obj.get("kind").and_then(Value::as_str) != Some("html") {
                    return Err(CanvasBoardError::BadRequest(
                        "Only html items accept html updates".into(),
                    ));
                }
                obj.insert("html".to_string(), Value::String(markup.clone()));
            }
            if let Some(path) = src {
                if !matches!(
                    obj.get("kind").and_then(Value::as_str),
                    Some("image" | "page" | "document" | "audio" | "video" | "model3d")
                ) {
                    return Err(CanvasBoardError::BadRequest(
                        "Only src-backed items accept src updates".into(),
                    ));
                }
                obj.insert("src".to_string(), Value::String(path.clone()));
            }
            if let Some(opt_title) = title {
                match opt_title {
                    Some(t) => {
                        obj.insert("title".to_string(), Value::String(t.clone()));
                    }
                    None => {
                        obj.remove("title");
                    }
                }
            }
            if let Some(opt_label) = label {
                match opt_label {
                    Some(l) => {
                        obj.insert("label".to_string(), Value::String(l.clone()));
                    }
                    None => {
                        obj.remove("label");
                    }
                }
            }
            if let Some(opt_meta) = meta {
                match opt_meta {
                    Some(m) => {
                        obj.insert("meta".to_string(), Value::String(m.clone()));
                    }
                    None => {
                        obj.remove("meta");
                    }
                }
            }
            set_baseline(obj, baseline);
            if let Some(opt_region) = region {
                match opt_region {
                    Some(rid) => {
                        obj.insert("region".to_string(), Value::String(rid.clone()));
                    }
                    None => {
                        obj.remove("region");
                    }
                }
            }
            Ok(())
        }
        CanvasBoardOp::MoveItem {
            id,
            x,
            y,
            w,
            h,
            region,
            baseline,
        } => {
            let idx = doc
                .items
                .iter()
                .position(|item| item.get("id").and_then(Value::as_str) == Some(id.as_str()))
                .ok_or_else(|| CanvasBoardError::NotFound(format!("Item '{id}' not found")))?;
            check_item_write_authority(doc, caller, &doc.items[idx], id)?;
            if let Some(Some(new_region_id)) = region {
                let target = doc
                    .regions
                    .iter()
                    .find(|r| r.id == *new_region_id)
                    .ok_or_else(|| {
                        CanvasBoardError::BadRequest(format!(
                            "Region '{new_region_id}' does not exist on this board"
                        ))
                    })?;
                check_region_write_authority(caller, target)?;
            }
            let obj = doc.items[idx]
                .as_object_mut()
                .ok_or_else(|| CanvasBoardError::Internal("Corrupt item entry".into()))?;
            for (field, val) in [("x", x), ("y", y), ("w", w), ("h", h)] {
                if let Some(opt) = val {
                    match opt {
                        Some(num) => {
                            obj.insert(field.to_string(), json!(*num));
                        }
                        None => {
                            obj.remove(field);
                        }
                    }
                }
            }
            set_baseline(obj, baseline);
            if let Some(opt_region) = region {
                match opt_region {
                    Some(rid) => {
                        obj.insert("region".to_string(), Value::String(rid.clone()));
                    }
                    None => {
                        obj.remove("region");
                    }
                }
            }
            Ok(())
        }
        CanvasBoardOp::RemoveItem { id } => {
            let idx = doc
                .items
                .iter()
                .position(|item| item.get("id").and_then(Value::as_str) == Some(id.as_str()))
                .ok_or_else(|| CanvasBoardError::NotFound(format!("Item '{id}' not found")))?;
            check_item_write_authority(doc, caller, &doc.items[idx], id)?;
            doc.items.remove(idx);
            Ok(())
        }
        CanvasBoardOp::UpsertRegion { region } => {
            if !valid_id(&region.id) {
                return Err(CanvasBoardError::BadRequest(
                    "Region id must be 1 to 64 letters, digits, '_' or '-'".into(),
                ));
            }
            let name = region.name.trim();
            if name.is_empty() || name.len() > 80 {
                return Err(CanvasBoardError::BadRequest(
                    "Region name must be 1 to 80 bytes".into(),
                ));
            }
            validate_region_bounds(region.x, region.y, region.w, region.h)?;
            if let Some(existing) = doc.regions.iter_mut().find(|r| r.id == region.id) {
                check_region_write_authority(caller, existing)?;
                existing.name = name.to_string();
                existing.x = region.x;
                existing.y = region.y;
                existing.w = region.w;
                existing.h = region.h;
                if region.color.is_some() {
                    existing.color = region.color.clone();
                }
                if let CanvasCaller::Tab { tab_id, label } = caller {
                    existing.owner_tab_id = Some(tab_id.clone());
                    existing.owner_label = Some(label.clone());
                }
                return Ok(());
            }
            if doc.regions.len() >= MAX_BOARD_REGIONS {
                return Err(CanvasBoardError::BadRequest(format!(
                    "Board may contain at most {MAX_BOARD_REGIONS} regions"
                )));
            }
            doc.regions.push(CanvasRegion {
                id: region.id.clone(),
                name: name.to_string(),
                owner_tab_id: caller.tab_id().map(str::to_owned),
                owner_label: Some(caller.label().to_string()),
                x: region.x,
                y: region.y,
                w: region.w,
                h: region.h,
                color: region.color.clone(),
                layout: None,
            });
            Ok(())
        }
        CanvasBoardOp::RemoveRegion { id } => {
            let idx = doc
                .regions
                .iter()
                .position(|r| r.id == *id)
                .ok_or_else(|| CanvasBoardError::NotFound(format!("Region '{id}' not found")))?;
            check_region_write_authority(caller, &doc.regions[idx])?;
            if let CanvasCaller::Tab { .. } = caller {
                for item in &doc.items {
                    if item.get("region").and_then(Value::as_str) == Some(id.as_str()) {
                        let item_id = item.get("id").and_then(Value::as_str).unwrap_or("item");
                        check_item_write_authority(doc, caller, item, item_id)?;
                    }
                }
            }
            doc.regions.remove(idx);
            for item in &mut doc.items {
                if item.get("region").and_then(Value::as_str) == Some(id.as_str()) {
                    if let Some(obj) = item.as_object_mut() {
                        obj.remove("region");
                    }
                }
            }
            Ok(())
        }
        CanvasBoardOp::SetTitle { title } => {
            doc.title = title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            Ok(())
        }
        CanvasBoardOp::SetViews { views } => {
            if views.len() > MAX_BOARD_VIEWS {
                return Err(CanvasBoardError::BadRequest(format!(
                    "Board may contain at most {MAX_BOARD_VIEWS} views"
                )));
            }
            doc.views = views.clone();
            Ok(())
        }
    }
}

/// Applies all ops to a cloned document so any failure leaves the original untouched (zero partial writes).
pub fn apply_ops_to_document(
    current: &CanvasBoardDocument,
    caller: &CanvasCaller,
    ops: &[CanvasBoardOp],
) -> Result<CanvasBoardDocument, CanvasBoardError> {
    if ops.is_empty() {
        return Err(CanvasBoardError::BadRequest(
            "ops must contain at least one operation".into(),
        ));
    }
    let mut next = current.clone();
    for op in ops {
        let owner = matches!(caller, CanvasCaller::Owner);
        let old_item = if owner {
            match op {
                CanvasBoardOp::MoveItem { id, .. } => next
                    .items
                    .iter()
                    .find(|i| i.get("id").and_then(Value::as_str) == Some(id.as_str()))
                    .map(|i| {
                        (
                            ["x", "y", "w", "h", "region"].map(|key| i.get(key).cloned()),
                            i.get("region").and_then(Value::as_str).map(str::to_owned),
                        )
                    }),
                _ => None,
            }
        } else {
            None
        };
        let old_region = if owner {
            match op {
                CanvasBoardOp::UpsertRegion { region } => next
                    .regions
                    .iter()
                    .find(|r| r.id == region.id)
                    .map(|r| (r.x, r.y, r.w, r.h)),
                _ => None,
            }
        } else {
            None
        };
        apply_single_op(&mut next, caller, op)?;
        validate_baselines(&next)?;
        if owner {
            match op {
                CanvasBoardOp::MoveItem { id, .. } => {
                    let new = next
                        .items
                        .iter()
                        .find(|i| i.get("id").and_then(Value::as_str) == Some(id.as_str()));
                    if let (Some((old_fields, old_region_id)), Some(item)) = (old_item, new) {
                        let new_fields =
                            ["x", "y", "w", "h", "region"].map(|key| item.get(key).cloned());
                        let new_region_id = item
                            .get("region")
                            .and_then(Value::as_str)
                            .map(str::to_owned);
                        if old_fields != new_fields {
                            for region in &mut next.regions {
                                if old_region_id.as_deref() == Some(region.id.as_str())
                                    || new_region_id.as_deref() == Some(region.id.as_str())
                                {
                                    if let Some(layout) = &mut region.layout {
                                        layout.overridden = true;
                                    }
                                }
                            }
                        }
                    }
                }
                CanvasBoardOp::UpsertRegion { region } => {
                    let after = next
                        .regions
                        .iter()
                        .find(|r| r.id == region.id)
                        .map(|r| (r.x, r.y, r.w, r.h));
                    if old_region != after {
                        if let Some(layout) = &mut next.layout {
                            layout.overridden = true;
                        }
                    }
                }
                CanvasBoardOp::RemoveRegion { .. } => {
                    if let Some(layout) = &mut next.layout {
                        layout.overridden = true;
                    }
                }
                _ => {}
            }
        }
    }
    next.revision = current
        .revision
        .checked_add(1)
        .ok_or_else(|| CanvasBoardError::BadRequest("Board revision exhausted".into()))?;
    Ok(next)
}

pub fn claim_region_on_document(
    current: &CanvasBoardDocument,
    caller: &CanvasCaller,
    req: ClaimRegionRequest,
) -> Result<(CanvasBoardDocument, CanvasRegion), CanvasBoardError> {
    let mut next = current.clone();
    let existing_idx = if let Some(ref req_id) = req.id {
        if !valid_id(req_id) {
            return Err(CanvasBoardError::BadRequest(
                "Region id must be 1 to 64 letters, digits, '_' or '-'".into(),
            ));
        }
        next.regions.iter().position(|r| r.id == *req_id)
    } else if let Some(tab_id) = caller.tab_id() {
        // A new name claims another region, so one agent can group items into several.
        let wanted = req.name.as_deref().map(str::trim).filter(|s| !s.is_empty());
        next.regions.iter().position(|r| {
            r.owner_tab_id.as_deref() == Some(tab_id)
                && wanted.map_or(true, |name| same_region_name(&r.name, name))
        })
    } else {
        None
    };

    let region = if let Some(idx) = existing_idx {
        check_region_write_authority(caller, &next.regions[idx])?;
        let existing = &mut next.regions[idx];
        let new_x = req.x.unwrap_or(existing.x);
        let new_y = req.y.unwrap_or(existing.y);
        let new_w = req.w.unwrap_or(existing.w);
        let new_h = req.h.unwrap_or(existing.h);
        validate_region_bounds(new_x, new_y, new_w, new_h)?;
        existing.x = new_x;
        existing.y = new_y;
        existing.w = new_w;
        existing.h = new_h;
        if let Some(name) = req.name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            if name.len() > 80 {
                return Err(CanvasBoardError::BadRequest(
                    "Region name must be at most 80 bytes".into(),
                ));
            }
            existing.name = name.to_string();
        }
        if req.color.is_some() {
            existing.color = req.color;
        }
        if let CanvasCaller::Tab { tab_id, label } = caller {
            existing.owner_tab_id = Some(tab_id.clone());
            existing.owner_label = Some(label.clone());
        }
        existing.clone()
    } else {
        if next.regions.len() >= MAX_BOARD_REGIONS {
            return Err(CanvasBoardError::BadRequest(format!(
                "Board may contain at most {MAX_BOARD_REGIONS} regions"
            )));
        }
        let name = req
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| caller.label())
            .to_string();
        if name.len() > 80 {
            return Err(CanvasBoardError::BadRequest(
                "Region name must be at most 80 bytes".into(),
            ));
        }
        let w = req.w.unwrap_or(DEFAULT_REGION_W);
        let h = req.h.unwrap_or(DEFAULT_REGION_H);
        let (x, y) = match (req.x, req.y) {
            (Some(x), Some(y)) => (x, y),
            _ => auto_place_region(&next.regions, w, h),
        };
        validate_region_bounds(x, y, w, h)?;
        let id = match req.id {
            Some(explicit) => explicit,
            None => generate_region_id(&next.regions, &name),
        };
        let created = CanvasRegion {
            id,
            name,
            owner_tab_id: caller.tab_id().map(str::to_owned),
            owner_label: Some(caller.label().to_string()),
            x,
            y,
            w,
            h,
            color: req.color,
            layout: None,
        };
        next.regions.push(created.clone());
        created
    };

    if matches!(caller, CanvasCaller::Owner) && current.regions != next.regions {
        if let Some(layout) = &mut next.layout {
            layout.overridden = true;
        }
    }
    next.revision = current
        .revision
        .checked_add(1)
        .ok_or_else(|| CanvasBoardError::BadRequest("Board revision exhausted".into()))?;
    Ok((next, region))
}
