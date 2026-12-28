//! Checked Arrow-native evaluator for [`unbak_policy::ColumnRule::Algebraic`].
//!
//! Evaluates a precompiled [`CompiledAlgebraicExpr`] over transformed sibling Arrow arrays:
//! - Integer and `Decimal128` target columns execute in exact checked scaled `i128` arithmetic
//!   (never silently wrapping or losing precision through binary float rounding).
//! - `Float32` and `Float64` target columns execute in finite IEEE-754 `f64` arithmetic.
//! - Division by zero obeys [`DivisionByZeroBehavior`] (`Null` or `Error`).
//! - Null sibling cells obey [`AlgebraicNullPolicy`] (`PropagateNull` or `Zero`).
//! - Error messages never embed raw cell values.

use std::collections::BTreeMap;
use std::sync::Arc;

use arrow_array::builder::{
    Decimal128Builder, Float32Builder, Float64Builder, Int8Builder, Int16Builder, Int32Builder,
    Int64Builder, UInt8Builder, UInt16Builder, UInt32Builder, UInt64Builder,
};
use arrow_array::{
    Array, ArrayRef, Decimal128Array, Float32Array, Float64Array, Int8Array, Int16Array,
    Int32Array, Int64Array, UInt8Array, UInt16Array, UInt32Array, UInt64Array,
};
use arrow_schema::DataType;
use unbak_policy::{
    AlgebraicExpr, AlgebraicNullPolicy, AlgebraicOp, CompiledAlgebraicExpr, DivisionByZeroBehavior,
};

use crate::error::{DeidError, Result};

const OP_NAME: &str = "algebraic";
const MAX_EXACT_SCALE: u8 = 38;

/// Exact scaled fixed-point number (`unscaled * 10^(-scale)`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ScaledDec {
    unscaled: i128,
    scale: u8,
}

impl ScaledDec {
    const ZERO: Self = Self {
        unscaled: 0,
        scale: 0,
    };

    fn checked_pow10(exp: u8) -> Option<i128> {
        if exp > MAX_EXACT_SCALE {
            return None;
        }
        10_i128.checked_pow(u32::from(exp))
    }

    fn normalize(mut self) -> Self {
        if self.unscaled == 0 {
            return Self::ZERO;
        }
        while self.scale > 0 && self.unscaled % 10 == 0 {
            self.unscaled /= 10;
            self.scale -= 1;
        }
        self
    }

    fn rescale_exact(self, new_scale: u8) -> Option<Self> {
        if self.scale == new_scale {
            return Some(self);
        }
        if new_scale > self.scale {
            let factor = Self::checked_pow10(new_scale - self.scale)?;
            let unscaled = self.unscaled.checked_mul(factor)?;
            Some(Self {
                unscaled,
                scale: new_scale,
            })
        } else {
            let diff = self.scale - new_scale;
            let divisor = Self::checked_pow10(diff)?;
            let rounded = div_round_half_away_from_zero(self.unscaled, divisor)?;
            Some(Self {
                unscaled: rounded,
                scale: new_scale,
            })
        }
    }

    fn checked_neg(self) -> Option<Self> {
        Some(Self {
            unscaled: self.unscaled.checked_neg()?,
            scale: self.scale,
        })
    }

    fn checked_add(self, rhs: Self) -> Option<Self> {
        let target_scale = self.scale.max(rhs.scale);
        let a = self.rescale_exact(target_scale)?;
        let b = rhs.rescale_exact(target_scale)?;
        Some(Self {
            unscaled: a.unscaled.checked_add(b.unscaled)?,
            scale: target_scale,
        })
    }

    fn checked_sub(self, rhs: Self) -> Option<Self> {
        let target_scale = self.scale.max(rhs.scale);
        let a = self.rescale_exact(target_scale)?;
        let b = rhs.rescale_exact(target_scale)?;
        Some(Self {
            unscaled: a.unscaled.checked_sub(b.unscaled)?,
            scale: target_scale,
        })
    }

    fn checked_mul(self, rhs: Self) -> Option<Self> {
        let a = self.normalize();
        let b = rhs.normalize();
        let unscaled = a.unscaled.checked_mul(b.unscaled)?;
        let scale = a.scale.checked_add(b.scale)?;
        if scale > MAX_EXACT_SCALE {
            return None;
        }
        Some(Self { unscaled, scale }.normalize())
    }

