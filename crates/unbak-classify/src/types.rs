//! Sensitivity labels, classification suggestions, and non-sensitive evidence hashing.

use std::fmt;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const EVIDENCE_HASH_DOMAIN: &[u8] = b"unbak-classify:v1:evidence";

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
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub enum SensitivityLabel {
    /// HIPAA Safe Harbor direct identifier (`phi.direct`).
    #[serde(rename = "phi.direct")]
    PhiDirect,
    /// HIPAA quasi-identifier such as DOB or ZIP (`phi.quasi`).
    #[serde(rename = "phi.quasi")]
    PhiQuasi,
    /// Personally identifiable information outside HIPAA direct PHI (`pii`).
    #[serde(rename = "pii")]
    Pii,
    /// Password, API key, token, private key, certificate, or connection string (`secret`).
    #[serde(rename = "secret")]
    Secret,
    /// Business-confidential attribute (`confidential`).
    #[serde(rename = "confidential")]
    Confidential,
    /// Public / non-sensitive attribute (`public`).
    #[serde(rename = "public")]
    Public,
    /// Long free-text column with embedded PHI-like tokens (`free_text_possible_phi`).
    #[serde(rename = "free_text_possible_phi")]
    FreeTextPossiblePhi,
}

impl SensitivityLabel {
    /// Canonical dot/snake string representation matching serde serialization.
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

    /// Returns `true` if this label represents direct, quasi, or possible free-text PHI.
    #[must_use]
    pub const fn is_phi(self) -> bool {
        matches!(
            self,
            Self::PhiDirect | Self::PhiQuasi | Self::FreeTextPossiblePhi
        )
    }

    /// Recommended v1 policy action for lower-environment governance reviews.
    ///
    /// Per `docs/plan/03-governance-deid.md` (§3.2), `FreeTextPossiblePhi` defaults to `drop`
    /// because in-text redaction is out of scope for v1.
    #[must_use]
    pub const fn recommended_v1_action(self) -> &'static str {
        match self {
            Self::Secret | Self::FreeTextPossiblePhi => "drop",
            Self::PhiDirect | Self::Pii => "tokenize_or_fake",
            Self::PhiQuasi => "generalize_or_date_shift",
            Self::Confidential => "review",
            Self::Public => "keep",
        }
    }

    /// Deterministic severity precedence used only for tie-breaking equal scores.
    ///
    /// Higher values take precedence so safety-critical findings win ties.
    #[must_use]
    pub(crate) const fn severity_rank(self) -> u8 {
        match self {
            Self::Secret => 7,
            Self::PhiDirect => 6,
            Self::FreeTextPossiblePhi => 5,
            Self::Pii => 4,
            Self::PhiQuasi => 3,
            Self::Confidential => 2,
            Self::Public => 1,
        }
    }
}

impl fmt::Display for SensitivityLabel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// A single non-sensitive classification suggestion emitted for a table column.
///
/// # Data Safety (ADR 0009)
///
/// Neither [`Self::rationale`] nor [`Self::evidence_hash`] ever contains raw sample cell values.
/// `evidence_hash` is a SHA-256 digest solely over structural metadata (table, column, label,
/// detector IDs, sample counts, and quantized scores).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ClassificationSuggestion {
    /// Schema-qualified table identifier (for example `"dbo.patients"`).
    pub table: String,
    /// Column name within `table`.
    pub column: String,
    /// Suggested sensitivity label for steward review.
    pub suggested_label: SensitivityLabel,
    /// Deterministic detector identifier(s) that produced this suggestion.
    pub detector: String,
    /// Calibrated confidence score in `0.0..=1.0`.
    pub score: f32,
    /// Fraction of non-null sampled values matched by value profilers (`0.0..=1.0`).
    ///
    /// Zero when the suggestion came solely from name/type rules.
    pub match_rate: f32,
    /// Number of non-null sampled cell values inspected (capped by `max_sample_rows`).
    pub sample_size: usize,
    /// Hex-encoded SHA-256 digest of structural rule metadata and counts (never raw values).
    pub evidence_hash: String,
    /// Non-sensitive human-readable rationale referencing only rule/profiler IDs and counts.
    pub rationale: String,
}

