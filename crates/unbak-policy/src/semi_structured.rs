//! Shared stateless validation helpers for semi-structured `json_mask` and `xml_mask` rules.
//!
//! Both `unbak-policy` (`PolicyCompiler`) and `unbak-server` (API policy save, transform presets,
//! and preview validation) delegate path-rule bounds, `JSONPath`/`XPath` syntax, nesting checks,
//! and `lower-env` PHI/secret guardrails here so there is a single source of truth.

use std::fmt;

use crate::compiler::MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST;
use crate::model::{
    ClassificationLabel, ColumnRule, CsvIndexMaskRule, MAX_CSV_FIELD_INDEX, MAX_CSV_INDEX_RULES,
    ParseErrorFallback, PathMaskRule,
};
use crate::path::{JsonPath, MAX_PATH_RULES, XPath};

/// Semi-structured document format targeted by `json_mask`, `xml_mask`, `html_mask`, or `csv_mask`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SemiStructuredFormat {
    /// JSON payloads masked with `JSONPath` expressions (`json_mask`).
    Json,
    /// XML payloads masked with `XPath` expressions (`xml_mask`).
    Xml,
    /// HTML5 fragments/documents masked with `XPath` expressions (`html_mask`).
    Html,
    /// Delimited-text (RFC 4180 CSV) cells masked by zero-based field index (`csv_mask`).
    Csv,
}

