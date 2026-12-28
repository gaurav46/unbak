//! Crate-internal numeric clamping and `Decimal128` bounds helpers.
//!
//! Shared by numeric de-identification transforms (`continuous`, `noise`, and `random_number`)
//! so primitive rounding/saturation and `Decimal128` scaling/overflow bounds math live in one
//! neutral owner.

/// Round `v` and saturate into `i8::MIN..=i8::MAX`.
#[expect(clippy::cast_possible_truncation)]
pub(crate) fn clamp_to_i8(v: f64) -> i8 {
    let r = v.round();
    if r >= f64::from(i8::MAX) {
        i8::MAX
    } else if r <= f64::from(i8::MIN) {
        i8::MIN
    } else {
        r as i8
    }
}

/// Round `v` and saturate into `i16::MIN..=i16::MAX`.
#[expect(clippy::cast_possible_truncation)]
pub(crate) fn clamp_to_i16(v: f64) -> i16 {
    let r = v.round();
    if r >= f64::from(i16::MAX) {
        i16::MAX
    } else if r <= f64::from(i16::MIN) {
        i16::MIN
    } else {
        r as i16
    }
}

/// Round `v` and saturate into `i32::MIN..=i32::MAX`.
#[expect(clippy::cast_possible_truncation)]
pub(crate) fn clamp_to_i32(v: f64) -> i32 {
    let r = v.round();
    if r >= f64::from(i32::MAX) {
        i32::MAX
    } else if r <= f64::from(i32::MIN) {
        i32::MIN
    } else {
        r as i32
    }
}

/// Round `v` and saturate into `i64::MIN..=i64::MAX`.
#[expect(clippy::cast_possible_truncation, clippy::cast_precision_loss)]
pub(crate) fn clamp_to_i64(v: f64) -> i64 {
    let r = v.round();
    if r >= (i64::MAX as f64) {
        i64::MAX
    } else if r <= (i64::MIN as f64) {
        i64::MIN
    } else {
        r as i64
    }
}

/// Round `v` and saturate into `0..=u8::MAX`.
#[expect(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
pub(crate) fn clamp_to_u8(v: f64) -> u8 {
    let r = v.round();
    if r >= f64::from(u8::MAX) {
        u8::MAX
    } else if r <= 0.0 {
        0
    } else {
        r as u8
    }
}

/// Clamp `v` into `f32::MIN..=f32::MAX` and narrow to `f32`.
#[expect(clippy::cast_possible_truncation)]
pub(crate) fn clamp_to_f32(v: f64) -> f32 {
    v.clamp(f64::from(f32::MIN), f64::from(f32::MAX)) as f32
}

/// Precomputed scaling factor and overflow bounds for an Arrow `Decimal128(precision, scale)`.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Decimal128Bounds {
    /// `10^scale` multiplier converting logical `f64` values to unscaled `i128` units.
    pub(crate) factor: f64,
    /// Maximum representable magnitude `10^precision - 1`, saturating to `i128::MAX` on overflow.
    pub(crate) max_abs: i128,
    /// Floating-point representation of `max_abs` for pre-cast overflow checks.
    pub(crate) max_f: f64,
}

impl Decimal128Bounds {
    /// Compute `Decimal128(precision, scale)` scaling factor and magnitude limits.
    #[expect(clippy::cast_precision_loss)]
    pub(crate) fn new(precision: u8, scale: i8) -> Self {
        let factor = 10_f64.powi(i32::from(scale));
        let max_abs = 10_i128
            .checked_pow(u32::from(precision))
            .map_or(i128::MAX, |p| p - 1);
        let max_f = max_abs as f64;
        Self {
            factor,
            max_abs,
            max_f,
        }
    }

