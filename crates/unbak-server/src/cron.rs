//! Standard 5-field cron expression parser and timezone-aware next-run evaluator.
//!
//! Supported format: `minute hour day-of-month month day-of-week` (evaluated in UTC by default,
//! or in any valid IANA timezone via [`CronSchedule::next_run_after_in_tz`]).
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
use jiff::tz::TimeZone;
use jiff::{Timestamp, ToSpan};
use thiserror::Error;

/// Maximum accepted byte length of a cron expression.
pub const MAX_CRON_EXPR_BYTES: usize = 256;

/// Maximum accepted byte length of an IANA timezone identifier.
pub const MAX_TIMEZONE_BYTES: usize = 128;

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
    #[error("cron expression never matches a valid calendar date within {MAX_SEARCH_YEARS} years")]
    UnreachableSchedule,
    /// Supplied timezone is not a valid IANA timezone identifier.
    #[error("invalid IANA timezone `{timezone}`: {reason}")]
    InvalidTimezone {
        /// The offending timezone identifier.
        timezone: String,
        /// Actionable explanation of why validation failed.
        reason: String,
    },
}

/// Parse and validate an IANA timezone identifier (e.g., `"UTC"`, `"America/New_York"`).
pub fn parse_timezone(raw: &str) -> Result<TimeZone, CronError> {
    if raw.bytes().any(|b| b.is_ascii_control()) {
        return Err(CronError::InvalidTimezone {
            timezone: raw.trim().to_owned(),
            reason: "timezone must not contain control characters".to_owned(),
        });
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(CronError::InvalidTimezone {
            timezone: trimmed.to_owned(),
            reason: "timezone must not be empty".to_owned(),
        });
    }
    if trimmed.len() > MAX_TIMEZONE_BYTES {
        return Err(CronError::InvalidTimezone {
            timezone: trimmed.to_owned(),
            reason: format!("timezone exceeds maximum length of {MAX_TIMEZONE_BYTES} bytes"),
        });
    }
    if !trimmed.is_ascii() {
        return Err(CronError::InvalidTimezone {
            timezone: trimmed.to_owned(),
            reason: "timezone must contain only printable ASCII characters".to_owned(),
        });
    }
    TimeZone::get(trimmed).map_err(|err| CronError::InvalidTimezone {
        timezone: trimmed.to_owned(),
        reason: err.to_string(),
    })
}

