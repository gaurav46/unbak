//! `Sensitive<T>`: a wrapper that never prints its contents.

use std::fmt;

/// The text every sensitive value prints as.
pub const REDACTED: &str = "<redacted>";

/// Wraps a sensitive value (a row value, sample, credential or key) so that `Debug` and
/// `Display` print `<redacted>` instead of the value.
///
/// Reaching the value takes an explicit [`Sensitive::expose`] or [`Sensitive::into_inner`], which
/// makes leaks easy to spot in review. `Sensitive` deliberately implements no serialization.
///
/// ```
/// use unbak_core::Sensitive;
///
/// let ssn = Sensitive::new(String::from("000-00-0000"));
/// assert_eq!(format!("{ssn}"), "<redacted>");
/// assert_eq!(format!("{ssn:?}"), "<redacted>");
/// assert_eq!(ssn.expose(), "000-00-0000");
/// ```
#[derive(Clone, Default)]
pub struct Sensitive<T>(T);

impl<T> Sensitive<T> {
    /// Wraps a value.
    pub const fn new(value: T) -> Self {
        Self(value)
    }

    /// Borrows the value. Never pass the result to `format!`, logs, errors or metric labels.
    pub const fn expose(&self) -> &T {
        &self.0
    }

    /// Unwraps the value.
    pub fn into_inner(self) -> T {
        self.0
    }

    /// Applies `f` to the value, keeping the result wrapped.
    pub fn map<U>(self, f: impl FnOnce(T) -> U) -> Sensitive<U> {
        Sensitive(f(self.0))
    }
}

impl<T> From<T> for Sensitive<T> {
    fn from(value: T) -> Self {
        Self(value)
    }
}

impl<T> fmt::Debug for Sensitive<T> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(REDACTED)
    }
}

impl<T> fmt::Display for Sensitive<T> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(REDACTED)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug)]
    struct Row {
        #[allow(dead_code)]
        id: u32,
        #[allow(dead_code)]
        name: Sensitive<String>,
    }

    #[test]
    fn redacts_inside_derived_debug() {
        let row = Row {
            id: 7,
            name: Sensitive::new("canary-name".to_owned()),
        };
        let shown = format!("{row:?} {row:#?}");
        assert!(!shown.contains("canary-name"));
        assert!(shown.contains(REDACTED));
    }

    #[test]
    fn map_keeps_the_wrapper() {
        let n = Sensitive::new(41_u32).map(|v| v.saturating_add(1));
        assert_eq!(*n.expose(), 42);
        assert_eq!(n.to_string(), REDACTED);
        assert_eq!(n.into_inner(), 42);
    }
}