impl fmt::Display for ClassificationSuggestion {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{}.{} -> {} (detector={}, score={:.3}, match_rate={:.3}, sample_size={}, evidence={}): {}",
            self.table,
            self.column,
            self.suggested_label,
            self.detector,
            self.score,
            self.match_rate,
            self.sample_size,
            self.evidence_hash,
            self.rationale
        )
    }
}

/// Parameters hashed into [`ClassificationSuggestion::evidence_hash`].
///
/// Strictly structural metadata and counts — never raw cell values.
pub(crate) struct EvidenceDigestInput<'a> {
    pub table: &'a str,
    pub column: &'a str,
    pub label: SensitivityLabel,
    pub detector: &'a str,
    pub sample_size: usize,
    pub matched_count: usize,
    pub score: f32,
    pub match_rate: f32,
}

/// Compute a deterministic SHA-256 hex digest over non-sensitive classification metadata.
pub(crate) fn compute_evidence_hash(input: &EvidenceDigestInput<'_>) -> String {
    let mut hasher = Sha256::new();
    hash_len_prefixed(&mut hasher, EVIDENCE_HASH_DOMAIN);
    hash_len_prefixed(&mut hasher, input.table.as_bytes());
    hash_len_prefixed(&mut hasher, input.column.as_bytes());
    hash_len_prefixed(&mut hasher, input.label.as_str().as_bytes());
    hash_len_prefixed(&mut hasher, input.detector.as_bytes());

    let sample_u64 = u64::try_from(input.sample_size).unwrap_or(u64::MAX);
    let matched_u64 = u64::try_from(input.matched_count).unwrap_or(u64::MAX);
    hasher.update(sample_u64.to_be_bytes());
    hasher.update(matched_u64.to_be_bytes());
    hasher.update(quantize_unit_interval(input.score).to_be_bytes());
    hasher.update(quantize_unit_interval(input.match_rate).to_be_bytes());

    let digest = hasher.finalize();
    hex_encode_lower(&digest)
}

fn hash_len_prefixed(hasher: &mut Sha256, bytes: &[u8]) {
    let len = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
    hasher.update(len.to_be_bytes());
    hasher.update(bytes);
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn quantize_unit_interval(value: f32) -> u32 {
    if !value.is_finite() {
        return 0;
    }
    let clamped = value.clamp(0.0, 1.0);
    (clamped * 10_000.0).round() as u32
}

fn hex_encode_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len().saturating_mul(2));
    for &b in bytes {
        out.push(char::from(HEX[usize::from(b >> 4)]));
        out.push(char::from(HEX[usize::from(b & 0x0f)]));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sensitivity_label_serde_and_display_roundtrip() {
        let cases = [
            (SensitivityLabel::PhiDirect, "phi.direct", true),
            (SensitivityLabel::PhiQuasi, "phi.quasi", true),
            (SensitivityLabel::Pii, "pii", false),
            (SensitivityLabel::Secret, "secret", false),
            (SensitivityLabel::Confidential, "confidential", false),
            (SensitivityLabel::Public, "public", false),
            (
                SensitivityLabel::FreeTextPossiblePhi,
                "free_text_possible_phi",
                true,
            ),
        ];

        for (label, expected_str, expected_phi) in cases {
            assert_eq!(label.as_str(), expected_str);
            assert_eq!(label.to_string(), expected_str);
            assert_eq!(label.is_phi(), expected_phi);

            let encoded = serde_json::to_string(&label).expect("serialize label");
            assert_eq!(encoded, format!("\"{expected_str}\""));
            let decoded: SensitivityLabel =
                serde_json::from_str(&encoded).expect("deserialize label");
            assert_eq!(decoded, label);
        }

        assert_eq!(
            SensitivityLabel::FreeTextPossiblePhi.recommended_v1_action(),
            "drop"
        );
    }

    #[test]
    fn evidence_hash_is_deterministic_64_hex_chars() {
        let input = EvidenceDigestInput {
            table: "dbo.patients",
            column: "ssn",
            label: SensitivityLabel::PhiDirect,
            detector: "hipaa18.ssn+profiler.ssn",
            sample_size: 50,
            matched_count: 42,
            score: 0.995,
            match_rate: 0.84,
        };
        let h1 = compute_evidence_hash(&input);
        let h2 = compute_evidence_hash(&input);
        assert_eq!(h1, h2);
        assert_eq!(h1.len(), 64);
        assert!(h1.bytes().all(|b| b.is_ascii_hexdigit()));
    }
}
