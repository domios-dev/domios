mod linear;
mod model;
mod program;
mod rational;
mod syntax;
mod types;

use std::collections::{BTreeMap, BTreeSet};

use model::{Expr, Model};
use program::{Comparison, Constraint, ProgramError};
use rational::Rational as R;
use syntax::{Align, Axis, Dimension, Node, Relation, Statement};

pub use syntax::Position;
pub use types::{
    LayoutElement, LayoutError, LayoutErrorCode, LayoutFrame, LayoutInput, LayoutOutput,
    LayoutScope, LayoutSource,
};

fn failure(
    code: LayoutErrorCode,
    message: impl Into<String>,
    positions: Vec<Position>,
    item_ids: Vec<String>,
) -> LayoutError {
    LayoutError {
        code,
        message: message.into(),
        positions,
        item_ids,
    }
}

fn ticks(value: f64) -> Option<i128> {
    let scaled = value * 1024.0;
    if !scaled.is_finite() || scaled.fract() != 0.0 || scaled.abs() > 1_024_000_000.0 {
        None
    } else {
        Some(scaled as i128)
    }
}

fn frame_ticks(frame: LayoutFrame) -> Option<[i128; 4]> {
    let values = [
        ticks(frame.x)?,
        ticks(frame.y)?,
        ticks(frame.w)?,
        ticks(frame.h)?,
    ];
    if values[2] <= 0 || values[3] <= 0 || values[2] > 102_400_000 || values[3] > 102_400_000 {
        None
    } else {
        Some(values)
    }
}

fn item_positions(statements: &[Statement]) -> BTreeMap<String, Position> {
    let mut ids = BTreeMap::new();
    for statement in statements {
        let items: Vec<&syntax::Item> = match statement {
            Statement::Chain { nodes, .. } => nodes
                .iter()
                .filter_map(|node| match node {
                    Node::Item(item) => Some(item),
                    Node::Edge(_) => None,
                })
                .collect(),
            Statement::Grid { items, .. } => items.iter().collect(),
        };
        for item in items {
            ids.entry(item.id.clone())
                .or_insert_with(|| item.position.clone());
            for predicate in &item.predicates {
                if let Dimension::Item(id) = &predicate.dimension {
                    ids.entry(id.clone())
                        .or_insert_with(|| predicate.position.clone());
                }
            }
        }
    }
    ids
}

fn statement_positions(statements: &[Statement]) -> Vec<Position> {
    let mut result = Vec::new();
    for id in input
        .fixed_ids
        .iter()
        .filter(|id| current.contains_key(*id))
    {
        let geometry = current[id];
        for (index, value) in geometry.into_iter().enumerate() {
            let variable = Expr::variable(model.index(id, index));
            model.relation(variable, Expr::constant(value), Comparison::Equal, 1000)?;
        }
    }
    if let Some(creation_id) = &input.creation_id {
        let Statement::Chain {
            axis, nodes, align, ..
        } = &statements[0]
        else {
            return Err(failure(
                LayoutErrorCode::InvalidGeometry,
                "creation requires one chain",
                statement_positions(&statements),
                vec![creation_id.clone()],
            ));
        };
        if align.is_none() {
            let anchor = nodes
                .iter()
                .find_map(|node| match node {
                    Node::Item(item) if input.fixed_ids.contains(&item.id) => Some(&item.id),
                    _ => None,
                })
                .ok_or_else(|| {
                    failure(
                        LayoutErrorCode::InvalidGeometry,
                        "creation requires an existing anchor",
                        statement_positions(&statements),
                        vec![creation_id.clone()],
                    )
                })?;
            let cross_axis = if *axis == Axis::Horizontal {
                Axis::Vertical
            } else {
                Axis::Horizontal
            };
            let new_start = model.coordinate(creation_id, cross_axis, false);
            let anchor_start = model.coordinate(anchor, cross_axis, false);
            model.relation(new_start, anchor_start, Comparison::Equal, 1000)?;
        }
    }
    for statement in statements {
        match statement {
            Statement::Chain {
                nodes, gaps, align, ..
            } => {
                for node in nodes {
                    match node {
                        Node::Edge(position) => result.push(position.clone()),
                        Node::Item(item) => {
                            result.push(item.position.clone());
                            result.extend(
                                item.predicates
                                    .iter()
                                    .map(|predicate| predicate.position.clone()),
                            );
                        }
                    }
                }
                result.extend(gaps.iter().map(|gap| gap.position.clone()));
                if let Some((_, position)) = align {
                    result.push(position.clone());
                }
            }
            Statement::Grid {
                items, position, ..
            } => {
                result.push(position.clone());
                result.extend(items.iter().map(|item| item.position.clone()));
            }
        }
    }
    result
}

