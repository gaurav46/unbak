//! Configurable classification rule packs (`HIPAA-18` and `Secrets`) with bounded regex compilation.

use regex::{Regex, RegexBuilder, RegexSet, RegexSetBuilder};
use serde::{Deserialize, Serialize};
use unbak_core::ColumnMeta;
use unbak_types::LogicalType;

use crate::error::{ClassifyError, Result};
use crate::types::SensitivityLabel;

/// Upper bound in bytes on compiled NFA size for any rule regex.
pub const MAX_RULE_REGEX_SIZE_BYTES: usize = 64 * 1024;

/// Upper bound in bytes on regex DFA cache size for any rule regex.
pub const MAX_RULE_DFA_SIZE_BYTES: usize = 64 * 1024;

/// Coarse logical-type family used to gate or boost name-based classification rules.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ColumnTypeClass {
    /// Matches any [`LogicalType`].
    Any,
    /// `Utf8` or `LargeUtf8`.
    String,
    /// `Date32`, `TimestampMicrosecond`, or `TimestampNanosecond`.
    DateOrTimestamp,
    /// Signed or unsigned integer types (`Int8`, `Int16`, `Int32`, `Int64`, `UInt8`).
    Integer,
    /// `Binary`, `LargeBinary`, or `FixedSizeBinary`.
    Binary,
    /// `Uuid`.
    Uuid,
}

impl ColumnTypeClass {
    /// Returns `true` if `logical_type` belongs to this type class.
    #[must_use]
    pub const fn matches(self, logical_type: &LogicalType) -> bool {
        match self {
            Self::Any => true,
            Self::String => matches!(logical_type, LogicalType::Utf8 | LogicalType::LargeUtf8),
            Self::DateOrTimestamp => matches!(
                logical_type,
                LogicalType::Date32
                    | LogicalType::TimestampMicrosecond
                    | LogicalType::TimestampNanosecond
            ),
            Self::Integer => matches!(
                logical_type,
                LogicalType::Int8
                    | LogicalType::Int16
                    | LogicalType::Int32
                    | LogicalType::Int64
                    | LogicalType::UInt8
            ),
            Self::Binary => matches!(
                logical_type,
                LogicalType::Binary | LogicalType::LargeBinary | LogicalType::FixedSizeBinary(_)
            ),
            Self::Uuid => matches!(logical_type, LogicalType::Uuid),
        }
    }
}

/// Serializable column-name and logical-type classification rule.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ColumnRule {
    /// Stable, unique rule identifier (for example `"hipaa18.ssn"`).
    pub id: String,
    /// Non-sensitive human-readable description used in rationales.
    pub description: String,
    /// Sensitivity label suggested when this rule matches.
    pub label: SensitivityLabel,
    /// Regular expression matched case-insensitively against the normalized snake-case column name.
    pub name_pattern: String,
    /// Optional preferred logical type classes. If non-empty and the column's logical type matches,
    /// [`Self::type_match_bonus`] is added to [`Self::base_score`].
    #[serde(default)]
    pub preferred_types: Vec<ColumnTypeClass>,
    /// Optional required logical type classes. If non-empty, the rule only fires when the column's
    /// logical type matches at least one entry.
    #[serde(default)]
    pub required_types: Vec<ColumnTypeClass>,
    /// Base confidence score in `0.0..=1.0` when the column name matches.
    pub base_score: f32,
    /// Additional confidence boost in `0.0..=0.5` applied when [`Self::preferred_types`] matches.
    #[serde(default)]
    pub type_match_bonus: f32,
    /// Optional workspace transform preset UUID string recommended when this rule matches.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recommended_preset_id: Option<String>,
}

/// Named, versioned collection of [`ColumnRule`] definitions.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RulePack {
    /// Pack identifier (for example `"hipaa-18"` or `"secrets"`).
    pub name: String,
    /// Semantic version of the rule pack.
    pub version: String,
    /// Human-readable pack description.
    pub description: String,
    /// Ordered list of rules in this pack.
    pub rules: Vec<ColumnRule>,
}

type BuiltinRuleSpec = (
    &'static str,
    &'static str,
    SensitivityLabel,
    &'static str,
    &'static [ColumnTypeClass],
    f32,
    f32,
);