    fn checked_div(self, rhs: Self, preferred_scale: u8) -> Option<Self> {
        if rhs.unscaled == 0 {
            return None;
        }
        let a = self.normalize();
        let b = rhs.normalize();
        // Choose working scale that preserves at least `preferred_scale` fractional digits
        // (and up to 6 extra digits for intermediate division accuracy when it fits in i128).
        let base_scale = preferred_scale.max(a.scale);
        let extra_scale = base_scale.clamp(6, 18);
        let try_scales: &[u8] = if extra_scale == base_scale {
            &[base_scale]
        } else {
            &[extra_scale, base_scale]
        };
        for &work_scale in try_scales {
            let shift = i32::from(work_scale) + i32::from(b.scale) - i32::from(a.scale);
            if shift >= 0 {
                if let Ok(shift_u8) = u8::try_from(shift)
                    && let Some(factor) = Self::checked_pow10(shift_u8)
                    && let Some(num) = a.unscaled.checked_mul(factor)
                    && let Some(quot) = div_round_half_away_from_zero(num, b.unscaled)
                {
                    return Some(
                        Self {
                            unscaled: quot,
                            scale: work_scale,
                        }
                        .normalize(),
                    );
                }
            } else if let Ok(neg_shift_u8) = u8::try_from(-shift)
                && let Some(factor) = Self::checked_pow10(neg_shift_u8)
                && let Some(den) = b.unscaled.checked_mul(factor)
                && let Some(quot) = div_round_half_away_from_zero(a.unscaled, den)
            {
                return Some(
                    Self {
                        unscaled: quot,
                        scale: work_scale,
                    }
                    .normalize(),
                );
            }
        }
        None
    }

    fn from_f64_checked(v: f64, scale_hint: u8) -> Option<Self> {
        if !v.is_finite() {
            return None;
        }
        let scale = scale_hint.clamp(6, 12);
        let factor = 10_f64.powi(i32::from(scale));
        let scaled = (v * factor).round();
        #[expect(clippy::cast_precision_loss)]
        if !scaled.is_finite() || scaled < (i128::MIN as f64) || scaled >= (i128::MAX as f64) {
            return None;
        }
        #[expect(clippy::cast_possible_truncation)]
        let unscaled = scaled as i128;
        Some(Self { unscaled, scale }.normalize())
    }
}

fn fits_decimal128_precision(val: i128, precision: u8) -> bool {
    if precision == 0 || precision > MAX_EXACT_SCALE {
        return false;
    }
    if precision == MAX_EXACT_SCALE {
        // Decimal128 max precision is 38 digits: |val| <= 10^38 - 1.
        return val.unsigned_abs() <= 99_999_999_999_999_999_999_999_999_999_999_999_999_u128;
    }
    let limit = 10_u128.pow(u32::from(precision));
    val.unsigned_abs() < limit
}

/// Checked integer division with half-away-from-zero rounding.
fn div_round_half_away_from_zero(num: i128, den: i128) -> Option<i128> {
    if den == 0 {
        return None;
    }
    let quot = num.checked_div(den)?;
    let rem = num.checked_rem(den)?;
    if rem == 0 {
        return Some(quot);
    }
    let abs_rem = rem.unsigned_abs();
    let abs_den = den.unsigned_abs();
    // Round away from zero when 2 * |rem| >= |den|, without overflowing u128.
    let half_den = abs_den / 2 + (abs_den % 2);
    if abs_rem >= half_den {
        let same_sign = (num < 0) == (den < 0);
        if same_sign {
            quot.checked_add(1)
        } else {
            quot.checked_sub(1)
        }
    } else {
        Some(quot)
    }
}

