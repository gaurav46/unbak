//! Shared stateless validation helpers for semi-structured `json_mask` and `xml_mask` rules.
//!
//! Both `unbak-policy` (`PolicyCompiler`) and `unbak-server` (API policy save, transform presets,
//! and preview validation) delegate path-rule bounds, `JSONPath`/`XPath` syntax, nesting checks,
//! and `lower-env` PHI/secret guardrails here so there is a single source of truth.

use std::fmt;

use crate::compiler::MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST;
use crate::model::{ClassificationLabel, ColumnRule, ParseErrorFallback, PathMaskRule};
use crate::path::{JsonPath, MAX_PATH_RULES, XPath};

/// Semi-structured document format targeted by `json_mask` or `xml_mask`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SemiStructuredFormat {
    /// JSON payloads masked with `JSONPath` expressions (`json_mask`).
    Json,
    /// XML payloads masked with `XPath` expressions (`xml_mask`).
    Xml,
}

impl SemiStructuredFormat {
    /// Canonical `snake_case` rule/action label (`"json_mask"` or `"xml_mask"`).
    #[must_use]
    pub const fn rule_label(self) -> &'static str {
        match self {
            Self::Json => "json_mask",
            Self::Xml => "xml_mask",
        }
    }

    /// Human-readable path expression syntax name (`"JSONPath"` or `"XPath"`).
    #[must_use]
    pub const fn path_kind(self) -> &'static str {
        match self {
            Self::Json => "JSONPath",
            Self::Xml => "XPath",
        }
    }
}

/// Leaf action kind for a `json_mask` or `xml_mask` path sub-rule.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SemiStructuredLeafAction {
    /// Pass matched values through unchanged.
    Keep,
    /// Exclude matched values.
    Drop,
    /// Replace matched values with `NULL`.
    Null,
    /// Partially or fully redact matched values, optionally keeping `keep_last` trailing chars.
    Redact {
        /// Number of trailing characters left unmasked (`0` when unspecified).
        keep_last: usize,
    },
    /// In-place character-class scrambling.
    CharacterScramble,
    /// Deterministic tokenization.
    Tokenize,
    /// Deterministic synthetic fake value generation.
    Fake,
    /// Entity-consistent date/timestamp shift.
    DateShift,
    /// Value generalization.
    Generalize,
    /// Type cast.
    Cast,
    /// Numeric perturbation (`noise`).
    Noise,
    /// Fixed constant literal replacement (`constant`).
    Constant,
    /// Nested `json_mask` (always forbidden inside a semi-structured mask).
    JsonMask,
    /// Nested `xml_mask` (always forbidden inside a semi-structured mask).
    XmlMask,
    /// Nested `regex_mask` (always forbidden inside a semi-structured mask).
    RegexMask,
    /// Substring or regex find-and-replace (`find_and_replace`).
    FindAndReplace,
    /// Two-pass `categorical` frequency resampling (forbidden inside a semi-structured mask).
    Categorical,
    /// Single-pass `custom_categorical` weighted sampling.
    CustomCategorical,
    /// Monotonically increasing sequential integer generator (`sequential_integer`).
    SequentialInteger,
    /// Data-free bounded uniform random number generator (`random_number`).
    RandomNumber,
    /// Cross-column `template` composition (forbidden as a semi-structured leaf action).
    Template,
    /// Two-pass `event_timestamps` synthesizer (forbidden inside a semi-structured mask).
    EventTimestamps,
    /// Cross-column `algebraic` numeric formula (forbidden as a semi-structured leaf action).
    Algebraic,
    /// Cross-table `cross_table_sum` rollup (forbidden as a semi-structured leaf action).
    CrossTableSum,
}