const HIPAA_18_SPECS: &[BuiltinRuleSpec] = &[
    (
        "hipaa18.ssn",
        "column name matches Social Security / Tax ID identifier",
        SensitivityLabel::PhiDirect,
        r"(?:^|_)(?:ssn|ss_num|ss_no|soc_sec|social_sec(?:urity)?(?:_?(?:num|no|number))?|tin|tax_id)(?:$|_)",
        &[ColumnTypeClass::String],
        0.90,
        0.04,
    ),
    (
        "hipaa18.dob",
        "column name matches date-of-birth quasi-identifier",
        SensitivityLabel::PhiQuasi,
        r"(?:^|_)(?:dob|date_of_birth|birth_?date|bdate|birth_?dt|birth_?day)(?:$|_)",
        &[ColumnTypeClass::DateOrTimestamp],
        0.86,
        0.07,
    ),
    (
        "hipaa18.mrn",
        "column name matches medical record number (MRN)",
        SensitivityLabel::PhiDirect,
        r"(?:^|_)(?:mrn|med(?:ical)?_rec(?:ord)?(?:_?(?:num|no|number|id))?|chart_?(?:num|no|number|id)|ehr_id)(?:$|_)",
        &[ColumnTypeClass::String, ColumnTypeClass::Integer],
        0.90,
        0.04,
    ),
    (
        "hipaa18.name",
        "column name matches personal/patient/member name",
        SensitivityLabel::PhiDirect,
        r"(?:^|_)(?:first_?name|last_?name|middle_?name|full_?name|patient_?name|member_?name|given_?name|family_?name|maiden_?name|sur_?name|fname|lname|mname|pat_?name)(?:$|_)",
        &[ColumnTypeClass::String],
        0.88,
        0.04,
    ),
    (
        "hipaa18.phone",
        "column name matches telephone or fax number",
        SensitivityLabel::PhiDirect,
        r"(?:^|_)(?:phone|home_?phone|work_?phone|cell_?phone|mobile_?phone|mobile|cell|tel|telephone|fax|pager)(?:$|_|_?(?:num|no|number|ext|[12]))",
        &[ColumnTypeClass::String],
        0.85,
        0.05,
    ),
    (
        "hipaa18.email",
        "column name matches email address",
        SensitivityLabel::PhiDirect,
        r"(?:^|_)(?:e_?mail|mail_?addr(?:ess)?)(?:$|_|_?addr(?:ess)?)",
        &[ColumnTypeClass::String],
        0.89,
        0.04,
    ),
    (
        "hipaa18.address",
        "column name matches street/city/mailing address",
        SensitivityLabel::PhiDirect,
        r"(?:^|_)(?:addr|address|street|street_?addr(?:ess)?|city|apt|apartment|suite|residence|mailing_?addr(?:ess)?|home_?addr(?:ess)?)(?:$|_|_?(?:line)?[123]?)",
        &[ColumnTypeClass::String],
        0.82,
        0.05,
    ),
    (
        "hipaa18.zip",
        "column name matches ZIP/postal code quasi-identifier",
        SensitivityLabel::PhiQuasi,
        r"(?:^|_)(?:zip|zip_?code|postal|postal_?code|post_?code)(?:$|_|_?(?:plus)?4)",
        &[ColumnTypeClass::String],
        0.86,
        0.05,
    ),
    (
        "hipaa18.npi",
        "column name matches National Provider Identifier (NPI)",
        SensitivityLabel::PhiDirect,
        r"(?:^|_)(?:npi|national_provider(?:_?id)?|provider_npi|rendering_npi|billing_npi)(?:$|_)",
        &[ColumnTypeClass::String, ColumnTypeClass::Integer],
        0.87,
        0.04,
    ),
    (
        "hipaa18.ip_addr",
        "column name matches IP address identifier",
        SensitivityLabel::PhiDirect,
        r"(?:^|_)(?:ip_?addr(?:ess)?|ipv[46]|client_ip|remote_ip|source_ip|host_ip)(?:$|_)",
        &[ColumnTypeClass::String],
        0.84,
        0.05,
    ),
    (
        "hipaa18.account_member",
        "column name matches account, beneficiary, or member identifier",
        SensitivityLabel::PhiDirect,
        r"(?:^|_)(?:account(?:_?(?:id|num|no|number))?|acct_?(?:id|num|no|number)|beneficiary(?:_?(?:id|num|no|number))?|member_?(?:id|num|no|number)|subscriber_?(?:id|num|no|number)|policy_?(?:id|num|no|number)|health_plan_?(?:id|num|no|number)|hicn|mbi)(?:$|_)",
        &[
            ColumnTypeClass::String,
            ColumnTypeClass::Integer,
            ColumnTypeClass::Uuid,
        ],
        0.84,
        0.04,
    ),
    (
        "hipaa18.patient_id",
        "column name matches patient entity identifier",
        SensitivityLabel::PhiDirect,
        r"(?:^|_)(?:patient_?(?:id|num|no|number)|pat_?id)(?:$|_)",
        &[
            ColumnTypeClass::String,
            ColumnTypeClass::Integer,
            ColumnTypeClass::Uuid,
        ],
        0.84,
        0.04,
    ),
    (
        "hipaa18.device_id",
        "column name matches device or serial identifier",
        SensitivityLabel::PhiDirect,
        r"(?:^|_)(?:device_?(?:id|serial|num|no|number)|serial_?(?:num|no|number)|udi|imei|mac_?addr(?:ess)?)(?:$|_)",
        &[ColumnTypeClass::String],
        0.83,
        0.04,
    ),
    (
        "hipaa18.license",
        "column name matches license, certificate number, or vehicle ID",
        SensitivityLabel::PhiDirect,
        r"(?:^|_)(?:licen[cs]e|drivers?_?licen[cs]e|dl_?(?:num|no|number)|vin|plate_?(?:num|no|number)|cert(?:ificate)?_?(?:num|no|number))(?:$|_|_?(?:id|num|no|number))",
        &[ColumnTypeClass::String],
        0.84,
        0.04,
    ),
];

