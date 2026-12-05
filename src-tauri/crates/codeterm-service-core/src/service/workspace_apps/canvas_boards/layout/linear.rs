use std::cmp::Ordering;

use super::rational::{Overflow, Rational as R};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LinearError {
    Overflow,
    Infeasible,
    Unbounded,
    Limit,
}

impl From<Overflow> for LinearError {
    fn from(_: Overflow) -> Self {
        Self::Overflow
    }
}

pub struct Solution {
    pub optimum: R,
}

struct Tableau {
    rows: usize,
    columns: usize,
    basis: Vec<isize>,
    nonbasis: Vec<isize>,
    cells: Vec<Vec<R>>,
    pivots: usize,
}

impl Tableau {
    fn new(a: &[Vec<R>], b: &[R], objective: &[R], pivots: usize) -> Result<Self, LinearError> {
        let rows = b.len();
        let columns = objective.len();
        if a.len() != rows || a.iter().any(|row| row.len() != columns) {
            return Err(LinearError::Limit);
        }
        let mut cells = vec![vec![R::ZERO; columns + 2]; rows + 2];
        for i in 0..rows {
            for j in 0..columns {
                cells[i][j] = a[i][j];
            }
            cells[i][columns] = R::integer(-1);
            cells[i][columns + 1] = b[i];
        }
        let mut nonbasis: Vec<isize> = (0..columns as isize).collect();
        nonbasis.push(-1);
        for j in 0..columns {
            cells[rows][j] = objective[j].neg()?;
        }
        cells[rows + 1][columns] = R::ONE;
        Ok(Self {
            rows,
            columns,
            basis: (columns as isize..(columns + rows) as isize).collect(),
            nonbasis,
            cells,
            pivots,
        })
    }

    fn pivot(&mut self, row: usize, column: usize) -> Result<(), LinearError> {
        self.pivots += 1;
        let work = self
            .pivots
            .checked_mul(self.rows + 2)
            .and_then(|n| n.checked_mul(self.columns + 2))
            .ok_or(LinearError::Limit)?;
        if self.pivots > 100_000 || work > 20_000_000 {
            return Err(LinearError::Limit);
        }
        let inverse = R::ONE.div(self.cells[row][column])?;
        for i in 0..self.rows + 2 {
            if i == row {
                continue;
            }
            for j in 0..self.columns + 2 {
                if j == column {
                    continue;
                }
                let delta = self.cells[row][j]
                    .mul(self.cells[i][column])?
                    .mul(inverse)?;
                self.cells[i][j] = self.cells[i][j].sub(delta)?;
            }
        }
        for j in 0..self.columns + 2 {
            if j != column {
                self.cells[row][j] = self.cells[row][j].mul(inverse)?;
            }
        }
        for i in 0..self.rows + 2 {
            if i != row {
                self.cells[i][column] = self.cells[i][column].mul(inverse)?.neg()?;
            }
        }
        self.cells[row][column] = inverse;
        std::mem::swap(&mut self.basis[row], &mut self.nonbasis[column]);
        Ok(())
    }

    fn simplex(&mut self, phase_one: bool) -> Result<(), LinearError> {
        let objective = if phase_one { self.rows + 1 } else { self.rows };
        loop {
            let mut entering: Option<usize> = None;
            for j in 0..=self.columns {
                if !phase_one && self.nonbasis[j] == -1 {
                    continue;
                }
                if self.cells[objective][j].compare(R::ZERO)? != Ordering::Less {
                    continue;
                }
                if entering.is_none_or(|current| self.nonbasis[j] < self.nonbasis[current]) {
                    entering = Some(j);
                }
            }
            let Some(column) = entering else {
                return Ok(());
            };
            let mut leaving: Option<usize> = None;
            for i in 0..self.rows {
                if self.cells[i][column].compare(R::ZERO)? != Ordering::Greater {
                    continue;
                }
                if let Some(current) = leaving {
                    let candidate = self.cells[i][self.columns + 1].div(self.cells[i][column])?;
                    let previous =
                        self.cells[current][self.columns + 1].div(self.cells[current][column])?;
                    match candidate.compare(previous)? {
                        Ordering::Less => leaving = Some(i),
                        Ordering::Equal if self.basis[i] < self.basis[current] => leaving = Some(i),
                        _ => {}
                    }
                } else {
                    leaving = Some(i);
                }
            }
            let Some(row) = leaving else {
                return Err(LinearError::Unbounded);
            };
            self.pivot(row, column)?;
        }
    }

    fn solve(mut self) -> Result<(Solution, usize), LinearError> {
        if self.rows > 0 {
            let mut lowest = 0;
            for i in 1..self.rows {
                if self.cells[i][self.columns + 1].compare(self.cells[lowest][self.columns + 1])?
                    == Ordering::Less
                {
                    lowest = i;
                }
            }
            if self.cells[lowest][self.columns + 1].compare(R::ZERO)? == Ordering::Less {
                self.pivot(lowest, self.columns)?;
                match self.simplex(true) {
                    Err(LinearError::Unbounded) => return Err(LinearError::Infeasible),
                    other => other?,
                }
                if self.cells[self.rows + 1][self.columns + 1] != R::ZERO {
                    return Err(LinearError::Infeasible);
                }
                if let Some(row) = self.basis.iter().position(|v| *v == -1) {
                    let column = (0..=self.columns)
                        .filter(|j| self.cells[row][*j] != R::ZERO)
                        .min_by_key(|j| self.nonbasis[*j]);
                    if let Some(column) = column {
                        self.pivot(row, column)?;
                    }
                }
            }
        }
        self.simplex(false)?;
        Ok((
            Solution {
                optimum: self.cells[self.rows][self.columns + 1],
            },
            self.pivots,
        ))
    }
}

pub fn maximize(
    a: &[Vec<R>],
    b: &[R],
    objective: &[R],
    pivots: usize,
) -> Result<(Solution, usize), LinearError> {
    Tableau::new(a, b, objective, pivots)?.solve()
}

#[cfg(test)]
#[path = "linear_tests.rs"]
mod tests;