impl SemiStructuredLeafAction {
    /// Canonical `snake_case` wire representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Keep => "keep",
            Self::Drop => "drop",
            Self::Null => "null",
            Self::Redact { .. } => "redact",
            Self::CharacterScramble => "character_scramble",
            Self::Tokenize => "tokenize",
            Self::Fake => "fake",
            Self::DateShift => "date_shift",
            Self::Generalize => "generalize",
            Self::Cast => "cast",
            Self::Noise => "noise",
            Self::Constant => "constant",
            Self::JsonMask => "json_mask",
            Self::XmlMask => "xml_mask",
            Self::RegexMask => "regex_mask",
            Self::FindAndReplace => "find_and_replace",
            Self::Categorical => "categorical",
            Self::CustomCategorical => "custom_categorical",
            Self::SequentialInteger => "sequential_integer",
            Self::RandomNumber => "random_number",
            Self::Template => "template",
            Self::EventTimestamps => "event_timestamps",
            Self::Algebraic => "algebraic",
            Self::CrossTableSum => "cross_table_sum",
        }
    }

    /// Returns the nested [`SemiStructuredFormat`] if this action is a nested `json_mask` or
    /// `xml_mask` rule.
    #[must_use]
    pub const fn nested_format(self) -> Option<SemiStructuredFormat> {
        match self {
            Self::JsonMask => Some(SemiStructuredFormat::Json),
            Self::XmlMask => Some(SemiStructuredFormat::Xml),
            _ => None,
        }
    }
}

impl From<&ColumnRule> for SemiStructuredLeafAction {
    fn from(rule: &ColumnRule) -> Self {
        match rule {
            ColumnRule::Keep => Self::Keep,
            ColumnRule::Drop => Self::Drop,
            ColumnRule::Null => Self::Null,
            ColumnRule::Redact { keep_last, .. } => Self::Redact {
                keep_last: *keep_last,
            },
            ColumnRule::CharacterScramble { .. } => Self::CharacterScramble,
            ColumnRule::Tokenize { .. } => Self::Tokenize,
            ColumnRule::Fake { .. } => Self::Fake,
            ColumnRule::DateShift { .. } => Self::DateShift,
            ColumnRule::Generalize { .. } => Self::Generalize,
            ColumnRule::Cast(_) => Self::Cast,
            ColumnRule::Noise { .. } => Self::Noise,
            ColumnRule::Constant { .. } => Self::Constant,
            ColumnRule::JsonMask { .. } => Self::JsonMask,
            ColumnRule::XmlMask { .. } => Self::XmlMask,
            ColumnRule::RegexMask { .. } => Self::RegexMask,
            ColumnRule::FindAndReplace { .. } => Self::FindAndReplace,
            ColumnRule::Categorical { .. } => Self::Categorical,
            ColumnRule::CustomCategorical { .. } => Self::CustomCategorical,
            ColumnRule::SequentialInteger { .. } => Self::SequentialInteger,
            ColumnRule::RandomNumber { .. } => Self::RandomNumber,
            ColumnRule::Template { .. } => Self::Template,
            ColumnRule::EventTimestamps { .. } => Self::EventTimestamps,
            ColumnRule::Algebraic { .. } => Self::Algebraic,
            ColumnRule::CrossTableSum { .. } => Self::CrossTableSum,
        }
    }
}