const SECRETS_SPECS: &[BuiltinRuleSpec] = &[
    (
        "secrets.password",
        "column name matches password or passphrase credential",
        SensitivityLabel::Secret,
        r"(?:^|_)(?:password|passwd|pwd|pass_?phrase|pass_?hash|pwd_?hash)(?:$|_|_?(?:hash|digest|enc))",
        &[ColumnTypeClass::String, ColumnTypeClass::Binary],
        0.93,
        0.03,
    ),
    (
        "secrets.secret",
        "column name matches shared/client/application secret",
        SensitivityLabel::Secret,
        r"(?:^|_)(?:secret|client_secret|app_secret|signing_secret|shared_secret|webhook_secret|hmac_key)(?:$|_|_?(?:key|val|value|id))",
        &[ColumnTypeClass::String, ColumnTypeClass::Binary],
        0.92,
        0.03,
    ),
    (
        "secrets.token",
        "column name matches authentication or session token",
        SensitivityLabel::Secret,
        r"(?:^|_)(?:token|access_token|refresh_token|auth_token|bearer|jwt|session_token|oauth_token|id_token|csrf_token)(?:$|_|_?(?:val|value|hash))",
        &[ColumnTypeClass::String, ColumnTypeClass::Binary],
        0.90,
        0.04,
    ),
    (
        "secrets.api_key",
        "column name matches API or access key",
        SensitivityLabel::Secret,
        r"(?:^|_)(?:api_?key|x_api_key|access_key|secret_key|subscription_key|auth_key|client_key)(?:$|_|_?(?:id|val|value))",
        &[ColumnTypeClass::String, ColumnTypeClass::Binary],
        0.92,
        0.03,
    ),
    (
        "secrets.private_key",
        "column name matches cryptographic private/master key",
        SensitivityLabel::Secret,
        r"(?:^|_)(?:private_?key|priv_?key|rsa_?key|ec_?key|ssh_?key|signing_?key|encryption_?key|master_?key|dek|kek)(?:$|_|_?(?:pem|bytes|enc))",
        &[ColumnTypeClass::String, ColumnTypeClass::Binary],
        0.94,
        0.02,
    ),
    (
        "secrets.conn_str",
        "column name matches database or service connection string",
        SensitivityLabel::Secret,
        r"(?:^|_)(?:conn_?str|connection_?str(?:ing)?|dsn|jdbc_?url|database_?url|db_?url)(?:$|_)",
        &[ColumnTypeClass::String],
        0.91,
        0.03,
    ),
    (
        "secrets.cert",
        "column name matches cryptographic certificate or keystore",
        SensitivityLabel::Secret,
        r"(?:^|_)(?:cert|certificate|pfx|pvk|pem|pkcs12|key_?store|trust_?store|x509)(?:$|_|_?(?:data|bytes|body|pem|pass|password))",
        &[ColumnTypeClass::String, ColumnTypeClass::Binary],
        0.89,
        0.04,
    ),
];

fn build_rules(specs: &[BuiltinRuleSpec]) -> Vec<ColumnRule> {
    specs
        .iter()
        .map(
            |&(id, description, label, name_pattern, preferred_types, base_score, bonus)| {
                ColumnRule {
                    id: id.to_owned(),
                    description: description.to_owned(),
                    label,
                    name_pattern: name_pattern.to_owned(),
                    preferred_types: preferred_types.to_vec(),
                    required_types: Vec::new(),
                    base_score,
                    type_match_bonus: bonus,
                    recommended_preset_id: None,
                }
            },
        )
        .collect()
}

