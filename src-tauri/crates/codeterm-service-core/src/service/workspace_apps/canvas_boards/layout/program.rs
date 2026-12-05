use std::collections::BTreeMap;

use super::linear::{maximize, LinearError};
use super::rational::Rational as R;

#[derive(Clone, Copy)]
pub enum Comparison {
    Equal,
    Less,
    Greater,
}

pub struct Constraint {
    pub coefficients: Vec<R>,
    pub bound: R,
    pub comparison: Comparison,
    pub priority: u16,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProgramError {
    Infeasible,
    Ambiguous,
    ResourceLimit,
    NonIntegral,
}

impl From<LinearError> for ProgramError {
    fn from(error: LinearError) -> Self {
        match error {
            LinearError::Infeasible => Self::Infeasible,
            LinearError::Unbounded => Self::Ambiguous,
            LinearError::Overflow | LinearError::Limit => Self::ResourceLimit,
        }
    }
}

fn push_row(
    rows: &mut Vec<Vec<R>>,
    bounds: &mut Vec<R>,
    row: Vec<R>,
    bound: R,
) -> Result<(), ProgramError> {
    if rows.len() >= 512 {
        return Err(ProgramError::ResourceLimit);
    }
    rows.push(row);
    bounds.push(bound);
    Ok(())
}

pub fn solve(variables: usize, constraints: &[Constraint]) -> Result<Vec<R>, ProgramError> {
    if variables > 256 || constraints.len() > 512 {
        return Err(ProgramError::ResourceLimit);
    }
    let soft_count = constraints.iter().filter(|c| c.priority < 1000).count();
    let columns = variables * 2 + soft_count;
    let mut rows = Vec::new();
    let mut bounds = Vec::new();
    let mut priorities: BTreeMap<u16, Vec<usize>> = BTreeMap::new();
    let mut next_soft = variables * 2;
    for constraint in constraints {
        if constraint.coefficients.len() != variables || !(1..=1000).contains(&constraint.priority)
        {
            return Err(ProgramError::ResourceLimit);
        }
        let mut row = vec![R::ZERO; columns];
        for (index, coefficient) in constraint.coefficients.iter().enumerate() {
            row[index * 2] = *coefficient;
            row[index * 2 + 1] = coefficient.neg().map_err(|_| ProgramError::ResourceLimit)?;
        }
        let soft = if constraint.priority < 1000 {
            let index = next_soft;
            next_soft += 1;
            priorities
                .entry(constraint.priority)
                .or_default()
                .push(index);
            Some(index)
        } else {
            None
        };
        for negate in match constraint.comparison {
            Comparison::Equal => &[false, true][..],
            Comparison::Less => &[false][..],
            Comparison::Greater => &[true][..],
        } {
            let mut inequality = row.clone();
            let mut bound = constraint.bound;
            if *negate {
                for value in &mut inequality {
                    *value = value.neg().map_err(|_| ProgramError::ResourceLimit)?;
                }
                bound = bound.neg().map_err(|_| ProgramError::ResourceLimit)?;
            }
            if let Some(index) = soft {
                inequality[index] = R::integer(-1);
            }
            push_row(&mut rows, &mut bounds, inequality, bound)?;
        }
    }
    let mut pivots = 0;
    for indices in priorities.values().rev() {
        let mut objective = vec![R::ZERO; columns];
        for &index in indices {
            objective[index] = R::integer(-1);
        }
        let (solution, count) = maximize(&rows, &bounds, &objective, pivots)?;
        pivots = count;
        let mut reverse = objective.clone();
        for value in &mut reverse {
            *value = value.neg().map_err(|_| ProgramError::ResourceLimit)?;
        }
        let negative_optimum = solution
            .optimum
            .neg()
            .map_err(|_| ProgramError::ResourceLimit)?;
        push_row(&mut rows, &mut bounds, objective, solution.optimum)?;
        push_row(&mut rows, &mut bounds, reverse, negative_optimum)?;
    }
    let mut values = Vec::with_capacity(variables);
    for index in 0..variables {
        let mut objective = vec![R::ZERO; columns];
        objective[index * 2] = R::ONE;
        objective[index * 2 + 1] = R::integer(-1);
        let (upper, count) = maximize(&rows, &bounds, &objective, pivots)?;
        pivots = count;
        for value in &mut objective {
            *value = value.neg().map_err(|_| ProgramError::ResourceLimit)?;
        }
        let (lower, count) = maximize(&rows, &bounds, &objective, pivots)?;
        pivots = count;
        if upper.optimum
            != lower
                .optimum
                .neg()
                .map_err(|_| ProgramError::ResourceLimit)?
        {
            return Err(ProgramError::Ambiguous);
        }
        if upper.optimum.denominator != 1 {
            return Err(ProgramError::NonIntegral);
        }
        values.push(upper.optimum);
    }
    Ok(values)
}

#[cfg(test)]
#[path = "program_tests.rs"]
mod tests;