/// Typed validation errors returned by shared `json_mask` and `xml_mask` helpers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SemiStructuredValidationError {
    /// `path_rules` is empty.
    EmptyPathRules {
        /// Semi-structured format (`Json` or `Xml`).
        format: SemiStructuredFormat,
    },
    /// `path_rules` length exceeds [`MAX_PATH_RULES`].
    TooManyPathRules {
        /// Semi-structured format (`Json` or `Xml`).
        format: SemiStructuredFormat,
        /// Actual number of path rules supplied.
        count: usize,
        /// Maximum permitted number of path rules ([`MAX_PATH_RULES`]).
        max: usize,
    },
    /// A `JSONPath` or `XPath` expression failed syntax validation.
    InvalidPath {
        /// Semi-structured format (`Json` or `Xml`).
        format: SemiStructuredFormat,
        /// Zero-based index into `path_rules`.
        index: usize,
        /// Value-free parser error detail.
        reason: String,
    },
    /// A path sub-rule attempted to nest `json_mask` or `xml_mask`.
    NestedMaskForbidden {
        /// Outer semi-structured format (`Json` or `Xml`).
        outer_format: SemiStructuredFormat,
        /// Nested semi-structured format (`Json` or `Xml`).
        nested_format: SemiStructuredFormat,
        /// Zero-based index into `path_rules`.
        index: usize,
    },
    /// A path sub-rule attempted to nest `regex_mask`.
    NestedRegexMaskForbidden {
        /// Outer semi-structured format (`Json` or `Xml`).
        outer_format: SemiStructuredFormat,
        /// Zero-based index into `path_rules`.
        index: usize,
    },
    /// A path sub-rule attempted to use two-pass `categorical` inside a semi-structured mask.
    NestedCategoricalForbidden {
        /// Outer semi-structured format (`Json` or `Xml`).
        outer_format: SemiStructuredFormat,
        /// Zero-based index into `path_rules`.
        index: usize,
    },
    /// A path sub-rule attempted to use cross-column `template` inside a semi-structured mask.
    NestedTemplateForbidden {
        /// Outer semi-structured format (`Json` or `Xml`).
        outer_format: SemiStructuredFormat,
        /// Zero-based index into `path_rules`.
        index: usize,
    },
    /// A path sub-rule attempted to use two-pass `event_timestamps` inside a semi-structured mask.
    NestedEventTimestampsForbidden {
        /// Outer semi-structured format (`Json` or `Xml`).
        outer_format: SemiStructuredFormat,
        /// Zero-based index into `path_rules`.
        index: usize,
    },
    /// `lower-env` forbids the configured `on_parse_error` fallback for `label`.
    LowerEnvParseErrorFallbackForbidden {
        /// Sensitive classification label.
        label: ClassificationLabel,
        /// Disallowed parse-error fallback.
        fallback: ParseErrorFallback,
    },
    /// `lower-env` forbids the leaf sub-rule action (or `redact` `keep_last`) for `label`.
    LowerEnvSubRuleForbidden {
        /// Sensitive classification label.
        label: ClassificationLabel,
        /// Zero-based index into `path_rules`.
        index: usize,
        /// Disallowed leaf sub-rule action.
        action: SemiStructuredLeafAction,
    },
}

impl fmt::Display for SemiStructuredValidationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::EmptyPathRules { format } => {
                write!(
                    f,
                    "`{}` requires at least one path rule",
                    format.rule_label()
                )
            }
            Self::TooManyPathRules { format, count, max } => {
                write!(
                    f,
                    "`{}` exceeds maximum of {max} path rules (got {count})",
                    format.rule_label()
                )
            }
            Self::InvalidPath {
                format,
                index,
                reason,
            } => {
                write!(
                    f,
                    "invalid {} at path_rules[{index}]: {reason}",
                    format.path_kind()
                )
            }
            Self::NestedMaskForbidden {
                outer_format,
                nested_format,
                index,
            } => {
                write!(
                    f,
                    "cannot nest `{}` inside `{}` at path_rules[{index}]",
                    nested_format.rule_label(),
                    outer_format.rule_label()
                )
            }
            Self::NestedRegexMaskForbidden {
                outer_format,
                index,
            } => {
                write!(
                    f,
                    "cannot nest `regex_mask` inside `{}` at path_rules[{index}]",
                    outer_format.rule_label()
                )
            }
            Self::NestedCategoricalForbidden {
                outer_format,
                index,
            } => {
                write!(
                    f,
                    "cannot use `categorical` inside `{}` at path_rules[{index}]; use `custom_categorical` instead",
                    outer_format.rule_label()
                )
            }
            Self::NestedTemplateForbidden {
                outer_format,
                index,
            } => {
                write!(
                    f,
                    "cannot use `template` inside `{}` at path_rules[{index}]",
                    outer_format.rule_label()
                )
            }
            Self::NestedEventTimestampsForbidden {
                outer_format,
                index,
            } => {
                write!(
                    f,
                    "cannot use `event_timestamps` inside `{}` at path_rules[{index}]",
                    outer_format.rule_label()
                )
            }
            Self::LowerEnvParseErrorFallbackForbidden { label, fallback } => {
                write!(
                    f,
                    "lower-env policy forbids `on_parse_error: {}` on `{}`",
                    fallback.as_str(),
                    label.as_str()
                )
            }
            Self::LowerEnvSubRuleForbidden {
                label,
                index,
                action,
            } => {
                write!(
                    f,
                    "lower-env policy forbids `{}` sub-rule at path_rules[{index}] on `{}`",
                    action.as_str(),
                    label.as_str()
                )
            }
        }
    }
}