impl RulePack {
    /// Built-in **HIPAA-18** rule pack covering Safe Harbor direct identifiers (`phi.direct`) and
    /// quasi-identifiers (`phi.quasi`), including first-class `patient` and `member` identifiers.
    #[must_use]
    pub fn hipaa_18() -> Self {
        Self {
            name: "hipaa-18".to_owned(),
            version: "1.0.0".to_owned(),
            description: "HIPAA Safe Harbor 18 identifiers (name and type rules)".to_owned(),
            rules: build_rules(HIPAA_18_SPECS),
        }
    }

    /// Built-in **Secrets** rule pack covering passwords, tokens, API keys, private keys,
    /// connection strings, and certificates (`secret`).
    #[must_use]
    pub fn secrets() -> Self {
        Self {
            name: "secrets".to_owned(),
            version: "1.0.0".to_owned(),
            description: "Credentials, keys, tokens, connection strings, and certificates"
                .to_owned(),
            rules: build_rules(SECRETS_SPECS),
        }
    }

    /// Compile this rule pack with bounded regex compile sizes.
    ///
    /// # Errors
    /// Returns [`ClassifyError::InvalidRulePattern`] if any regex fails to compile or exceeds
    /// [`MAX_RULE_REGEX_SIZE_BYTES`], or [`ClassifyError::InvalidConfig`] if a rule score is
    /// outside `0.0..=1.0`.
    pub fn compile(&self) -> Result<CompiledRulePack> {
        let mut compiled = Vec::with_capacity(self.rules.len());
        for rule in &self.rules {
            if rule.id.trim().is_empty() {
                return Err(ClassifyError::InvalidConfig {
                    reason: "rule id must be non-empty",
                });
            }
            if !rule.base_score.is_finite() || !(0.0..=1.0).contains(&rule.base_score) {
                return Err(ClassifyError::InvalidConfig {
                    reason: "rule base_score must be finite and within 0.0..=1.0",
                });
            }
            if !rule.type_match_bonus.is_finite() || !(0.0..=0.5).contains(&rule.type_match_bonus) {
                return Err(ClassifyError::InvalidConfig {
                    reason: "rule type_match_bonus must be finite and within 0.0..=0.5",
                });
            }
            let regex = RegexBuilder::new(&rule.name_pattern)
                .case_insensitive(true)
                .size_limit(MAX_RULE_REGEX_SIZE_BYTES)
                .dfa_size_limit(MAX_RULE_DFA_SIZE_BYTES)
                .build()
                .map_err(|err| ClassifyError::InvalidRulePattern {
                    rule_id: rule.id.clone(),
                    reason: err.to_string(),
                })?;

            compiled.push(CompiledColumnRule {
                id: rule.id.clone(),
                description: rule.description.clone(),
                label: rule.label,
                regex,
                preferred_types: rule.preferred_types.clone(),
                required_types: rule.required_types.clone(),
                base_score: rule.base_score,
                type_match_bonus: rule.type_match_bonus,
            });
        }

        let regex_set = if compiled.is_empty() {
            None
        } else {
            let scale = compiled.len().min(16);
            RegexSetBuilder::new(self.rules.iter().map(|r| r.name_pattern.as_str()))
                .case_insensitive(true)
                .size_limit(MAX_RULE_REGEX_SIZE_BYTES.saturating_mul(scale))
                .dfa_size_limit(MAX_RULE_DFA_SIZE_BYTES.saturating_mul(scale))
                .build()
                .ok()
        };

        Ok(CompiledRulePack {
            name: self.name.clone(),
            version: self.version.clone(),
            rules: compiled,
            regex_set,
        })
    }
}

/// Match result produced by evaluating a compiled rule against a column's metadata.
#[derive(Debug, Clone, PartialEq)]
pub struct RuleMatch {
    /// Identifier of the matching rule.
    pub rule_id: String,
    /// Non-sensitive description from the rule.
    pub description: String,
    /// Label proposed by the rule.
    pub label: SensitivityLabel,
    /// Calibrated score in `0.0..=0.96` (`base_score + optional type_match_bonus`).
    pub score: f32,
}

#[derive(Debug, Clone)]
struct CompiledColumnRule {
    id: String,
    description: String,
    label: SensitivityLabel,
    regex: Regex,
    preferred_types: Vec<ColumnTypeClass>,
    required_types: Vec<ColumnTypeClass>,
    base_score: f32,
    type_match_bonus: f32,
}

