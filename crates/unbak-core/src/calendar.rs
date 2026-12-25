//! Proleptic Gregorian civil calendar conversions shared across unbak crates.
//!
//! Implements Howard Hinnant's branch-minimal civil-from-days and days-from-civil
//! algorithms using `i64` Euclidean division (`div_euclid` and `rem_euclid`) and
//! saturating epoch offset addition so callers across `unbak-deid`, `unbak-classify`,
//! `unbak-testkit`, and integration tests share one verified implementation.

/// Days between `0000-03-01` (Hinnant's internal epoch) and `1970-01-01` (Unix epoch).
const UNIX_EPOCH_OFFSET_DAYS: i64 = 719_468;

/// Number of days in one 400-year proleptic Gregorian era (`400 * 365 + 97`).
const DAYS_PER_ERA: i64 = 146_097;

/// Convert a proleptic Gregorian `(year, month, day)` date to signed days since `1970-01-01`
/// (Howard Hinnant's algorithm).
///
/// Uses `i64` Euclidean division so negative years and pre-1970 dates map cleanly without
/// manual negative-dividend adjustments.
#[must_use]
pub fn days_from_civil(year: i32, month: u32, day: u32) -> i32 {
    let y = i64::from(year) - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let m = i64::from(month);
    let d = i64::from(day);
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * DAYS_PER_ERA + doe - UNIX_EPOCH_OFFSET_DAYS;
    #[expect(clippy::cast_possible_truncation)]
    {
        days as i32
    }
}

/// Convert signed days since `1970-01-01` (`i32`) to proleptic Gregorian `(year, month, day)`
/// (Howard Hinnant's algorithm).
///
/// Losslessly delegates to [`civil_from_unix_days`]: every `i32` day offset maps to a year
/// well within `i32` bounds (`-5_877_641..=5_881_580`).
#[must_use]
pub fn civil_from_days(days: i32) -> (i32, u32, u32) {
    let (year, month, day) = civil_from_unix_days(i64::from(days));
    #[expect(clippy::cast_possible_truncation)]
    {
        (year as i32, month, day)
    }
}

/// Convert signed days since `1970-01-01` (`i64`) to proleptic Gregorian `(year, month, day)`
/// (Howard Hinnant's algorithm).
///
/// Uses saturating addition for the `719_468`-day epoch shift and `i64` Euclidean division
/// (`div_euclid` / `rem_euclid`), so extreme inputs including `i64::MIN` and `i64::MAX`
/// never overflow or panic.
#[must_use]
pub fn civil_from_unix_days(days_since_1970: i64) -> (i64, u32, u32) {
    let z = days_since_1970.saturating_add(UNIX_EPOCH_OFFSET_DAYS);
    let era = z.div_euclid(DAYS_PER_ERA);
    let doe = z.rem_euclid(DAYS_PER_ERA);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(m <= 2);
    #[expect(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    {
        (year, m as u32, d as u32)
    }
}

#[cfg(test)]
mod tests {
    use proptest::prelude::*;

    use super::*;

