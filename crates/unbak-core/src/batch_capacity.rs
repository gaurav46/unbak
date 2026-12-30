//! Arrow batch capacity-sizing heuristics shared across source connectors.
//!
//! Source connectors pre-size Arrow column builders to fit within a bounded byte target
//! (`target_batch_bytes`) and optional row cap (`max_rows`) before observing row widths,
//! then adaptively scale variable-length capacities on subsequent batches.

use unbak_types::LogicalType;

/// Conservative per-row payload byte estimate for variable-length columns before observing batch 1.
pub const INITIAL_VARLEN_BYTES_PER_ROW: usize = 64;

/// Return `true` when `logical` stores variable-length payload bytes in a separate Arrow data
/// buffer alongside its offset buffer.
#[must_use]
pub const fn is_varlen_logical(logical: &LogicalType) -> bool {
    matches!(
        logical,
        LogicalType::Utf8
            | LogicalType::LargeUtf8
            | LogicalType::Binary
            | LogicalType::LargeBinary
            | LogicalType::List(_)
    )
}

/// Return the fixed per-row byte width for `logical` in Arrow column buffers.
///
/// For variable-length types, this returns the per-row offset slot width (`4` bytes for 32-bit
/// offsets, `8` bytes for 64-bit offsets). For [`LogicalType::FixedSizeBinary`] with a
/// non-positive length, this returns `0`.
#[must_use]
pub fn fixed_row_bytes(logical: &LogicalType) -> usize {
    match logical {
        LogicalType::Boolean | LogicalType::Int8 | LogicalType::UInt8 => 1,
        LogicalType::Int16 => 2,
        LogicalType::Int32
        | LogicalType::Float32
        | LogicalType::Date32
        | LogicalType::Utf8
        | LogicalType::Binary
        | LogicalType::List(_) => 4,
        LogicalType::Int64
        | LogicalType::Float64
        | LogicalType::Time64Nanosecond
        | LogicalType::TimestampMicrosecond
        | LogicalType::TimestampNanosecond
        | LogicalType::LargeUtf8
        | LogicalType::LargeBinary => 8,
        LogicalType::Decimal { .. } | LogicalType::Uuid => 16,
        LogicalType::FixedSizeBinary(len) => usize::try_from(*len).unwrap_or(0),
    }
}

/// Proportionally scale `bytes` by `num / den` using overflow-safe `u128` arithmetic.
///
/// Returns `0` when `bytes == 0`, `num == 0`, or `den == 0`. If the scaled result cannot be
/// represented as a `usize`, returns `bytes` unchanged.
#[must_use]
pub fn scale_bytes(bytes: usize, num: usize, den: usize) -> usize {
    if den == 0 || bytes == 0 || num == 0 {
        return 0;
    }
    u128::try_from(bytes)
        .ok()
        .and_then(|b| u128::try_from(num).ok().and_then(|n| b.checked_mul(n)))
        .and_then(|prod| u128::try_from(den).ok().map(|d| prod / d))
        .and_then(|q| usize::try_from(q).ok())
        .unwrap_or(bytes)
}