/// Pre-compiled [`RulePack`] ready for fast, bounded evaluation across catalog columns.
#[derive(Debug, Clone)]
pub struct CompiledRulePack {
    name: String,
    version: String,
    rules: Vec<CompiledColumnRule>,
    regex_set: Option<RegexSet>,
}

impl CompiledRulePack {
    /// Pack name (for example `"hipaa-18"`).
    #[must_use]
    pub fn name(&self) -> &str {
        &self.name
    }

    /// Pack semantic version.
    #[must_use]
    pub fn version(&self) -> &str {
        &self.version
    }

    /// Number of compiled rules in this pack.
    #[must_use]
    pub fn len(&self) -> usize {
        self.rules.len()
    }

    /// Returns `true` if this pack contains no rules.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.rules.is_empty()
    }

    /// Evaluate all rules in this pack against a single [`ColumnMeta`].
    #[must_use]
    pub fn evaluate_column(&self, column: &ColumnMeta) -> Vec<RuleMatch> {
        let normalized = normalize_column_name(&column.name);
        self.evaluate_normalized_column(&normalized, &column.logical_type)
    }

    /// Evaluate all rules in this pack against a pre-normalized column name and [`LogicalType`].
    #[must_use]
    pub(crate) fn evaluate_normalized_column(
        &self,
        normalized_name: &str,
        logical_type: &LogicalType,
    ) -> Vec<RuleMatch> {
        let mut matches = Vec::new();

        if let Some(regex_set) = &self.regex_set {
            for rule_idx in regex_set.matches(normalized_name) {
                let rule = &self.rules[rule_idx];
                if !rule_matches_required_types(rule, logical_type) {
                    continue;
                }
                matches.push(build_rule_match(rule, logical_type));
            }
        } else {
            for rule in &self.rules {
                if !rule_matches_required_types(rule, logical_type) {
                    continue;
                }
                if !rule.regex.is_match(normalized_name) {
                    continue;
                }
                matches.push(build_rule_match(rule, logical_type));
            }
        }

        matches
    }
}

fn rule_matches_required_types(rule: &CompiledColumnRule, logical_type: &LogicalType) -> bool {
    rule.required_types.is_empty()
        || rule
            .required_types
            .iter()
            .any(|tc| tc.matches(logical_type))
}

fn build_rule_match(rule: &CompiledColumnRule, logical_type: &LogicalType) -> RuleMatch {
    let type_bonus = if rule
        .preferred_types
        .iter()
        .any(|tc| tc.matches(logical_type))
    {
        rule.type_match_bonus
    } else {
        0.0
    };

    let score = (rule.base_score + type_bonus).clamp(0.0, 0.96);
    RuleMatch {
        rule_id: rule.id.clone(),
        description: rule.description.clone(),
        label: rule.label,
        score,
    }
}

/// Normalize an arbitrary column name (`PascalCase`, `camelCase`, `kebab-case`, spaces, dots)
/// into canonical lowercase `snake_case` for consistent word-boundary rule matching.
#[must_use]
pub fn normalize_column_name(name: &str) -> String {
    let mut out = String::with_capacity(name.len().saturating_add(4));
    let mut prev_was_sep = true;
    let mut prev: Option<char> = None;
    let mut chars = name.chars().peekable();

    while let Some(ch) = chars.next() {
        if !ch.is_alphanumeric() {
            if !prev_was_sep && !out.is_empty() {
                out.push('_');
                prev_was_sep = true;
            }
            prev = Some(ch);
            continue;
        }

        if ch.is_uppercase() {
            let next = chars.peek().copied();

            let boundary_from_lower_or_digit =
                prev.is_some_and(|p| p.is_lowercase() || p.is_ascii_digit());
            let acronym_end =
                prev.is_some_and(char::is_uppercase) && next.is_some_and(char::is_lowercase);

            if !prev_was_sep && (boundary_from_lower_or_digit || acronym_end) {
                out.push('_');
            }
            for lower in ch.to_lowercase() {
                out.push(lower);
            }
        } else {
            out.push(ch);
        }
        prev_was_sep = false;
        prev = Some(ch);
    }

    while out.ends_with('_') {
        out.pop();
    }
    out
}

#[cfg(test)]
mod tests {
    use unbak_types::NativeType;

    use super::*;

    fn col(name: &str, logical_type: LogicalType) -> ColumnMeta {
        ColumnMeta {
            name: name.to_owned(),
            ordinal: 0,
            native_type: NativeType::new("nvarchar"),
            logical_type,
            nullable: true,
            is_primary_key: false,
        }
    }