    /// Scale, round, and clamp a logical `f64` value into `-max_abs..=max_abs`.
    #[expect(clippy::cast_possible_truncation)]
    pub(crate) fn clamp(&self, v: f64) -> i128 {
        let scaled = (v * self.factor).round();
        if scaled >= self.max_f {
            self.max_abs
        } else if scaled <= -self.max_f {
            -self.max_abs
        } else {
            (scaled as i128).clamp(-self.max_abs, self.max_abs)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn primitive_integer_clamping_rounds_and_saturates() {
        assert_eq!(clamp_to_i8(12.4), 12);
        assert_eq!(clamp_to_i8(12.5), 13);
        assert_eq!(clamp_to_i8(-12.5), -13);
        assert_eq!(clamp_to_i8(200.0), i8::MAX);
        assert_eq!(clamp_to_i8(-200.0), i8::MIN);
        assert_eq!(clamp_to_i8(f64::INFINITY), i8::MAX);
        assert_eq!(clamp_to_i8(f64::NEG_INFINITY), i8::MIN);

        assert_eq!(clamp_to_i16(32_767.4), i16::MAX);
        assert_eq!(clamp_to_i16(40_000.0), i16::MAX);
        assert_eq!(clamp_to_i16(-40_000.0), i16::MIN);
        assert_eq!(clamp_to_i16(-100.6), -101);

        assert_eq!(clamp_to_i32(1_000.5), 1_001);
        assert_eq!(clamp_to_i32(1e12), i32::MAX);
        assert_eq!(clamp_to_i32(-1e12), i32::MIN);

        assert_eq!(clamp_to_i64(42.5), 43);
        assert_eq!(clamp_to_i64(-42.5), -43);
        assert_eq!(clamp_to_i64(1e20), i64::MAX);
        assert_eq!(clamp_to_i64(-1e20), i64::MIN);
        assert_eq!(clamp_to_i64(f64::INFINITY), i64::MAX);
        assert_eq!(clamp_to_i64(f64::NEG_INFINITY), i64::MIN);

        assert_eq!(clamp_to_u8(0.4), 0);
        assert_eq!(clamp_to_u8(-10.0), 0);
        assert_eq!(clamp_to_u8(127.5), 128);
        assert_eq!(clamp_to_u8(300.0), u8::MAX);
        assert_eq!(clamp_to_u8(f64::INFINITY), u8::MAX);
        assert_eq!(clamp_to_u8(f64::NEG_INFINITY), 0);
    }

    #[test]
    fn f32_clamping_saturates_extreme_f64_values() {
        assert_eq!(clamp_to_f32(1.5).to_bits(), 1.5_f32.to_bits());
        assert_eq!(clamp_to_f32(-3.25).to_bits(), (-3.25_f32).to_bits());
        assert_eq!(clamp_to_f32(f64::MAX).to_bits(), f32::MAX.to_bits());
        assert_eq!(clamp_to_f32(f64::MIN).to_bits(), f32::MIN.to_bits());
        assert_eq!(clamp_to_f32(f64::INFINITY).to_bits(), f32::MAX.to_bits());
        assert_eq!(
            clamp_to_f32(f64::NEG_INFINITY).to_bits(),
            f32::MIN.to_bits()
        );
    }

    #[test]
    fn decimal128_bounds_handles_extreme_precision_and_scales() {
        // Precision 39 overflows 10_i128.pow(39) and falls back to i128::MAX.
        let overflow_bounds = Decimal128Bounds::new(39, 0);
        assert_eq!(overflow_bounds.max_abs, i128::MAX);
        assert_eq!(overflow_bounds.clamp(1e40), i128::MAX);
        assert_eq!(overflow_bounds.clamp(-1e40), -i128::MAX);

        // Precision 38 is the maximum exact Decimal128 precision: 10^38 - 1.
        let max_exact = Decimal128Bounds::new(38, 2);
        assert_eq!(max_exact.max_abs, 10_i128.pow(38) - 1);
        assert_eq!(max_exact.clamp(1e38), max_exact.max_abs);
        assert_eq!(max_exact.clamp(-1e38), -max_exact.max_abs);

        // Positive scale (2 means hundredths): 12.345 * 100 = 1234.5 -> 1235.
        let cents = Decimal128Bounds::new(6, 2);
        assert_eq!(cents.max_abs, 999_999);
        assert_eq!(cents.clamp(12.345), 1_235);
        assert_eq!(cents.clamp(-12.345), -1_235);
        assert_eq!(cents.clamp(1e9), 999_999);
        assert_eq!(cents.clamp(-1e9), -999_999);

        // Negative scale (-2 means hundreds): 12_345.0 * 10^-2 = 123.45 -> 123.
        let hundreds = Decimal128Bounds::new(5, -2);
        assert_eq!(hundreds.max_abs, 99_999);
        assert_eq!(hundreds.clamp(12_345.0), 123);
        assert_eq!(hundreds.clamp(-12_360.0), -124);
        assert_eq!(hundreds.clamp(1e12), 99_999);
        assert_eq!(hundreds.clamp(-1e12), -99_999);
    }

    #[test]
    fn nan_inputs_preserve_expected_clamping_semantics() {
        assert_eq!(clamp_to_i8(f64::NAN), 0);
        assert_eq!(clamp_to_i16(f64::NAN), 0);
        assert_eq!(clamp_to_i32(f64::NAN), 0);
        assert_eq!(clamp_to_i64(f64::NAN), 0);
        assert_eq!(clamp_to_u8(f64::NAN), 0);
        assert!(clamp_to_f32(f64::NAN).is_nan());

        let cents = Decimal128Bounds::new(6, 2);
        assert_eq!(cents.clamp(f64::NAN), 0);
        let overflow_bounds = Decimal128Bounds::new(39, 0);
        assert_eq!(overflow_bounds.clamp(f64::NAN), 0);
        let negative_scale = Decimal128Bounds::new(5, -2);
        assert_eq!(negative_scale.clamp(f64::NAN), 0);
    }
}