/// Compute initial `(row_capacity, varlen_data_capacity)` hints for Arrow column builders.
///
/// Estimates per-row byte usage across `logical_types` (reserving at least 8 bytes per fixed
/// column and `fixed + INITIAL_VARLEN_BYTES_PER_ROW` per variable-length column), caps the row
/// count to `max_rows` when provided, and divides the remaining byte budget evenly across
/// variable-length columns up to `row_capacity * INITIAL_VARLEN_BYTES_PER_ROW` bytes per column.
///
/// Returns `(0, 0)` when `logical_types` is empty, `target_batch_bytes == 0`,
/// `max_rows == Some(0)`, or the byte budget cannot fit a single estimated row.
#[must_use]
pub fn compute_initial_capacities<'a, I>(
    logical_types: I,
    target_batch_bytes: usize,
    max_rows: Option<usize>,
) -> (usize, usize)
where
    I: IntoIterator<Item = &'a LogicalType>,
{
    if target_batch_bytes == 0 || max_rows == Some(0) {
        return (0, 0);
    }

    let mut has_columns = false;
    let mut total_fixed_bytes = 0usize;
    let mut est_row_bytes = 0usize;
    let mut varlen_cols = 0usize;
    for logical in logical_types {
        has_columns = true;
        let fixed = fixed_row_bytes(logical);
        total_fixed_bytes = total_fixed_bytes.saturating_add(fixed);
        if is_varlen_logical(logical) {
            varlen_cols = varlen_cols.saturating_add(1);
            est_row_bytes =
                est_row_bytes.saturating_add(fixed.saturating_add(INITIAL_VARLEN_BYTES_PER_ROW));
        } else {
            est_row_bytes = est_row_bytes.saturating_add(fixed.max(8));
        }
    }

    if !has_columns {
        return (0, 0);
    }

    let est_row_bytes = est_row_bytes.max(1);
    let mut row_capacity = target_batch_bytes / est_row_bytes;
    if let Some(limit) = max_rows {
        row_capacity = row_capacity.min(limit);
    }
    if row_capacity == 0 {
        return (0, 0);
    }

    let fixed_total = row_capacity.saturating_mul(total_fixed_bytes);
    let remaining_bytes = target_batch_bytes.saturating_sub(fixed_total);
    let varlen_data_capacity = remaining_bytes
        .checked_div(varlen_cols)
        .map_or(0, |per_col| {
            per_col.min(row_capacity.saturating_mul(INITIAL_VARLEN_BYTES_PER_ROW))
        });

    (row_capacity, varlen_data_capacity)
}

#[cfg(test)]
mod tests {
    use unbak_types::LogicalType;

    use super::*;

    const UTF8_IS_VARLEN: bool = is_varlen_logical(&LogicalType::Utf8);
    const INT64_IS_VARLEN: bool = is_varlen_logical(&LogicalType::Int64);

    #[test]
    fn is_varlen_and_fixed_row_bytes_cover_all_19_logical_types() {
        const { assert!(UTF8_IS_VARLEN) };
        const { assert!(!INT64_IS_VARLEN) };

        let cases: [(LogicalType, bool, usize); 19] = [
            (LogicalType::Boolean, false, 1),
            (LogicalType::Int8, false, 1),
            (LogicalType::Int16, false, 2),
            (LogicalType::Int32, false, 4),
            (LogicalType::Int64, false, 8),
            (LogicalType::UInt8, false, 1),
            (LogicalType::Float32, false, 4),
            (LogicalType::Float64, false, 8),
            (
                LogicalType::Decimal {
                    precision: 18,
                    scale: 2,
                },
                false,
                16,
            ),
            (LogicalType::Utf8, true, 4),
            (LogicalType::LargeUtf8, true, 8),
            (LogicalType::Binary, true, 4),
            (LogicalType::LargeBinary, true, 8),
            (LogicalType::FixedSizeBinary(32), false, 32),
            (LogicalType::Date32, false, 4),
            (LogicalType::Time64Nanosecond, false, 8),
            (LogicalType::TimestampMicrosecond, false, 8),
            (LogicalType::TimestampNanosecond, false, 8),
            (LogicalType::Uuid, false, 16),
        ];

        for (logical, expected_varlen, expected_fixed) in &cases {
            assert_eq!(
                is_varlen_logical(logical),
                *expected_varlen,
                "is_varlen_logical mismatch for {logical:?}"
            );
            assert_eq!(
                fixed_row_bytes(logical),
                *expected_fixed,
                "fixed_row_bytes mismatch for {logical:?}"
            );
        }

        // Non-positive FixedSizeBinary lengths degrade safely to 0.
        assert_eq!(fixed_row_bytes(&LogicalType::FixedSizeBinary(0)), 0);
        assert_eq!(fixed_row_bytes(&LogicalType::FixedSizeBinary(-1)), 0);
        assert_eq!(fixed_row_bytes(&LogicalType::FixedSizeBinary(i32::MIN)), 0);
    }

