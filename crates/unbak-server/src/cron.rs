//! Standard 5-field UTC cron expression parser and next-run evaluator.
//!
//! Supported format: `minute hour day-of-month month day-of-week` (all evaluated in UTC).
//!
//! - `minute`: `0..=59`
//! - `hour`: `0..=23`
//! - `day-of-month`: `1..=31`
//! - `month`: `1..=12` or `JAN`..=`DEC` (case-insensitive)
//! - `day-of-week`: `0..=7` (`0` and `7` both represent Sunday) or `SUN`..=`SAT` (case-insensitive)
//!
//! Each field accepts `*`, `*/step`, `N`, `N-M`, `N-M/step`, `N/step`, and comma-separated lists.
//! Follows standard Vixie cron day-matching semantics: when both day-of-month and day-of-week are
//! restricted (neither is a wildcard `*`), a date matches if either field matches.

#![forbid(unsafe_code)]

use jiff::civil::{Date, DateTime};
use jiff::tz::Offset;
use jiff::{Timestamp, ToSpan};
use thiserror::Error;

/// Maximum accepted byte length of a cron expression.
pub const MAX_CRON_EXPR_BYTES: usize = 256;

/// Maximum number of calendar years to search ahead when computing `next_run_after`.
/// Eight years covers leap-year boundaries including century transitions.
const MAX_SEARCH_YEARS: i16 = 8;

/// Error returned when parsing or evaluating a 5-field UTC cron expression.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum CronError {
    /// Expression is empty or exceeds [`MAX_CRON_EXPR_BYTES`].
    #[error("{0}")]
    InvalidLength(String),
    /// Expression does not have exactly 5 whitespace-separated fields.
    #[error(
        "cron expression must have exactly 5 whitespace-separated fields (minute hour day-of-month month day-of-week); found {found}"
    )]
    WrongFieldCount {
        /// Number of whitespace-separated fields found.
        found: usize,
    },
    /// A single field failed syntax or range validation.
    #[error("invalid {field} field `{token}`: {reason}")]
    InvalidField {
        /// Human-readable field name (e.g. `"minute"`, `"day-of-week"`).
        field: &'static str,
        /// The offending token or field.
        token: String,
        /// Actionable explanation of why validation failed.
        reason: String,
    },
    /// Expression is syntactically valid per field but never matches any calendar date (e.g. Feb 31).
    #[error(
        "cron expression never matches a valid UTC calendar date within {MAX_SEARCH_YEARS} years"
    )]
    UnreachableSchedule,
}

/// Bitmask representation of a parsed cron field.
#[derive(Debug, Clone, PartialEq, Eq)]
struct CronField {
    /// Bit `v` is set iff value `v` is matched by this field.
    mask: u64,
    /// `true` iff the field was a bare wildcard (`*` or `*/1` or `*/step` without range restriction).
    is_wildcard: bool,
}

impl CronField {
    fn contains(&self, value: u8) -> bool {
        if value >= 64 {
            return false;
        }
        (self.mask & (1u64 << value)) != 0
    }

    fn next_at_or_after(&self, start: u8, max: u8) -> Option<u8> {
        let mut v = start;
        while v <= max {
            if self.contains(v) {
                return Some(v);
            }
            v = v.saturating_add(1);
        }
        None
    }

    fn first(&self, min: u8, max: u8) -> Option<u8> {
        self.next_at_or_after(min, max)
    }
}

/// Validated 5-field UTC cron schedule.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CronSchedule {
    expression: String,
    minutes: CronField,
    hours: CronField,
    days_of_month: CronField,
    months: CronField,
    days_of_week: CronField,
}

