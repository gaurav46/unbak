//! Native (connector-specific) type descriptions.

use std::fmt;

/// The declared length of a native string or binary type.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum NativeLength {
    /// A fixed maximum length, in the unit the type system uses (bytes or characters).
    Fixed(u32),
    /// The `max` length (for example SQL Server `varchar(max)`), a LOB type.
    Max,
}

/// A native type as a connector's catalog reports it, for example SQL Server `decimal(18,2)`.
///
/// Names are normalized to trimmed ASCII lowercase. Type names are schema metadata, not data
/// values, so they may be logged.
///
/// ```
/// use unbak_types::{NativeLength, NativeType};
///
/// let t = NativeType::new(" NVarChar ").with_length(NativeLength::Fixed(50));
/// assert_eq!(t.name(), "nvarchar");
/// assert_eq!(t.to_string(), "nvarchar(50)");
/// ```
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct NativeType {
    name: String,
    precision: Option<u8>,
    scale: Option<u8>,
    length: Option<NativeLength>,
}

impl NativeType {
    /// A type with no parameters.
    #[must_use]
    pub fn new(name: &str) -> Self {
        Self {
            name: name.trim().to_ascii_lowercase(),
            precision: None,
            scale: None,
            length: None,
        }
    }

    /// Sets the precision (total digits, or the `n` of SQL Server `float(n)`).
    #[must_use]
    pub fn with_precision(self, precision: u8) -> Self {
        Self {
            precision: Some(precision),
            ..self
        }
    }

    /// Sets the scale (digits after the point, or fractional-second digits for `time(n)` and
    /// `datetime2(n)`).
    #[must_use]
    pub fn with_scale(self, scale: u8) -> Self {
        Self {
            scale: Some(scale),
            ..self
        }
    }

    /// Sets the declared length.
    #[must_use]
    pub fn with_length(self, length: NativeLength) -> Self {
        Self {
            length: Some(length),
            ..self
        }
    }

    /// The normalized type name.
    #[must_use]
    pub fn name(&self) -> &str {
        &self.name
    }

    /// The precision, if declared.
    #[must_use]
    pub fn precision(&self) -> Option<u8> {
        self.precision
    }

    /// The scale, if declared.
    #[must_use]
    pub fn scale(&self) -> Option<u8> {
        self.scale
    }

    /// The length, if declared.
    #[must_use]
    pub fn length(&self) -> Option<NativeLength> {
        self.length
    }
}

impl fmt::Display for NativeType {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.name)?;
        match (self.length, self.precision, self.scale) {
            (Some(NativeLength::Max), _, _) => f.write_str("(max)"),
            (Some(NativeLength::Fixed(n)), _, _) => write!(f, "({n})"),
            (None, Some(p), Some(s)) => write!(f, "({p},{s})"),
            (None, Some(p), None) => write!(f, "({p})"),
            (None, None, Some(s)) => write!(f, "({s})"),
            (None, None, None) => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_ddl_forms() {
        assert_eq!(NativeType::new("INT").to_string(), "int");
        assert_eq!(
            NativeType::new("decimal")
                .with_precision(18)
                .with_scale(2)
                .to_string(),
            "decimal(18,2)"
        );
        assert_eq!(
            NativeType::new("varbinary")
                .with_length(NativeLength::Max)
                .to_string(),
            "varbinary(max)"
        );
        assert_eq!(
            NativeType::new("datetime2").with_scale(3).to_string(),
            "datetime2(3)"
        );
        assert_eq!(
            NativeType::new("float").with_precision(24).to_string(),
            "float(24)"
        );
    }
}
