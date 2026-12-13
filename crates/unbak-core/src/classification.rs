//! Canonical data-sensitivity classification labels shared across unbak crates.
//!
//! Mirrors the governance taxonomy in `docs/plan/03-governance-deid.md` (§3.2) so
//! `unbak-classify`, `unbak-policy`, and `unbak-server` share a single source of truth
//! for wire strings, parsing, and lower-environment protection boundaries.

use std::fmt;
use std::str::FromStr;

use thiserror::Error;

/// Error returned when parsing a [`ClassificationLabel`] from an unrecognized wire string.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("unknown classification label `{input}`")]
pub struct ParseClassificationLabelError {
    input: String,
}

impl ParseClassificationLabelError {
    /// Returns the unrecognized wire string that failed to parse.
    #[must_use]
    pub fn input(&self) -> &str {
        &self.input
    }
}

/// Canonical data-sensitivity classification label assigned to a column.
///
/// Mirrors the taxonomy in `docs/plan/03-governance-deid.md` (§3.2):
/// - `phi.direct`: HIPAA Safe Harbor direct identifiers (18 identifiers).
/// - `phi.quasi`: Quasi-identifiers such as dates of birth, ZIP codes, and ages.
/// - `pii`: Non-HIPAA personally identifiable information (for example payment card numbers).
/// - `secret`: Credentials, keys, tokens, connection strings, and certificates.
/// - `confidential`: Internal or business-sensitive non-PHI attributes.
/// - `public`: Non-sensitive reference data.
/// - `free_text_possible_phi`: Long free-text column containing possible embedded PHI tokens
///   (v1 default policy action: `drop`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub enum ClassificationLabel {
    /// HIPAA Safe Harbor direct identifier (`phi.direct`).
    #[cfg_attr(feature = "serde", serde(rename = "phi.direct"))]
    PhiDirect,
    /// HIPAA quasi-identifier such as DOB, ZIP, or age (`phi.quasi`).
    #[cfg_attr(feature = "serde", serde(rename = "phi.quasi"))]
    PhiQuasi,
    /// Personally identifiable information outside HIPAA direct PHI (`pii`).
    #[cfg_attr(feature = "serde", serde(rename = "pii"))]
    Pii,
    /// Password, API key, token, private key, certificate, or connection string (`secret`).
    #[cfg_attr(feature = "serde", serde(rename = "secret"))]
    Secret,
    /// Internal business-confidential attribute (`confidential`).
    #[cfg_attr(feature = "serde", serde(rename = "confidential"))]
    Confidential,
    /// Public / non-sensitive reference attribute (`public`).
    #[cfg_attr(feature = "serde", serde(rename = "public"))]
    Public,
    /// Long free-text column with embedded PHI-like tokens (`free_text_possible_phi`).
    #[cfg_attr(feature = "serde", serde(rename = "free_text_possible_phi"))]
    FreeTextPossiblePhi,
}

impl ClassificationLabel {
    /// All canonical classification labels in deterministic wire/schema order.
    pub const ALL: [Self; 7] = [
        Self::PhiDirect,
        Self::PhiQuasi,
        Self::Pii,
        Self::Secret,
        Self::Confidential,
        Self::Public,
        Self::FreeTextPossiblePhi,
    ];

    /// Canonical wire/database string representation matching serde serialization.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::PhiDirect => "phi.direct",
            Self::PhiQuasi => "phi.quasi",
            Self::Pii => "pii",
            Self::Secret => "secret",
            Self::Confidential => "confidential",
            Self::Public => "public",
            Self::FreeTextPossiblePhi => "free_text_possible_phi",
        }
    }

    /// Parse a canonical wire/database classification label string.
    #[must_use]
    pub fn from_wire_str(s: &str) -> Option<Self> {
        match s {
            "phi.direct" => Some(Self::PhiDirect),
            "phi.quasi" => Some(Self::PhiQuasi),
            "pii" => Some(Self::Pii),
            "secret" => Some(Self::Secret),
            "confidential" => Some(Self::Confidential),
            "public" => Some(Self::Public),
            "free_text_possible_phi" => Some(Self::FreeTextPossiblePhi),
            _ => None,
        }
    }

    /// Returns `true` if this label represents direct, quasi, or possible free-text PHI.
    #[must_use]
    pub const fn is_phi(self) -> bool {
        matches!(
            self,
            Self::PhiDirect | Self::PhiQuasi | Self::FreeTextPossiblePhi
        )
    }

    /// Returns `true` if raw `keep` is forbidden on this label in lower environments
    /// (`phi.direct`, `secret`, and `free_text_possible_phi`).
    #[must_use]
    pub const fn is_forbidden_to_keep_in_lower_env(self) -> bool {
        matches!(
            self,
            Self::PhiDirect | Self::Secret | Self::FreeTextPossiblePhi
        )
    }
}

impl fmt::Display for ClassificationLabel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for ClassificationLabel {
    type Err = ParseClassificationLabelError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::from_wire_str(s).ok_or_else(|| ParseClassificationLabelError {
            input: s.to_owned(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_wire_strings_and_helpers_roundtrip() {
        let expected = [
            (ClassificationLabel::PhiDirect, "phi.direct", true, true),
            (ClassificationLabel::PhiQuasi, "phi.quasi", true, false),
            (ClassificationLabel::Pii, "pii", false, false),
            (ClassificationLabel::Secret, "secret", false, true),
            (
                ClassificationLabel::Confidential,
                "confidential",
                false,
                false,
            ),
            (ClassificationLabel::Public, "public", false, false),
            (
                ClassificationLabel::FreeTextPossiblePhi,
                "free_text_possible_phi",
                true,
                true,
            ),
        ];

        assert_eq!(ClassificationLabel::ALL.len(), expected.len());
        for (idx, (label, wire, is_phi, forbidden_lower_env)) in expected.into_iter().enumerate() {
            assert_eq!(ClassificationLabel::ALL[idx], label);
            assert_eq!(label.as_str(), wire);
            assert_eq!(label.to_string(), wire);
            assert_eq!(ClassificationLabel::from_wire_str(wire), Some(label));
            assert_eq!(ClassificationLabel::from_str(wire), Ok(label));
            assert_eq!(label.is_phi(), is_phi);
            assert_eq!(
                label.is_forbidden_to_keep_in_lower_env(),
                forbidden_lower_env
            );
        }

        assert_eq!(ClassificationLabel::from_wire_str("unknown.label"), None);
        let err = ClassificationLabel::from_str("unknown.label");
        assert!(err.is_err());
        if let Err(parse_err) = err {
            assert_eq!(parse_err.input(), "unknown.label");
            assert_eq!(
                parse_err.to_string(),
                "unknown classification label `unknown.label`"
            );
        }
    }

    #[cfg(feature = "serde")]
    #[test]
    fn serde_json_roundtrip_preserves_canonical_wire_strings() {
        for label in ClassificationLabel::ALL {
            let encoded = serde_json::to_string(&label);
            assert_eq!(
                encoded.as_deref().ok(),
                Some(format!("\"{}\"", label.as_str())).as_deref()
            );
            let decoded: Result<ClassificationLabel, _> =
                serde_json::from_str(&format!("\"{}\"", label.as_str()));
            assert_eq!(decoded.ok(), Some(label));
        }

        let invalid: Result<ClassificationLabel, _> = serde_json::from_str("\"unknown.label\"");
        assert!(invalid.is_err());
    }
}
