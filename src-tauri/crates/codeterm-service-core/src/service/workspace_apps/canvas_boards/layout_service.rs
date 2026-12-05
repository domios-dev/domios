use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::geometry::{resolved_items, ItemFrame};
use super::layout::{self, LayoutElement, LayoutFrame, LayoutInput, LayoutScope, LayoutSource};
use super::ops::{check_item_write_authority, check_region_write_authority, item_id_at};
use super::regions::{
    auto_place_region, generate_region_id, rect_overlaps, validate_region_bounds, DEFAULT_REGION_H,
    DEFAULT_REGION_W,
};
use super::storage::{
    self, CanvasBoardDocument, CanvasBoardError, CanvasLayoutFrame, CanvasLayoutSource,
    CanvasLayoutState, CanvasRegion, MAX_BOARD_REGIONS,
};
use super::{resolve_required_expected_revision, CanvasBoardOp, CanvasBoardsService, CanvasCaller};
use crate::service::workspace_apps::types::AppScope;
use crate::service::ServiceContext;

#[derive(Clone, Debug, Deserialize)]
pub struct LayoutRequest {
    pub expected_revision: Option<u64>,
    pub region_id: Option<String>,
    pub sources: Option<Vec<CanvasLayoutSource>>,
    pub frame: Option<CanvasLayoutFrame>,
    pub default_gap: Option<f64>,
    pub distribute_equal: Option<bool>,
    #[serde(default)]
    pub dry_run: bool,
    #[serde(default)]
    pub reapply: bool,
    #[serde(default)]
    pub force: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct LayoutResponse {
    pub id: String,
    pub scope: AppScope,
    pub revision: u64,
    pub before: CanvasBoardDocument,
    pub board: CanvasBoardDocument,
    pub ops: Vec<Value>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct RegionPlacement {
    pub relation: String,
    pub region_id: String,
    pub gap: Option<f64>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct PlaceRegionRequest {
    pub expected_revision: Option<u64>,
    pub id: Option<String>,
    pub name: Option<String>,
    pub w: Option<f64>,
    pub h: Option<f64>,
    pub color: Option<String>,
    pub place: Option<RegionPlacement>,
    pub source: Option<CanvasLayoutSource>,
}

fn frame(x: f64, y: f64, w: f64, h: f64) -> LayoutFrame {
    LayoutFrame { x, y, w, h }
}
fn region_frame(r: &CanvasRegion) -> LayoutFrame {
    frame(r.x, r.y, r.w, r.h)
}
fn solver_frame(f: &CanvasLayoutFrame) -> LayoutFrame {
    frame(f.x, f.y, f.w, f.h)
}
fn solver_sources(sources: &[CanvasLayoutSource]) -> Vec<LayoutSource> {
    sources
        .iter()
        .map(|s| LayoutSource {
            label: s.label.clone(),
            line: s.line,
            text: s.text.clone(),
        })
        .collect()
}
fn exact(value: f64) -> bool {
    value.is_finite() && (value * 1024.0).fract() == 0.0
}
fn validate_frame(f: LayoutFrame) -> Result<(), CanvasBoardError> {
    validate_region_bounds(f.x, f.y, f.w, f.h)?;
    if ![f.x, f.y, f.w, f.h].into_iter().all(exact) {
        return Err(CanvasBoardError::BadRequest(
            "Layout geometry must be exact multiples of 1/1024 px".into(),
        ));
    }
    Ok(())
}
fn layout_frame(item: ItemFrame) -> LayoutFrame {
    frame(item.x, item.y, item.w, item.h)
}
fn snapshot(doc: &CanvasBoardDocument, region: Option<&str>) -> BTreeMap<String, LayoutElement> {
    match region {
        Some(id) => doc
            .items
            .iter()
            .enumerate()
            .zip(resolved_items(doc))
            .filter(|((_, item), _)| item.get("region").and_then(Value::as_str) == Some(id))
            .map(|((index, item), geometry)| {
                (
                    item_id_at(item, index),
                    LayoutElement {
                        frame: layout_frame(geometry),
                        baseline: item.get("baseline").and_then(Value::as_f64),
                    },
                )
            })
            .collect(),
        None => doc
            .regions
            .iter()
            .map(|r| {
                (
                    r.id.clone(),
                    LayoutElement {
                        frame: region_frame(r),
                        baseline: None,
                    },
                )
            })
            .collect(),
    }
}
fn collides(a: LayoutFrame, b: LayoutFrame) -> bool {
    rect_overlaps(a.x, a.y, a.w, a.h, b.x, b.y, b.w, b.h)
}
fn contains(outer: LayoutFrame, inner: LayoutFrame) -> bool {
    inner.x >= outer.x
        && inner.y >= outer.y
        && inner.x + inner.w <= outer.x + outer.w
        && inner.y + inner.h <= outer.y + outer.h
}
fn validate_foreign_containment(
    before: &CanvasBoardDocument,
    after: &CanvasBoardDocument,
    tab: &str,
) -> Result<(), CanvasBoardError> {
    let frames = resolved_items(before);
    for old in &before.regions {
        let new = after
            .regions
            .iter()
            .find(|r| r.id == old.id)
            .ok_or_else(|| CanvasBoardError::Forbidden("Foreign region was removed".into()))?;
        if region_frame(old) == region_frame(new) {
            continue;
        }
        for (item, item_geometry) in before.items.iter().zip(&frames) {
            let author = item
                .get("author")
                .and_then(|a| a.get("tab_id"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    CanvasBoardError::Forbidden("Cannot verify item attribution".into())
                })?;
            let item_region = item.get("region").and_then(Value::as_str);
            let region_owner = item_region
                .and_then(|id| before.regions.iter().find(|r| r.id == id))
                .and_then(|r| r.owner_tab_id.as_deref());
            let foreign = author != tab || region_owner != Some(tab);
            let f = layout_frame(*item_geometry);
            validate_frame(f)
                .map_err(|_| CanvasBoardError::Forbidden("Cannot verify item geometry".into()))?;
            let was_contained = contains(region_frame(old), f);
            let is_contained = contains(region_frame(new), f);
            let intrudes = !collides(region_frame(old), f) && collides(region_frame(new), f);
            if (item_region == Some(old.id.as_str()) && (!was_contained || !is_contained))
                || (foreign && (was_contained != is_contained || intrudes))
            {
                return Err(CanvasBoardError::Forbidden("Foreign item containment must remain unchanged, and assigned items must remain inside their region".into()));
            }
        }
    }
    Ok(())
}
fn no_new_collisions(
    before: &CanvasBoardDocument,
    after: &CanvasBoardDocument,
) -> Result<(), CanvasBoardError> {
    for (i, a) in after.regions.iter().enumerate() {
        for b in after.regions.iter().skip(i + 1) {
            if !collides(region_frame(a), region_frame(b)) {
                continue;
            }
            let prior_a = before.regions.iter().find(|r| r.id == a.id);
            let prior_b = before.regions.iter().find(|r| r.id == b.id);
            if !prior_a
                .zip(prior_b)
                .is_some_and(|(x, y)| collides(region_frame(x), region_frame(y)))
            {
                return Err(CanvasBoardError::BadRequest(format!(
                    "Regions '{}' and '{}' overlap",
                    a.id, b.id
                )));
            }
        }
    }
    Ok(())
}
fn team_anchor(svc: &ServiceContext, caller: &CanvasCaller, scope: &AppScope) -> bool {
    let (CanvasCaller::Tab { tab_id, .. }, AppScope::Team { team_id }) = (caller, scope) else {
        return false;
    };
    let mux = svc.mux.read();
    mux.get_team(team_id).is_some()
        && mux.get_tab(tab_id).is_some_and(|tab| {
            tab.anchors_team() && tab.team_id.as_deref() == Some(team_id.as_str())
        })
}
fn revision(current: &CanvasBoardDocument, expected: u64) -> Result<(), CanvasBoardError> {
    if current.revision != expected {
        return Err(CanvasBoardError::RevisionConflict {
            current_revision: current.revision,
            board: current.clone(),
            message: format!("Board is at revision {}, not {expected}.", current.revision),
        });
    }
    Ok(())
}
fn next_revision(current: &CanvasBoardDocument) -> Result<u64, CanvasBoardError> {
    current
        .revision
        .checked_add(1)
        .ok_or_else(|| CanvasBoardError::BadRequest("Board revision exhausted".into()))
}
fn state_for_request(
    current: &CanvasBoardDocument,
    req: &LayoutRequest,
) -> Result<CanvasLayoutState, CanvasBoardError> {
    let prior = match &req.region_id {
        Some(id) => current
            .regions
            .iter()
            .find(|r| r.id == *id)
            .ok_or_else(|| CanvasBoardError::NotFound(format!("Region '{id}' not found")))?
            .layout
            .as_ref(),
        None => current.layout.as_ref(),
    };
    if req.reapply {
        if req.sources.is_some()
            || req.frame.is_some()
            || req.default_gap.is_some()
            || req.distribute_equal.is_some()
        {
            return Err(CanvasBoardError::BadRequest(
                "Reapply cannot include sources or settings".into(),
            ));
        }
        let mut saved = prior
            .cloned()
            .ok_or_else(|| CanvasBoardError::BadRequest("No saved layout to reapply".into()))?;
        if saved.overridden && !req.force {
            return Err(CanvasBoardError::BadRequest(
                "Layout is overridden; force is required".into(),
            ));
        }
        saved.overridden = false;
        return Ok(saved);
    }
    let sources = req
        .sources
        .clone()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| CanvasBoardError::BadRequest("Layout requires sources".into()))?;
    if req.region_id.is_some() && req.frame.is_some() {
        return Err(CanvasBoardError::BadRequest(
            "Region layout frame is derived by the server".into(),
        ));
    }
    let gap = req
        .default_gap
        .or_else(|| prior.map(|p| p.default_gap))
        .unwrap_or(if req.region_id.is_some() { 24.0 } else { 80.0 });
    Ok(CanvasLayoutState {
        sources,
        frame: req.frame.clone(),
        default_gap: gap,
        distribute_equal: req.distribute_equal.unwrap_or(false),
        overridden: false,
    })
}

fn calculate(
    current: &CanvasBoardDocument,
    caller: &CanvasCaller,
    manager: bool,
    req: &LayoutRequest,
) -> Result<(CanvasBoardDocument, Vec<Value>), CanvasBoardError> {
    let state = state_for_request(current, req)?;
    let region = req
        .region_id
        .as_ref()
        .and_then(|id| current.regions.iter().find(|r| r.id == *id));
    if let Some(region) = region {
        check_region_write_authority(caller, region)?;
    }
    let input = LayoutInput {
        sources: solver_sources(&state.sources),
        scope: if region.is_some() {
            LayoutScope::Region
        } else {
            LayoutScope::Board
        },
        frame: region
            .map(region_frame)
            .or_else(|| state.frame.as_ref().map(solver_frame)),
        default_gap: state.default_gap,
        distribute_equal: state.distribute_equal,
        elements: snapshot(current, req.region_id.as_deref()),
        fixed_ids: BTreeSet::new(),
        creation_id: None,
    };
    let output = layout::solve(&input).map_err(CanvasBoardError::Layout)?;
    let item_frames = resolved_items(current);
    let mut next = current.clone();
    let mut preview = Vec::new();
    let mut item_ops = Vec::new();
    let mut region_updates = Vec::new();
    for (id, geometry) in output.frames {
        validate_frame(geometry)?;
        if let Some(region) = region {
            let (item, current_frame) = current
                .items
                .iter()
                .enumerate()
                .zip(&item_frames)
                .find(|((index, item), _)| {
                    item_id_at(item, *index) == id
                        && item.get("region").and_then(Value::as_str) == Some(region.id.as_str())
                })
                .map(|((_, item), geometry)| (item, geometry))
                .ok_or_else(|| {
                    CanvasBoardError::NotFound(format!("Item '{id}' not found in region"))
                })?;
            check_item_write_authority(current, caller, item, &id)?;
            if !contains(region_frame(region), geometry) {
                return Err(CanvasBoardError::BadRequest(format!(
                    "Item '{id}' leaves its region"
                )));
            }
            if layout_frame(*current_frame) != geometry {
                let w = (current_frame.w != geometry.w).then_some(Some(geometry.w));
                let h = (current_frame.h != geometry.h).then_some(Some(geometry.h));
                item_ops.push(CanvasBoardOp::MoveItem {
                    id: id.clone(),
                    x: Some(Some(geometry.x)),
                    y: Some(Some(geometry.y)),
                    w,
                    h,
                    region: None,
                    baseline: None,
                });
                let mut op = json!({"op":"move_item", "id":id, "x":geometry.x,"y":geometry.y});
                if w.is_some() {
                    op["w"] = json!(geometry.w);
                }
                if h.is_some() {
                    op["h"] = json!(geometry.h);
                }
                preview.push(op);
            }
        } else {
            let target =
                current.regions.iter().find(|r| r.id == id).ok_or_else(|| {
                    CanvasBoardError::NotFound(format!("Region '{id}' not found"))
                })?;
            if !manager {
                check_region_write_authority(caller, target)?;
            }
            let old_frame = region_frame(target);
            if old_frame != geometry {
                if matches!(caller, CanvasCaller::Owner) {
                    let dx = geometry.x - old_frame.x;
                    let dy = geometry.y - old_frame.y;
                    for (index, (item, item_frame)) in
                        current.items.iter().zip(&item_frames).enumerate()
                    {
                        if item.get("region").and_then(Value::as_str) != Some(id.as_str()) {
                            continue;
                        }
                        let old_item = layout_frame(*item_frame);
                        validate_frame(old_item)?;
                        if !contains(old_frame, old_item) {
                            return Err(CanvasBoardError::BadRequest(format!(
                                "Cannot move region '{id}': an assigned item is outside its frame"
                            )));
                        }
                        let translated =
                            frame(old_item.x + dx, old_item.y + dy, old_item.w, old_item.h);
                        validate_frame(translated)?;
                        if !contains(geometry, translated) {
                            return Err(CanvasBoardError::BadRequest(format!(
                                "Cannot move region '{id}': an assigned item would leave its frame"
                            )));
                        }
                        if dx != 0.0 || dy != 0.0 {
                            let item_id = item_id_at(item, index);
                            item_ops.push(CanvasBoardOp::MoveItem {
                                id: item_id.clone(),
                                x: Some(Some(translated.x)),
                                y: Some(Some(translated.y)),
                                w: None,
                                h: None,
                                region: None,
                                baseline: None,
                            });
                            preview.push(json!({"op":"move_item", "id":item_id, "x":translated.x, "y":translated.y}));
                        }
                    }
                }
                region_updates.push((id.clone(), geometry));
                preview.push(json!({"op":"move_region", "id":id, "x":geometry.x,"y":geometry.y,"w":geometry.w,"h":geometry.h}));
            }
        }
    }
    if !item_ops.is_empty() {
        next = super::apply_ops_to_document(current, caller, &item_ops)?;
    }
    for (id, geometry) in region_updates {
        let target = next
            .regions
            .iter_mut()
            .find(|r| r.id == id)
            .ok_or_else(|| CanvasBoardError::NotFound(format!("Region '{id}' not found")))?;
        target.x = geometry.x;
        target.y = geometry.y;
        target.w = geometry.w;
        target.h = geometry.h;
    }
    if manager {
        if let CanvasCaller::Tab { tab_id, .. } = caller {
            validate_foreign_containment(current, &next, tab_id)?;
        }
    }
    no_new_collisions(current, &next)?;
    match req.region_id.as_ref() {
        Some(id) => {
            next.regions
                .iter_mut()
                .find(|r| r.id == *id)
                .ok_or_else(|| CanvasBoardError::NotFound(format!("Region '{id}' not found")))?
                .layout = Some(state)
        }
        None => next.layout = Some(state),
    }
    next.revision = next_revision(current)?;
    Ok((next, preview))
}

impl CanvasBoardsService {
    pub fn apply_layout(
        &self,
        svc: &ServiceContext,
        caller: &CanvasCaller,
        board_id: &str,
        expected_scope: Option<&AppScope>,
        if_match: Option<u64>,
        req: LayoutRequest,
    ) -> Result<LayoutResponse, CanvasBoardError> {
        let expected = resolve_required_expected_revision(req.expected_revision, if_match)?;
        let (scope, path) = self.locate_authorized_board(svc, caller, board_id, expected_scope)?;
        let lock = self.board_lock(&scope, board_id);
        let guard = lock.lock();
        Self::authorize_scope(svc, caller, &scope)?;
        let (current, _) = storage::read_board_file(&path)?;
        revision(&current, expected)?;
        let manager = req.region_id.is_none() && team_anchor(svc, caller, &scope);
        if req.region_id.is_none() && matches!(caller, CanvasCaller::Tab { .. }) && !manager {
            return Err(CanvasBoardError::Forbidden(
                "Only the board Team's anchoring Orchestrator can arrange regions".into(),
            ));
        }
        let (next, ops) = calculate(&current, caller, manager, &req)?;
        if req.dry_run {
            storage::serialize_board_v2(&next)?;
        } else {
            storage::write_board_atomic(&path, &next)?;
        }
        drop(guard);
        if !req.dry_run {
            self.broadcast_update(&scope, board_id, &next);
        }
        Ok(LayoutResponse {
            id: board_id.into(),
            scope,
            revision: next.revision,
            before: current,
            board: next,
            ops,
        })
    }
}

impl CanvasBoardsService {
    pub fn place_region(
        &self,
        svc: &ServiceContext,
        caller: &CanvasCaller,
        board_id: &str,
        expected_scope: Option<&AppScope>,
        if_match: Option<u64>,
        req: PlaceRegionRequest,
    ) -> Result<super::ClaimRegionResponse, CanvasBoardError> {
        let expected = resolve_required_expected_revision(req.expected_revision, if_match)?;
        if req.place.is_some() && req.source.is_some() {
            return Err(CanvasBoardError::BadRequest(
                "place and source are mutually exclusive".into(),
            ));
        }
        let (scope, path) = self.locate_authorized_board(svc, caller, board_id, expected_scope)?;
        let lock = self.board_lock(&scope, board_id);
        let guard = lock.lock();
        Self::authorize_scope(svc, caller, &scope)?;
        let (current, _) = storage::read_board_file(&path)?;
        revision(&current, expected)?;
        if current.regions.len() >= MAX_BOARD_REGIONS {
            return Err(CanvasBoardError::BadRequest(
                "Board region limit reached".into(),
            ));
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
        let id = match req.id {
            Some(id) => storage::validate_board_id(&id)?,
            None => generate_region_id(&current.regions, &name),
        };
        if current.regions.iter().any(|r| r.id == id) {
            return Err(CanvasBoardError::BadRequest(format!(
                "Region '{id}' already exists"
            )));
        }
        let w = req.w.unwrap_or(DEFAULT_REGION_W);
        let h = req.h.unwrap_or(DEFAULT_REGION_H);
        let (mut x, mut y) = auto_place_region(&current.regions, w, h);
        if let Some(place) = req.place {
            let anchor = current
                .regions
                .iter()
                .find(|r| r.id == place.region_id)
                .ok_or_else(|| {
                    CanvasBoardError::NotFound(format!("Region '{}' not found", place.region_id))
                })?;
            let gap = place.gap.unwrap_or(80.0);
            if !exact(gap) || !(0.0..=100_000.0).contains(&gap) {
                return Err(CanvasBoardError::BadRequest(
                    "Placement gap must be a nonnegative exact multiple of 1/1024 px".into(),
                ));
            }
            (x, y) = match place.relation.as_str() {
                "right_of" => (anchor.x + anchor.w + gap, anchor.y),
                "left_of" => (anchor.x - w - gap, anchor.y),
                "above" => (anchor.x, anchor.y - h - gap),
                "below" => (anchor.x, anchor.y + anchor.h + gap),
                _ => {
                    return Err(CanvasBoardError::BadRequest(
                        "Unknown placement relation".into(),
                    ))
                }
            };
        }
        let mut region = CanvasRegion {
            id: id.clone(),
            name,
            owner_tab_id: caller.tab_id().map(str::to_owned),
            owner_label: Some(caller.label().into()),
            x,
            y,
            w,
            h,
            color: req.color,
            layout: None,
        };
        validate_frame(region_frame(&region))?;
        let mut next = current.clone();
        next.regions.push(region.clone());
        if let Some(source) = req.source {
            let input = LayoutInput {
                sources: solver_sources(&[source]),
                scope: LayoutScope::Board,
                frame: None,
                default_gap: 80.0,
                distribute_equal: false,
                elements: snapshot(&next, None),
                fixed_ids: current.regions.iter().map(|r| r.id.clone()).collect(),
                creation_id: Some(id.clone()),
            };
            let output = layout::solve(&input).map_err(CanvasBoardError::Layout)?;
            let mut found = false;
            for (output_id, f) in output.frames {
                validate_frame(f)?;
                if output_id == id {
                    region.x = f.x;
                    region.y = f.y;
                    region.w = f.w;
                    region.h = f.h;
                    found = true;
                } else if current
                    .regions
                    .iter()
                    .find(|r| r.id == output_id)
                    .is_none_or(|r| region_frame(r) != f)
                {
                    return Err(CanvasBoardError::Forbidden(
                        "Placement cannot modify existing regions".into(),
                    ));
                }
            }
            if !found {
                return Err(CanvasBoardError::BadRequest(
                    "Placement must name the new region".into(),
                ));
            }
            *next
                .regions
                .last_mut()
                .ok_or_else(|| CanvasBoardError::Internal("Missing created region".into()))? =
                region.clone();
        }
        no_new_collisions(&current, &next)?;
        next.revision = next_revision(&current)?;
        storage::write_board_atomic(&path, &next)?;
        drop(guard);
        self.broadcast_update(&scope, board_id, &next);
        Ok(super::ClaimRegionResponse {
            id: board_id.into(),
            scope,
            revision: next.revision,
            region,
            board: next,
        })
    }
}
#[cfg(test)]
mod tests;