fn alignment(
    model: &Model,
    id: &str,
    align: Align,
    baseline: Option<i128>,
    position: &Position,
) -> Result<Expr, LayoutError> {
    let (position_index, size_index) = match align {
        Align::Top | Align::Bottom | Align::Baseline => (1, 3),
        Align::Leading | Align::Trailing => (0, 2),
        Align::Center => unreachable!("center depends on axis"),
    };
    let mut result = Expr::variable(model.index(id, position_index));
    match align {
        Align::Bottom | Align::Trailing => result.terms.push((model.index(id, size_index), 1)),
        Align::Baseline => {
            result.constant = baseline.ok_or_else(|| {
                failure(
                    LayoutErrorCode::UnsupportedBaseline,
                    "item has no baseline metric",
                    vec![position.clone()],
                    vec![id.to_owned()],
                )
            })?
        }
        _ => {}
    }
    Ok(result)
}

fn chain_node(
    model: &Model,
    node: &Node,
    axis: Axis,
    previous: bool,
    frame: Option<[i128; 4]>,
) -> Result<Expr, LayoutError> {
    match node {
        Node::Edge(_) => model.node(node, axis, !previous, frame),
        Node::Item(_) => model.node(node, axis, previous, frame),
    }
}

pub fn solve(input: &LayoutInput) -> Result<LayoutOutput, LayoutError> {
    let fallback = input
        .sources
        .first()
        .map(|s| Position {
            source: s.label.clone(),
            line: s.line.max(1),
            column: 1,
        })
        .into_iter()
        .collect::<Vec<_>>();
    let mut statements = Vec::new();
    for source in &input.sources {
        if source.text.trim().is_empty() {
            continue;
        }
        if source.line == 0 {
            return Err(failure(
                LayoutErrorCode::Syntax,
                "source line must be 1-based",
                fallback.clone(),
                vec![],
            ));
        }
        statements.push(
            syntax::parse(&source.label, source.line, &source.text).map_err(|error| {
                failure(
                    LayoutErrorCode::Syntax,
                    error.message,
                    vec![error.position],
                    vec![],
                )
            })?,
        );
    }
    if statements.is_empty() {
        return Err(failure(
            LayoutErrorCode::Syntax,
            "layout contains no statements",
            fallback,
            vec![],
        ));
    }
    let id_positions = item_positions(&statements);
    if id_positions.is_empty() || id_positions.len() > 64 {
        return Err(failure(
            LayoutErrorCode::ResourceLimit,
            "layout must name 1 to 64 elements",
            id_positions.values().cloned().collect(),
            id_positions.keys().cloned().collect(),
        ));
    }
    let mut current = BTreeMap::new();
    let mut baselines = BTreeMap::new();
    for (id, position) in &id_positions {
        let item = input.elements.get(id).ok_or_else(|| {
            failure(
                LayoutErrorCode::UnknownItem,
                "item is not in the layout scope",
                vec![position.clone()],
                vec![id.clone()],
            )
        })?;
        let geometry = frame_ticks(item.frame).ok_or_else(|| {
            failure(
                LayoutErrorCode::InvalidGeometry,
                "invalid or nonrepresentable item geometry",
                vec![position.clone()],
                vec![id.clone()],
            )
        })?;
        let baseline = item.baseline.map(ticks).transpose_option().ok_or_else(|| {
            failure(
                LayoutErrorCode::InvalidGeometry,
                "invalid baseline metric",
                vec![position.clone()],
                vec![id.clone()],
            )
        })?;
        if baseline.is_some_and(|value| value < 0 || value > geometry[3]) {
            return Err(failure(
                LayoutErrorCode::InvalidGeometry,
                "baseline is outside item height",
                vec![position.clone()],
                vec![id.clone()],
            ));
        }
        current.insert(id.clone(), geometry);
        baselines.insert(id.clone(), baseline);
    }
    let frame = match input.frame {
        Some(value) => Some(frame_ticks(value).ok_or_else(|| {
            failure(
                LayoutErrorCode::InvalidGeometry,
                "invalid or nonrepresentable layout frame",
                id_positions.values().cloned().collect(),
                vec![],
            )
        })?),
        None if matches!(input.scope, LayoutScope::Region) => {
            return Err(failure(
                LayoutErrorCode::InvalidGeometry,
                "region layout requires a frame",
                id_positions.values().cloned().collect(),
                vec![],
            ))
        }
        None => None,
    };
    let gap = ticks(input.default_gap)
        .filter(|n| *n >= 0)
        .ok_or_else(|| {
            failure(
                LayoutErrorCode::InvalidGeometry,
                "invalid default gap",
                id_positions.values().cloned().collect(),
                vec![],
            )
        })?;
    if let Some(creation_id) = &input.creation_id {
        let is_valid = matches!(input.scope, LayoutScope::Board)
            && id_positions.contains_key(creation_id)
            && !input.fixed_ids.contains(creation_id)
            && id_positions
                .keys()
                .all(|id| id == creation_id || input.fixed_ids.contains(id))
            && statements.len() == 1;
        if !is_valid {
            return Err(failure(
                LayoutErrorCode::InvalidGeometry,
                "invalid creation anchors",
                statement_positions(&statements),
                id_positions.keys().cloned().collect(),
            ));
        }
    }
    let mut model = Model {
        ids: id_positions.keys().cloned().collect(),
        positions: statement_positions(&statements),
        constraints: Vec::new(),
    };
    let mut constrained_sizes = BTreeSet::new();
    for statement in &statements {
        match statement {
            Statement::Chain { axis, nodes, .. } => {
                for node in nodes {
                    if let Node::Item(item) = node {
                        for predicate in &item.predicates {
                            constrained_sizes.insert((item.id.clone(), *axis as u8));
                            if let Dimension::Item(id) = &predicate.dimension {
                                constrained_sizes.insert((id.clone(), *axis as u8));
                            }
                        }
                    }
                }
            }
            Statement::Grid { items, .. } => {
                for item in items {
                    constrained_sizes.insert((item.id.clone(), Axis::Horizontal as u8));
                }
            }
        }
    }
    for id in model.ids.clone() {
        let geom = current[&id];
        for (axis, dimension) in [(Axis::Horizontal, 2), (Axis::Vertical, 3)] {
            let size = model.dim(&id, axis);
            model.relation(size.clone(), Expr::constant(1), Comparison::Greater, 1000)?;
            if !constrained_sizes.contains(&(id.clone(), axis as u8)) {
                model.relation(
                    size,
                    Expr::constant(geom[dimension]),
                    Comparison::Equal,
                    1000,
                )?;
            }
        }
        if let Some(baseline) = baselines[&id] {
            model.relation(
                model.dim(&id, Axis::Vertical),
                Expr::constant(baseline),
                Comparison::Greater,
                1000,
            )?;
        }
        if let Some(frame) = frame {
            for (axis, offset, size) in [
                (Axis::Horizontal, frame[0], frame[2]),
                (Axis::Vertical, frame[1], frame[3]),
            ] {
                let start = model.coordinate(&id, axis, false);
                let end = model.coordinate(&id, axis, true);
                model.relation(start, Expr::constant(offset), Comparison::Greater, 1000)?;
                model.relation(end, Expr::constant(offset + size), Comparison::Less, 1000)?;
            }
        }
    }
    for id in input
        .fixed_ids
        .iter()
        .filter(|id| current.contains_key(*id))
    {
        let geometry = current[id];
        for (index, value) in geometry.into_iter().enumerate() {
            let variable = Expr::variable(model.index(id, index));
            model.relation(variable, Expr::constant(value), Comparison::Equal, 1000)?;
        }
    }
    if let Some(creation_id) = &input.creation_id {
        let Statement::Chain {
            axis, nodes, align, ..
        } = &statements[0]
        else {
            return Err(failure(
                LayoutErrorCode::InvalidGeometry,
                "creation requires one chain",
                statement_positions(&statements),
                vec![creation_id.clone()],
            ));
        };
        if align.is_none() {
            let anchor = nodes
                .iter()
                .find_map(|node| match node {
                    Node::Item(item) if input.fixed_ids.contains(&item.id) => Some(&item.id),
                    _ => None,
                })
                .ok_or_else(|| {
                    failure(
                        LayoutErrorCode::InvalidGeometry,
                        "creation requires an existing anchor",
                        statement_positions(&statements),
                        vec![creation_id.clone()],
                    )
                })?;
            let cross_axis = if *axis == Axis::Horizontal {
                Axis::Vertical
            } else {
                Axis::Horizontal
            };
            let new_start = model.coordinate(creation_id, cross_axis, false);
            let anchor_start = model.coordinate(anchor, cross_axis, false);
            model.relation(new_start, anchor_start, Comparison::Equal, 1000)?;
        }
    }
    for statement in statements {
        match statement {
            Statement::Chain {
                axis,
                nodes,
                gaps,
                align,
            } => {
                for (i, connector) in gaps.iter().enumerate() {
                    let mut right = chain_node(&model, &nodes[i], axis, true, frame)?;
                    right.constant += connector.ticks.map(i128::from).unwrap_or(gap);
                    let left = chain_node(&model, &nodes[i + 1], axis, false, frame)?;
                    model.relation(left, right, Comparison::Equal, connector.priority)?;
                }
                if input.distribute_equal {
                    let mut distances = Vec::new();
                    for pair in nodes.windows(2) {
                        if let (Node::Item(left), Node::Item(right)) = (&pair[0], &pair[1]) {
                            distances.push(
                                model
                                    .coordinate(&right.id, axis, false)
                                    .subtract(model.coordinate(&left.id, axis, true)),
                            );
                        }
                    }
                    if let Some((first, rest)) = distances.split_first() {
                        for distance in rest {
                            model.relation(
                                first.clone(),
                                distance.clone(),
                                Comparison::Equal,
                                1000,
                            )?;
                        }
                    }
                }
                for node in &nodes {
                    if let Node::Item(item) = node {
                        for predicate in &item.predicates {
                            let right = match &predicate.dimension {
                                Dimension::Pixels(value) => Expr::constant(i128::from(*value)),
                                Dimension::Item(id) => model.dim(id, axis),
                            };
                            let comparison = match predicate.relation {
                                Relation::Equal => Comparison::Equal,
                                Relation::AtLeast => Comparison::Greater,
                                Relation::AtMost => Comparison::Less,
                            };
                            model.relation(
                                model.dim(&item.id, axis),
                                right,
                                comparison,
                                predicate.priority,
                            )?;
                        }
                    }
                }
                if let Some((align, position)) = align {
                    let items: Vec<&syntax::Item> = nodes
                        .iter()
                        .filter_map(|node| {
                            if let Node::Item(item) = node {
                                Some(item)
                            } else {
                                None
                            }
                        })
                        .collect();
                    if let Some((first, rest)) = items.split_first() {
                        let expression = |item: &syntax::Item| -> Result<Expr, LayoutError> {
                            if align == Align::Center {
                                let (p, s) = if axis == Axis::Horizontal {
                                    (1, 3)
                                } else {
                                    (0, 2)
                                };
                                Ok(Expr {
                                    terms: vec![
                                        (model.index(&item.id, p), 2),
                                        (model.index(&item.id, s), 1),
                                    ],
                                    constant: 0,
                                })
                            } else {
                                alignment(&model, &item.id, align, baselines[&item.id], &position)
                            }
                        };
                        let first_expr = expression(first)?;
                        let others: Vec<Expr> = rest
                            .iter()
                            .map(|item| expression(item))
                            .collect::<Result<_, _>>()?;
                        for other in others {
                            model.relation(first_expr.clone(), other, Comparison::Equal, 1000)?;
                        }
                    }
                }
            }
            Statement::Grid {
                columns,
                gap_ticks,
                items,
                position,
            } => {
                let frame = frame.ok_or_else(|| {
                    failure(
                        LayoutErrorCode::InvalidGeometry,
                        "grid requires a frame",
                        vec![position.clone()],
                        vec![],
                    )
                })?;
                let inset = if matches!(input.scope, LayoutScope::Region) {
                    24 * 1024
                } else {
                    0
                };
                let gap_ticks = i128::from(gap_ticks);
                let width = frame[2] - 2 * inset - (columns as i128 - 1) * gap_ticks;
                let mut top = frame[1] + inset;
                for (row_index, row) in items.chunks(columns).enumerate() {
                    if row_index > 0 {
                        let prior = &items[(row_index - 1) * columns..row_index * columns];
                        top += prior
                            .iter()
                            .map(|item| current[&item.id][3])
                            .max()
                            .unwrap_or(0)
                            + gap_ticks;
                    }
                    for (column, item) in row.iter().enumerate() {
                        model.relation(
                            model.dim(&item.id, Axis::Vertical),
                            Expr::constant(current[&item.id][3]),
                            Comparison::Equal,
                            1000,
                        )?;
                        let mut width_expr = model.dim(&item.id, Axis::Horizontal);
                        width_expr.terms[0].1 = columns as i128;
                        model.relation(
                            width_expr,
                            Expr::constant(width),
                            Comparison::Equal,
                            1000,
                        )?;
                        let mut horizontal = model.coordinate(&item.id, Axis::Horizontal, false);
                        horizontal
                            .terms
                            .push((model.index(&item.id, 2), -(column as i128)));
                        model.relation(
                            horizontal,
                            Expr::constant(frame[0] + inset + column as i128 * gap_ticks),
                            Comparison::Equal,
                            1000,
                        )?;
                        model.relation(
                            model.coordinate(&item.id, Axis::Vertical, false),
                            Expr::constant(top),
                            Comparison::Equal,
                            1000,
                        )?;
                    }
                }
            }
        }
    }
    let values = program::solve(model.ids.len() * 4, &model.constraints).map_err(|error| {
        let (code, message) = match error {
            ProgramError::Infeasible => (
                LayoutErrorCode::Unsatisfiable,
                "required constraints conflict",
            ),
            ProgramError::Ambiguous => (
                LayoutErrorCode::Ambiguous,
                "layout has multiple possible geometries",
            ),
            ProgramError::NonIntegral => (
                LayoutErrorCode::InvalidGeometry,
                "result is not representable at 1/1024 px",
            ),
            ProgramError::ResourceLimit => (
                LayoutErrorCode::ResourceLimit,
                "solver arithmetic or resource limit exceeded",
            ),
        };
        failure(code, message, model.positions.clone(), model.ids.clone())
    })?;
    for constraint in model
        .constraints
        .iter()
        .filter(|constraint| constraint.priority == 1000)
    {
        let mut lhs = R::ZERO;
        for (coefficient, value) in constraint.coefficients.iter().zip(&values) {
            lhs = lhs
                .add(coefficient.mul(*value).map_err(|_| {
                    failure(
                        LayoutErrorCode::ResourceLimit,
                        "result verification overflow",
                        model.positions.clone(),
                        model.ids.clone(),
                    )
                })?)
                .map_err(|_| {
                    failure(
                        LayoutErrorCode::ResourceLimit,
                        "result verification overflow",
                        model.positions.clone(),
                        model.ids.clone(),
                    )
                })?;
        }
        let order = lhs.compare(constraint.bound).map_err(|_| {
            failure(
                LayoutErrorCode::ResourceLimit,
                "result verification overflow",
                model.positions.clone(),
                model.ids.clone(),
            )
        })?;
        let valid = match constraint.comparison {
            Comparison::Equal => order.is_eq(),
            Comparison::Less => !order.is_gt(),
            Comparison::Greater => !order.is_lt(),
        };
        if !valid {
            return Err(failure(
                LayoutErrorCode::Unsatisfiable,
                "result violates a required constraint",
                model.positions.clone(),
                model.ids.clone(),
            ));
        }
    }
    let mut frames = BTreeMap::new();
    for (index, id) in model.ids.iter().enumerate() {
        let get = |offset: usize| values[index * 4 + offset].numerator as f64 / 1024.0;
        let result = LayoutFrame {
            x: get(0),
            y: get(1),
            w: get(2),
            h: get(3),
        };
        if frame_ticks(result).is_none() {
            return Err(failure(
                LayoutErrorCode::InvalidGeometry,
                "solved geometry exceeds Canvas limits",
                model.positions.clone(),
                vec![id.clone()],
            ));
        }
        frames.insert(id.clone(), result);
    }
    Ok(LayoutOutput { frames })
}

trait TransposeOption<T> {
    fn transpose_option(self) -> Option<Option<T>>;
}
impl<T> TransposeOption<T> for Option<Option<T>> {
    fn transpose_option(self) -> Option<Option<T>> {
        match self {
            Some(Some(value)) => Some(Some(value)),
            Some(None) => None,
            None => Some(None),
        }
    }
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;
