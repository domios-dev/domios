use std::cmp::Ordering;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rational {
    pub numerator: i128,
    pub denominator: i128,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Overflow;

fn gcd(mut a: u128, mut b: u128) -> u128 {
    while b != 0 {
        let r = a % b;
        a = b;
        b = r;
    }
    a
}

impl Rational {
    pub const ZERO: Self = Self {
        numerator: 0,
        denominator: 1,
    };
    pub const ONE: Self = Self {
        numerator: 1,
        denominator: 1,
    };

    pub fn integer(value: i128) -> Self {
        Self {
            numerator: value,
            denominator: 1,
        }
    }

    pub fn new(mut numerator: i128, mut denominator: i128) -> Result<Self, Overflow> {
        if denominator == 0 {
            return Err(Overflow);
        }
        if denominator < 0 {
            numerator = numerator.checked_neg().ok_or(Overflow)?;
            denominator = denominator.checked_neg().ok_or(Overflow)?;
        }
        let divisor = gcd(numerator.unsigned_abs(), denominator as u128) as i128;
        Ok(Self {
            numerator: numerator / divisor,
            denominator: denominator / divisor,
        })
    }

    pub fn neg(self) -> Result<Self, Overflow> {
        Ok(Self {
            numerator: self.numerator.checked_neg().ok_or(Overflow)?,
            denominator: self.denominator,
        })
    }

    pub fn add(self, rhs: Self) -> Result<Self, Overflow> {
        let common = gcd(self.denominator as u128, rhs.denominator as u128) as i128;
        let left = rhs.denominator / common;
        let right = self.denominator / common;
        let numerator = self
            .numerator
            .checked_mul(left)
            .and_then(|v| {
                rhs.numerator
                    .checked_mul(right)
                    .and_then(|w| v.checked_add(w))
            })
            .ok_or(Overflow)?;
        let denominator = self.denominator.checked_mul(left).ok_or(Overflow)?;
        Self::new(numerator, denominator)
    }

    pub fn sub(self, rhs: Self) -> Result<Self, Overflow> {
        self.add(rhs.neg()?)
    }

    pub fn mul(self, rhs: Self) -> Result<Self, Overflow> {
        let a = gcd(self.numerator.unsigned_abs(), rhs.denominator as u128) as i128;
        let b = gcd(rhs.numerator.unsigned_abs(), self.denominator as u128) as i128;
        let numerator = (self.numerator / a)
            .checked_mul(rhs.numerator / b)
            .ok_or(Overflow)?;
        let denominator = (self.denominator / b)
            .checked_mul(rhs.denominator / a)
            .ok_or(Overflow)?;
        Self::new(numerator, denominator)
    }

    pub fn div(self, rhs: Self) -> Result<Self, Overflow> {
        if rhs.numerator == 0 {
            return Err(Overflow);
        }
        self.mul(Self::new(rhs.denominator, rhs.numerator)?)
    }

    pub fn compare(self, rhs: Self) -> Result<Ordering, Overflow> {
        Ok(self.sub(rhs)?.numerator.cmp(&0))
    }
}

#[cfg(test)]
#[path = "rational_tests.rs"]
mod tests;