    #[test]
    fn normalize_handles_camel_pascal_acronyms_and_separators() {
        assert_eq!(normalize_column_name("FirstName"), "first_name");
        assert_eq!(
            normalize_column_name("patientFirstName"),
            "patient_first_name"
        );
        assert_eq!(normalize_column_name("PatientSSN"), "patient_ssn");
        assert_eq!(normalize_column_name("IPAddress"), "ip_address");
        assert_eq!(normalize_column_name("ZIPCode"), "zip_code");
        assert_eq!(normalize_column_name("api-key"), "api_key");
        assert_eq!(
            normalize_column_name("connection.string"),
            "connection_string"
        );
        assert_eq!(normalize_column_name("__member_id__"), "member_id");
    }

    #[test]
    fn builtin_hipaa18_pack_compiles_and_matches_expected_columns() {
        let pack = RulePack::hipaa_18().compile().expect("compile hipaa18");
        assert!(!pack.is_empty());

        let direct_cases = [
            ("ssn", LogicalType::Utf8, "hipaa18.ssn"),
            ("mrn", LogicalType::Utf8, "hipaa18.mrn"),
            ("medical_record_number", LogicalType::Utf8, "hipaa18.mrn"),
            ("FirstName", LogicalType::Utf8, "hipaa18.name"),
            ("last_name", LogicalType::Utf8, "hipaa18.name"),
            ("patient_name", LogicalType::Utf8, "hipaa18.name"),
            ("phone_number", LogicalType::Utf8, "hipaa18.phone"),
            ("fax", LogicalType::Utf8, "hipaa18.phone"),
            ("email", LogicalType::Utf8, "hipaa18.email"),
            ("street_addr", LogicalType::Utf8, "hipaa18.address"),
            ("city", LogicalType::Utf8, "hipaa18.address"),
            ("provider_npi", LogicalType::Utf8, "hipaa18.npi"),
            ("client_ip", LogicalType::Utf8, "hipaa18.ip_addr"),
            ("member_id", LogicalType::Int32, "hipaa18.account_member"),
            (
                "beneficiary_id",
                LogicalType::Utf8,
                "hipaa18.account_member",
            ),
            ("account_no", LogicalType::Utf8, "hipaa18.account_member"),
            ("patient_id", LogicalType::Int32, "hipaa18.patient_id"),
            ("device_id", LogicalType::Utf8, "hipaa18.device_id"),
            ("drivers_license", LogicalType::Utf8, "hipaa18.license"),
        ];

        for (name, lt, expected_rule) in direct_cases {
            let hits = pack.evaluate_column(&col(name, lt));
            assert!(
                hits.iter()
                    .any(|h| h.rule_id == expected_rule && h.label == SensitivityLabel::PhiDirect),
                "expected `{name}` to match `{expected_rule}` as PhiDirect; got {hits:?}"
            );
        }

        let quasi_cases = [
            ("dob", LogicalType::Date32, "hipaa18.dob"),
            ("BirthDate", LogicalType::Date32, "hipaa18.dob"),
            ("zip_code", LogicalType::Utf8, "hipaa18.zip"),
            ("postal_code", LogicalType::Utf8, "hipaa18.zip"),
        ];
        for (name, lt, expected_rule) in quasi_cases {
            let hits = pack.evaluate_column(&col(name, lt));
            assert!(
                hits.iter()
                    .any(|h| h.rule_id == expected_rule && h.label == SensitivityLabel::PhiQuasi),
                "expected `{name}` to match `{expected_rule}` as PhiQuasi; got {hits:?}"
            );
        }

        // Negative cases: avoid false positives on unrelated words.
        for benign in [
            "hotel_code",
            "satellite_id",
            "created_at",
            "updated_at",
            "status",
        ] {
            let hits = pack.evaluate_column(&col(benign, LogicalType::Utf8));
            assert!(
                hits.is_empty(),
                "expected `{benign}` not to match HIPAA-18 rules; got {hits:?}"
            );
        }
    }

    #[test]
    fn builtin_secrets_pack_compiles_and_matches_expected_columns() {
        let pack = RulePack::secrets().compile().expect("compile secrets");
        let cases = [
            ("password", "secrets.password"),
            ("passwd_hash", "secrets.password"),
            ("user_pwd", "secrets.password"),
            ("client_secret", "secrets.secret"),
            ("refresh_token", "secrets.token"),
            ("apiKey", "secrets.api_key"),
            ("rsa_private_key", "secrets.private_key"),
            ("conn_str", "secrets.conn_str"),
            ("connection_string", "secrets.conn_str"),
            ("tls_cert", "secrets.cert"),
            ("backup_pfx", "secrets.cert"),
        ];

        for (name, expected_rule) in cases {
            let hits = pack.evaluate_column(&col(name, LogicalType::Utf8));
            assert!(
                hits.iter()
                    .any(|h| h.rule_id == expected_rule && h.label == SensitivityLabel::Secret),
                "expected `{name}` to match `{expected_rule}` as Secret; got {hits:?}"
            );
        }
    }

