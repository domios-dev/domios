use super::*;

fn c(coefficients: &[i128], comparison: Comparison, bound: i128, priority: u16) -> Constraint {
    Constraint {
        coefficients: coefficients.iter().copied().map(R::integer).collect(),
        comparison,
        bound: R::integer(bound),
        priority,
    }
}

#[test]
fn lexicographic_priority_and_unique_geometry() {
    let constraints = [
        c(&[1], Comparison::Greater, 0, 1000),
        c(&[1], Comparison::Less, 10, 1000),
        c(&[1], Comparison::Equal, 8, 900),
        c(&[1], Comparison::Equal, 2, 800),
    ];
    assert_eq!(solve(1, &constraints).unwrap(), vec![R::integer(8)]);
}

#[test]
fn refuses_infeasible_and_ambiguous_geometry() {
    let impossible = [
        c(&[1], Comparison::Greater, 2, 1000),
        c(&[1], Comparison::Less, 1, 1000),
    ];
    assert_eq!(solve(1, &impossible), Err(ProgramError::Infeasible));
    let ambiguous = [
        c(&[1], Comparison::Greater, 0, 1000),
        c(&[1], Comparison::Less, 10, 1000),
    ];
    assert_eq!(solve(1, &ambiguous), Err(ProgramError::Ambiguous));
}
