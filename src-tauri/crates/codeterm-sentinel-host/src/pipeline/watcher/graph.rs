use super::*;
use codeterm_blueprint_types::blueprint_document::{bindings, calls, Call, Document};
use std::collections::BTreeSet;

pub(super) fn finite(job: &Sentinel) -> bool {
    let Some(spec) = job.pipeline() else {
        return false;
    };
    let dependencies = job
        .document
        .as_ref()
        .and_then(|value| serde_json::from_value::<Document>(value.clone()).ok())
        .map(|document| document.dependencies)
        .unwrap_or_default();
    let mut remaining = blueprint_pipeline::MAX_STEPS;
    steps(&spec.steps, &dependencies, &mut remaining, 0)
}

fn steps(
    graph: &[Step],
    dependencies: &BTreeMap<String, calls::FrozenCallee>,
    remaining: &mut usize,
    depth: usize,
) -> bool {
    if depth > calls::MAX_CALL_DEPTH {
        return false;
    }
    let mut outputs = BTreeSet::new();
    let mut has_source = false;
    for step in graph {
        let Some(next) = remaining.checked_sub(1) else {
            return false;
        };
        *remaining = next;
        let known_source = sources::has_final_state(step);
        let finite = if known_source {
            has_source = true;
            true
        } else {
            match &step.kind {
                StepKind::Filter { .. } | StepKind::Convert { .. } => {
                    bound_to_finite(step, &outputs, true)
                }
                StepKind::Code { code } => {
                    code.caps.is_empty()
                        && code.file.is_none()
                        && code.src.is_some()
                        && bound_to_finite(step, &outputs, false)
                }
                StepKind::Call { call, grants } if grants.is_empty() => {
                    let Some(graph) = callee_steps(call, dependencies) else {
                        return false;
                    };
                    let finite = steps(&graph, dependencies, remaining, depth + 1);
                    has_source |= finite;
                    finite
                }
                _ => false,
            }
        };
        if !finite {
            return false;
        }
        outputs.insert(step.name.clone());
    }
    has_source
}

fn bound_to_finite(step: &Step, outputs: &BTreeSet<String>, implicit: bool) -> bool {
    let bindings = step
        .execution
        .iter()
        .flat_map(|contract| {
            contract
                .input_binding
                .iter()
                .chain(contract.input_bindings.values())
        })
        .collect::<Vec<_>>();
    if bindings.is_empty() {
        return implicit && !outputs.is_empty();
    }
    bindings.into_iter().all(|path| {
        bindings::parse(path)
            .ok()
            .is_some_and(|binding| outputs.contains(binding.node))
    })
}

fn callee_steps(
    call: &Call,
    dependencies: &BTreeMap<String, calls::FrozenCallee>,
) -> Option<Vec<Step>> {
    let pin = call.pin.as_ref()?;
    let callee = dependencies.get(&pin.key())?;
    if callee.id != pin.id || callee.verify().is_err() {
        return None;
    }
    let values = calls::arguments(call, &BTreeMap::new(), &BTreeMap::new()).ok()?;
    let assignments = values
        .iter()
        .map(|(key, value)| {
            format!(
                "{key}={}",
                value
                    .as_str()
                    .map_or_else(|| value.to_string(), str::to_owned)
            )
        })
        .collect::<Vec<_>>();
    let bound = callee.document.bind(&assignments).ok()?;
    let document: Document = serde_json::from_value(bound).ok()?;
    document
        .nodes()
        .map(|node| calls::lower::node(&document, node))
        .collect::<Result<Vec<_>, _>>()
        .ok()
}

#[cfg(test)]
mod tests;
