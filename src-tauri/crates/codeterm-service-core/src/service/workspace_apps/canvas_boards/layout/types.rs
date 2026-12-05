use super::Position;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LayoutSource {
    pub label: String,
    pub line: usize,
    pub text: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct LayoutFrame {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LayoutElement {
    pub frame: LayoutFrame,
    pub baseline: Option<f64>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LayoutScope {
    Region,
    Board,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LayoutInput {
    pub sources: Vec<LayoutSource>,
    pub scope: LayoutScope,
    pub frame: Option<LayoutFrame>,
    pub default_gap: f64,
    pub distribute_equal: bool,
    pub elements: BTreeMap<String, LayoutElement>,
    #[serde(default)]
    pub fixed_ids: BTreeSet<String>,
    #[serde(default)]
    pub creation_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LayoutOutput {
    pub frames: BTreeMap<String, LayoutFrame>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LayoutErrorCode {
    Syntax,
    UnknownItem,
    InvalidGeometry,
    UnsupportedBaseline,
    Unsatisfiable,
    Ambiguous,
    ResourceLimit,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LayoutError {
    pub code: LayoutErrorCode,
    pub message: String,
    pub positions: Vec<Position>,
    pub item_ids: Vec<String>,
}

impl std::fmt::Display for LayoutError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for LayoutError {}