impl SemiStructuredFormat {
    /// Canonical `snake_case` rule/action label (`"json_mask"`, `"xml_mask"`, `"html_mask"`, or
    /// `"csv_mask"`).
    #[must_use]
    pub const fn rule_label(self) -> &'static str {
        match self {
            Self::Json => "json_mask",
            Self::Xml => "xml_mask",
            Self::Html => "html_mask",
            Self::Csv => "csv_mask",
        }
    }

    /// Human-readable path expression syntax name.
    #[must_use]
    pub const fn path_kind(self) -> &'static str {
        match self {
            Self::Json => "JSONPath",
            Self::Xml | Self::Html => "XPath",
            Self::Csv => "CSV field index",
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
    /// Keyed monoalphabetic character substitution.
    CharacterSubstitution,
    /// Deterministic tokenization.
    Tokenize,
    /// Bijective Feistel FPE integer key generator.
    IntegerKey,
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
    /// Nested `html_mask` (always forbidden inside a semi-structured mask).
    HtmlMask,
    /// Nested `csv_mask` (always forbidden inside a semi-structured mask).
    CsvMask,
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
    /// Data-free random boolean generator (`random_boolean`).
    RandomBoolean,
    /// Data-free bounded uniform random timestamp generator (`random_timestamp`).
    RandomTimestamp,
    /// Two-pass `continuous` multivariate numeric synthesis (forbidden inside a semi-structured mask).
    Continuous,
    /// Cross-column `template` composition (forbidden as a semi-structured leaf action).
    Template,
    /// Cross-column `algebraic` numeric formula (forbidden as a semi-structured leaf action).
    Algebraic,
    /// Cross-table `cross_table_sum` rollup (forbidden as a semi-structured leaf action).
    CrossTableSum,
    /// Two-pass `event_timestamps` synthesizer (forbidden inside a semi-structured mask).
    EventTimestamps,
    /// Two-pass `geo` coordinate synthesizer (forbidden inside a semi-structured mask).
    Geo,
    /// Element-wise `array_map` rule (forbidden inside a semi-structured mask).
    ArrayMap,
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
            Self::CharacterSubstitution => "character_substitution",
            Self::Tokenize => "tokenize",
            Self::IntegerKey => "integer_key",
            Self::Fake => "fake",
            Self::DateShift => "date_shift",
            Self::Generalize => "generalize",
            Self::Cast => "cast",
            Self::Noise => "noise",
            Self::Constant => "constant",
            Self::JsonMask => "json_mask",
            Self::XmlMask => "xml_mask",
            Self::HtmlMask => "html_mask",
            Self::CsvMask => "csv_mask",
            Self::RegexMask => "regex_mask",
            Self::FindAndReplace => "find_and_replace",
            Self::Categorical => "categorical",
            Self::CustomCategorical => "custom_categorical",
            Self::SequentialInteger => "sequential_integer",
            Self::RandomNumber => "random_number",
            Self::RandomBoolean => "random_boolean",
            Self::RandomTimestamp => "random_timestamp",
            Self::Continuous => "continuous",
            Self::Template => "template",
            Self::Algebraic => "algebraic",
            Self::CrossTableSum => "cross_table_sum",
            Self::EventTimestamps => "event_timestamps",
            Self::Geo => "geo",
            Self::ArrayMap => "array_map",
        }
    }

    /// Returns the nested [`SemiStructuredFormat`] if this action is a nested `json_mask`,
    /// `xml_mask`, `html_mask`, or `csv_mask` rule.
    #[must_use]
    pub const fn nested_format(self) -> Option<SemiStructuredFormat> {
        match self {
            Self::JsonMask => Some(SemiStructuredFormat::Json),
            Self::XmlMask => Some(SemiStructuredFormat::Xml),
            Self::HtmlMask => Some(SemiStructuredFormat::Html),
            Self::CsvMask => Some(SemiStructuredFormat::Csv),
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
            ColumnRule::CharacterSubstitution { .. } => Self::CharacterSubstitution,
            ColumnRule::Tokenize { .. } => Self::Tokenize,
            ColumnRule::IntegerKey { .. } => Self::IntegerKey,
            ColumnRule::Fake { .. } => Self::Fake,
            ColumnRule::DateShift { .. } => Self::DateShift,
            ColumnRule::Generalize { .. } => Self::Generalize,
            ColumnRule::Cast(_) => Self::Cast,
            ColumnRule::Noise { .. } => Self::Noise,
            ColumnRule::Constant { .. } => Self::Constant,
            ColumnRule::JsonMask { .. } => Self::JsonMask,
            ColumnRule::XmlMask { .. } => Self::XmlMask,
            ColumnRule::HtmlMask { .. } => Self::HtmlMask,
            ColumnRule::CsvMask { .. } => Self::CsvMask,
            ColumnRule::RegexMask { .. } => Self::RegexMask,
            ColumnRule::FindAndReplace { .. } => Self::FindAndReplace,
            ColumnRule::Categorical { .. } => Self::Categorical,
            ColumnRule::CustomCategorical { .. } => Self::CustomCategorical,
            ColumnRule::SequentialInteger { .. } => Self::SequentialInteger,
            ColumnRule::RandomNumber { .. } => Self::RandomNumber,
            ColumnRule::RandomBoolean { .. } => Self::RandomBoolean,
            ColumnRule::RandomTimestamp { .. } => Self::RandomTimestamp,
            ColumnRule::Continuous { .. } => Self::Continuous,
            ColumnRule::Template { .. } => Self::Template,
            ColumnRule::Algebraic { .. } => Self::Algebraic,
            ColumnRule::CrossTableSum { .. } => Self::CrossTableSum,
            ColumnRule::EventTimestamps { .. } => Self::EventTimestamps,
            ColumnRule::Geo { .. } => Self::Geo,
            ColumnRule::ArrayMap { .. } => Self::ArrayMap,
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
    /// A path sub-rule attempted to use two-pass `continuous` inside a semi-structured mask.
    NestedContinuousForbidden {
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
    /// A path sub-rule attempted to use two-pass `geo` inside a semi-structured mask.
    NestedGeoForbidden {
        /// Outer semi-structured format (`Json`, `Xml`, `Html`, or `Csv`).
        outer_format: SemiStructuredFormat,
        /// Zero-based index into `path_rules`.
        index: usize,
    },
    /// A path sub-rule attempted to use `array_map` inside a semi-structured mask.
    NestedArrayMapForbidden {
        /// Outer semi-structured format (`Json`, `Xml`, `Html`, or `Csv`).
        outer_format: SemiStructuredFormat,
        /// Zero-based index into `path_rules`.
        index: usize,
    },
    /// A path sub-rule attempted to use `integer_key` inside a semi-structured mask.
    NestedIntegerKeyForbidden {
        /// Outer semi-structured format (`Json`, `Xml`, `Html`, or `Csv`).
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
        /// Zero-based index into `path_rules` or `index_rules`.
        index: usize,
        /// Disallowed leaf sub-rule action.
        action: SemiStructuredLeafAction,
    },
    /// `lower-env` forbids the `csv_mask` `default_rule` leaf action for `label`.
    LowerEnvDefaultRuleForbidden {
        /// Sensitive classification label.
        label: ClassificationLabel,
        /// Disallowed default leaf action.
        action: SemiStructuredLeafAction,
    },
    /// `csv_mask` delimiter is invalid (e.g., `\r`, `\n`, or ASCII control character other than `\t`).
    InvalidCsvDelimiter,
    /// `csv_mask` quote character is invalid (e.g., `\r`, `\n`, or ASCII control character).
    InvalidCsvQuoteChar,
    /// `csv_mask` delimiter and quote character must be distinct.
    CsvDelimiterEqualsQuote,
    /// `csv_mask` requires at least one entry in `index_rules` or a `default_rule`.
    EmptyCsvRules,
    /// `csv_mask` `index_rules` length exceeds [`MAX_CSV_INDEX_RULES`].
    TooManyCsvIndexRules {
        /// Actual number of index rules supplied.
        count: usize,
        /// Maximum permitted number of index rules ([`MAX_CSV_INDEX_RULES`]).
        max: usize,
    },
    /// A `csv_mask` index rule targets a field index >= [`MAX_CSV_FIELD_INDEX`].
    CsvFieldIndexOutOfBounds {
        /// Zero-based position in `index_rules`.
        rule_pos: usize,
        /// Out-of-bounds target field index.
        field_index: usize,
        /// Exclusive upper bound ([`MAX_CSV_FIELD_INDEX`]).
        max: usize,
    },
}

impl fmt::Display for SemiStructuredValidationError {
    #[expect(
        clippy::too_many_lines,
        reason = "exhaustive Display formatting across semi-structured validation error variants"
    )]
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
            Self::NestedContinuousForbidden {
                outer_format,
                index,
            } => {
                write!(
                    f,
                    "cannot use `continuous` inside `{}` at path_rules[{index}]; use `noise` or `random_number` instead",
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
            Self::NestedGeoForbidden {
                outer_format,
                index,
            } => {
                write!(
                    f,
                    "cannot use `geo` inside `{}` at path_rules[{index}]",
                    outer_format.rule_label()
                )
            }
            Self::NestedArrayMapForbidden {
                outer_format,
                index,
            } => {
                write!(
                    f,
                    "cannot use `array_map` inside `{}` at path_rules[{index}]",
                    outer_format.rule_label()
                )
            }
            Self::NestedIntegerKeyForbidden {
                outer_format,
                index,
            } => {
                write!(
                    f,
                    "cannot use `integer_key` inside `{}` at path_rules[{index}]",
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
            Self::LowerEnvDefaultRuleForbidden { label, action } => {
                write!(
                    f,
                    "lower-env policy forbids `{}` in `default_rule` on `{}`",
                    action.as_str(),
                    label.as_str()
                )
            }
            Self::InvalidCsvDelimiter => {
                write!(
                    f,
                    "`csv_mask` delimiter must be a single non-control character (or tab `\\t`)"
                )
            }
            Self::InvalidCsvQuoteChar => {
                write!(
                    f,
                    "`csv_mask` quote_char must be a single non-control character"
                )
            }
            Self::CsvDelimiterEqualsQuote => {
                write!(
                    f,
                    "`csv_mask` delimiter and quote_char must be different characters"
                )
            }
            Self::EmptyCsvRules => {
                write!(
                    f,
                    "`csv_mask` requires at least one entry in `index_rules` or a `default_rule`"
                )
            }
            Self::TooManyCsvIndexRules { count, max } => {
                write!(
                    f,
                    "`csv_mask` exceeds maximum of {max} index rules (got {count})"
                )
            }
            Self::CsvFieldIndexOutOfBounds {
                rule_pos,
                field_index,
                max,
            } => {
                write!(
                    f,
                    "`csv_mask` field index {field_index} at index_rules[{rule_pos}] must be < {max}"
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
        SemiStructuredFormat::Xml | SemiStructuredFormat::Html => {
            XPath::parse(path).map_err(|reason| SemiStructuredValidationError::InvalidPath {
                format,
                index,
                reason,
            })?;
        }
        SemiStructuredFormat::Csv => {
            return Err(SemiStructuredValidationError::InvalidPath {
                format,
                index,
                reason: "`csv_mask` uses zero-based `index_rules`, not path expressions".to_owned(),
            });
        }
    }

    validate_semi_structured_leaf_nesting(format, index, action)
}

/// Reject nested composite masks, `categorical`, and `template` leaf actions inside any
/// semi-structured rule (`json_mask`, `xml_mask`, `html_mask`, or `csv_mask`).
///
/// # Errors
/// Returns [`SemiStructuredValidationError`] when `action` is a forbidden nested action.
pub const fn validate_semi_structured_leaf_nesting(
    format: SemiStructuredFormat,
    index: usize,
    action: SemiStructuredLeafAction,
) -> std::result::Result<(), SemiStructuredValidationError> {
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
    if matches!(action, SemiStructuredLeafAction::Continuous) {
        return Err(SemiStructuredValidationError::NestedContinuousForbidden {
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
    if matches!(action, SemiStructuredLeafAction::Geo) {
        return Err(SemiStructuredValidationError::NestedGeoForbidden {
            outer_format: format,
            index,
        });
    }
    if matches!(action, SemiStructuredLeafAction::ArrayMap) {
        return Err(SemiStructuredValidationError::NestedArrayMapForbidden {
            outer_format: format,
            index,
        });
    }
    if matches!(action, SemiStructuredLeafAction::IntegerKey) {
        return Err(SemiStructuredValidationError::NestedIntegerKeyForbidden {
            outer_format: format,
            index,
        });
    }

    Ok(())
}

/// Validate `csv_mask` delimiter and optional quote character configuration.
///
/// # Errors
/// Returns [`SemiStructuredValidationError::InvalidCsvDelimiter`],
/// [`SemiStructuredValidationError::InvalidCsvQuoteChar`], or
/// [`SemiStructuredValidationError::CsvDelimiterEqualsQuote`].
pub const fn validate_csv_mask_config(
    delimiter: char,
    quote_char: Option<char>,
) -> std::result::Result<(), SemiStructuredValidationError> {
    if delimiter != '\t' && (delimiter.is_control() || matches!(delimiter, '\r' | '\n')) {
        return Err(SemiStructuredValidationError::InvalidCsvDelimiter);
    }
    if let Some(q) = quote_char {
        if q.is_control() || matches!(q, '\r' | '\n') {
            return Err(SemiStructuredValidationError::InvalidCsvQuoteChar);
        }
        if q == delimiter {
            return Err(SemiStructuredValidationError::CsvDelimiterEqualsQuote);
        }
    }
    Ok(())
}

/// Validate `csv_mask` rule count bounds (`index_rules` + optional `default_rule`).
///
/// # Errors
/// Returns [`SemiStructuredValidationError::EmptyCsvRules`] when `count == 0 && !has_default_rule`,
/// or [`SemiStructuredValidationError::TooManyCsvIndexRules`] when `count > MAX_CSV_INDEX_RULES`.
pub const fn validate_csv_index_rules_bounds(
    count: usize,
    has_default_rule: bool,
) -> std::result::Result<(), SemiStructuredValidationError> {
    if count == 0 && !has_default_rule {
        return Err(SemiStructuredValidationError::EmptyCsvRules);
    }
    if count > MAX_CSV_INDEX_RULES {
        return Err(SemiStructuredValidationError::TooManyCsvIndexRules {
            count,
            max: MAX_CSV_INDEX_RULES,
        });
    }
    Ok(())
}

/// Validate a single `csv_mask` index rule entry's field index bound and non-nesting.
///
/// # Errors
/// Returns [`SemiStructuredValidationError::CsvFieldIndexOutOfBounds`] or a nesting error.
pub const fn validate_csv_index_entry(
    rule_pos: usize,
    field_index: usize,
    action: SemiStructuredLeafAction,
) -> std::result::Result<(), SemiStructuredValidationError> {
    if field_index >= MAX_CSV_FIELD_INDEX {
        return Err(SemiStructuredValidationError::CsvFieldIndexOutOfBounds {
            rule_pos,
            field_index,
            max: MAX_CSV_FIELD_INDEX,
        });
    }
    validate_semi_structured_leaf_nesting(SemiStructuredFormat::Csv, rule_pos, action)
}

/// Validate `csv_mask`'s optional `default_rule` leaf action against nested composite rules.
///
/// # Errors
/// Returns a nesting [`SemiStructuredValidationError`] when `action` is forbidden.
pub const fn validate_csv_default_rule_action(
    action: SemiStructuredLeafAction,
) -> std::result::Result<(), SemiStructuredValidationError> {
    validate_semi_structured_leaf_nesting(SemiStructuredFormat::Csv, 0, action)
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

/// Validate `on_parse_error`, every [`CsvIndexMaskRule`], and optional `default_rule` in a
/// `csv_mask` rule against `lower-env` sensitivity guardrails.
///
/// Omitting `default_rule` (`None`) leaves unmapped CSV fields unmasked (equivalent to `keep`), so
/// sensitive labels that forbid `keep` (`phi.direct`, `free_text_possible_phi`, `secret`) require
/// an explicit `lower-env`-safe `default_rule` (ADR 0006 deny-by-default).
///
/// # Errors
/// Returns [`SemiStructuredValidationError::LowerEnvParseErrorFallbackForbidden`],
/// [`SemiStructuredValidationError::LowerEnvSubRuleForbidden`], or
/// [`SemiStructuredValidationError::LowerEnvDefaultRuleForbidden`] on the first violation.
pub fn validate_lower_env_csv_mask_rule(
    label: ClassificationLabel,
    index_rules: &[CsvIndexMaskRule],
    default_rule: Option<&ColumnRule>,
    on_parse_error: ParseErrorFallback,
) -> std::result::Result<(), SemiStructuredValidationError> {
    validate_lower_env_parse_error_fallback(label, on_parse_error)?;
    for (pos, index_rule) in index_rules.iter().enumerate() {
        validate_lower_env_semi_structured_sub_rule(
            label,
            pos,
            SemiStructuredLeafAction::from(index_rule.rule.as_ref()),
        )?;
    }
    let default_action = default_rule.map_or(
        SemiStructuredLeafAction::Keep,
        SemiStructuredLeafAction::from,
    );
    if is_lower_env_leaf_action_forbidden(label, default_action) {
        return Err(
            SemiStructuredValidationError::LowerEnvDefaultRuleForbidden {
                label,
                action: default_action,
            },
        );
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
        for (index, (path, action)) in valid_json.into_iter().enumerate() {
            assert_eq!(
                validate_semi_structured_path_entry(
                    SemiStructuredFormat::Json,
                    index,
                    path,
                    action
                ),
                Ok(())
            );
        }

        let valid_xml = [
            ("/record/patient/ssn", SemiStructuredLeafAction::Null),
            ("//patient/@mrn", SemiStructuredLeafAction::Tokenize),
        ];
        for (index, (path, action)) in valid_xml.into_iter().enumerate() {
            assert_eq!(
                validate_semi_structured_path_entry(SemiStructuredFormat::Xml, index, path, action),
                Ok(())
            );
        }

        assert_eq!(
            validate_semi_structured_path_entry(
                SemiStructuredFormat::Json,
                0,
                "$.ok",
                SemiStructuredLeafAction::Null
            ),
            Ok(())
        );
        assert!(matches!(
            validate_semi_structured_path_entry(
                SemiStructuredFormat::Json,
                1,
                "missing_root.ssn",
                SemiStructuredLeafAction::Null
            ),
            Err(SemiStructuredValidationError::InvalidPath {
                format: SemiStructuredFormat::Json,
                index: 1,
                ..
            })
        ));

        assert!(matches!(
            validate_semi_structured_path_entry(
                SemiStructuredFormat::Xml,
                0,
                "relative/path",
                SemiStructuredLeafAction::Null
            ),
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
                validate_semi_structured_path_entry(outer, 0, path, nested_action),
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

    #[test]
    fn csv_mask_config_and_index_rules_validation() {
        assert_eq!(validate_csv_mask_config(',', Some('"')), Ok(()));
        assert_eq!(validate_csv_mask_config('\t', None), Ok(()));
        assert_eq!(
            validate_csv_mask_config('\n', Some('"')),
            Err(SemiStructuredValidationError::InvalidCsvDelimiter)
        );
        assert_eq!(
            validate_csv_mask_config(',', Some(',')),
            Err(SemiStructuredValidationError::CsvDelimiterEqualsQuote)
        );
        assert_eq!(
            validate_csv_mask_config(',', Some('\r')),
            Err(SemiStructuredValidationError::InvalidCsvQuoteChar)
        );
        assert_eq!(
            validate_csv_index_rules_bounds(0, false),
            Err(SemiStructuredValidationError::EmptyCsvRules)
        );
        assert_eq!(validate_csv_index_rules_bounds(0, true), Ok(()));
        assert_eq!(
            validate_csv_index_rules_bounds(MAX_CSV_INDEX_RULES + 1, false),
            Err(SemiStructuredValidationError::TooManyCsvIndexRules {
                count: MAX_CSV_INDEX_RULES + 1,
                max: MAX_CSV_INDEX_RULES,
            })
        );
        assert_eq!(
            validate_csv_index_entry(0, MAX_CSV_FIELD_INDEX, SemiStructuredLeafAction::Null),
            Err(SemiStructuredValidationError::CsvFieldIndexOutOfBounds {
                rule_pos: 0,
                field_index: MAX_CSV_FIELD_INDEX,
                max: MAX_CSV_FIELD_INDEX,
            })
        );
        assert_eq!(
            validate_csv_index_entry(0, 1, SemiStructuredLeafAction::CsvMask),
            Err(SemiStructuredValidationError::NestedMaskForbidden {
                outer_format: SemiStructuredFormat::Csv,
                nested_format: SemiStructuredFormat::Csv,
                index: 0,
            })
        );
        assert_eq!(
            validate_csv_default_rule_action(SemiStructuredLeafAction::HtmlMask),
            Err(SemiStructuredValidationError::NestedMaskForbidden {
                outer_format: SemiStructuredFormat::Csv,
                nested_format: SemiStructuredFormat::Html,
                index: 0,
            })
        );
    }

    #[test]
    fn csv_mask_lower_env_guardrails() {
        let safe_rules = vec![CsvIndexMaskRule {
            index: 1,
            rule: Box::new(ColumnRule::Tokenize {
                key_ref: "k1".to_owned(),
                format_preserving: true,
            }),
        }];
        // default_rule = None (implicit keep unmapped) is rejected on phi.direct,
        // free_text_possible_phi, and secret in lower-env.
        for label in [
            ClassificationLabel::PhiDirect,
            ClassificationLabel::FreeTextPossiblePhi,
            ClassificationLabel::Secret,
        ] {
            assert_eq!(
                validate_lower_env_csv_mask_rule(
                    label,
                    &safe_rules,
                    None,
                    ParseErrorFallback::Null,
                ),
                Err(
                    SemiStructuredValidationError::LowerEnvDefaultRuleForbidden {
                        label,
                        action: SemiStructuredLeafAction::Keep,
                    }
                )
            );
            // Explicit non-keep default_rule (e.g. Null) is allowed.
            assert_eq!(
                validate_lower_env_csv_mask_rule(
                    label,
                    &safe_rules,
                    Some(&ColumnRule::Null),
                    ParseErrorFallback::Null,
                ),
                Ok(())
            );
        }
        // Non-sensitive labels still allow default_rule = None.
        assert_eq!(
            validate_lower_env_csv_mask_rule(
                ClassificationLabel::Pii,
                &safe_rules,
                None,
                ParseErrorFallback::Null,
            ),
            Ok(())
        );
        // Explicit forbidden default_rule on Direct PHI is rejected.
        assert_eq!(
            validate_lower_env_csv_mask_rule(
                ClassificationLabel::PhiDirect,
                &safe_rules,
                Some(&ColumnRule::Keep),
                ParseErrorFallback::Null,
            ),
            Err(
                SemiStructuredValidationError::LowerEnvDefaultRuleForbidden {
                    label: ClassificationLabel::PhiDirect,
                    action: SemiStructuredLeafAction::Keep,
                }
            )
        );
        // Secret rejects Redact parse_error fallback.
        assert_eq!(
            validate_lower_env_csv_mask_rule(
                ClassificationLabel::Secret,
                &safe_rules,
                Some(&ColumnRule::Null),
                ParseErrorFallback::Redact,
            ),
            Err(
                SemiStructuredValidationError::LowerEnvParseErrorFallbackForbidden {
                    label: ClassificationLabel::Secret,
                    fallback: ParseErrorFallback::Redact,
                }
            )
        );
    }

    #[test]
    fn html_mask_xpath_validation_and_nesting() {
        assert_eq!(
            validate_semi_structured_path_entry(
                SemiStructuredFormat::Html,
                0,
                "//span/@data-mrn",
                SemiStructuredLeafAction::Tokenize,
            ),
            Ok(())
        );
        assert!(matches!(
            validate_semi_structured_path_entry(
                SemiStructuredFormat::Html,
                0,
                "$.patient.mrn",
                SemiStructuredLeafAction::Null,
            ),
            Err(SemiStructuredValidationError::InvalidPath { .. })
        ));
        assert_eq!(
            validate_semi_structured_path_entry(
                SemiStructuredFormat::Html,
                0,
                "//div",
                SemiStructuredLeafAction::HtmlMask,
            ),
            Err(SemiStructuredValidationError::NestedMaskForbidden {
                outer_format: SemiStructuredFormat::Html,
                nested_format: SemiStructuredFormat::Html,
                index: 0,
            })
        );
    }

    #[test]
    fn nested_integer_key_is_rejected_for_all_semi_structured_formats() {
        for format in [
            SemiStructuredFormat::Json,
            SemiStructuredFormat::Xml,
            SemiStructuredFormat::Html,
            SemiStructuredFormat::Csv,
        ] {
            assert_eq!(
                validate_semi_structured_leaf_nesting(
                    format,
                    2,
                    SemiStructuredLeafAction::IntegerKey
                ),
                Err(SemiStructuredValidationError::NestedIntegerKeyForbidden {
                    outer_format: format,
                    index: 2,
                })
            );
        }
    }
}