impl CronSchedule {
    /// Parse and validate a standard 5-field UTC cron expression.
    ///
    /// Also verifies that the schedule matches at least one real UTC calendar date (rejecting
    /// impossible combinations such as `0 0 31 2 *`).
    pub fn parse(raw: &str) -> Result<Self, CronError> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(CronError::InvalidLength(
                "cron expression must not be empty".to_owned(),
            ));
        }
        if trimmed.len() > MAX_CRON_EXPR_BYTES {
            return Err(CronError::InvalidLength(format!(
                "cron expression exceeds maximum length of {MAX_CRON_EXPR_BYTES} bytes"
            )));
        }
        if !trimmed.is_ascii() {
            return Err(CronError::InvalidLength(
                "cron expression must contain only ASCII characters".to_owned(),
            ));
        }

        let parts: Vec<&str> = trimmed.split_ascii_whitespace().collect();
        if parts.len() != 5 {
            return Err(CronError::WrongFieldCount { found: parts.len() });
        }

        let minutes = parse_field(parts[0], "minute", 0, 59, None, false)?;
        let hours = parse_field(parts[1], "hour", 0, 23, None, false)?;
        let days_of_month = parse_field(parts[2], "day-of-month", 1, 31, None, false)?;
        let months = parse_field(parts[3], "month", 1, 12, Some(parse_month_name), false)?;
        let days_of_week = parse_field(parts[4], "day-of-week", 0, 7, Some(parse_dow_name), true)?;

        let schedule = Self {
            expression: parts.join(" "),
            minutes,
            hours,
            days_of_month,
            months,
            days_of_week,
        };

        // Verify at least one reachable calendar date exists (e.g., rejects `0 0 31 2 *`).
        let probe = Timestamp::UNIX_EPOCH;
        let _ = schedule.next_run_after(probe)?;

        Ok(schedule)
    }

    /// Return the canonical whitespace-normalized 5-field expression string.
    #[must_use]
    pub fn expression(&self) -> &str {
        &self.expression
    }

    /// Compute the earliest UTC [`Timestamp`] strictly after `after` that matches this schedule.
    pub fn next_run_after(&self, after: Timestamp) -> Result<Timestamp, CronError> {
        // Advance strictly past `after` to the next whole UTC minute.
        let after_utc = Offset::UTC.to_datetime(after);
        let base_dt = DateTime::new(
            after_utc.year(),
            after_utc.month(),
            after_utc.day(),
            after_utc.hour(),
            after_utc.minute(),
            0,
            0,
        )
        .map_err(|_| CronError::UnreachableSchedule)?;
        let start_dt = base_dt
            .checked_add(1.minute())
            .map_err(|_| CronError::UnreachableSchedule)?;

        let max_year = start_dt.year().saturating_add(MAX_SEARCH_YEARS);
        let mut year = start_dt.year();
        let mut month = start_dt.month() as u8;
        let mut day = start_dt.day() as u8;
        let mut hour = start_dt.hour() as u8;
        let mut minute = start_dt.minute() as u8;

        let first_month = self
            .months
            .first(1, 12)
            .ok_or(CronError::UnreachableSchedule)?;
        let first_hour = self
            .hours
            .first(0, 23)
            .ok_or(CronError::UnreachableSchedule)?;
        let first_minute = self
            .minutes
            .first(0, 59)
            .ok_or(CronError::UnreachableSchedule)?;

        while year <= max_year {
            // 1. Match month.
            let Some(next_month) = self.months.next_at_or_after(month, 12) else {
                year = year.saturating_add(1);
                month = first_month;
                day = 1;
                hour = first_hour;
                minute = first_minute;
                continue;
            };
            if next_month != month {
                month = next_month;
                day = 1;
                hour = first_hour;
                minute = first_minute;
            }

            // 2. Match day within (year, month).
            let days_in_month = days_in_utc_month(year, month);
            let mut matched_day = None;
            let mut candidate_day = day;
            while candidate_day <= days_in_month {
                if self.matches_day(year, month, candidate_day) {
                    matched_day = Some(candidate_day);
                    break;
                }
                candidate_day = candidate_day.saturating_add(1);
            }
            let Some(valid_day) = matched_day else {
                if month == 12 {
                    year = year.saturating_add(1);
                    month = first_month;
                } else {
                    month = month.saturating_add(1);
                }
                day = 1;
                hour = first_hour;
                minute = first_minute;
                continue;
            };
            if valid_day != day {
                day = valid_day;
                hour = first_hour;
                minute = first_minute;
            }

            // 3. Match hour.
            let Some(next_hour) = self.hours.next_at_or_after(hour, 23) else {
                if let Some((ny, nm, nd)) = next_calendar_day(year, month, day) {
                    year = ny;
                    month = nm;
                    day = nd;
                    hour = first_hour;
                    minute = first_minute;
                    continue;
                }
                return Err(CronError::UnreachableSchedule);
            };
            if next_hour != hour {
                hour = next_hour;
                minute = first_minute;
            }

            // 4. Match minute.
            let Some(next_minute) = self.minutes.next_at_or_after(minute, 59) else {
                if hour < 23 {
                    hour = hour.saturating_add(1);
                    minute = first_minute;
                } else if let Some((ny, nm, nd)) = next_calendar_day(year, month, day) {
                    year = ny;
                    month = nm;
                    day = nd;
                    hour = first_hour;
                    minute = first_minute;
                } else {
                    return Err(CronError::UnreachableSchedule);
                }
                continue;
            };

            let matched_dt = DateTime::new(
                year,
                month as i8,
                day as i8,
                hour as i8,
                next_minute as i8,
                0,
                0,
            )
            .map_err(|_| CronError::UnreachableSchedule)?;
            return Offset::UTC
                .to_timestamp(matched_dt)
                .map_err(|_| CronError::UnreachableSchedule);
        }

        Err(CronError::UnreachableSchedule)
    }

    fn matches_day(&self, year: i16, month: u8, day: u8) -> bool {
        let Ok(date) = Date::new(year, month as i8, day as i8) else {
            return false;
        };
        let dow = date.weekday().to_sunday_zero_offset() as u8;
        let dom_match = self.days_of_month.contains(day);
        let dow_match = self.days_of_week.contains(dow);

        match (
            self.days_of_month.is_wildcard,
            self.days_of_week.is_wildcard,
        ) {
            (true, true) => true,
            (false, true) => dom_match,
            (true, false) => dow_match,
            (false, false) => dom_match || dow_match,
        }
    }
}