    #[test]
    fn scale_bytes_handles_zeroes_normal_ratios_and_overflow() {
        assert_eq!(scale_bytes(0, 5, 10), 0);
        assert_eq!(scale_bytes(1024, 0, 10), 0);
        assert_eq!(scale_bytes(1024, 5, 0), 0);
        assert_eq!(scale_bytes(1000, 1, 4), 250);
        assert_eq!(scale_bytes(1000, 3, 2), 1500);
        assert_eq!(scale_bytes(usize::MAX, 1, 2), usize::MAX / 2);
        assert_eq!(scale_bytes(usize::MAX, 2, 2), usize::MAX);
        // Quotient exceeds usize::MAX -> falls back to original `bytes`.
        assert_eq!(scale_bytes(usize::MAX, 2, 1), usize::MAX);
        assert_eq!(scale_bytes(usize::MAX, usize::MAX, 1), usize::MAX);
    }

    #[test]
    fn compute_initial_capacities_boundary_inputs() {
        let empty: &[LogicalType] = &[];
        assert_eq!(compute_initial_capacities(empty, 64 * 1024, None), (0, 0));

        let mixed = [LogicalType::Int64, LogicalType::Utf8];
        assert_eq!(compute_initial_capacities(&mixed, 0, None), (0, 0));
        assert_eq!(
            compute_initial_capacities(&mixed, 64 * 1024, Some(0)),
            (0, 0)
        );
        // Budget smaller than a single estimated row (8 + 4 + 64 = 76 bytes).
        assert_eq!(compute_initial_capacities(&mixed, 75, None), (0, 0));
        assert_eq!(compute_initial_capacities(&mixed, 76, None), (1, 64));

        // max_rows caps row_capacity and bounds varlen data capacity to rows * INITIAL_VARLEN_BYTES_PER_ROW.
        assert_eq!(
            compute_initial_capacities(&mixed, 4 * 1024 * 1024, Some(5)),
            (5, 5 * INITIAL_VARLEN_BYTES_PER_ROW)
        );

        // Fixed-only schema yields 0 varlen data capacity.
        let fixed_only = [LogicalType::Boolean, LogicalType::Int32, LogicalType::Uuid];
        // est_row_bytes = max(1, 8) + max(4, 8) + max(16, 8) = 32
        assert_eq!(compute_initial_capacities(&fixed_only, 320, None), (10, 0));

        // Multiple varlen columns split remaining budget evenly.
        let two_varlen = [LogicalType::Utf8, LogicalType::Binary];
        // est_row_bytes = (4 + 64) * 2 = 136; for 272 bytes -> 2 rows, fixed_total = 16,
        // remaining = 256, per_col = 128 == 2 * 64.
        assert_eq!(
            compute_initial_capacities(&two_varlen, 272, None),
            (2, 2 * INITIAL_VARLEN_BYTES_PER_ROW)
        );

        // Works with mapped iterators without allocating a Vec.
        let mapped = [(0u8, LogicalType::Int32), (1u8, LogicalType::LargeUtf8)];
        assert_eq!(
            compute_initial_capacities(mapped.iter().map(|(_, ty)| ty), 800, None),
            // est_row_bytes = 8 + (8 + 64) = 80 -> 10 rows, fixed = 120, remaining = 680,
            // capped to 10 * 64 = 640.
            (10, 640)
        );

        // Extreme budget and wide FixedSizeBinary do not overflow.
        let wide = [LogicalType::FixedSizeBinary(i32::MAX)];
        let (rows, data) = compute_initial_capacities(&wide, usize::MAX, None);
        assert!(rows > 0);
        assert_eq!(data, 0);
    }
}