    #[test]
    fn rule_pack_rejects_invalid_regex_and_out_of_range_score() {
        let bad_regex = RulePack {
            name: "bad".to_owned(),
            version: "1.0.0".to_owned(),
            description: "bad".to_owned(),
            rules: vec![ColumnRule {
                id: "bad.regex".to_owned(),
                description: "bad".to_owned(),
                label: SensitivityLabel::Secret,
                name_pattern: "[unclosed".to_owned(),
                preferred_types: Vec::new(),
                required_types: Vec::new(),
                base_score: 0.5,
                type_match_bonus: 0.0,
                recommended_preset_id: None,
            }],
        };
        assert!(matches!(
            bad_regex.compile(),
            Err(ClassifyError::InvalidRulePattern { .. })
        ));

        let bad_score = RulePack {
            name: "bad".to_owned(),
            version: "1.0.0".to_owned(),
            description: "bad".to_owned(),
            rules: vec![ColumnRule {
                id: "bad.score".to_owned(),
                description: "bad".to_owned(),
                label: SensitivityLabel::Secret,
                name_pattern: "foo".to_owned(),
                preferred_types: Vec::new(),
                required_types: Vec::new(),
                base_score: 1.5,
                type_match_bonus: 0.0,
                recommended_preset_id: None,
            }],
        };
        assert!(matches!(
            bad_score.compile(),
            Err(ClassifyError::InvalidConfig { .. })
        ));
    }

    #[test]
    fn column_rule_recommended_preset_id_is_optional_and_backward_compatible() {
        let legacy_json = r#"{
            "id": "custom.legacy_mrn",
            "description": "Legacy MRN rule",
            "label": "phi.direct",
            "name_pattern": "(?:^|_)mrn(?:$|_)",
            "base_score": 0.9
        }"#;
        let legacy: ColumnRule = serde_json::from_str(legacy_json).expect("deserialize legacy");
        assert_eq!(legacy.recommended_preset_id, None);

        let serialized_legacy = serde_json::to_string(&legacy).expect("serialize legacy");
        assert!(!serialized_legacy.contains("recommended_preset_id"));

