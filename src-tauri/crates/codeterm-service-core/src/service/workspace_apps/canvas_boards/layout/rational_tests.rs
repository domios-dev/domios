use super::*;

#[test]
fn exact_arithmetic_normalizes_and_cancels() {
    let a = Rational::new(1, 3).unwrap();
    let b = Rational::new(1, 6).unwrap();
    assert_eq!(a.add(b).unwrap(), Rational::new(1, 2).unwrap());
    assert_eq!(
        Rational::new(-8, -12).unwrap(),
        Rational::new(2, 3).unwrap()
    );
    assert_eq!(
        Rational::integer(i128::MAX)
            .mul(Rational::new(1, i128::MAX).unwrap())
            .unwrap(),
        Rational::ONE
    );
}

#[test]
fn overflow_and_zero_division_are_refused() {
    assert_eq!(
        Rational::integer(i128::MAX).add(Rational::ONE),
        Err(Overflow)
    );
    assert_eq!(Rational::ONE.div(Rational::ZERO), Err(Overflow));
    assert_eq!(Rational::new(1, i128::MIN), Err(Overflow));
}