impl std::error::Error for SemiStructuredValidationError {}

/// Validate that a `json_mask` or `xml_mask` rule specifies between 1 and [`MAX_PATH_RULES`]
/// path rules.
///
/// # Errors
/// Returns [`SemiStructuredValidationError::EmptyPathRules`] when `count == 0`, or
/// [`SemiStructuredValidationError::TooManyPathRules`] when `count > MAX_PATH_RULES`.
pub const fn validate_semi_structured_path_rules_bounds(
    format: SemiStructuredFormat,
    count: usize,
) -> std::result::Result<(), SemiStructuredValidationError> {
    if count == 0 {
        return Err(SemiStructuredValidationError::EmptyPathRules { format });
    }
    if count > MAX_PATH_RULES {
        return Err(SemiStructuredValidationError::TooManyPathRules {
            format,
            count,
            max: MAX_PATH_RULES,
        });
    }
    Ok(())
}

/// Validate a single `path_rules[index]` entry for `json_mask` or `xml_mask`: parses the
/// `JSONPath` or `XPath` expression and rejects nested `json_mask` / `xml_mask` sub-rules.
///
/// # Errors
/// Returns [`SemiStructuredValidationError::InvalidPath`] if `path` fails `JSONPath` / `XPath`
/// parsing, or [`SemiStructuredValidationError::NestedMaskForbidden`] if `action` is
/// [`SemiStructuredLeafAction::JsonMask`] or [`SemiStructuredLeafAction::XmlMask`].
pub fn validate_semi_structured_path_entry(
    format: SemiStructuredFormat,
    index: usize,
    path: &str,
    action: SemiStructuredLeafAction,
) -> std::result::Result<(), SemiStructuredValidationError> {
    match format {
        SemiStructuredFormat::Json => {
            JsonPath::parse(path).map_err(|reason| SemiStructuredValidationError::InvalidPath {
                format,
                index,
                reason,
            })?;
        }
        SemiStructuredFormat::Xml => {
            XPath::parse(path).map_err(|reason| SemiStructuredValidationError::InvalidPath {
                format,
                index,
                reason,
            })?;
        }
    }

    if let Some(nested_format) = action.nested_format() {
        return Err(SemiStructuredValidationError::NestedMaskForbidden {
            outer_format: format,
            nested_format,
            index,
        });
    }
    if matches!(action, SemiStructuredLeafAction::RegexMask) {
        return Err(SemiStructuredValidationError::NestedRegexMaskForbidden {
            outer_format: format,
            index,
        });
    }
    if matches!(action, SemiStructuredLeafAction::Categorical) {
        return Err(SemiStructuredValidationError::NestedCategoricalForbidden {
            outer_format: format,
            index,
        });
    }
    if matches!(
        action,
        SemiStructuredLeafAction::Template
            | SemiStructuredLeafAction::Algebraic
            | SemiStructuredLeafAction::CrossTableSum
    ) {
        return Err(SemiStructuredValidationError::NestedTemplateForbidden {
            outer_format: format,
            index,
        });
    }
    if matches!(action, SemiStructuredLeafAction::EventTimestamps) {
        return Err(
            SemiStructuredValidationError::NestedEventTimestampsForbidden {
                outer_format: format,
                index,
            },
        );
    }

    Ok(())
}