fn days_in_utc_month(year: i16, month: u8) -> u8 {
    match Date::new(year, month as i8, 1) {
        Ok(date) => date.days_in_month() as u8,
        Err(_) => 0,
    }
}

fn next_calendar_day(year: i16, month: u8, day: u8) -> Option<(i16, u8, u8)> {
    let date = Date::new(year, month as i8, day as i8).ok()?;
    let tomorrow = date.tomorrow().ok()?;
    Some((
        tomorrow.year(),
        tomorrow.month() as u8,
        tomorrow.day() as u8,
    ))
}

type NameParser = fn(&str) -> Option<u8>;

fn parse_month_name(token: &str) -> Option<u8> {
    match token.to_ascii_uppercase().as_str() {
        "JAN" => Some(1),
        "FEB" => Some(2),
        "MAR" => Some(3),
        "APR" => Some(4),
        "MAY" => Some(5),
        "JUN" => Some(6),
        "JUL" => Some(7),
        "AUG" => Some(8),
        "SEP" => Some(9),
        "OCT" => Some(10),
        "NOV" => Some(11),
        "DEC" => Some(12),
        _ => None,
    }
}

fn parse_dow_name(token: &str) -> Option<u8> {
    match token.to_ascii_uppercase().as_str() {
        "SUN" => Some(0),
        "MON" => Some(1),
        "TUE" => Some(2),
        "WED" => Some(3),
        "THU" => Some(4),
        "FRI" => Some(5),
        "SAT" => Some(6),
        _ => None,
    }
}

fn parse_value(
    token: &str,
    field: &'static str,
    min: u8,
    max: u8,
    name_parser: Option<NameParser>,
) -> Result<u8, CronError> {
    if token.is_empty() {
        return Err(CronError::InvalidField {
            field,
            token: token.to_owned(),
            reason: "empty value".to_owned(),
        });
    }
    if let Some(parser) = name_parser
        && let Some(v) = parser(token)
    {
        return Ok(v);
    }
    if !token.bytes().all(|b| b.is_ascii_digit()) {
        return Err(CronError::InvalidField {
            field,
            token: token.to_owned(),
            reason: format!("expected integer in {min}..={max}"),
        });
    }
    let parsed = token.parse::<u8>().map_err(|_| CronError::InvalidField {
        field,
        token: token.to_owned(),
        reason: format!("value out of range {min}..={max}"),
    })?;
    if parsed < min || parsed > max {
        return Err(CronError::InvalidField {
            field,
            token: token.to_owned(),
            reason: format!("value {parsed} out of range {min}..={max}"),
        });
    }
    Ok(parsed)
}

