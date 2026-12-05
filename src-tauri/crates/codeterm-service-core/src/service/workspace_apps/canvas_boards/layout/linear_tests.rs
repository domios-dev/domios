use super::*;

fn integer(n: i128) -> R {
    R::integer(n)
}

#[test]
fn finds_exact_optimum_and_handles_negative_bounds() {
    let a = vec![vec![integer(1), integer(1)], vec![integer(-1), integer(0)]];
    let b = vec![integer(7), integer(-2)];
    let (answer, _) = maximize(&a, &b, &[integer(1), integer(0)], 0).unwrap();
    assert_eq!(answer.optimum, integer(7));
}

#[test]
fn reports_infeasibility_and_unboundedness() {
    let infeasible = maximize(
        &[vec![integer(1)], vec![integer(-1)]],
        &[integer(1), integer(-2)],
        &[integer(0)],
        0,
    );
    assert!(matches!(infeasible, Err(LinearError::Infeasible)));
    let unbounded = maximize(&[], &[], &[integer(1)], 0);
    assert!(matches!(unbounded, Err(LinearError::Unbounded)));
}