/// Validate bounds, `JSONPath`/`XPath` syntax, and non-nesting for all entries of a `json_mask`
/// or `xml_mask` rule in order.
///
/// # Errors
/// Returns [`SemiStructuredValidationError`] on empty rules, excessive rule count, invalid path
/// syntax, or nested `json_mask`/`xml_mask` sub-rules.
pub fn validate_semi_structured_path_rules<'a, I>(
    format: SemiStructuredFormat,
    entries: I,
) -> std::result::Result<(), SemiStructuredValidationError>
where
    I: IntoIterator<Item = (&'a str, SemiStructuredLeafAction)>,
    I::IntoIter: ExactSizeIterator,
{
    let iter = entries.into_iter();
    validate_semi_structured_path_rules_bounds(format, iter.len())?;
    for (index, (path, action)) in iter.enumerate() {
        validate_semi_structured_path_entry(format, index, path, action)?;
    }
    Ok(())
}

/// Validate `on_parse_error` against `lower-env` sensitivity guardrails.
///
/// - `phi.direct` and `free_text_possible_phi` forbid [`ParseErrorFallback::Keep`].
/// - `secret` forbids [`ParseErrorFallback::Keep`] and [`ParseErrorFallback::Redact`].
/// - All other classifications allow every [`ParseErrorFallback`] variant.
///
/// # Errors
/// Returns [`SemiStructuredValidationError::LowerEnvParseErrorFallbackForbidden`] when
/// `on_parse_error` violates the `lower-env` guardrail for `label`.
pub const fn validate_lower_env_parse_error_fallback(
    label: ClassificationLabel,
    on_parse_error: ParseErrorFallback,
) -> std::result::Result<(), SemiStructuredValidationError> {
    let forbidden = match label {
        ClassificationLabel::PhiDirect | ClassificationLabel::FreeTextPossiblePhi => {
            matches!(on_parse_error, ParseErrorFallback::Keep)
        }
        ClassificationLabel::Secret => {
            matches!(
                on_parse_error,
                ParseErrorFallback::Keep | ParseErrorFallback::Redact
            )
        }
        ClassificationLabel::PhiQuasi
        | ClassificationLabel::Pii
        | ClassificationLabel::Confidential
        | ClassificationLabel::Public => false,
    };

    if forbidden {
        return Err(
            SemiStructuredValidationError::LowerEnvParseErrorFallbackForbidden {
                label,
                fallback: on_parse_error,
            },
        );
    }
    Ok(())
}

/// Return `true` when `action` violates the `lower-env` sensitivity guardrail for `label`.
///
/// - `phi.direct` and `free_text_possible_phi` forbid `keep`, `cast`, `generalize`, `noise`, and
///   `redact` with `keep_last > MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST`.
/// - `secret` forbids `keep`, `cast`, `redact`, `generalize`, and `noise`.
/// - All other classifications allow every leaf sub-rule action.
pub(crate) const fn is_lower_env_leaf_action_forbidden(
    label: ClassificationLabel,
    action: SemiStructuredLeafAction,
) -> bool {
    match label {
        ClassificationLabel::PhiDirect | ClassificationLabel::FreeTextPossiblePhi => match action {
            SemiStructuredLeafAction::Keep
            | SemiStructuredLeafAction::Cast
            | SemiStructuredLeafAction::Generalize
            | SemiStructuredLeafAction::Noise
            | SemiStructuredLeafAction::FindAndReplace => true,
            SemiStructuredLeafAction::Redact { keep_last } => {
                keep_last > MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST
            }
            _ => false,
        },
        ClassificationLabel::Secret => matches!(
            action,
            SemiStructuredLeafAction::Keep
                | SemiStructuredLeafAction::Cast
                | SemiStructuredLeafAction::Redact { .. }
                | SemiStructuredLeafAction::Generalize
                | SemiStructuredLeafAction::Noise
                | SemiStructuredLeafAction::FindAndReplace
        ),
        ClassificationLabel::PhiQuasi
        | ClassificationLabel::Pii
        | ClassificationLabel::Confidential
        | ClassificationLabel::Public => false,
    }
}

/// Validate a single semi-structured leaf sub-rule against `lower-env` sensitivity guardrails.
///
/// - `phi.direct` and `free_text_possible_phi` forbid `keep`, `cast`, `generalize`, `noise`, and
///   `redact` with `keep_last > MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST`.
/// - `secret` forbids `keep`, `cast`, `redact`, `generalize`, and `noise`.
/// - All other classifications allow every leaf sub-rule action.
///
/// # Errors
/// Returns [`SemiStructuredValidationError::LowerEnvSubRuleForbidden`] when `action` violates
/// the `lower-env` guardrail for `label`.
pub const fn validate_lower_env_semi_structured_sub_rule(
    label: ClassificationLabel,
    index: usize,
    action: SemiStructuredLeafAction,
) -> std::result::Result<(), SemiStructuredValidationError> {
    if is_lower_env_leaf_action_forbidden(label, action) {
        return Err(SemiStructuredValidationError::LowerEnvSubRuleForbidden {
            label,
            index,
            action,
        });
    }
    Ok(())
}

/// Validate both `on_parse_error` and every [`PathMaskRule`] in a `json_mask` or `xml_mask` rule
/// against `lower-env` sensitivity guardrails.
///
/// # Errors
/// Returns [`SemiStructuredValidationError::LowerEnvParseErrorFallbackForbidden`] or
/// [`SemiStructuredValidationError::LowerEnvSubRuleForbidden`] on the first violation.
pub fn validate_lower_env_semi_structured_rule(
    label: ClassificationLabel,
    path_rules: &[PathMaskRule],
    on_parse_error: ParseErrorFallback,
) -> std::result::Result<(), SemiStructuredValidationError> {
    validate_lower_env_parse_error_fallback(label, on_parse_error)?;
    for (index, path_rule) in path_rules.iter().enumerate() {
        validate_lower_env_semi_structured_sub_rule(
            label,
            index,
            SemiStructuredLeafAction::from(path_rule.rule.as_ref()),
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_rules_bounds_enforce_non_empty_and_max() {
        assert_eq!(
            validate_semi_structured_path_rules_bounds(SemiStructuredFormat::Json, 0),
            Err(SemiStructuredValidationError::EmptyPathRules {
                format: SemiStructuredFormat::Json
            })
        );
        assert_eq!(
            validate_semi_structured_path_rules_bounds(SemiStructuredFormat::Xml, 0),
            Err(SemiStructuredValidationError::EmptyPathRules {
                format: SemiStructuredFormat::Xml
            })
        );
        assert_eq!(
            validate_semi_structured_path_rules_bounds(SemiStructuredFormat::Json, 1),
            Ok(())
        );
        assert_eq!(
            validate_semi_structured_path_rules_bounds(SemiStructuredFormat::Xml, MAX_PATH_RULES),
            Ok(())
        );
        assert_eq!(
            validate_semi_structured_path_rules_bounds(
                SemiStructuredFormat::Json,
                MAX_PATH_RULES + 1
            ),
            Err(SemiStructuredValidationError::TooManyPathRules {
                format: SemiStructuredFormat::Json,
                count: MAX_PATH_RULES + 1,
                max: MAX_PATH_RULES,
            })
        );
    }

    #[test]
    fn path_rules_validate_jsonpath_xpath_and_reject_nested_masks() {
        let valid_json = [
            (
                "$.patient.ssn",
                SemiStructuredLeafAction::Redact { keep_last: 4 },
            ),
            ("$.patient.mrn", SemiStructuredLeafAction::Tokenize),
        ];
        assert_eq!(
            validate_semi_structured_path_rules(SemiStructuredFormat::Json, valid_json),
            Ok(())
        );

        let valid_xml = [
            ("/record/patient/ssn", SemiStructuredLeafAction::Null),
            ("//patient/@mrn", SemiStructuredLeafAction::Tokenize),
        ];
        assert_eq!(
            validate_semi_structured_path_rules(SemiStructuredFormat::Xml, valid_xml),
            Ok(())
        );

        let bad_json = [
            ("$.ok", SemiStructuredLeafAction::Null),
            ("missing_root.ssn", SemiStructuredLeafAction::Null),
        ];
        assert!(matches!(
            validate_semi_structured_path_rules(SemiStructuredFormat::Json, bad_json),
            Err(SemiStructuredValidationError::InvalidPath {
                format: SemiStructuredFormat::Json,
                index: 1,
                ..
            })
        ));

        let bad_xml = [("relative/path", SemiStructuredLeafAction::Null)];
        assert!(matches!(
            validate_semi_structured_path_rules(SemiStructuredFormat::Xml, bad_xml),
            Err(SemiStructuredValidationError::InvalidPath {
                format: SemiStructuredFormat::Xml,
                index: 0,
                ..
            })
        ));

        for (outer, path, nested_action, expected_nested) in [
            (
                SemiStructuredFormat::Json,
                "$.nested",
                SemiStructuredLeafAction::JsonMask,
                SemiStructuredFormat::Json,
            ),
            (
                SemiStructuredFormat::Json,
                "$.nested",
                SemiStructuredLeafAction::XmlMask,
                SemiStructuredFormat::Xml,
            ),
            (
                SemiStructuredFormat::Xml,
                "/root/nested",
                SemiStructuredLeafAction::JsonMask,
                SemiStructuredFormat::Json,
            ),
            (
                SemiStructuredFormat::Xml,
                "/root/nested",
                SemiStructuredLeafAction::XmlMask,
                SemiStructuredFormat::Xml,
            ),
        ] {
            assert_eq!(
                validate_semi_structured_path_rules(outer, [(path, nested_action)]),
                Err(SemiStructuredValidationError::NestedMaskForbidden {
                    outer_format: outer,
                    nested_format: expected_nested,
                    index: 0,
                })
            );
        }
    }

    #[test]
    fn lower_env_parse_error_fallback_matrix() {
        let all_fallbacks = [
            ParseErrorFallback::Null,
            ParseErrorFallback::Redact,
            ParseErrorFallback::FailRun,
            ParseErrorFallback::Keep,
        ];

        for label in [
            ClassificationLabel::PhiDirect,
            ClassificationLabel::FreeTextPossiblePhi,
        ] {
            for fallback in all_fallbacks {
                let res = validate_lower_env_parse_error_fallback(label, fallback);
                if fallback == ParseErrorFallback::Keep {
                    assert_eq!(
                        res,
                        Err(
                            SemiStructuredValidationError::LowerEnvParseErrorFallbackForbidden {
                                label,
                                fallback,
                            }
                        )
                    );
                } else {
                    assert_eq!(res, Ok(()));
                }
            }
        }

        for fallback in all_fallbacks {
            let res =
                validate_lower_env_parse_error_fallback(ClassificationLabel::Secret, fallback);
            if matches!(
                fallback,
                ParseErrorFallback::Keep | ParseErrorFallback::Redact
            ) {
                assert_eq!(
                    res,
                    Err(
                        SemiStructuredValidationError::LowerEnvParseErrorFallbackForbidden {
                            label: ClassificationLabel::Secret,
                            fallback,
                        }
                    )
                );
            } else {
                assert_eq!(res, Ok(()));
            }
        }

        for label in [
            ClassificationLabel::PhiQuasi,
            ClassificationLabel::Pii,
            ClassificationLabel::Confidential,
            ClassificationLabel::Public,
        ] {
            for fallback in all_fallbacks {
                assert_eq!(
                    validate_lower_env_parse_error_fallback(label, fallback),
                    Ok(())
                );
            }
        }
    }

    #[test]
    fn lower_env_sub_rule_matrix() {
        let safe_redact = SemiStructuredLeafAction::Redact {
            keep_last: MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST,
        };
        let excessive_redact = SemiStructuredLeafAction::Redact {
            keep_last: MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST + 1,
        };

        for label in [
            ClassificationLabel::PhiDirect,
            ClassificationLabel::FreeTextPossiblePhi,
        ] {
            assert_eq!(
                validate_lower_env_semi_structured_sub_rule(
                    label,
                    0,
                    SemiStructuredLeafAction::Keep
                ),
                Err(SemiStructuredValidationError::LowerEnvSubRuleForbidden {
                    label,
                    index: 0,
                    action: SemiStructuredLeafAction::Keep,
                })
            );
            assert_eq!(
                validate_lower_env_semi_structured_sub_rule(label, 1, excessive_redact),
                Err(SemiStructuredValidationError::LowerEnvSubRuleForbidden {
                    label,
                    index: 1,
                    action: excessive_redact,
                })
            );
            for forbidden in [
                SemiStructuredLeafAction::Generalize,
                SemiStructuredLeafAction::Cast,
                SemiStructuredLeafAction::Noise,
            ] {
                assert_eq!(
                    validate_lower_env_semi_structured_sub_rule(label, 0, forbidden),
                    Err(SemiStructuredValidationError::LowerEnvSubRuleForbidden {
                        label,
                        index: 0,
                        action: forbidden,
                    })
                );
            }
            for allowed in [
                SemiStructuredLeafAction::Drop,
                SemiStructuredLeafAction::Null,
                safe_redact,
                SemiStructuredLeafAction::Tokenize,
                SemiStructuredLeafAction::Fake,
                SemiStructuredLeafAction::DateShift,
            ] {
                assert_eq!(
                    validate_lower_env_semi_structured_sub_rule(label, 0, allowed),
                    Ok(())
                );
            }
        }

        for forbidden in [
            SemiStructuredLeafAction::Keep,
            SemiStructuredLeafAction::Cast,
            SemiStructuredLeafAction::Redact { keep_last: 0 },
            safe_redact,
            SemiStructuredLeafAction::Generalize,
            SemiStructuredLeafAction::Noise,
        ] {
            assert_eq!(
                validate_lower_env_semi_structured_sub_rule(
                    ClassificationLabel::Secret,
                    2,
                    forbidden
                ),
                Err(SemiStructuredValidationError::LowerEnvSubRuleForbidden {
                    label: ClassificationLabel::Secret,
                    index: 2,
                    action: forbidden,
                })
            );
        }

        for allowed in [
            SemiStructuredLeafAction::Drop,
            SemiStructuredLeafAction::Null,
            SemiStructuredLeafAction::Tokenize,
            SemiStructuredLeafAction::Fake,
            SemiStructuredLeafAction::DateShift,
        ] {
            assert_eq!(
                validate_lower_env_semi_structured_sub_rule(
                    ClassificationLabel::Secret,
                    0,
                    allowed
                ),
                Ok(())
            );
        }
    }

    #[test]
    fn lower_env_sub_rule_non_sensitive_labels_allowed() {
        let excessive_redact = SemiStructuredLeafAction::Redact {
            keep_last: MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST + 1,
        };
        for label in [
            ClassificationLabel::PhiQuasi,
            ClassificationLabel::Pii,
            ClassificationLabel::Confidential,
            ClassificationLabel::Public,
        ] {
            assert_eq!(
                validate_lower_env_semi_structured_sub_rule(
                    label,
                    0,
                    SemiStructuredLeafAction::Keep
                ),
                Ok(())
            );
            assert_eq!(
                validate_lower_env_semi_structured_sub_rule(label, 0, excessive_redact),
                Ok(())
            );
            assert_eq!(
                validate_lower_env_semi_structured_sub_rule(
                    label,
                    0,
                    SemiStructuredLeafAction::Noise
                ),
                Ok(())
            );
        }
    }

    #[test]
    fn lower_env_rule_helper_checks_fallback_and_path_rules() {
        let rules = vec![PathMaskRule {
            path: "$.patient.ssn".to_owned(),
            rule: Box::new(ColumnRule::Redact {
                mask_char: '*',
                keep_last: MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST + 1,
            }),
        }];
        assert_eq!(
            validate_lower_env_semi_structured_rule(
                ClassificationLabel::PhiDirect,
                &rules,
                ParseErrorFallback::Null,
            ),
            Err(SemiStructuredValidationError::LowerEnvSubRuleForbidden {
                label: ClassificationLabel::PhiDirect,
                index: 0,
                action: SemiStructuredLeafAction::Redact {
                    keep_last: MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST + 1,
                },
            })
        );

        let safe_rules = vec![PathMaskRule {
            path: "$.patient.ssn".to_owned(),
            rule: Box::new(ColumnRule::Null),
        }];
        assert_eq!(
            validate_lower_env_semi_structured_rule(
                ClassificationLabel::Secret,
                &safe_rules,
                ParseErrorFallback::FailRun,
            ),
            Ok(())
        );
    }
}