fn parse_field(
    raw: &str,
    field: &'static str,
    min: u8,
    max: u8,
    name_parser: Option<NameParser>,
    fold_sunday_seven: bool,
) -> Result<CronField, CronError> {
    if raw.is_empty() {
        return Err(CronError::InvalidField {
            field,
            token: raw.to_owned(),
            reason: "field cannot be empty".to_owned(),
        });
    }

    let is_wildcard = raw == "*";
    let mut mask = 0u64;

    for segment in raw.split(',') {
        if segment.is_empty() {
            return Err(CronError::InvalidField {
                field,
                token: raw.to_owned(),
                reason: "empty list item".to_owned(),
            });
        }

        let (base, step) = match segment.split_once('/') {
            Some((b, s)) => {
                if s.is_empty() || !s.bytes().all(|ch| ch.is_ascii_digit()) {
                    return Err(CronError::InvalidField {
                        field,
                        token: segment.to_owned(),
                        reason: "step must be a positive integer".to_owned(),
                    });
                }
                let step_val = s.parse::<u8>().map_err(|_| CronError::InvalidField {
                    field,
                    token: segment.to_owned(),
                    reason: "step value is too large".to_owned(),
                })?;
                if step_val == 0 {
                    return Err(CronError::InvalidField {
                        field,
                        token: segment.to_owned(),
                        reason: "step must be at least 1".to_owned(),
                    });
                }
                (b, Some(step_val))
            }
            None => (segment, None),
        };

        let (start, end) = if base == "*" {
            (min, max)
        } else if let Some((lo_str, hi_str)) = base.split_once('-') {
            let lo = parse_value(lo_str, field, min, max, name_parser)?;
            let hi = parse_value(hi_str, field, min, max, name_parser)?;
            if lo > hi {
                return Err(CronError::InvalidField {
                    field,
                    token: segment.to_owned(),
                    reason: format!("range start {lo} is greater than range end {hi}"),
                });
            }
            (lo, hi)
        } else {
            let single = parse_value(base, field, min, max, name_parser)?;
            if step.is_some() {
                (single, max)
            } else {
                (single, single)
            }
        };

        let stride = step.unwrap_or(1);
        let mut current = start;
        while current <= end {
            let bit = if fold_sunday_seven && current == 7 {
                0
            } else {
                current
            };
            mask |= 1u64 << bit;
            match current.checked_add(stride) {
                Some(next) => current = next,
                None => break,
            }
        }
    }

    if mask == 0 {
        return Err(CronError::InvalidField {
            field,
            token: raw.to_owned(),
            reason: "field matches no values".to_owned(),
        });
    }

    Ok(CronField { mask, is_wildcard })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ts(iso: &str) -> Timestamp {
        iso.parse::<Timestamp>().expect("valid test timestamp")
    }

    #[test]
    fn parses_valid_expressions_and_computes_next_utc_run() {
        let daily = CronSchedule::parse("0 2 * * *").expect("daily cron");
        assert_eq!(daily.expression(), "0 2 * * *");
        assert_eq!(
            daily
                .next_run_after(ts("2026-12-14T01:59:59Z"))
                .expect("next"),
            ts("2026-12-14T02:00:00Z")
        );
        // Strictly after the exact matching minute advances to the following day.
        assert_eq!(
            daily
                .next_run_after(ts("2026-12-14T02:00:00Z"))
                .expect("next"),
            ts("2026-12-15T02:00:00Z")
        );

        let every_15 = CronSchedule::parse("*/15 * * * *").expect("every 15m");
        assert_eq!(
            every_15
                .next_run_after(ts("2026-12-14T10:15:00Z"))
                .expect("next"),
            ts("2026-12-14T10:30:00Z")
        );
        assert_eq!(
            every_15
                .next_run_after(ts("2026-12-14T10:45:30Z"))
                .expect("next"),
            ts("2026-12-14T11:00:00Z")
        );

        // Weekday names and Sunday = 7 folding.
        let mon_fri = CronSchedule::parse("30 9 * * MON-FRI").expect("weekdays");
        // 2026-12-12 is Saturday -> next is Monday 2026-12-14 09:30 UTC.
        assert_eq!(
            mon_fri
                .next_run_after(ts("2026-12-12T00:00:00Z"))
                .expect("next"),
            ts("2026-12-14T09:30:00Z")
        );

        let sunday_seven = CronSchedule::parse("0 0 * * 7").expect("sunday=7");
        // 2026-12-12 is Saturday -> Sunday is 2026-12-13.
        assert_eq!(
            sunday_seven
                .next_run_after(ts("2026-12-12T12:00:00Z"))
                .expect("next"),
            ts("2026-12-13T00:00:00Z")
        );

        // Leap day handling: 2028 is a leap year.
        let leap = CronSchedule::parse("0 0 29 2 *").expect("leap day");
        assert_eq!(
            leap.next_run_after(ts("2026-12-14T00:00:00Z"))
                .expect("next"),
            ts("2028-02-29T00:00:00Z")
        );

        // Vixie DOM OR DOW semantics when both are restricted.
        let dom_or_dow = CronSchedule::parse("0 0 15 * MON").expect("dom or dow");
        // 2026-12-14 is Monday (matches DOW), 2026-12-15 is Tuesday (matches DOM).
        assert_eq!(
            dom_or_dow
                .next_run_after(ts("2026-12-13T23:59:00Z"))
                .expect("next"),
            ts("2026-12-14T00:00:00Z")
        );
        assert_eq!(
            dom_or_dow
                .next_run_after(ts("2026-12-14T00:00:00Z"))
                .expect("next"),
            ts("2026-12-15T00:00:00Z")
        );
    }

    #[test]
    fn rejects_invalid_cron_expressions_with_actionable_errors() {
        let bad_cases = [
            "",
            "   ",
            "* * *",
            "0 2 * * * *",
            "60 2 * * *",
            "0 24 * * *",
            "0 0 0 * *",
            "0 0 32 * *",
            "0 0 * 13 *",
            "0 0 * * 8",
            "*/0 * * * *",
            "10-5 * * * *",
            "1,,2 * * * *",
            "abc * * * *",
            "0 0 31 2 *",
        ];
        for expr in bad_cases {
            assert!(
                CronSchedule::parse(expr).is_err(),
                "expected cron `{expr}` to be rejected"
            );
        }
    }
}