/// Bitmask representation of a parsed cron field.
#[derive(Debug, Clone, PartialEq, Eq)]
struct CronField {
    /// Bit `v` is set iff value `v` is matched by this field.
    mask: u64,
    /// `true` iff the field was a bare wildcard (`*`).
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
        self.next_run_after_in_tz(after, &TimeZone::UTC)
    }

    /// Compute the earliest [`Timestamp`] strictly after `after` that matches this schedule
    /// when evaluated in the given IANA [`TimeZone`].
    ///
    /// Local wall-clock matches are resolved with `jiff` compatible disambiguation:
    /// - Spring-forward gaps shift forward to the next valid local instant so the run executes once.
    /// - Fall-back repeats select the earlier offset and advance past `after` to prevent double triggers.
    pub fn next_run_after_in_tz(
        &self,
        after: Timestamp,
        tz: &TimeZone,
    ) -> Result<Timestamp, CronError> {
        // Advance strictly past `after` to the next whole local wall-clock minute.
        let after_dt = tz.to_datetime(after);
        let base_dt = DateTime::new(
            after_dt.year(),
            after_dt.month(),
            after_dt.day(),
            after_dt.hour(),
            after_dt.minute(),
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
            let candidate_ts = tz
                .to_ambiguous_zoned_datetime(matched_dt)
                .compatible()
                .map_err(|_| CronError::UnreachableSchedule)?
                .timestamp();
            if candidate_ts > after {
                return Ok(candidate_ts);
            }

            // During a fall-back repeat, the earlier offset for this wall-clock slot may be
            // at or before `after`. Advance the local cursor by one minute to prevent double runs.
            let advanced = matched_dt
                .checked_add(1.minute())
                .map_err(|_| CronError::UnreachableSchedule)?;
            year = advanced.year();
            month = advanced.month() as u8;
            day = advanced.day() as u8;
            hour = advanced.hour() as u8;
            minute = advanced.minute() as u8;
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

    #[test]
    fn validates_iana_timezones_and_rejects_invalid_names() {
        assert!(parse_timezone("UTC").is_ok());
        assert!(parse_timezone("America/New_York").is_ok());
        assert!(parse_timezone("  Asia/Kolkata  ").is_ok());
        assert!(parse_timezone("Europe/London").is_ok());

        for bad in [
            "",
            "   ",
            "Mars/Olympus_Mons",
            "EST5EDT_INVALID",
            "America/New_York\n",
            "UTC/Invalid",
            "non-ascii-é",
        ] {
            assert!(
                matches!(parse_timezone(bad), Err(CronError::InvalidTimezone { .. })),
                "expected timezone `{bad}` to be rejected"
            );
        }
    }

    #[test]
    fn evaluates_schedules_in_iana_timezones_and_matches_utc_default() {
        let daily = CronSchedule::parse("0 2 * * *").expect("daily cron");
        let ny = parse_timezone("America/New_York").expect("ny tz");

        // Standard time (EST = UTC-5): Dec 15, 2026 02:00 EST == 2026-12-15T07:00:00Z.
        assert_eq!(
            daily
                .next_run_after_in_tz(ts("2026-12-15T06:59:00Z"), &ny)
                .expect("next EST"),
            ts("2026-12-15T07:00:00Z")
        );

        // Daylight saving time (EDT = UTC-4): Jul 15, 2026 02:00 EDT == 2026-07-15T06:00:00Z.
        assert_eq!(
            daily
                .next_run_after_in_tz(ts("2026-07-15T05:59:00Z"), &ny)
                .expect("next EDT"),
            ts("2026-07-15T06:00:00Z")
        );

        // UTC wrapper matches next_run_after_in_tz with TimeZone::UTC.
        let probe = ts("2026-12-14T19:52:00Z");
        assert_eq!(
            daily.next_run_after(probe).expect("utc"),
            daily
                .next_run_after_in_tz(probe, &TimeZone::UTC)
                .expect("utc explicit")
        );
    }

    #[test]
    fn handles_dst_spring_forward_gap_and_fall_back_repeat() {
        let ny = parse_timezone("America/New_York").expect("ny tz");

        // Spring-forward gap: 2026-03-08 02:00 EST jumps to 03:00 EDT (07:00Z).
        // Schedule 02:30 shifts forward via compatible disambiguation to 03:30 EDT (07:30Z).
        let gap_cron = CronSchedule::parse("30 2 * * *").expect("02:30 cron");
        let gap_run = gap_cron
            .next_run_after_in_tz(ts("2026-03-08T06:00:00Z"), &ny)
            .expect("spring forward run");
        assert_eq!(gap_run, ts("2026-03-08T07:30:00Z"));
        // After executing at 07:30Z, next run is the following day at 02:30 EDT (06:30Z).
        assert_eq!(
            gap_cron
                .next_run_after_in_tz(gap_run, &ny)
                .expect("day after spring forward"),
            ts("2026-03-09T06:30:00Z")
        );

        // Fall-back repeat: 2026-11-01 01:00..01:59 occurs twice (EDT UTC-4, then EST UTC-5).
        // Schedule 01:30 selects the earlier offset (01:30 EDT = 05:30Z).
        let fold_cron = CronSchedule::parse("30 1 * * *").expect("01:30 cron");
        let first_fold_run = fold_cron
            .next_run_after_in_tz(ts("2026-11-01T05:00:00Z"), &ny)
            .expect("fall back earlier offset");
        assert_eq!(first_fold_run, ts("2026-11-01T05:30:00Z"));

        // After executing at 05:30Z (01:30 EDT), next run must NOT double-trigger at 06:30Z
        // (01:30 EST); it advances to 2026-11-02 01:30 EST (06:30Z).
        assert_eq!(
            fold_cron
                .next_run_after_in_tz(first_fold_run, &ny)
                .expect("after fall back run"),
            ts("2026-11-02T06:30:00Z")
        );

        // Even when `after` is during the repeated hour (06:00Z == 01:00 EST), the earlier
        // offset (05:30Z) is <= after, so evaluation advances past `after` to Nov 2.
        assert_eq!(
            fold_cron
                .next_run_after_in_tz(ts("2026-11-01T06:00:00Z"), &ny)
                .expect("during repeated hour"),
            ts("2026-11-02T06:30:00Z")
        );
    }
}