/// Typed borrowed handle to a validated numeric sibling Arrow array.
enum NumericColumn<'a> {
    Int8(&'a Int8Array),
    Int16(&'a Int16Array),
    Int32(&'a Int32Array),
    Int64(&'a Int64Array),
    UInt8(&'a UInt8Array),
    UInt16(&'a UInt16Array),
    UInt32(&'a UInt32Array),
    UInt64(&'a UInt64Array),
    Float32(&'a Float32Array),
    Float64(&'a Float64Array),
    Decimal128(&'a Decimal128Array, i8),
}

impl<'a> NumericColumn<'a> {
    fn from_array(col_name: &str, arr: &'a dyn Array) -> Result<Self> {
        match arr.data_type() {
            DataType::Int8 => arr.as_any().downcast_ref::<Int8Array>().map(Self::Int8),
            DataType::Int16 => arr.as_any().downcast_ref::<Int16Array>().map(Self::Int16),
            DataType::Int32 => arr.as_any().downcast_ref::<Int32Array>().map(Self::Int32),
            DataType::Int64 => arr.as_any().downcast_ref::<Int64Array>().map(Self::Int64),
            DataType::UInt8 => arr.as_any().downcast_ref::<UInt8Array>().map(Self::UInt8),
            DataType::UInt16 => arr.as_any().downcast_ref::<UInt16Array>().map(Self::UInt16),
            DataType::UInt32 => arr.as_any().downcast_ref::<UInt32Array>().map(Self::UInt32),
            DataType::UInt64 => arr.as_any().downcast_ref::<UInt64Array>().map(Self::UInt64),
            DataType::Float32 => arr
                .as_any()
                .downcast_ref::<Float32Array>()
                .map(Self::Float32),
            DataType::Float64 => arr
                .as_any()
                .downcast_ref::<Float64Array>()
                .map(Self::Float64),
            DataType::Decimal128(_, scale) => arr
                .as_any()
                .downcast_ref::<Decimal128Array>()
                .map(|a| Self::Decimal128(a, *scale)),
            _ => None,
        }
        .ok_or_else(|| DeidError::UnsupportedType {
            column: col_name.to_owned(),
            operation: OP_NAME,
            data_type: format!("{:?}", arr.data_type()),
        })
    }

    fn len(&self) -> usize {
        match self {
            Self::Int8(a) => a.len(),
            Self::Int16(a) => a.len(),
            Self::Int32(a) => a.len(),
            Self::Int64(a) => a.len(),
            Self::UInt8(a) => a.len(),
            Self::UInt16(a) => a.len(),
            Self::UInt32(a) => a.len(),
            Self::UInt64(a) => a.len(),
            Self::Float32(a) => a.len(),
            Self::Float64(a) => a.len(),
            Self::Decimal128(a, _) => a.len(),
        }
    }

    fn get_scaled(&self, row: usize, column: &str, scale_hint: u8) -> Result<Option<ScaledDec>> {
        let overflow = || DeidError::IntegerOverflow {
            column: column.to_owned(),
            operation: OP_NAME,
        };
        match self {
            Self::Int8(a) => Ok((!a.is_null(row)).then(|| ScaledDec {
                unscaled: i128::from(a.value(row)),
                scale: 0,
            })),
            Self::Int16(a) => Ok((!a.is_null(row)).then(|| ScaledDec {
                unscaled: i128::from(a.value(row)),
                scale: 0,
            })),
            Self::Int32(a) => Ok((!a.is_null(row)).then(|| ScaledDec {
                unscaled: i128::from(a.value(row)),
                scale: 0,
            })),
            Self::Int64(a) => Ok((!a.is_null(row)).then(|| ScaledDec {
                unscaled: i128::from(a.value(row)),
                scale: 0,
            })),
            Self::UInt8(a) => Ok((!a.is_null(row)).then(|| ScaledDec {
                unscaled: i128::from(a.value(row)),
                scale: 0,
            })),
            Self::UInt16(a) => Ok((!a.is_null(row)).then(|| ScaledDec {
                unscaled: i128::from(a.value(row)),
                scale: 0,
            })),
            Self::UInt32(a) => Ok((!a.is_null(row)).then(|| ScaledDec {
                unscaled: i128::from(a.value(row)),
                scale: 0,
            })),
            Self::UInt64(a) => Ok((!a.is_null(row)).then(|| ScaledDec {
                unscaled: i128::from(a.value(row)),
                scale: 0,
            })),
            Self::Float32(a) => {
                if a.is_null(row) {
                    Ok(None)
                } else {
                    ScaledDec::from_f64_checked(f64::from(a.value(row)), scale_hint)
                        .map(Some)
                        .ok_or_else(overflow)
                }
            }
            Self::Float64(a) => {
                if a.is_null(row) {
                    Ok(None)
                } else {
                    ScaledDec::from_f64_checked(a.value(row), scale_hint)
                        .map(Some)
                        .ok_or_else(overflow)
                }
            }
            Self::Decimal128(a, scale) => {
                if a.is_null(row) {
                    return Ok(None);
                }
                let raw = a.value(row);
                if *scale >= 0 {
                    #[expect(clippy::cast_sign_loss)]
                    Ok(Some(ScaledDec {
                        unscaled: raw,
                        scale: *scale as u8,
                    }))
                } else {
                    let neg_scale = scale.unsigned_abs();
                    let factor = ScaledDec::checked_pow10(neg_scale).ok_or_else(overflow)?;
                    let unscaled = raw.checked_mul(factor).ok_or_else(overflow)?;
                    Ok(Some(ScaledDec { unscaled, scale: 0 }))
                }
            }
        }
    }

    #[expect(clippy::cast_precision_loss)]
    fn get_f64(&self, row: usize) -> Option<f64> {
        match self {
            Self::Int8(a) => (!a.is_null(row)).then(|| f64::from(a.value(row))),
            Self::Int16(a) => (!a.is_null(row)).then(|| f64::from(a.value(row))),
            Self::Int32(a) => (!a.is_null(row)).then(|| f64::from(a.value(row))),
            Self::Int64(a) => (!a.is_null(row)).then(|| a.value(row) as f64),
            Self::UInt8(a) => (!a.is_null(row)).then(|| f64::from(a.value(row))),
            Self::UInt16(a) => (!a.is_null(row)).then(|| f64::from(a.value(row))),
            Self::UInt32(a) => (!a.is_null(row)).then(|| f64::from(a.value(row))),
            Self::UInt64(a) => (!a.is_null(row)).then(|| a.value(row) as f64),
            Self::Float32(a) => (!a.is_null(row)).then(|| f64::from(a.value(row))),
            Self::Float64(a) => (!a.is_null(row)).then(|| a.value(row)),
            Self::Decimal128(a, scale) => (!a.is_null(row)).then(|| {
                let raw = a.value(row) as f64;
                if *scale == 0 {
                    raw
                } else {
                    raw / 10_f64.powi(i32::from(*scale))
                }
            }),
        }
    }
}

fn eval_scaled_row(
    expr: &AlgebraicExpr,
    row: usize,
    column: &str,
    siblings: &BTreeMap<&str, NumericColumn<'_>>,
    on_null: AlgebraicNullPolicy,
    on_divide_by_zero: DivisionByZeroBehavior,
    target_scale: u8,
) -> Result<Option<ScaledDec>> {
    let overflow = || DeidError::IntegerOverflow {
        column: column.to_owned(),
        operation: OP_NAME,
    };
    match expr {
        AlgebraicExpr::Literal(lit) => Ok(Some(ScaledDec {
            unscaled: lit.unscaled,
            scale: lit.scale,
        })),
        AlgebraicExpr::Column(name) => {
            let sibling = siblings
                .get(name.as_str())
                .ok_or_else(|| DeidError::MissingColumn {
                    column: name.clone(),
                })?;
            match sibling.get_scaled(row, column, target_scale)? {
                Some(v) => Ok(Some(v)),
                None => match on_null {
                    AlgebraicNullPolicy::PropagateNull => Ok(None),
                    AlgebraicNullPolicy::Zero => Ok(Some(ScaledDec::ZERO)),
                },
            }
        }
        AlgebraicExpr::UnaryNeg(inner) => {
            let Some(val) = eval_scaled_row(
                inner,
                row,
                column,
                siblings,
                on_null,
                on_divide_by_zero,
                target_scale,
            )?
            else {
                return Ok(None);
            };
            val.checked_neg().map(Some).ok_or_else(overflow)
        }
        AlgebraicExpr::Binary { op, left, right } => {
            let Some(lhs) = eval_scaled_row(
                left,
                row,
                column,
                siblings,
                on_null,
                on_divide_by_zero,
                target_scale,
            )?
            else {
                return Ok(None);
            };
            let Some(rhs) = eval_scaled_row(
                right,
                row,
                column,
                siblings,
                on_null,
                on_divide_by_zero,
                target_scale,
            )?
            else {
                return Ok(None);
            };
            match op {
                AlgebraicOp::Add => lhs.checked_add(rhs).map(Some).ok_or_else(overflow),
                AlgebraicOp::Sub => lhs.checked_sub(rhs).map(Some).ok_or_else(overflow),
                AlgebraicOp::Mul => lhs.checked_mul(rhs).map(Some).ok_or_else(overflow),
                AlgebraicOp::Div => {
                    if rhs.unscaled == 0 {
                        match on_divide_by_zero {
                            DivisionByZeroBehavior::Null => Ok(None),
                            DivisionByZeroBehavior::Error => Err(DeidError::DivisionByZero {
                                column: column.to_owned(),
                                row_index: row,
                            }),
                        }
                    } else {
                        lhs.checked_div(rhs, target_scale)
                            .map(Some)
                            .ok_or_else(overflow)
                    }
                }
            }
        }
    }
}

fn eval_f64_row(
    expr: &AlgebraicExpr,
    row: usize,
    column: &str,
    siblings: &BTreeMap<&str, NumericColumn<'_>>,
    on_null: AlgebraicNullPolicy,
    on_divide_by_zero: DivisionByZeroBehavior,
) -> Result<Option<f64>> {
    let overflow = || DeidError::IntegerOverflow {
        column: column.to_owned(),
        operation: OP_NAME,
    };
    match expr {
        AlgebraicExpr::Literal(lit) => Ok(Some(lit.to_f64())),
        AlgebraicExpr::Column(name) => {
            let sibling = siblings
                .get(name.as_str())
                .ok_or_else(|| DeidError::MissingColumn {
                    column: name.clone(),
                })?;
            match sibling.get_f64(row) {
                Some(v) => {
                    if v.is_finite() {
                        Ok(Some(v))
                    } else {
                        Err(overflow())
                    }
                }
                None => match on_null {
                    AlgebraicNullPolicy::PropagateNull => Ok(None),
                    AlgebraicNullPolicy::Zero => Ok(Some(0.0)),
                },
            }
        }
        AlgebraicExpr::UnaryNeg(inner) => {
            let Some(val) = eval_f64_row(inner, row, column, siblings, on_null, on_divide_by_zero)?
            else {
                return Ok(None);
            };
            Ok(Some(-val))
        }
        AlgebraicExpr::Binary { op, left, right } => {
            let Some(lhs) = eval_f64_row(left, row, column, siblings, on_null, on_divide_by_zero)?
            else {
                return Ok(None);
            };
            let Some(rhs) = eval_f64_row(right, row, column, siblings, on_null, on_divide_by_zero)?
            else {
                return Ok(None);
            };
            let res = match op {
                AlgebraicOp::Add => lhs + rhs,
                AlgebraicOp::Sub => lhs - rhs,
                AlgebraicOp::Mul => lhs * rhs,
                AlgebraicOp::Div => {
                    if rhs == 0.0 {
                        return match on_divide_by_zero {
                            DivisionByZeroBehavior::Null => Ok(None),
                            DivisionByZeroBehavior::Error => Err(DeidError::DivisionByZero {
                                column: column.to_owned(),
                                row_index: row,
                            }),
                        };
                    }
                    lhs / rhs
                }
            };
            if res.is_finite() {
                Ok(Some(res))
            } else {
                Err(overflow())
            }
        }
    }
}

/// Evaluate a precompiled [`CompiledAlgebraicExpr`] over transformed sibling Arrow arrays and emit
/// an Arrow array matching `src_arr.data_type()`.
///
/// When `row_indices` is `Some(indices)`, `src_arr` holds only the subset of rows selected for a
/// conditional override while `sibling_arrays` hold the full filtered batch arrays; row `i` in
/// `src_arr` reads row `indices[i]` from every sibling array.
///
/// # Errors
/// Returns [`DeidError::UnsupportedType`] if the target or any referenced sibling column is not a
/// supported numeric Arrow type, [`DeidError::MissingColumn`] if a referenced sibling is absent,
/// [`DeidError::DivisionByZero`] on division by zero when `on_divide_by_zero` is `Error`, or
/// [`DeidError::IntegerOverflow`] on checked arithmetic overflow or target precision overflow.
#[expect(clippy::too_many_arguments, clippy::too_many_lines)]
pub fn evaluate_algebraic_array(
    column: &str,
    compiled: &CompiledAlgebraicExpr,
    src_arr: &dyn Array,
    sibling_arrays: &BTreeMap<&str, &ArrayRef>,
    preserve_nulls: bool,
    on_null: AlgebraicNullPolicy,
    on_divide_by_zero: DivisionByZeroBehavior,
    row_indices: Option<&[usize]>,
) -> Result<ArrayRef> {
    let n = src_arr.len();
    if let Some(indices) = row_indices
        && indices.len() != n
    {
        return Err(DeidError::LengthMismatch {
            column: column.to_owned(),
            expected: n,
            actual: indices.len(),
        });
    }

    let mut siblings: BTreeMap<&str, NumericColumn<'_>> = BTreeMap::new();
    for ref_col in compiled.referenced_columns_ordered() {
        let arr = sibling_arrays
            .get(ref_col.as_str())
            .ok_or_else(|| DeidError::MissingColumn {
                column: ref_col.clone(),
            })?;
        let col = NumericColumn::from_array(ref_col, arr.as_ref())?;
        if let Some(indices) = row_indices {
            if let Some(&bad_idx) = indices.iter().find(|&&idx| idx >= col.len()) {
                return Err(DeidError::LengthMismatch {
                    column: ref_col.clone(),
                    expected: bad_idx.saturating_add(1),
                    actual: col.len(),
                });
            }
        } else if col.len() != n {
            return Err(DeidError::LengthMismatch {
                column: ref_col.clone(),
                expected: n,
                actual: col.len(),
            });
        }
        siblings.insert(ref_col.as_str(), col);
    }

    let overflow = || DeidError::IntegerOverflow {
        column: column.to_owned(),
        operation: OP_NAME,
    };

    macro_rules! eval_int_target {
        ($builder_ty:ty, $prim_ty:ty) => {{
            let mut builder = <$builder_ty>::with_capacity(n);
            for i in 0..n {
                if preserve_nulls && src_arr.is_null(i) {
                    builder.append_null();
                    continue;
                }
                let sibling_row = row_indices.map_or(i, |idxs| idxs[i]);
                let val = eval_scaled_row(
                    compiled.expr(),
                    sibling_row,
                    column,
                    &siblings,
                    on_null,
                    on_divide_by_zero,
                    0,
                )?;
                match val {
                    None => builder.append_null(),
                    Some(dec) => {
                        let rounded = dec.rescale_exact(0).ok_or_else(overflow)?;
                        let typed =
                            <$prim_ty>::try_from(rounded.unscaled).map_err(|_| overflow())?;
                        builder.append_value(typed);
                    }
                }
            }
            Ok(Arc::new(builder.finish()))
        }};
    }

    match src_arr.data_type() {
        DataType::Int8 => eval_int_target!(Int8Builder, i8),
        DataType::Int16 => eval_int_target!(Int16Builder, i16),
        DataType::Int32 => eval_int_target!(Int32Builder, i32),
        DataType::Int64 => eval_int_target!(Int64Builder, i64),
        DataType::UInt8 => eval_int_target!(UInt8Builder, u8),
        DataType::UInt16 => eval_int_target!(UInt16Builder, u16),
        DataType::UInt32 => eval_int_target!(UInt32Builder, u32),
        DataType::UInt64 => eval_int_target!(UInt64Builder, u64),
        DataType::Float32 => {
            let mut builder = Float32Builder::with_capacity(n);
            for i in 0..n {
                if preserve_nulls && src_arr.is_null(i) {
                    builder.append_null();
                    continue;
                }
                let sibling_row = row_indices.map_or(i, |idxs| idxs[i]);
                match eval_f64_row(
                    compiled.expr(),
                    sibling_row,
                    column,
                    &siblings,
                    on_null,
                    on_divide_by_zero,
                )? {
                    None => builder.append_null(),
                    Some(v) => {
                        #[expect(clippy::cast_possible_truncation)]
                        let narrowed = v as f32;
                        if !narrowed.is_finite() {
                            return Err(overflow());
                        }
                        builder.append_value(narrowed);
                    }
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        DataType::Float64 => {
            let mut builder = Float64Builder::with_capacity(n);
            for i in 0..n {
                if preserve_nulls && src_arr.is_null(i) {
                    builder.append_null();
                    continue;
                }
                let sibling_row = row_indices.map_or(i, |idxs| idxs[i]);
                match eval_f64_row(
                    compiled.expr(),
                    sibling_row,
                    column,
                    &siblings,
                    on_null,
                    on_divide_by_zero,
                )? {
                    None => builder.append_null(),
                    Some(v) => builder.append_value(v),
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        DataType::Decimal128(precision, scale) => {
            let precision = *precision;
            let scale = *scale;
            #[expect(clippy::cast_sign_loss)]
            let target_scale_u8 = if scale >= 0 { scale as u8 } else { 0 };
            let mut builder = Decimal128Builder::with_capacity(n);
            for i in 0..n {
                if preserve_nulls && src_arr.is_null(i) {
                    builder.append_null();
                    continue;
                }
                let sibling_row = row_indices.map_or(i, |idxs| idxs[i]);
                let val = eval_scaled_row(
                    compiled.expr(),
                    sibling_row,
                    column,
                    &siblings,
                    on_null,
                    on_divide_by_zero,
                    target_scale_u8,
                )?;
                match val {
                    None => builder.append_null(),
                    Some(dec) => {
                        let unscaled = if scale >= 0 {
                            dec.rescale_exact(target_scale_u8)
                                .ok_or_else(overflow)?
                                .unscaled
                        } else {
                            let int_val = dec.rescale_exact(0).ok_or_else(overflow)?.unscaled;
                            let factor = ScaledDec::checked_pow10(scale.unsigned_abs())
                                .ok_or_else(overflow)?;
                            div_round_half_away_from_zero(int_val, factor).ok_or_else(overflow)?
                        };
                        if !fits_decimal128_precision(unscaled, precision) {
                            return Err(overflow());
                        }
                        builder.append_value(unscaled);
                    }
                }
            }
            let arr = builder
                .finish()
                .with_precision_and_scale(precision, scale)
                .map_err(|err| DeidError::arrow("algebraic_decimal128", &err))?;
            Ok(Arc::new(arr))
        }
        other => Err(DeidError::UnsupportedType {
            column: column.to_owned(),
            operation: OP_NAME,
            data_type: format!("{other:?}"),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evaluates_int64_sum_and_subtraction_exactly() {
        let compiled = CompiledAlgebraicExpr::parse("subtotal + tax - discount").unwrap();
        let src: ArrayRef = Arc::new(Int64Array::from(vec![Some(0), Some(0), None]));
        let subtotal: ArrayRef = Arc::new(Int64Array::from(vec![Some(100), Some(250), Some(50)]));
        let tax: ArrayRef = Arc::new(Int64Array::from(vec![Some(15), Some(20), Some(5)]));
        let discount: ArrayRef = Arc::new(Int64Array::from(vec![Some(10), None, Some(1)]));

        let mut siblings = BTreeMap::new();
        siblings.insert("subtotal", &subtotal);
        siblings.insert("tax", &tax);
        siblings.insert("discount", &discount);

        let out = evaluate_algebraic_array(
            "total",
            &compiled,
            src.as_ref(),
            &siblings,
            true,
            AlgebraicNullPolicy::PropagateNull,
            DivisionByZeroBehavior::Null,
            None,
        )
        .unwrap();
        let out = out.as_any().downcast_ref::<Int64Array>().unwrap();
        assert_eq!(out.value(0), 105);
        assert!(out.is_null(1), "null discount must propagate");
        assert!(out.is_null(2), "preserve_nulls keeps target null");

        let out_zero = evaluate_algebraic_array(
            "total",
            &compiled,
            src.as_ref(),
            &siblings,
            false,
            AlgebraicNullPolicy::Zero,
            DivisionByZeroBehavior::Null,
            None,
        )
        .unwrap();
        let out_zero = out_zero.as_any().downcast_ref::<Int64Array>().unwrap();
        assert_eq!(out_zero.value(0), 105);
        assert_eq!(out_zero.value(1), 270);
        assert_eq!(out_zero.value(2), 54);
    }

    #[test]
    fn evaluates_decimal128_without_float_precision_loss() {
        let compiled = CompiledAlgebraicExpr::parse("subtotal + tax").unwrap();
        let src: ArrayRef = Arc::new(
            Decimal128Array::from(vec![Some(0_i128), Some(0_i128)])
                .with_precision_and_scale(18, 2)
                .unwrap(),
        );
        // 0.10 + 0.20 = 0.30 exact (30 in scale 2)
        let subtotal: ArrayRef = Arc::new(
            Decimal128Array::from(vec![Some(10_i128), Some(999_999_999_999_999_900_i128)])
                .with_precision_and_scale(18, 2)
                .unwrap(),
        );
        let tax: ArrayRef = Arc::new(
            Decimal128Array::from(vec![Some(20_i128), Some(99_i128)])
                .with_precision_and_scale(18, 2)
                .unwrap(),
        );
        let mut siblings = BTreeMap::new();
        siblings.insert("subtotal", &subtotal);
        siblings.insert("tax", &tax);

        let out = evaluate_algebraic_array(
            "total",
            &compiled,
            src.as_ref(),
            &siblings,
            true,
            AlgebraicNullPolicy::PropagateNull,
            DivisionByZeroBehavior::Null,
            None,
        )
        .unwrap();
        let out = out.as_any().downcast_ref::<Decimal128Array>().unwrap();
        assert_eq!(out.value(0), 30);
        assert_eq!(out.value(1), 999_999_999_999_999_999);
    }

    #[test]
    fn evaluates_float64_and_division_by_zero_modes() {
        let compiled = CompiledAlgebraicExpr::parse("amount / quantity").unwrap();
        let src: ArrayRef = Arc::new(Float64Array::from(vec![Some(0.0), Some(0.0)]));
        let amount: ArrayRef = Arc::new(Float64Array::from(vec![Some(10.0), Some(5.0)]));
        let quantity: ArrayRef = Arc::new(Float64Array::from(vec![Some(4.0), Some(0.0)]));
        let mut siblings = BTreeMap::new();
        siblings.insert("amount", &amount);
        siblings.insert("quantity", &quantity);

        let out_null = evaluate_algebraic_array(
            "unit_price",
            &compiled,
            src.as_ref(),
            &siblings,
            true,
            AlgebraicNullPolicy::PropagateNull,
            DivisionByZeroBehavior::Null,
            None,
        )
        .unwrap();
        let out_null = out_null.as_any().downcast_ref::<Float64Array>().unwrap();
        assert!((out_null.value(0) - 2.5).abs() < 1e-12);
        assert!(out_null.is_null(1));

        let err = evaluate_algebraic_array(
            "unit_price",
            &compiled,
            src.as_ref(),
            &siblings,
            true,
            AlgebraicNullPolicy::PropagateNull,
            DivisionByZeroBehavior::Error,
            None,
        )
        .unwrap_err();
        assert!(matches!(
            err,
            DeidError::DivisionByZero {
                ref column,
                row_index: 1
            } if column == "unit_price"
        ));
    }

    #[test]
    fn rejects_int64_overflow_without_wrapping() {
        let compiled = CompiledAlgebraicExpr::parse("a + b").unwrap();
        let src: ArrayRef = Arc::new(Int64Array::from(vec![Some(0)]));
        let a: ArrayRef = Arc::new(Int64Array::from(vec![Some(i64::MAX)]));
        let b: ArrayRef = Arc::new(Int64Array::from(vec![Some(1)]));
        let mut siblings = BTreeMap::new();
        siblings.insert("a", &a);
        siblings.insert("b", &b);

        let err = evaluate_algebraic_array(
            "total",
            &compiled,
            src.as_ref(),
            &siblings,
            true,
            AlgebraicNullPolicy::PropagateNull,
            DivisionByZeroBehavior::Null,
            None,
        )
        .unwrap_err();
        assert!(matches!(
            err,
            DeidError::IntegerOverflow {
                ref column,
                operation: "algebraic"
            } if column == "total"
        ));
    }

    #[test]
    fn rejects_out_of_bounds_row_indices_without_panicking() {
        let compiled = CompiledAlgebraicExpr::parse("a + b").unwrap();
        let src: ArrayRef = Arc::new(Int64Array::from(vec![Some(0), Some(0)]));
        let a: ArrayRef = Arc::new(Int64Array::from(vec![Some(10), Some(20)]));
        let b: ArrayRef = Arc::new(Int64Array::from(vec![Some(1), Some(2)]));
        let mut siblings = BTreeMap::new();
        siblings.insert("a", &a);
        siblings.insert("b", &b);

        let err = evaluate_algebraic_array(
            "total",
            &compiled,
            src.as_ref(),
            &siblings,
            true,
            AlgebraicNullPolicy::PropagateNull,
            DivisionByZeroBehavior::Null,
            Some(&[0, 5]),
        )
        .unwrap_err();
        assert!(matches!(
            err,
            DeidError::LengthMismatch {
                ref column,
                expected: 6,
                actual: 2,
            } if column == "a"
        ));
    }
}