    fn is_leap_year(year: i32) -> bool {
        (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
    }

    fn days_in_month(year: i32, month: u32) -> u32 {
        match month {
            1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
            4 | 6 | 9 | 11 => 30,
            2 => {
                if is_leap_year(year) {
                    29
                } else {
                    28
                }
            }
            _ => 0,
        }
    }

    #[test]
    fn epoch_and_known_dates() {
        let cases: &[(i32, u32, u32, i32)] = &[
            (1970, 1, 1, 0),
            (1970, 1, 2, 1),
            (1969, 12, 31, -1),
            (1900, 1, 1, -25_567),
            (2026, 1, 1, 20_454),
            (1, 1, 1, -719_162),
            (9999, 12, 31, 2_932_896),
            (0, 1, 1, -719_528),
            (-1, 12, 31, -719_529),
        ];

        for &(year, month, day, expected_days) in cases {
            assert_eq!(days_from_civil(year, month, day), expected_days);
            assert_eq!(civil_from_days(expected_days), (year, month, day));
            assert_eq!(
                civil_from_unix_days(i64::from(expected_days)),
                (i64::from(year), month, day)
            );
        }
    }

    #[test]
    fn leap_years_and_century_boundaries() {
        // 2000 is divisible by 400 -> leap year
        let d_2000_02_28 = days_from_civil(2000, 2, 28);
        let d_2000_02_29 = days_from_civil(2000, 2, 29);
        let d_2000_03_01 = days_from_civil(2000, 3, 1);
        assert_eq!(d_2000_02_29 - d_2000_02_28, 1);
        assert_eq!(d_2000_03_01 - d_2000_02_29, 1);
        assert_eq!(civil_from_days(d_2000_02_29), (2000, 2, 29));

        // 1900 and 2100 are divisible by 100 but not 400 -> NOT leap years
        assert_eq!(
            days_from_civil(1900, 3, 1) - days_from_civil(1900, 2, 28),
            1
        );
        assert_eq!(
            civil_from_days(days_from_civil(1900, 2, 28) + 1),
            (1900, 3, 1)
        );
        assert_eq!(
            days_from_civil(2100, 3, 1) - days_from_civil(2100, 2, 28),
            1
        );
        assert_eq!(
            civil_from_days(days_from_civil(2100, 2, 28) + 1),
            (2100, 3, 1)
        );

        // 2024 and 2400 are leap years
        assert_eq!(
            days_from_civil(2024, 3, 1) - days_from_civil(2024, 2, 28),
            2
        );
        assert_eq!(civil_from_days(days_from_civil(2024, 2, 29)), (2024, 2, 29));
        assert_eq!(
            days_from_civil(2400, 3, 1) - days_from_civil(2400, 2, 28),
            2
        );
        assert_eq!(civil_from_days(days_from_civil(2400, 2, 29)), (2400, 2, 29));

        // Century transitions
        assert_eq!(
            days_from_civil(2000, 1, 1) - days_from_civil(1999, 12, 31),
            1
        );
        assert_eq!(
            days_from_civil(2100, 1, 1) - days_from_civil(2099, 12, 31),
            1
        );
        assert_eq!(days_from_civil(0, 3, 1) - days_from_civil(0, 2, 29), 1);
        assert_eq!(civil_from_days(days_from_civil(0, 2, 29)), (0, 2, 29));
    }

    #[test]
    fn i32_and_i64_extremes_do_not_overflow() {
        for extreme in [i32::MIN, i32::MIN + 1, -1, 0, 1, i32::MAX - 1, i32::MAX] {
            let (y, m, d) = civil_from_days(extreme);
            assert!((1..=12).contains(&m));
            assert!((1..=days_in_month(y, m)).contains(&d));
            assert_eq!(days_from_civil(y, m, d), extreme);
            assert_eq!(
                civil_from_unix_days(i64::from(extreme)),
                (i64::from(y), m, d)
            );
        }

        let i64_extremes = [
            i64::MIN,
            i64::MIN + 1,
            i64::MIN + UNIX_EPOCH_OFFSET_DAYS,
            i64::MAX - UNIX_EPOCH_OFFSET_DAYS - 1,
            i64::MAX - UNIX_EPOCH_OFFSET_DAYS,
            i64::MAX - 1,
            i64::MAX,
        ];
        for extreme in i64_extremes {
            let (y, m, d) = civil_from_unix_days(extreme);
            assert!((1..=12).contains(&m), "invalid month for {extreme}");
            assert!((1..=31).contains(&d), "invalid day for {extreme}");
            if extreme < 0 {
                assert!(
                    y < 1970,
                    "expected negative-epoch year for {extreme}, got {y}"
                );
            } else {
                assert!(y >= 1970, "expected post-epoch year for {extreme}, got {y}");
            }
        }

        // Saturating addition clamps values >= i64::MAX - UNIX_EPOCH_OFFSET_DAYS to the same date.
        assert_eq!(
            civil_from_unix_days(i64::MAX),
            civil_from_unix_days(i64::MAX - UNIX_EPOCH_OFFSET_DAYS)
        );
    }

    proptest! {
        #[test]
        fn round_trip_all_i32_days(days in any::<i32>()) {
            let (y, m, d) = civil_from_days(days);
            prop_assert!((1..=12).contains(&m));
            prop_assert!((1..=days_in_month(y, m)).contains(&d));
            prop_assert_eq!(days_from_civil(y, m, d), days);
            prop_assert_eq!(civil_from_unix_days(i64::from(days)), (i64::from(y), m, d));
        }

        #[test]
        fn round_trip_valid_civil_dates(
            year in -10_000i32..=20_000i32,
            month in 1u32..=12u32,
            day_seed in 0u32..31u32,
        ) {
            let max_day = days_in_month(year, month);
            let day = (day_seed % max_day) + 1;
            let days = days_from_civil(year, month, day);
            prop_assert_eq!(civil_from_days(days), (year, month, day));
            prop_assert_eq!(civil_from_unix_days(i64::from(days)), (i64::from(year), month, day));
        }

        #[test]
        fn civil_from_unix_days_total_and_monotonic(days in any::<i64>()) {
            let (y, m, d) = civil_from_unix_days(days);
            prop_assert!((1..=12).contains(&m));
            prop_assert!((1..=31).contains(&d));

            if days < i64::MAX - UNIX_EPOCH_OFFSET_DAYS {
                let next = civil_from_unix_days(days + 1);
                prop_assert!(next > (y, m, d));
            }
        }
    }
}
