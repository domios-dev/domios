use super::{
    failure, Axis, Comparison, Constraint, LayoutError, LayoutErrorCode, Node, Position, R,
};

#[derive(Clone)]
pub(super) struct Expr {
    pub(super) terms: Vec<(usize, i128)>,
    pub(super) constant: i128,
}

impl Expr {
    pub(super) fn constant(value: i128) -> Self {
        Self {
            terms: Vec::new(),
            constant: value,
        }
    }
    pub(super) fn variable(index: usize) -> Self {
        Self {
            terms: vec![(index, 1)],
            constant: 0,
        }
    }
    pub(super) fn add(mut self, index: usize, coefficient: i128) -> Self {
        self.terms.push((index, coefficient));
        self
    }
    pub(super) fn subtract(mut self, other: Self) -> Self {
        self.constant -= other.constant;
        self.terms.extend(
            other
                .terms
                .into_iter()
                .map(|(index, coefficient)| (index, -coefficient)),
        );
        self
    }
}

pub(super) struct Model {
    pub(super) ids: Vec<String>,
    pub(super) positions: Vec<Position>,
    pub(super) constraints: Vec<Constraint>,
}

impl Model {
    pub(super) fn index(&self, id: &str, dimension: usize) -> usize {
        self.ids
            .binary_search_by(|candidate| candidate.as_str().cmp(id))
            .expect("all referenced IDs were validated")
            * 4
            + dimension
    }

    pub(super) fn relation(
        &mut self,
        lhs: Expr,
        rhs: Expr,
        comparison: Comparison,
        priority: u16,
    ) -> Result<(), LayoutError> {
        let count = self.ids.len() * 4;
        let mut coefficients = vec![R::ZERO; count];
        for (index, coefficient) in lhs.terms {
            coefficients[index] =
                coefficients[index]
                    .add(R::integer(coefficient))
                    .map_err(|_| {
                        failure(
                            LayoutErrorCode::ResourceLimit,
                            "constraint overflow",
                            self.positions.clone(),
                            self.ids.clone(),
                        )
                    })?;
        }
        for (index, coefficient) in rhs.terms {
            coefficients[index] =
                coefficients[index]
                    .sub(R::integer(coefficient))
                    .map_err(|_| {
                        failure(
                            LayoutErrorCode::ResourceLimit,
                            "constraint overflow",
                            self.positions.clone(),
                            self.ids.clone(),
                        )
                    })?;
        }
        let bound = rhs.constant.checked_sub(lhs.constant).ok_or_else(|| {
            failure(
                LayoutErrorCode::ResourceLimit,
                "constraint overflow",
                self.positions.clone(),
                self.ids.clone(),
            )
        })?;
        self.constraints.push(Constraint {
            coefficients,
            bound: R::integer(bound),
            comparison,
            priority,
        });
        if self.constraints.len() > 512 {
            return Err(failure(
                LayoutErrorCode::ResourceLimit,
                "too many constraints",
                self.positions.clone(),
                self.ids.clone(),
            ));
        }
        Ok(())
    }

    pub(super) fn dim(&self, id: &str, axis: Axis) -> Expr {
        Expr::variable(self.index(id, if axis == Axis::Horizontal { 2 } else { 3 }))
    }

    pub(super) fn coordinate(&self, id: &str, axis: Axis, end: bool) -> Expr {
        let (position, size) = if axis == Axis::Horizontal {
            (0, 2)
        } else {
            (1, 3)
        };
        let expr = Expr::variable(self.index(id, position));
        if end {
            expr.add(self.index(id, size), 1)
        } else {
            expr
        }
    }

    pub(super) fn node(
        &self,
        node: &Node,
        axis: Axis,
        end: bool,
        frame: Option<[i128; 4]>,
    ) -> Result<Expr, LayoutError> {
        match node {
            Node::Item(item) => Ok(self.coordinate(&item.id, axis, end)),
            Node::Edge(position) => {
                let frame = frame.ok_or_else(|| {
                    failure(
                        LayoutErrorCode::InvalidGeometry,
                        "edge marker requires a frame",
                        vec![position.clone()],
                        vec![],
                    )
                })?;
                let (start, size) = if axis == Axis::Horizontal {
                    (frame[0], frame[2])
                } else {
                    (frame[1], frame[3])
                };
                Ok(Expr::constant(if end { start + size } else { start }))
            }
        }
    }
}