        let bound_json = r#"{
            "id": "custom.bound_mrn",
            "description": "Bound MRN rule",
            "label": "phi.direct",
            "name_pattern": "(?:^|_)mrn(?:$|_)",
            "base_score": 0.9,
            "recommended_preset_id": "11111111-2222-3333-4444-555555555555"
        }"#;
        let bound: ColumnRule = serde_json::from_str(bound_json).expect("deserialize bound");
        assert_eq!(
            bound.recommended_preset_id.as_deref(),
            Some("11111111-2222-3333-4444-555555555555")
        );
    }

    fn evaluate_linear_reference(pack: &CompiledRulePack, column: &ColumnMeta) -> Vec<RuleMatch> {
        let normalized = normalize_column_name(&column.name);
        let mut matches = Vec::new();
        for rule in &pack.rules {
            if !rule_matches_required_types(rule, &column.logical_type) {
                continue;
            }
            if !rule.regex.is_match(&normalized) {
                continue;
            }
            matches.push(build_rule_match(rule, &column.logical_type));
        }
        matches
    }

    fn build_custom_and_oversized_packs() -> (CompiledRulePack, CompiledRulePack) {
        let custom = RulePack {
            name: "custom".to_owned(),
            version: "1.0.0".to_owned(),
            description: "custom pack with required and preferred types".to_owned(),
            rules: vec![
                ColumnRule {
                    id: "custom.vault_bin".to_owned(),
                    description: "binary vault blob".to_owned(),
                    label: SensitivityLabel::Secret,
                    name_pattern: r"(?:^|_)vault(?:_?blob)?(?:$|_)".to_owned(),
                    preferred_types: vec![ColumnTypeClass::Binary],
                    required_types: vec![ColumnTypeClass::Binary],
                    base_score: 0.80,
                    type_match_bonus: 0.10,
                    recommended_preset_id: None,
                },
                ColumnRule {
                    id: "custom.vault_any".to_owned(),
                    description: "any vault column".to_owned(),
                    label: SensitivityLabel::Pii,
                    name_pattern: r"(?:^|_)vault(?:_?blob)?(?:$|_)".to_owned(),
                    preferred_types: vec![ColumnTypeClass::String],
                    required_types: Vec::new(),
                    base_score: 0.65,
                    type_match_bonus: 0.05,
                    recommended_preset_id: None,
                },
            ],
        }
        .compile()
        .expect("compile custom");

        let oversized_rules = (0..300)
            .map(|idx| ColumnRule {
                id: format!("bulk.rule_{idx:03}"),
                description: format!("bulk rule {idx}"),
                label: SensitivityLabel::Pii,
                name_pattern: format!(
                    r"(?:^|_)bulk_col_{idx:03}_(?:alpha|beta|gamma|delta|epsilon|zeta|eta|theta|iota|kappa|lambda|mu)(?:$|_)"
                ),
                preferred_types: vec![ColumnTypeClass::String],
                required_types: Vec::new(),
                base_score: 0.70,
                type_match_bonus: 0.05,
                recommended_preset_id: None,
            })
            .collect();
        let oversized = RulePack {
            name: "oversized".to_owned(),
            version: "1.0.0".to_owned(),
            description: "large custom pack".to_owned(),
            rules: oversized_rules,
        }
        .compile()
        .expect("compile oversized");

        (custom, oversized)
    }

    #[test]
    fn regex_set_evaluation_matches_linear_regex_for_builtin_custom_and_fallback_packs() {
        let hipaa = RulePack::hipaa_18().compile().expect("compile hipaa18");
        let builtin_pack_b = RulePack::secrets().compile().expect("compile secrets");
        let (custom, oversized) = build_custom_and_oversized_packs();
        assert!(
            hipaa.regex_set.is_some(),
            "built-in HIPAA-18 pack must compile into a RegexSet"
        );
        assert!(
            builtin_pack_b.regex_set.is_some(),
            "built-in Secrets pack must compile into a RegexSet"
        );
        assert!(custom.regex_set.is_some());
        assert!(
            oversized.regex_set.is_none(),
            "oversized custom pack should gracefully fall back to per-rule regex evaluation"
        );

        let sample_names = [
            "ssn",
            "PatientFirstName",
            "member_id",
            "patient_id",
            "dob",
            "zip_code",
            "provider_npi",
            "client_ip",
            "password_hash",
            "rsa_private_key",
            "apiKey",
            "connection_string",
            "tls_cert",
            "vault_blob",
            "bulk_col_000_alpha",
            "bulk_col_079_theta",
            "status_code",
            "hotel_code",
        ];
        let sample_types = [
            LogicalType::Utf8,
            LogicalType::Int64,
            LogicalType::Date32,
            LogicalType::Binary,
            LogicalType::Uuid,
        ];

        for (pack_idx, pack) in [&hipaa, &builtin_pack_b, &custom, &oversized]
            .into_iter()
            .enumerate()
        {
            for name in sample_names {
                for lt in &sample_types {
                    let meta = col(name, lt.clone());
                    let actual = pack.evaluate_column(&meta);
                    let expected = evaluate_linear_reference(pack, &meta);
                    assert_eq!(
                        actual, expected,
                        "RegexSet mismatch for pack_idx={pack_idx} col={name} type={lt:?}"
                    );
                }
            }
        }
    }

    fn reference_normalize_column_name(name: &str) -> String {
        let chars: Vec<char> = name.chars().collect();
        let mut out = String::with_capacity(name.len().saturating_add(4));
        let mut prev_was_sep = true;

        for (idx, &ch) in chars.iter().enumerate() {
            if !ch.is_alphanumeric() {
                if !prev_was_sep && !out.is_empty() {
                    out.push('_');
                    prev_was_sep = true;
                }
                continue;
            }

            if ch.is_uppercase() {
                let prev = idx.checked_sub(1).and_then(|p| chars.get(p)).copied();
                let next = chars.get(idx + 1).copied();

                let boundary_from_lower_or_digit =
                    prev.is_some_and(|p| p.is_lowercase() || p.is_ascii_digit());
                let acronym_end =
                    prev.is_some_and(char::is_uppercase) && next.is_some_and(char::is_lowercase);

                if !prev_was_sep && (boundary_from_lower_or_digit || acronym_end) {
                    out.push('_');
                }
                for lower in ch.to_lowercase() {
                    out.push(lower);
                }
            } else {
                out.push(ch);
            }
            prev_was_sep = false;
        }

        while out.ends_with('_') {
            out.pop();
        }
        out
    }

    proptest::proptest! {
        #[test]
        fn prop_streaming_normalize_column_name_matches_reference(name in ".{0,64}") {
            proptest::prop_assert_eq!(
                normalize_column_name(&name),
                reference_normalize_column_name(&name)
            );
        }
    }
}
