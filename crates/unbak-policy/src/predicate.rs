//! Safe recursive-descent row-predicate parser and Apache Arrow evaluator.
//!
//! Supports `=`, `!=`, `<>`, `<`, `<=`, `>`, `>=`, `AND`, `OR`, `NOT`, `IS NULL`, `IS NOT NULL`,
//! `IN (...)`, `NOT IN (...)`, and ReDoS-safe `RLIKE 'regex'` (using finite automata with strict
//! compiled size limits).

use std::collections::{BTreeSet, HashMap, HashSet};
use std::fmt;

use arrow_array::builder::BooleanBufferBuilder;
use arrow_array::{
    Array, ArrayAccessor, ArrowPrimitiveType, BooleanArray, Date32Array, Float32Array,
    Float64Array, Int8Array, Int16Array, Int32Array, Int64Array, LargeStringArray, PrimitiveArray,
    RecordBatch, StringArray, TimestampMicrosecondArray, TimestampNanosecondArray, UInt8Array,
};
use arrow_schema::{DataType, Schema, TimeUnit};
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::error::{PolicyError, Result};

/// Maximum UTF-8 byte length accepted for a single predicate expression (64 KiB).
pub const MAX_PREDICATE_BYTES: usize = 64 * 1024;

/// Maximum number of lexical tokens accepted in a single predicate expression.
pub const MAX_PREDICATE_TOKENS: usize = 1024;

/// Maximum AST nesting depth accepted by the recursive-descent parser.
pub const MAX_PREDICATE_DEPTH: usize = 64;

/// Maximum compiled NFA/DFA size (in bytes) permitted for any `RLIKE` regular expression.
pub const MAX_RLIKE_REGEX_BYTES: usize = 256 * 1024;

/// Maximum number of `RLIKE` clauses accepted in a single predicate expression.
pub const MAX_RLIKE_CLAUSES: usize = 16;

/// Comparison operator supported in row predicates.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompareOp {
    /// `=`
    Eq,
    /// `!=` or `<>`
    Ne,
    /// `<`
    Lt,
    /// `<=`
    Le,
    /// `>`
    Gt,
    /// `>=`
    Ge,
}

/// Scalar literal value parsed from a row predicate expression.
#[derive(Debug, Clone, PartialEq)]
pub enum Literal {
    /// UTF-8 string literal (`'...'`).
    String(String),
    /// Signed 64-bit integer literal.
    Int(i64),
    /// IEEE 754 64-bit floating-point literal.
    Float(f64),
    /// Boolean literal (`TRUE` / `FALSE`).
    Bool(bool),
}

/// Compiled `RLIKE` regular expression wrapper supporting `Clone` and `Debug`.
#[derive(Debug, Clone)]
pub struct CompiledRegex {
    pattern: String,
    regex: Regex,
}

impl CompiledRegex {
    fn compile(pattern: String) -> Result<Self> {
        let regex = RegexBuilder::new(&pattern)
            .size_limit(MAX_RLIKE_REGEX_BYTES)
            .dfa_size_limit(MAX_RLIKE_REGEX_BYTES)
            .build()
            .map_err(|err| PolicyError::InvalidRegex {
                reason: err.to_string(),
            })?;
        Ok(Self { pattern, regex })
    }

    /// Original pattern string.
    #[must_use]
    pub fn pattern(&self) -> &str {
        &self.pattern
    }

    /// Evaluate whether `haystack` matches the finite-automaton regex.
    #[must_use]
    pub fn is_match(&self, haystack: &str) -> bool {
        self.regex.is_match(haystack)
    }
}

/// Precompiled typed lookup representation for `IN` / `NOT IN` literal lists.
#[derive(Debug, Clone)]
enum CompiledInLookup {
    /// Empty list (only reachable via direct AST construction; parser requires non-empty lists).
    Empty,
    /// All literals are [`Literal::String`].
    Strings(HashSet<String>),
    /// All literals are [`Literal::Bool`].
    Bools { has_false: bool, has_true: bool },
    /// All literals are numeric ([`Literal::Int`] and/or [`Literal::Float`]).
    Numeric {
        /// Exact `i64` values from [`Literal::Int`] entries.
        ints: HashSet<i64>,
        /// Canonicalized non-NaN `f64::to_bits()` from [`Literal::Float`] entries only.
        /// Kept separate from `all_float_bits` so integer columns preserve exact `i64`
        /// equality for integer literals without `i64 -> f64` precision loss.
        float_only_bits: HashSet<u64>,
        /// Canonicalized non-NaN `f64::to_bits()` from both [`Literal::Float`] and
        /// `Literal::Int(i) as f64` entries for `Float32` / `Float64` columns.
        all_float_bits: HashSet<u64>,
    },
    /// List contains literals from incompatible type categories (for example string + int).
    MixedIncompatible,
}

/// Canonicalize an IEEE 754 `f64` to its lookup bit pattern:
/// - `NaN` returns `None` (never matches under IEEE 754 equality).
/// - `-0.0` and `+0.0` both canonicalize to `0.0_f64.to_bits()`.
#[inline]
fn canonical_f64_bits(v: f64) -> Option<u64> {
    if v.is_nan() {
        None
    } else if v == 0.0 {
        Some(0.0_f64.to_bits())
    } else {
        Some(v.to_bits())
    }
}

/// Compiled `IN` / `NOT IN` literal list pairing the original ordered literals (for SQL pushdown)
/// with a prebuilt typed lookup structure (for single-pass Arrow evaluation).
#[derive(Debug, Clone)]
pub struct CompiledInList {
    values: Vec<Literal>,
    lookup: Box<CompiledInLookup>,
}

impl CompiledInList {
    /// Compile a list of scalar literals into a reusable typed lookup structure.
    #[must_use]
    pub fn new(values: Vec<Literal>) -> Self {
        let lookup = Box::new(Self::build_lookup(&values));
        Self { values, lookup }
    }

    fn build_lookup(values: &[Literal]) -> CompiledInLookup {
        let Some(first) = values.first() else {
            return CompiledInLookup::Empty;
        };

        match first {
            Literal::String(_) => {
                let mut set = HashSet::with_capacity(values.len());
                for lit in values {
                    if let Literal::String(s) = lit {
                        set.insert(s.clone());
                    } else {
                        return CompiledInLookup::MixedIncompatible;
                    }
                }
                CompiledInLookup::Strings(set)
            }
            Literal::Bool(_) => {
                let mut has_false = false;
                let mut has_true = false;
                for lit in values {
                    match lit {
                        Literal::Bool(false) => has_false = true,
                        Literal::Bool(true) => has_true = true,
                        _ => return CompiledInLookup::MixedIncompatible,
                    }
                }
                CompiledInLookup::Bools {
                    has_false,
                    has_true,
                }
            }
            Literal::Int(_) | Literal::Float(_) => {
                let mut ints = HashSet::new();
                let mut float_only_bits = HashSet::new();
                let mut all_float_bits = HashSet::with_capacity(values.len());
                for lit in values {
                    match *lit {
                        Literal::Int(i) => {
                            ints.insert(i);
                            #[expect(clippy::cast_precision_loss)]
                            if let Some(bits) = canonical_f64_bits(i as f64) {
                                all_float_bits.insert(bits);
                            }
                        }
                        Literal::Float(f) => {
                            if let Some(bits) = canonical_f64_bits(f) {
                                float_only_bits.insert(bits);
                                all_float_bits.insert(bits);
                            }
                        }
                        Literal::String(_) | Literal::Bool(_) => {
                            return CompiledInLookup::MixedIncompatible;
                        }
                    }
                }
                CompiledInLookup::Numeric {
                    ints,
                    float_only_bits,
                    all_float_bits,
                }
            }
        }
    }

    /// Original ordered slice of candidate literals.
    #[must_use]
    pub fn values(&self) -> &[Literal] {
        &self.values
    }

    /// Number of candidate literals in the original list.
    #[must_use]
    pub fn len(&self) -> usize {
        self.values.len()
    }

    /// Returns `true` if the candidate literal list is empty.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.values.is_empty()
    }
}

/// Abstract syntax tree of a parsed row predicate.
#[derive(Debug, Clone)]
pub enum PredicateExpr {
    /// Logical disjunction (`a OR b`).
    Or(Box<Self>, Box<Self>),
    /// Logical conjunction (`a AND b`).
    And(Box<Self>, Box<Self>),
    /// Logical negation (`NOT a`).
    Not(Box<Self>),
    /// Binary comparison (`column <op> literal`).
    Compare {
        /// Target column name.
        column: String,
        /// Comparison operator.
        op: CompareOp,
        /// Right-hand literal.
        literal: Literal,
    },
    /// Nullity test (`column IS NULL` or `column IS NOT NULL`).
    IsNull {
        /// Target column name.
        column: String,
        /// `true` for `IS NOT NULL`, `false` for `IS NULL`.
        negated: bool,
    },
    /// Set membership test (`column IN (...)` or `column NOT IN (...)`).
    InList {
        /// Target column name.
        column: String,
        /// Precompiled non-empty list of candidate literals.
        values: CompiledInList,
        /// `true` for `NOT IN`, `false` for `IN`.
        negated: bool,
    },
    /// Regular expression match (`column RLIKE 'pattern'`).
    Rlike {
        /// Target column name.
        column: String,
        /// Size-bounded compiled regular expression.
        regex: CompiledRegex,
    },
}

impl PredicateExpr {
    /// Collect all column names referenced anywhere inside this predicate expression.
    #[must_use]
    pub fn referenced_columns(&self) -> BTreeSet<String> {
        let mut cols = BTreeSet::new();
        self.collect_columns(&mut cols);
        cols
    }

    fn collect_columns(&self, out: &mut BTreeSet<String>) {
        match self {
            Self::Or(lhs, rhs) | Self::And(lhs, rhs) => {
                lhs.collect_columns(out);
                rhs.collect_columns(out);
            }
            Self::Not(inner) => inner.collect_columns(out),
            Self::Compare { column, .. }
            | Self::IsNull { column, .. }
            | Self::InList { column, .. }
            | Self::Rlike { column, .. } => {
                out.insert(column.clone());
            }
        }
    }

    /// Bind this predicate expression to `schema`, resolving all column names to `usize` indices
    /// and validating column Arrow data types once.
    ///
    /// # Errors
    /// Returns [`PolicyError::PredicateEvaluation`] if any referenced column is missing from
    /// `schema` or has an incompatible Arrow data type for the predicate operation.
    pub fn bind(&self, schema: &Schema) -> Result<BoundPredicate> {
        let col_map = self.is_compound().then(|| build_column_map(schema));
        let expr = bind_expr(self, schema, col_map.as_ref())?;
        Ok(BoundPredicate { expr })
    }

    fn is_compound(&self) -> bool {
        match self {
            Self::Or(_, _) | Self::And(_, _) => true,
            Self::Not(inner) => inner.is_compound(),
            Self::Compare { .. }
            | Self::IsNull { .. }
            | Self::InList { .. }
            | Self::Rlike { .. } => false,
        }
    }

    /// Evaluate this predicate over `batch` using SQL three-valued logic (`Some(true)`,
    /// `Some(false)`, or `None` for `NULL`).
    ///
    /// # Errors
    /// Returns [`PolicyError::PredicateEvaluation`] if a referenced column is missing or has an
    /// incompatible Arrow data type for the comparison.
    pub fn evaluate(&self, batch: &RecordBatch) -> Result<BooleanArray> {
        let col_map = self
            .is_compound()
            .then(|| build_column_map(batch.schema_ref().as_ref()));
        self.evaluate_with_map(batch, col_map.as_ref())
    }

    fn evaluate_with_map(
        &self,
        batch: &RecordBatch,
        col_map: Option<&HashMap<&str, usize>>,
    ) -> Result<BooleanArray> {
        match self {
            Self::Or(lhs, rhs) => {
                let a = lhs.evaluate_with_map(batch, col_map)?;
                if is_all_true(&a) {
                    rhs.validate_schema(batch.schema_ref().as_ref(), col_map)?;
                    return Ok(strip_empty_nulls(a));
                }
                let b = rhs.evaluate_with_map(batch, col_map)?;
                Ok(eval_or_arrays(&a, &b))
            }
            Self::And(lhs, rhs) => {
                let a = lhs.evaluate_with_map(batch, col_map)?;
                if is_all_false(&a) {
                    rhs.validate_schema(batch.schema_ref().as_ref(), col_map)?;
                    return Ok(strip_empty_nulls(a));
                }
                let b = rhs.evaluate_with_map(batch, col_map)?;
                Ok(eval_and_arrays(&a, &b))
            }
            Self::Not(inner) => {
                let a = inner.evaluate_with_map(batch, col_map)?;
                Ok(eval_not_array(a))
            }
            Self::IsNull { column, negated } => {
                let arr = lookup_column(batch, column, col_map)?;
                Ok(eval_is_null_array(arr, *negated))
            }
            Self::Compare {
                column,
                op,
                literal,
            } => {
                let arr = lookup_column(batch, column, col_map)?;
                eval_compare_array(arr, column, *op, literal)
            }
            Self::InList {
                column,
                values,
                negated,
            } => {
                let arr = lookup_column(batch, column, col_map)?;
                eval_in_list_array(arr, column, values, *negated)
            }
            Self::Rlike { column, regex } => {
                let arr = lookup_column(batch, column, col_map)?;
                eval_rlike_array(arr, column, regex)
            }
        }
    }

    fn validate_schema(
        &self,
        schema: &Schema,
        col_map: Option<&HashMap<&str, usize>>,
    ) -> Result<()> {
        match self {
            Self::Or(lhs, rhs) | Self::And(lhs, rhs) => {
                lhs.validate_schema(schema, col_map)?;
                rhs.validate_schema(schema, col_map)
            }
            Self::Not(inner) => inner.validate_schema(schema, col_map),
            Self::IsNull { column, .. } => {
                let _ = resolve_schema_index(schema, column, col_map)?;
                Ok(())
            }
            Self::Compare {
                column,
                op,
                literal,
            } => {
                let idx = resolve_schema_index(schema, column, col_map)?;
                let dt = schema.field(idx).data_type();
                let _ = bind_compare(idx, column, dt, *op, literal)?;
                Ok(())
            }
            Self::InList { column, values, .. } => {
                let idx = resolve_schema_index(schema, column, col_map)?;
                let dt = schema.field(idx).data_type();
                validate_in_list_type(column, dt, &values.lookup)
            }
            Self::Rlike { column, .. } => {
                let idx = resolve_schema_index(schema, column, col_map)?;
                let dt = schema.field(idx).data_type();
                validate_rlike_type(column, dt)?;
                Ok(())
            }
        }
    }

    /// Evaluate this predicate into a non-null boolean mask where SQL `NULL` collapses to `false`.
    ///
    /// # Errors
    /// Returns [`PolicyError::PredicateEvaluation`] on missing or incompatible columns.
    pub fn evaluate_mask(&self, batch: &RecordBatch) -> Result<BooleanArray> {
        let tri = self.evaluate(batch)?;
        Ok(collapse_nulls_to_false(tri))
    }
}

/// Schema-bound row predicate with pre-resolved column indices, validated Arrow data types,
/// and pre-computed narrow-integer comparison targets.
///
/// Created once per Arrow [`Schema`] via [`RowPredicate::bind`] or [`PredicateExpr::bind`] and
/// reused across batches to avoid repeated schema scans and type dispatch.
#[derive(Debug, Clone)]
pub struct BoundPredicate {
    expr: BoundPredicateExpr,
}

impl BoundPredicate {
    /// Evaluate this bound predicate over `batch` using SQL three-valued logic (`Some(true)`,
    /// `Some(false)`, or `None` for `NULL`).
    ///
    /// # Errors
    /// Returns [`PolicyError::PredicateEvaluation`] if `batch` does not match the bound schema
    /// (for example, an out-of-bounds column index or unexpected runtime array type).
    pub fn evaluate(&self, batch: &RecordBatch) -> Result<BooleanArray> {
        self.expr.evaluate(batch)
    }

    /// Evaluate this bound predicate into a non-null boolean match mask (`NULL` collapsed to
    /// `false`).
    ///
    /// # Errors
    /// Returns [`PolicyError::PredicateEvaluation`] if `batch` does not match the bound schema.
    pub fn evaluate_mask(&self, batch: &RecordBatch) -> Result<BooleanArray> {
        let tri = self.evaluate(batch)?;
        Ok(collapse_nulls_to_false(tri))
    }
}

fn collapse_nulls_to_false(tri: BooleanArray) -> BooleanArray {
    if tri.null_count() == 0 {
        if tri.nulls().is_none() {
            return tri;
        }
        return BooleanArray::new(tri.values().clone(), None);
    }
    if let Some(nulls) = tri.nulls() {
        return BooleanArray::new(tri.values() & nulls.inner(), None);
    }
    tri
}

/// Validated, serializable row predicate pairing its canonical source expression with its parsed
/// [`PredicateExpr`] AST.
#[derive(Debug, Clone)]
pub struct RowPredicate {
    source: String,
    expr: PredicateExpr,
}

impl RowPredicate {
    /// Parse and validate a SQL-like row predicate expression.
    ///
    /// # Errors
    /// Returns [`PolicyError::InvalidPredicate`] or [`PolicyError::InvalidRegex`] if parsing or
    /// regex compilation fails.
    pub fn parse(expression: impl Into<String>) -> Result<Self> {
        let source = expression.into();
        if source.len() > MAX_PREDICATE_BYTES {
            return Err(PolicyError::InvalidPredicate {
                reason: format!("predicate exceeds maximum byte length ({MAX_PREDICATE_BYTES})"),
            });
        }
        let tokens = tokenize(&source)?;
        let mut parser = Parser::new(&tokens);
        let expr = parser.parse_or(0)?;
        if !parser.is_eof() {
            return Err(PolicyError::InvalidPredicate {
                reason: "unexpected trailing tokens after expression".to_owned(),
            });
        }
        Ok(Self { source, expr })
    }

    /// Borrow the original expression string.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.source
    }

    /// Borrow the parsed [`PredicateExpr`] AST.
    #[must_use]
    pub fn expr(&self) -> &PredicateExpr {
        &self.expr
    }

    /// Collect all column names referenced by this predicate.
    #[must_use]
    pub fn referenced_columns(&self) -> BTreeSet<String> {
        self.expr.referenced_columns()
    }

    /// Bind this predicate to `schema`, resolving all column indices and validating Arrow column
    /// types once for repeated batch evaluation.
    ///
    /// # Errors
    /// Returns [`PolicyError::PredicateEvaluation`] if any referenced column is missing from
    /// `schema` or has an incompatible Arrow data type.
    pub fn bind(&self, schema: &Schema) -> Result<BoundPredicate> {
        self.expr.bind(schema)
    }

    /// Evaluate using SQL three-valued logic.
    ///
    /// # Errors
    /// Returns [`PolicyError::PredicateEvaluation`] on missing or incompatible columns.
    pub fn evaluate(&self, batch: &RecordBatch) -> Result<BooleanArray> {
        self.expr.evaluate(batch)
    }

    /// Evaluate into a non-null boolean match mask (`NULL` treated as `false`).
    ///
    /// # Errors
    /// Returns [`PolicyError::PredicateEvaluation`] on missing or incompatible columns.
    pub fn evaluate_mask(&self, batch: &RecordBatch) -> Result<BooleanArray> {
        self.expr.evaluate_mask(batch)
    }
}

impl PartialEq for RowPredicate {
    fn eq(&self, other: &Self) -> bool {
        self.source == other.source
    }
}

impl Eq for RowPredicate {}

impl fmt::Display for RowPredicate {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.source)
    }
}

impl Serialize for RowPredicate {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.source)
    }
}

impl<'de> Deserialize<'de> for RowPredicate {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        let s = String::deserialize(deserializer)?;
        Self::parse(s).map_err(serde::de::Error::custom)
    }
}

// ---------------------------------------------------------------------------
// Lexer & Recursive-Descent Parser
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
enum Token {
    Ident(String),
    StringLit(String),
    IntLit(i64),
    FloatLit(f64),
    LParen,
    RParen,
    Comma,
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
    And,
    Or,
    Not,
    Is,
    Null,
    In,
    Rlike,
    True,
    False,
}

fn read_word(input: &str, start: usize) -> (Token, usize) {
    let bytes = input.as_bytes();
    let mut i = start + 1;
    while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
        i += 1;
    }
    let word = &input[start..i];
    let tok = match word.to_ascii_uppercase().as_str() {
        "AND" => Token::And,
        "OR" => Token::Or,
        "NOT" => Token::Not,
        "IS" => Token::Is,
        "NULL" => Token::Null,
        "IN" => Token::In,
        "RLIKE" => Token::Rlike,
        "TRUE" => Token::True,
        "FALSE" => Token::False,
        _ => Token::Ident(word.to_owned()),
    };
    (tok, i)
}

fn tokenize(input: &str) -> Result<Vec<Token>> {
    let bytes = input.as_bytes();
    let mut i = 0_usize;
    let mut tokens = Vec::new();

    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if tokens.len() >= MAX_PREDICATE_TOKENS {
            return Err(PolicyError::InvalidPredicate {
                reason: format!("predicate exceeds maximum token limit ({MAX_PREDICATE_TOKENS})"),
            });
        }

        let (tok, next_i) = match b {
            b'(' => (Token::LParen, i + 1),
            b')' => (Token::RParen, i + 1),
            b',' => (Token::Comma, i + 1),
            b'=' => (Token::Eq, i + 1),
            b'!' if bytes.get(i + 1) == Some(&b'=') => (Token::Ne, i + 2),
            b'!' => {
                return Err(PolicyError::InvalidPredicate {
                    reason: format!("unexpected `!` at byte {i}; expected `!=`"),
                });
            }
            b'<' => match bytes.get(i + 1) {
                Some(b'=') => (Token::Le, i + 2),
                Some(b'>') => (Token::Ne, i + 2),
                _ => (Token::Lt, i + 1),
            },
            b'>' if bytes.get(i + 1) == Some(&b'=') => (Token::Ge, i + 2),
            b'>' => (Token::Gt, i + 1),
            b'\'' => {
                let (s, end) = read_quoted(input, i, '\'')?;
                (Token::StringLit(s), end)
            }
            b'"' => {
                let (ident, end) = read_quoted(input, i, '"')?;
                if ident.is_empty() {
                    return Err(PolicyError::InvalidPredicate {
                        reason: "empty quoted column identifier".to_owned(),
                    });
                }
                (Token::Ident(ident), end)
            }
            b'-' | b'0'..=b'9' => read_number(input, i)?,
            b'a'..=b'z' | b'A'..=b'Z' | b'_' => read_word(input, i),
            _ => {
                return Err(PolicyError::InvalidPredicate {
                    reason: format!("unexpected character at byte {i}"),
                });
            }
        };
        tokens.push(tok);
        i = next_i;
    }

    if tokens.is_empty() {
        return Err(PolicyError::InvalidPredicate {
            reason: "predicate expression must not be empty".to_owned(),
        });
    }
    Ok(tokens)
}

fn read_quoted(input: &str, start: usize, quote: char) -> Result<(String, usize)> {
    let mut out = String::new();
    let rest = input
        .get(start + 1..)
        .ok_or_else(|| PolicyError::InvalidPredicate {
            reason: "unterminated quoted literal".to_owned(),
        })?;
    let mut chars = rest.char_indices().peekable();
    while let Some((offset, ch)) = chars.next() {
        if ch == quote {
            if let Some(&(_, next_ch)) = chars.peek()
                && next_ch == quote
            {
                let _ = chars.next();
                out.push(quote);
                continue;
            }
            return Ok((out, start + 1 + offset + ch.len_utf8()));
        }
        out.push(ch);
    }
    Err(PolicyError::InvalidPredicate {
        reason: "unterminated quoted literal".to_owned(),
    })
}

fn read_number(input: &str, start: usize) -> Result<(Token, usize)> {
    let bytes = input.as_bytes();
    let mut i = start;
    if bytes.get(i) == Some(&b'-') {
        i += 1;
    }
    let digits_start = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i == digits_start {
        return Err(PolicyError::InvalidPredicate {
            reason: format!("expected digits after `-` at byte {start}"),
        });
    }
    let mut is_float = false;
    if bytes.get(i) == Some(&b'.') {
        is_float = true;
        i += 1;
        let frac_start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == frac_start {
            return Err(PolicyError::InvalidPredicate {
                reason: format!("expected fractional digits after `.` at byte {start}"),
            });
        }
    }
    let slice = &input[start..i];
    if is_float {
        let val = slice
            .parse::<f64>()
            .map_err(|_| PolicyError::InvalidPredicate {
                reason: format!("invalid floating-point literal at byte {start}"),
            })?;
        Ok((Token::FloatLit(val), i))
    } else {
        let val = slice
            .parse::<i64>()
            .map_err(|_| PolicyError::InvalidPredicate {
                reason: format!("invalid 64-bit integer literal at byte {start}"),
            })?;
        Ok((Token::IntLit(val), i))
    }
}

struct Parser<'a> {
    tokens: &'a [Token],
    pos: usize,
    rlike_clauses: usize,
}

impl<'a> Parser<'a> {
    fn new(tokens: &'a [Token]) -> Self {
        Self {
            tokens,
            pos: 0,
            rlike_clauses: 0,
        }
    }

    fn is_eof(&self) -> bool {
        self.pos >= self.tokens.len()
    }

    fn peek(&self) -> Option<&'a Token> {
        self.tokens.get(self.pos)
    }

    fn next(&mut self) -> Option<&'a Token> {
        let tok = self.tokens.get(self.pos)?;
        self.pos += 1;
        Some(tok)
    }

    fn check_depth(depth: usize) -> Result<()> {
        if depth > MAX_PREDICATE_DEPTH {
            return Err(PolicyError::InvalidPredicate {
                reason: format!("predicate exceeds maximum nesting depth ({MAX_PREDICATE_DEPTH})"),
            });
        }
        Ok(())
    }

    fn parse_or(&mut self, depth: usize) -> Result<PredicateExpr> {
        Self::check_depth(depth)?;
        let mut lhs = self.parse_and(depth + 1)?;
        while matches!(self.peek(), Some(Token::Or)) {
            let _ = self.next();
            let rhs = self.parse_and(depth + 1)?;
            lhs = PredicateExpr::Or(Box::new(lhs), Box::new(rhs));
        }
        Ok(lhs)
    }

    fn parse_and(&mut self, depth: usize) -> Result<PredicateExpr> {
        Self::check_depth(depth)?;
        let mut lhs = self.parse_not(depth + 1)?;
        while matches!(self.peek(), Some(Token::And)) {
            let _ = self.next();
            let rhs = self.parse_not(depth + 1)?;
            lhs = PredicateExpr::And(Box::new(lhs), Box::new(rhs));
        }
        Ok(lhs)
    }

    fn parse_not(&mut self, depth: usize) -> Result<PredicateExpr> {
        Self::check_depth(depth)?;
        if matches!(self.peek(), Some(Token::Not)) {
            let _ = self.next();
            let inner = self.parse_not(depth + 1)?;
            return Ok(PredicateExpr::Not(Box::new(inner)));
        }
        self.parse_primary(depth + 1)
    }

    fn parse_primary(&mut self, depth: usize) -> Result<PredicateExpr> {
        Self::check_depth(depth)?;
        if matches!(self.peek(), Some(Token::LParen)) {
            let _ = self.next();
            let inner = self.parse_or(depth + 1)?;
            if !matches!(self.next(), Some(Token::RParen)) {
                return Err(PolicyError::InvalidPredicate {
                    reason: "missing closing `)`".to_owned(),
                });
            }
            return Ok(inner);
        }
        self.parse_comparison()
    }

    fn parse_comparison(&mut self) -> Result<PredicateExpr> {
        let column = match self.next() {
            Some(Token::Ident(name)) => name.clone(),
            _ => {
                return Err(PolicyError::InvalidPredicate {
                    reason: "expected column identifier".to_owned(),
                });
            }
        };

        match self.next() {
            Some(Token::Is) => {
                let negated = if matches!(self.peek(), Some(Token::Not)) {
                    let _ = self.next();
                    true
                } else {
                    false
                };
                if !matches!(self.next(), Some(Token::Null)) {
                    return Err(PolicyError::InvalidPredicate {
                        reason: "expected `NULL` after `IS`".to_owned(),
                    });
                }
                Ok(PredicateExpr::IsNull { column, negated })
            }
            Some(Token::Not) => {
                if !matches!(self.next(), Some(Token::In)) {
                    return Err(PolicyError::InvalidPredicate {
                        reason: "expected `IN` after column `NOT`".to_owned(),
                    });
                }
                let values = self.parse_in_list()?;
                Ok(PredicateExpr::InList {
                    column,
                    values,
                    negated: true,
                })
            }
            Some(Token::In) => {
                let values = self.parse_in_list()?;
                Ok(PredicateExpr::InList {
                    column,
                    values,
                    negated: false,
                })
            }
            Some(Token::Rlike) => match self.next() {
                Some(Token::StringLit(pattern)) => {
                    if self.rlike_clauses >= MAX_RLIKE_CLAUSES {
                        return Err(PolicyError::InvalidPredicate {
                            reason: format!(
                                "predicate exceeds maximum RLIKE clause count ({MAX_RLIKE_CLAUSES})"
                            ),
                        });
                    }
                    self.rlike_clauses += 1;
                    let regex = CompiledRegex::compile(pattern.clone())?;
                    Ok(PredicateExpr::Rlike { column, regex })
                }
                _ => Err(PolicyError::InvalidPredicate {
                    reason: "expected string regex literal after `RLIKE`".to_owned(),
                }),
            },
            Some(Token::Eq) => self.finish_compare(column, CompareOp::Eq),
            Some(Token::Ne) => self.finish_compare(column, CompareOp::Ne),
            Some(Token::Lt) => self.finish_compare(column, CompareOp::Lt),
            Some(Token::Le) => self.finish_compare(column, CompareOp::Le),
            Some(Token::Gt) => self.finish_compare(column, CompareOp::Gt),
            Some(Token::Ge) => self.finish_compare(column, CompareOp::Ge),
            _ => Err(PolicyError::InvalidPredicate {
                reason: format!(
                    "expected comparison operator (`=`, `!=`, `<`, `<=`, `>`, `>=`, `IS [NOT] NULL`, `[NOT] IN`, `RLIKE`) after column `{column}`"
                ),
            }),
        }
    }

    fn finish_compare(&mut self, column: String, op: CompareOp) -> Result<PredicateExpr> {
        let literal = self.parse_literal()?;
        Ok(PredicateExpr::Compare {
            column,
            op,
            literal,
        })
    }

    fn parse_in_list(&mut self) -> Result<CompiledInList> {
        if !matches!(self.next(), Some(Token::LParen)) {
            return Err(PolicyError::InvalidPredicate {
                reason: "expected `(` after `IN`".to_owned(),
            });
        }
        let mut values = Vec::new();
        loop {
            values.push(self.parse_literal()?);
            match self.next() {
                Some(Token::Comma) => {}
                Some(Token::RParen) => break,
                _ => {
                    return Err(PolicyError::InvalidPredicate {
                        reason: "expected `,` or `)` in `IN (...)` list".to_owned(),
                    });
                }
            }
        }
        Ok(CompiledInList::new(values))
    }

    fn parse_literal(&mut self) -> Result<Literal> {
        match self.next() {
            Some(Token::StringLit(s)) => Ok(Literal::String(s.clone())),
            Some(Token::IntLit(v)) => Ok(Literal::Int(*v)),
            Some(Token::FloatLit(v)) => Ok(Literal::Float(*v)),
            Some(Token::True) => Ok(Literal::Bool(true)),
            Some(Token::False) => Ok(Literal::Bool(false)),
            _ => Err(PolicyError::InvalidPredicate {
                reason: "expected scalar literal (string, number, or boolean)".to_owned(),
            }),
        }
    }
}

// ---------------------------------------------------------------------------
// Arrow RecordBatch Evaluator & Schema-Bound Execution Plan
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
enum BoundPredicateExpr {
    Or(Box<Self>, Box<Self>),
    And(Box<Self>, Box<Self>),
    Not(Box<Self>),
    IsNull {
        column_index: usize,
        column_name: String,
        negated: bool,
    },
    Compare(BoundCompare),
    InList {
        column_index: usize,
        column_name: String,
        column_type: BoundInListType,
        values: CompiledInList,
        negated: bool,
    },
    Rlike {
        column_index: usize,
        column_name: String,
        is_large: bool,
        regex: CompiledRegex,
    },
}

#[derive(Debug, Clone, Copy)]
enum NarrowIntTarget<T> {
    InRange(T),
    Const(bool),
    Float(f64),
}

#[derive(Debug, Clone, Copy)]
enum Int64Target {
    Int(i64),
    Float(f64),
}

#[derive(Debug, Clone)]
struct BoundCompare {
    column_index: usize,
    column_name: String,
    op: CompareOp,
    target: BoundCompareTarget,
}

#[derive(Debug, Clone)]
enum BoundCompareTarget {
    Utf8(String),
    LargeUtf8(String),
    Boolean(bool),
    Int8(NarrowIntTarget<i8>),
    Int16(NarrowIntTarget<i16>),
    Int32(NarrowIntTarget<i32>),
    Int64(Int64Target),
    UInt8(NarrowIntTarget<u8>),
    Date32(NarrowIntTarget<i32>),
    TimestampMicrosecond(Int64Target),
    TimestampNanosecond(Int64Target),
    Float32(f64),
    Float64(f64),
}

#[derive(Debug, Clone, Copy)]
enum BoundInListType {
    Utf8,
    LargeUtf8,
    Boolean,
    Int8,
    Int16,
    Int32,
    Int64,
    UInt8,
    Date32,
    TimestampMicrosecond,
    TimestampNanosecond,
    Float32,
    Float64,
}

impl BoundPredicateExpr {
    fn evaluate(&self, batch: &RecordBatch) -> Result<BooleanArray> {
        match self {
            Self::Or(lhs, rhs) => {
                let a = lhs.evaluate(batch)?;
                if is_all_true(&a) {
                    return Ok(strip_empty_nulls(a));
                }
                let b = rhs.evaluate(batch)?;
                Ok(eval_or_arrays(&a, &b))
            }
            Self::And(lhs, rhs) => {
                let a = lhs.evaluate(batch)?;
                if is_all_false(&a) {
                    return Ok(strip_empty_nulls(a));
                }
                let b = rhs.evaluate(batch)?;
                Ok(eval_and_arrays(&a, &b))
            }
            Self::Not(inner) => {
                let a = inner.evaluate(batch)?;
                Ok(eval_not_array(a))
            }
            Self::IsNull {
                column_index,
                column_name,
                negated,
            } => {
                let arr = batch_column(batch, *column_index, column_name)?;
                Ok(eval_is_null_array(arr, *negated))
            }
            Self::Compare(cmp) => cmp.evaluate(batch),
            Self::InList {
                column_index,
                column_name,
                column_type,
                values,
                negated,
            } => {
                let arr = batch_column(batch, *column_index, column_name)?;
                eval_bound_in_list(arr, column_name, *column_type, values, *negated)
            }
            Self::Rlike {
                column_index,
                column_name,
                is_large,
                regex,
            } => {
                let arr = batch_column(batch, *column_index, column_name)?;
                if *is_large {
                    let typed = downcast::<LargeStringArray>(arr, column_name)?;
                    Ok(BooleanArray::from_unary(typed, |v| regex.is_match(v)))
                } else {
                    let typed = downcast::<StringArray>(arr, column_name)?;
                    Ok(BooleanArray::from_unary(typed, |v| regex.is_match(v)))
                }
            }
        }
    }
}

impl BoundCompare {
    fn evaluate(&self, batch: &RecordBatch) -> Result<BooleanArray> {
        let arr = batch_column(batch, self.column_index, &self.column_name)?;
        let col = self.column_name.as_str();
        let op = self.op;
        match &self.target {
            BoundCompareTarget::Utf8(target) => {
                Ok(eval_str_cmp(downcast::<StringArray>(arr, col)?, op, target))
            }
            BoundCompareTarget::LargeUtf8(target) => Ok(eval_str_cmp(
                downcast::<LargeStringArray>(arr, col)?,
                op,
                target,
            )),
            BoundCompareTarget::Boolean(target) => Ok(eval_bool_cmp(
                downcast::<BooleanArray>(arr, col)?,
                op,
                *target,
            )),
            BoundCompareTarget::Int8(target) => Ok(eval_narrow_int_target(
                downcast::<Int8Array>(arr, col)?,
                op,
                *target,
                f64::from,
            )),
            BoundCompareTarget::Int16(target) => Ok(eval_narrow_int_target(
                downcast::<Int16Array>(arr, col)?,
                op,
                *target,
                f64::from,
            )),
            BoundCompareTarget::Int32(target) => Ok(eval_narrow_int_target(
                downcast::<Int32Array>(arr, col)?,
                op,
                *target,
                f64::from,
            )),
            BoundCompareTarget::Int64(target) => Ok(eval_i64_target(
                downcast::<Int64Array>(arr, col)?,
                op,
                *target,
            )),
            BoundCompareTarget::UInt8(target) => Ok(eval_narrow_int_target(
                downcast::<UInt8Array>(arr, col)?,
                op,
                *target,
                f64::from,
            )),
            BoundCompareTarget::Date32(target) => Ok(eval_narrow_int_target(
                downcast::<Date32Array>(arr, col)?,
                op,
                *target,
                f64::from,
            )),
            BoundCompareTarget::TimestampMicrosecond(target) => Ok(eval_i64_target(
                downcast::<TimestampMicrosecondArray>(arr, col)?,
                op,
                *target,
            )),
            BoundCompareTarget::TimestampNanosecond(target) => Ok(eval_i64_target(
                downcast::<TimestampNanosecondArray>(arr, col)?,
                op,
                *target,
            )),
            BoundCompareTarget::Float32(target) => Ok(eval_float_cmp(
                downcast::<Float32Array>(arr, col)?,
                op,
                *target,
                f64::from,
            )),
            BoundCompareTarget::Float64(target) => Ok(eval_float_cmp(
                downcast::<Float64Array>(arr, col)?,
                op,
                *target,
                |v| v,
            )),
        }
    }
}

fn build_column_map(schema: &Schema) -> HashMap<&str, usize> {
    let mut map = HashMap::with_capacity(schema.fields().len());
    for (idx, field) in schema.fields().iter().enumerate() {
        map.entry(field.name().as_str()).or_insert(idx);
    }
    map
}

fn resolve_schema_index(
    schema: &Schema,
    column: &str,
    col_map: Option<&HashMap<&str, usize>>,
) -> Result<usize> {
    if let Some(map) = col_map {
        map.get(column)
            .copied()
            .ok_or_else(|| PolicyError::PredicateEvaluation {
                column: column.to_owned(),
                reason: "column not present in input batch".to_owned(),
            })
    } else {
        schema
            .index_of(column)
            .map_err(|_| PolicyError::PredicateEvaluation {
                column: column.to_owned(),
                reason: "column not present in input batch".to_owned(),
            })
    }
}

fn lookup_column<'a>(
    batch: &'a RecordBatch,
    column: &str,
    col_map: Option<&HashMap<&str, usize>>,
) -> Result<&'a dyn Array> {
    let idx = resolve_schema_index(batch.schema_ref().as_ref(), column, col_map)?;
    batch_column(batch, idx, column)
}

fn batch_column<'a>(batch: &'a RecordBatch, idx: usize, column: &str) -> Result<&'a dyn Array> {
    batch
        .columns()
        .get(idx)
        .map(AsRef::as_ref)
        .ok_or_else(|| PolicyError::PredicateEvaluation {
            column: column.to_owned(),
            reason: "column index out of bounds for input batch".to_owned(),
        })
}

fn bind_expr(
    expr: &PredicateExpr,
    schema: &Schema,
    col_map: Option<&HashMap<&str, usize>>,
) -> Result<BoundPredicateExpr> {
    match expr {
        PredicateExpr::Or(lhs, rhs) => Ok(BoundPredicateExpr::Or(
            Box::new(bind_expr(lhs, schema, col_map)?),
            Box::new(bind_expr(rhs, schema, col_map)?),
        )),
        PredicateExpr::And(lhs, rhs) => Ok(BoundPredicateExpr::And(
            Box::new(bind_expr(lhs, schema, col_map)?),
            Box::new(bind_expr(rhs, schema, col_map)?),
        )),
        PredicateExpr::Not(inner) => Ok(BoundPredicateExpr::Not(Box::new(bind_expr(
            inner, schema, col_map,
        )?))),
        PredicateExpr::IsNull { column, negated } => {
            let column_index = resolve_schema_index(schema, column, col_map)?;
            Ok(BoundPredicateExpr::IsNull {
                column_index,
                column_name: column.clone(),
                negated: *negated,
            })
        }
        PredicateExpr::Compare {
            column,
            op,
            literal,
        } => {
            let column_index = resolve_schema_index(schema, column, col_map)?;
            let dt = schema.field(column_index).data_type();
            Ok(BoundPredicateExpr::Compare(bind_compare(
                column_index,
                column,
                dt,
                *op,
                literal,
            )?))
        }
        PredicateExpr::InList {
            column,
            values,
            negated,
        } => {
            let column_index = resolve_schema_index(schema, column, col_map)?;
            let dt = schema.field(column_index).data_type();
            let column_type = bind_in_list_type(column, dt, &values.lookup)?;
            Ok(BoundPredicateExpr::InList {
                column_index,
                column_name: column.clone(),
                column_type,
                values: values.clone(),
                negated: *negated,
            })
        }
        PredicateExpr::Rlike { column, regex } => {
            let column_index = resolve_schema_index(schema, column, col_map)?;
            let dt = schema.field(column_index).data_type();
            let is_large = validate_rlike_type(column, dt)?;
            Ok(BoundPredicateExpr::Rlike {
                column_index,
                column_name: column.clone(),
                is_large,
                regex: regex.clone(),
            })
        }
    }
}

fn validate_rlike_type(column: &str, data_type: &DataType) -> Result<bool> {
    match data_type {
        DataType::Utf8 => Ok(false),
        DataType::LargeUtf8 => Ok(true),
        other => Err(PolicyError::PredicateEvaluation {
            column: column.to_owned(),
            reason: format!("RLIKE requires a UTF-8 column, got {other:?}"),
        }),
    }
}

fn resolve_narrow_int_target<T>(
    column: &str,
    op: CompareOp,
    literal: &Literal,
    min: i64,
) -> Result<NarrowIntTarget<T>>
where
    T: TryFrom<i64>,
{
    match *literal {
        Literal::Int(target) => {
            if let Ok(narrow) = T::try_from(target) {
                Ok(NarrowIntTarget::InRange(narrow))
            } else if target < min {
                Ok(NarrowIntTarget::Const(matches!(
                    op,
                    CompareOp::Ne | CompareOp::Gt | CompareOp::Ge
                )))
            } else {
                Ok(NarrowIntTarget::Const(matches!(
                    op,
                    CompareOp::Ne | CompareOp::Lt | CompareOp::Le
                )))
            }
        }
        Literal::Float(target) => Ok(NarrowIntTarget::Float(target)),
        _ => Err(PolicyError::PredicateEvaluation {
            column: column.to_owned(),
            reason: "numeric column requires numeric literal".to_owned(),
        }),
    }
}

fn resolve_i64_target(column: &str, literal: &Literal) -> Result<Int64Target> {
    match *literal {
        Literal::Int(target) => Ok(Int64Target::Int(target)),
        Literal::Float(target) => Ok(Int64Target::Float(target)),
        _ => Err(PolicyError::PredicateEvaluation {
            column: column.to_owned(),
            reason: "numeric column requires numeric literal".to_owned(),
        }),
    }
}

fn bind_compare(
    column_index: usize,
    column: &str,
    data_type: &DataType,
    op: CompareOp,
    literal: &Literal,
) -> Result<BoundCompare> {
    let target = match data_type {
        DataType::Utf8 => BoundCompareTarget::Utf8(expect_str(column, literal)?.to_owned()),
        DataType::LargeUtf8 => {
            BoundCompareTarget::LargeUtf8(expect_str(column, literal)?.to_owned())
        }
        DataType::Boolean => BoundCompareTarget::Boolean(expect_bool(column, literal)?),
        DataType::Int8 => BoundCompareTarget::Int8(resolve_narrow_int_target::<i8>(
            column,
            op,
            literal,
            i64::from(i8::MIN),
        )?),
        DataType::Int16 => BoundCompareTarget::Int16(resolve_narrow_int_target::<i16>(
            column,
            op,
            literal,
            i64::from(i16::MIN),
        )?),
        DataType::Int32 => BoundCompareTarget::Int32(resolve_narrow_int_target::<i32>(
            column,
            op,
            literal,
            i64::from(i32::MIN),
        )?),
        DataType::Int64 => BoundCompareTarget::Int64(resolve_i64_target(column, literal)?),
        DataType::UInt8 => BoundCompareTarget::UInt8(resolve_narrow_int_target::<u8>(
            column,
            op,
            literal,
            i64::from(u8::MIN),
        )?),
        DataType::Date32 => BoundCompareTarget::Date32(resolve_narrow_int_target::<i32>(
            column,
            op,
            literal,
            i64::from(i32::MIN),
        )?),
        DataType::Timestamp(TimeUnit::Microsecond, None) => {
            BoundCompareTarget::TimestampMicrosecond(resolve_i64_target(column, literal)?)
        }
        DataType::Timestamp(TimeUnit::Nanosecond, None) => {
            BoundCompareTarget::TimestampNanosecond(resolve_i64_target(column, literal)?)
        }
        DataType::Float32 => BoundCompareTarget::Float32(expect_float(column, literal)?),
        DataType::Float64 => BoundCompareTarget::Float64(expect_float(column, literal)?),
        other => {
            return Err(PolicyError::PredicateEvaluation {
                column: column.to_owned(),
                reason: format!("unsupported column type {other:?} in predicate comparison"),
            });
        }
    };
    Ok(BoundCompare {
        column_index,
        column_name: column.to_owned(),
        op,
        target,
    })
}

fn bind_in_list_type(
    column: &str,
    data_type: &DataType,
    lookup: &CompiledInLookup,
) -> Result<BoundInListType> {
    let col_type = match data_type {
        DataType::Utf8 => {
            let _ = expect_str_lookup(column, lookup)?;
            BoundInListType::Utf8
        }
        DataType::LargeUtf8 => {
            let _ = expect_str_lookup(column, lookup)?;
            BoundInListType::LargeUtf8
        }
        DataType::Boolean => {
            let _ = expect_bool_lookup(column, lookup)?;
            BoundInListType::Boolean
        }
        DataType::Int8 => {
            expect_numeric_lookup(column, lookup)?;
            BoundInListType::Int8
        }
        DataType::Int16 => {
            expect_numeric_lookup(column, lookup)?;
            BoundInListType::Int16
        }
        DataType::Int32 => {
            expect_numeric_lookup(column, lookup)?;
            BoundInListType::Int32
        }
        DataType::Int64 => {
            expect_numeric_lookup(column, lookup)?;
            BoundInListType::Int64
        }
        DataType::UInt8 => {
            expect_numeric_lookup(column, lookup)?;
            BoundInListType::UInt8
        }
        DataType::Date32 => {
            expect_numeric_lookup(column, lookup)?;
            BoundInListType::Date32
        }
        DataType::Timestamp(TimeUnit::Microsecond, None) => {
            expect_numeric_lookup(column, lookup)?;
            BoundInListType::TimestampMicrosecond
        }
        DataType::Timestamp(TimeUnit::Nanosecond, None) => {
            expect_numeric_lookup(column, lookup)?;
            BoundInListType::TimestampNanosecond
        }
        DataType::Float32 => {
            let _ = expect_float_lookup(column, lookup)?;
            BoundInListType::Float32
        }
        DataType::Float64 => {
            let _ = expect_float_lookup(column, lookup)?;
            BoundInListType::Float64
        }
        other => {
            return Err(PolicyError::PredicateEvaluation {
                column: column.to_owned(),
                reason: format!("unsupported column type {other:?} in predicate comparison"),
            });
        }
    };
    Ok(col_type)
}

fn validate_in_list_type(
    column: &str,
    data_type: &DataType,
    lookup: &CompiledInLookup,
) -> Result<()> {
    let _ = bind_in_list_type(column, data_type, lookup)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Word-Level Boolean Combinators & Nullity Helpers
// ---------------------------------------------------------------------------

fn constant_bool_array(len: usize, value: bool) -> BooleanArray {
    let mut builder = BooleanBufferBuilder::new(len);
    builder.append_n(len, value);
    BooleanArray::new(builder.finish(), None)
}

fn constant_bool_with_nulls(arr: &dyn Array, value: bool) -> BooleanArray {
    let mut builder = BooleanBufferBuilder::new(arr.len());
    builder.append_n(arr.len(), value);
    let nulls = (arr.null_count() > 0)
        .then(|| arr.nulls().cloned())
        .flatten();
    BooleanArray::new(builder.finish(), nulls)
}

fn is_all_true(arr: &BooleanArray) -> bool {
    arr.null_count() == 0 && !arr.values().has_false()
}

fn is_all_false(arr: &BooleanArray) -> bool {
    arr.null_count() == 0 && !arr.values().has_true()
}

fn strip_empty_nulls(arr: BooleanArray) -> BooleanArray {
    if arr.nulls().is_none() {
        arr
    } else {
        BooleanArray::new(arr.values().clone(), None)
    }
}

fn eval_or_arrays(a: &BooleanArray, b: &BooleanArray) -> BooleanArray {
    match (
        (a.null_count() > 0).then(|| a.nulls()).flatten(),
        (b.null_count() > 0).then(|| b.nulls()).flatten(),
    ) {
        (None, None) => BooleanArray::new(a.values() | b.values(), None),
        (Some(an), None) => {
            let a_true = a.values() & an.inner();
            let out_val = &a_true | b.values();
            let out_valid = &out_val | an.inner();
            let has_nulls = out_valid.has_false();
            BooleanArray::new(out_val, has_nulls.then(|| out_valid.into()))
        }
        (None, Some(bn)) => {
            let b_true = b.values() & bn.inner();
            let out_val = a.values() | &b_true;
            let out_valid = &out_val | bn.inner();
            let has_nulls = out_valid.has_false();
            BooleanArray::new(out_val, has_nulls.then(|| out_valid.into()))
        }
        (Some(an), Some(bn)) => {
            let a_true = a.values() & an.inner();
            let b_true = b.values() & bn.inner();
            let out_val = &a_true | &b_true;
            let both_valid = an.inner() & bn.inner();
            let out_valid = &out_val | &both_valid;
            let has_nulls = out_valid.has_false();
            BooleanArray::new(out_val, has_nulls.then(|| out_valid.into()))
        }
    }
}

fn eval_and_arrays(a: &BooleanArray, b: &BooleanArray) -> BooleanArray {
    match (
        (a.null_count() > 0).then(|| a.nulls()).flatten(),
        (b.null_count() > 0).then(|| b.nulls()).flatten(),
    ) {
        (None, None) => BooleanArray::new(a.values() & b.values(), None),
        (Some(an), None) => {
            let out_val = &(a.values() & b.values()) & an.inner();
            let out_valid = an.inner() | &(!b.values());
            let has_nulls = out_valid.has_false();
            BooleanArray::new(out_val, has_nulls.then(|| out_valid.into()))
        }
        (None, Some(bn)) => {
            let out_val = &(a.values() & b.values()) & bn.inner();
            let out_valid = bn.inner() | &(!a.values());
            let has_nulls = out_valid.has_false();
            BooleanArray::new(out_val, has_nulls.then(|| out_valid.into()))
        }
        (Some(an), Some(bn)) => {
            let both_valid = an.inner() & bn.inner();
            let out_val = &(a.values() & b.values()) & &both_valid;
            let a_false = &(!a.values()) & an.inner();
            let b_false = &(!b.values()) & bn.inner();
            let out_valid = &(&both_valid | &a_false) | &b_false;
            let has_nulls = out_valid.has_false();
            BooleanArray::new(out_val, has_nulls.then(|| out_valid.into()))
        }
    }
}

fn eval_not_array(a: BooleanArray) -> BooleanArray {
    a.bitwise_unary_mut_or_clone(|word| !word)
}

fn eval_is_null_array(arr: &dyn Array, negated: bool) -> BooleanArray {
    if arr.logical_null_count() == 0 {
        return constant_bool_array(arr.len(), negated);
    }
    match arr.logical_nulls() {
        None => constant_bool_array(arr.len(), negated),
        Some(nulls) => {
            if negated {
                BooleanArray::new(nulls.into_inner(), None)
            } else {
                BooleanArray::new(!nulls.inner(), None)
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Vectorized Leaf Evaluators
// ---------------------------------------------------------------------------

fn eval_rlike_array(arr: &dyn Array, column: &str, regex: &CompiledRegex) -> Result<BooleanArray> {
    let is_large = validate_rlike_type(column, arr.data_type())?;
    if is_large {
        let typed = downcast::<LargeStringArray>(arr, column)?;
        Ok(BooleanArray::from_unary(typed, |v| regex.is_match(v)))
    } else {
        let typed = downcast::<StringArray>(arr, column)?;
        Ok(BooleanArray::from_unary(typed, |v| regex.is_match(v)))
    }
}

fn eval_in_list_array(
    arr: &dyn Array,
    column: &str,
    list: &CompiledInList,
    negated: bool,
) -> Result<BooleanArray> {
    let col_type = bind_in_list_type(column, arr.data_type(), &list.lookup)?;
    eval_bound_in_list(arr, column, col_type, list, negated)
}

fn eval_bound_in_list(
    arr: &dyn Array,
    column: &str,
    col_type: BoundInListType,
    list: &CompiledInList,
    negated: bool,
) -> Result<BooleanArray> {
    match col_type {
        BoundInListType::Utf8 => {
            let set = expect_str_lookup(column, &list.lookup)?;
            let typed = downcast::<StringArray>(arr, column)?;
            match set {
                None => Ok(constant_bool_with_nulls(arr, negated)),
                Some(s) if negated => Ok(BooleanArray::from_unary(typed, |v| !s.contains(v))),
                Some(s) => Ok(BooleanArray::from_unary(typed, |v| s.contains(v))),
            }
        }
        BoundInListType::LargeUtf8 => {
            let set = expect_str_lookup(column, &list.lookup)?;
            let typed = downcast::<LargeStringArray>(arr, column)?;
            match set {
                None => Ok(constant_bool_with_nulls(arr, negated)),
                Some(s) if negated => Ok(BooleanArray::from_unary(typed, |v| !s.contains(v))),
                Some(s) => Ok(BooleanArray::from_unary(typed, |v| s.contains(v))),
            }
        }
        BoundInListType::Boolean => {
            let (has_false, has_true) = expect_bool_lookup(column, &list.lookup)?;
            let typed = downcast::<BooleanArray>(arr, column)?;
            let out_false = if negated { !has_false } else { has_false };
            let out_true = if negated { !has_true } else { has_true };
            let nulls = (typed.null_count() > 0)
                .then(|| typed.nulls().cloned())
                .flatten();
            Ok(match (out_false, out_true) {
                (false, false) => constant_bool_with_nulls(arr, false),
                (true, true) => constant_bool_with_nulls(arr, true),
                (false, true) => BooleanArray::new(typed.values().clone(), nulls),
                (true, false) => BooleanArray::new(!typed.values(), nulls),
            })
        }
        BoundInListType::Int8 => {
            let typed = downcast::<Int8Array>(arr, column)?;
            eval_int_in_list_array(column, typed, &list.lookup, negated, i64::from)
        }
        BoundInListType::Int16 => {
            let typed = downcast::<Int16Array>(arr, column)?;
            eval_int_in_list_array(column, typed, &list.lookup, negated, i64::from)
        }
        BoundInListType::Int32 => {
            let typed = downcast::<Int32Array>(arr, column)?;
            eval_int_in_list_array(column, typed, &list.lookup, negated, i64::from)
        }
        BoundInListType::Int64 => {
            let typed = downcast::<Int64Array>(arr, column)?;
            eval_int_in_list_array(column, typed, &list.lookup, negated, |v| v)
        }
        BoundInListType::UInt8 => {
            let typed = downcast::<UInt8Array>(arr, column)?;
            eval_int_in_list_array(column, typed, &list.lookup, negated, i64::from)
        }
        BoundInListType::Date32 => {
            let typed = downcast::<Date32Array>(arr, column)?;
            eval_int_in_list_array(column, typed, &list.lookup, negated, i64::from)
        }
        BoundInListType::TimestampMicrosecond => {
            let typed = downcast::<TimestampMicrosecondArray>(arr, column)?;
            eval_int_in_list_array(column, typed, &list.lookup, negated, |v| v)
        }
        BoundInListType::TimestampNanosecond => {
            let typed = downcast::<TimestampNanosecondArray>(arr, column)?;
            eval_int_in_list_array(column, typed, &list.lookup, negated, |v| v)
        }
        BoundInListType::Float32 => {
            let bits_set = expect_float_lookup(column, &list.lookup)?;
            let typed = downcast::<Float32Array>(arr, column)?;
            match bits_set {
                None => Ok(constant_bool_with_nulls(arr, negated)),
                Some(set) if negated => Ok(BooleanArray::from_unary(typed, |v| {
                    !canonical_f64_bits(f64::from(v)).is_some_and(|bits| set.contains(&bits))
                })),
                Some(set) => Ok(BooleanArray::from_unary(typed, |v| {
                    canonical_f64_bits(f64::from(v)).is_some_and(|bits| set.contains(&bits))
                })),
            }
        }
        BoundInListType::Float64 => {
            let bits_set = expect_float_lookup(column, &list.lookup)?;
            let typed = downcast::<Float64Array>(arr, column)?;
            match bits_set {
                None => Ok(constant_bool_with_nulls(arr, negated)),
                Some(set) if negated => Ok(BooleanArray::from_unary(typed, |v| {
                    !canonical_f64_bits(v).is_some_and(|bits| set.contains(&bits))
                })),
                Some(set) => Ok(BooleanArray::from_unary(typed, |v| {
                    canonical_f64_bits(v).is_some_and(|bits| set.contains(&bits))
                })),
            }
        }
    }
}

fn expect_str_lookup<'a>(
    column: &str,
    lookup: &'a CompiledInLookup,
) -> Result<Option<&'a HashSet<String>>> {
    match lookup {
        CompiledInLookup::Empty => Ok(None),
        CompiledInLookup::Strings(set) => Ok(Some(set)),
        _ => Err(PolicyError::PredicateEvaluation {
            column: column.to_owned(),
            reason: "string column requires string literal".to_owned(),
        }),
    }
}

fn expect_bool_lookup(column: &str, lookup: &CompiledInLookup) -> Result<(bool, bool)> {
    match lookup {
        CompiledInLookup::Empty => Ok((false, false)),
        CompiledInLookup::Bools {
            has_false,
            has_true,
        } => Ok((*has_false, *has_true)),
        _ => Err(PolicyError::PredicateEvaluation {
            column: column.to_owned(),
            reason: "boolean column requires boolean literal".to_owned(),
        }),
    }
}

fn expect_float_lookup<'a>(
    column: &str,
    lookup: &'a CompiledInLookup,
) -> Result<Option<&'a HashSet<u64>>> {
    match lookup {
        CompiledInLookup::Empty => Ok(None),
        CompiledInLookup::Numeric { all_float_bits, .. } => Ok(Some(all_float_bits)),
        _ => Err(PolicyError::PredicateEvaluation {
            column: column.to_owned(),
            reason: "floating-point column requires numeric literal".to_owned(),
        }),
    }
}

fn expect_numeric_lookup(column: &str, lookup: &CompiledInLookup) -> Result<()> {
    match lookup {
        CompiledInLookup::Empty | CompiledInLookup::Numeric { .. } => Ok(()),
        _ => Err(PolicyError::PredicateEvaluation {
            column: column.to_owned(),
            reason: "numeric column requires numeric literal".to_owned(),
        }),
    }
}

fn eval_int_in_list_array<P, F>(
    column: &str,
    arr: &PrimitiveArray<P>,
    lookup: &CompiledInLookup,
    negated: bool,
    mut to_i64: F,
) -> Result<BooleanArray>
where
    P: ArrowPrimitiveType,
    F: FnMut(P::Native) -> i64,
{
    match lookup {
        CompiledInLookup::Empty => Ok(constant_bool_with_nulls(arr, negated)),
        CompiledInLookup::Numeric {
            ints,
            float_only_bits,
            ..
        } => {
            if float_only_bits.is_empty() {
                if negated {
                    Ok(BooleanArray::from_unary(arr, |v| {
                        !ints.contains(&to_i64(v))
                    }))
                } else {
                    Ok(BooleanArray::from_unary(arr, |v| ints.contains(&to_i64(v))))
                }
            } else if ints.is_empty() {
                #[expect(clippy::cast_precision_loss)]
                let res = if negated {
                    BooleanArray::from_unary(arr, |v| {
                        !canonical_f64_bits(to_i64(v) as f64)
                            .is_some_and(|bits| float_only_bits.contains(&bits))
                    })
                } else {
                    BooleanArray::from_unary(arr, |v| {
                        canonical_f64_bits(to_i64(v) as f64)
                            .is_some_and(|bits| float_only_bits.contains(&bits))
                    })
                };
                Ok(res)
            } else {
                #[expect(clippy::cast_precision_loss)]
                let res = if negated {
                    BooleanArray::from_unary(arr, |v| {
                        let iv = to_i64(v);
                        !(ints.contains(&iv)
                            || canonical_f64_bits(iv as f64)
                                .is_some_and(|bits| float_only_bits.contains(&bits)))
                    })
                } else {
                    BooleanArray::from_unary(arr, |v| {
                        let iv = to_i64(v);
                        ints.contains(&iv)
                            || canonical_f64_bits(iv as f64)
                                .is_some_and(|bits| float_only_bits.contains(&bits))
                    })
                };
                Ok(res)
            }
        }
        _ => Err(PolicyError::PredicateEvaluation {
            column: column.to_owned(),
            reason: "numeric column requires numeric literal".to_owned(),
        }),
    }
}

fn eval_compare_array(
    arr: &dyn Array,
    column: &str,
    op: CompareOp,
    literal: &Literal,
) -> Result<BooleanArray> {
    match arr.data_type() {
        DataType::Utf8 => {
            let target = expect_str(column, literal)?;
            let typed = downcast::<StringArray>(arr, column)?;
            Ok(eval_str_cmp(typed, op, target))
        }
        DataType::LargeUtf8 => {
            let target = expect_str(column, literal)?;
            let typed = downcast::<LargeStringArray>(arr, column)?;
            Ok(eval_str_cmp(typed, op, target))
        }
        DataType::Boolean => {
            let target = expect_bool(column, literal)?;
            let typed = downcast::<BooleanArray>(arr, column)?;
            Ok(eval_bool_cmp(typed, op, target))
        }
        DataType::Int8 => {
            let target = resolve_narrow_int_target::<i8>(column, op, literal, i64::from(i8::MIN))?;
            let typed = downcast::<Int8Array>(arr, column)?;
            Ok(eval_narrow_int_target(typed, op, target, f64::from))
        }
        DataType::Int16 => {
            let target =
                resolve_narrow_int_target::<i16>(column, op, literal, i64::from(i16::MIN))?;
            let typed = downcast::<Int16Array>(arr, column)?;
            Ok(eval_narrow_int_target(typed, op, target, f64::from))
        }
        DataType::Int32 => {
            let target =
                resolve_narrow_int_target::<i32>(column, op, literal, i64::from(i32::MIN))?;
            let typed = downcast::<Int32Array>(arr, column)?;
            Ok(eval_narrow_int_target(typed, op, target, f64::from))
        }
        DataType::Int64 => {
            let target = resolve_i64_target(column, literal)?;
            let typed = downcast::<Int64Array>(arr, column)?;
            Ok(eval_i64_target(typed, op, target))
        }
        DataType::UInt8 => {
            let target = resolve_narrow_int_target::<u8>(column, op, literal, i64::from(u8::MIN))?;
            let typed = downcast::<UInt8Array>(arr, column)?;
            Ok(eval_narrow_int_target(typed, op, target, f64::from))
        }
        DataType::Date32 => {
            let target =
                resolve_narrow_int_target::<i32>(column, op, literal, i64::from(i32::MIN))?;
            let typed = downcast::<Date32Array>(arr, column)?;
            Ok(eval_narrow_int_target(typed, op, target, f64::from))
        }
        DataType::Timestamp(TimeUnit::Microsecond, None) => {
            let target = resolve_i64_target(column, literal)?;
            let typed = downcast::<TimestampMicrosecondArray>(arr, column)?;
            Ok(eval_i64_target(typed, op, target))
        }
        DataType::Timestamp(TimeUnit::Nanosecond, None) => {
            let target = resolve_i64_target(column, literal)?;
            let typed = downcast::<TimestampNanosecondArray>(arr, column)?;
            Ok(eval_i64_target(typed, op, target))
        }
        DataType::Float32 => {
            let target = expect_float(column, literal)?;
            let typed = downcast::<Float32Array>(arr, column)?;
            Ok(eval_float_cmp(typed, op, target, f64::from))
        }
        DataType::Float64 => {
            let target = expect_float(column, literal)?;
            let typed = downcast::<Float64Array>(arr, column)?;
            Ok(eval_float_cmp(typed, op, target, |v| v))
        }
        other => Err(PolicyError::PredicateEvaluation {
            column: column.to_owned(),
            reason: format!("unsupported column type {other:?} in predicate comparison"),
        }),
    }
}

fn eval_primitive_ord<P>(arr: &PrimitiveArray<P>, op: CompareOp, target: P::Native) -> BooleanArray
where
    P: ArrowPrimitiveType,
    P::Native: Ord,
{
    match op {
        CompareOp::Eq => BooleanArray::from_unary(arr, |v| v == target),
        CompareOp::Ne => BooleanArray::from_unary(arr, |v| v != target),
        CompareOp::Lt => BooleanArray::from_unary(arr, |v| v < target),
        CompareOp::Le => BooleanArray::from_unary(arr, |v| v <= target),
        CompareOp::Gt => BooleanArray::from_unary(arr, |v| v > target),
        CompareOp::Ge => BooleanArray::from_unary(arr, |v| v >= target),
    }
}

fn eval_narrow_int_target<P, F>(
    arr: &PrimitiveArray<P>,
    op: CompareOp,
    target: NarrowIntTarget<P::Native>,
    to_f64: F,
) -> BooleanArray
where
    P: ArrowPrimitiveType,
    P::Native: Ord,
    F: FnMut(P::Native) -> f64,
{
    match target {
        NarrowIntTarget::InRange(narrow) => eval_primitive_ord(arr, op, narrow),
        NarrowIntTarget::Const(val) => constant_bool_with_nulls(arr, val),
        NarrowIntTarget::Float(f) => eval_float_cmp(arr, op, f, to_f64),
    }
}

#[expect(clippy::cast_precision_loss)]
fn eval_i64_target<P>(arr: &PrimitiveArray<P>, op: CompareOp, target: Int64Target) -> BooleanArray
where
    P: ArrowPrimitiveType<Native = i64>,
{
    match target {
        Int64Target::Int(v) => eval_primitive_ord(arr, op, v),
        Int64Target::Float(f) => eval_float_cmp(arr, op, f, |v| v as f64),
    }
}

#[expect(clippy::float_cmp)]
fn eval_float_cmp<T, F>(arr: T, op: CompareOp, target: f64, mut to_f64: F) -> BooleanArray
where
    T: ArrayAccessor,
    F: FnMut(T::Item) -> f64,
{
    match op {
        CompareOp::Eq => BooleanArray::from_unary(arr, |v| to_f64(v) == target),
        CompareOp::Ne => BooleanArray::from_unary(arr, |v| to_f64(v) != target),
        CompareOp::Lt => BooleanArray::from_unary(arr, |v| to_f64(v) < target),
        CompareOp::Le => BooleanArray::from_unary(arr, |v| to_f64(v) <= target),
        CompareOp::Gt => BooleanArray::from_unary(arr, |v| to_f64(v) > target),
        CompareOp::Ge => BooleanArray::from_unary(arr, |v| to_f64(v) >= target),
    }
}

fn eval_str_cmp<'a, T>(arr: T, op: CompareOp, target: &str) -> BooleanArray
where
    T: ArrayAccessor<Item = &'a str>,
{
    match op {
        CompareOp::Eq => BooleanArray::from_unary(arr, |v| v == target),
        CompareOp::Ne => BooleanArray::from_unary(arr, |v| v != target),
        CompareOp::Lt => BooleanArray::from_unary(arr, |v| v < target),
        CompareOp::Le => BooleanArray::from_unary(arr, |v| v <= target),
        CompareOp::Gt => BooleanArray::from_unary(arr, |v| v > target),
        CompareOp::Ge => BooleanArray::from_unary(arr, |v| v >= target),
    }
}

fn eval_bool_cmp(arr: &BooleanArray, op: CompareOp, target: bool) -> BooleanArray {
    let nulls = (arr.null_count() > 0)
        .then(|| arr.nulls().cloned())
        .flatten();
    match (op, target) {
        (CompareOp::Eq | CompareOp::Ge, true) | (CompareOp::Ne | CompareOp::Gt, false) => {
            BooleanArray::new(arr.values().clone(), nulls)
        }
        (CompareOp::Ne | CompareOp::Lt, true) | (CompareOp::Eq | CompareOp::Le, false) => {
            BooleanArray::new(!arr.values(), nulls)
        }
        (CompareOp::Le, true) | (CompareOp::Ge, false) => constant_bool_with_nulls(arr, true),
        (CompareOp::Gt, true) | (CompareOp::Lt, false) => constant_bool_with_nulls(arr, false),
    }
}

fn downcast<'a, T: 'static>(arr: &'a dyn Array, column: &str) -> Result<&'a T> {
    arr.as_any()
        .downcast_ref::<T>()
        .ok_or_else(|| PolicyError::PredicateEvaluation {
            column: column.to_owned(),
            reason: "unexpected Arrow array downcast mismatch".to_owned(),
        })
}

fn expect_str<'a>(column: &str, literal: &'a Literal) -> Result<&'a str> {
    match literal {
        Literal::String(s) => Ok(s.as_str()),
        _ => Err(PolicyError::PredicateEvaluation {
            column: column.to_owned(),
            reason: "string column requires string literal".to_owned(),
        }),
    }
}

fn expect_bool(column: &str, literal: &Literal) -> Result<bool> {
    match literal {
        Literal::Bool(b) => Ok(*b),
        _ => Err(PolicyError::PredicateEvaluation {
            column: column.to_owned(),
            reason: "boolean column requires boolean literal".to_owned(),
        }),
    }
}

fn expect_float(column: &str, literal: &Literal) -> Result<f64> {
    match *literal {
        Literal::Float(f) => Ok(f),
        #[expect(clippy::cast_precision_loss)]
        Literal::Int(i) => Ok(i as f64),
        _ => Err(PolicyError::PredicateEvaluation {
            column: column.to_owned(),
            reason: "floating-point column requires numeric literal".to_owned(),
        }),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow_array::builder::BooleanBuilder;

    use arrow_schema::{DataType, Field, Schema};

    use super::*;

    fn reference_collapse(tri: &BooleanArray) -> BooleanArray {
        let mut builder = BooleanBuilder::with_capacity(tri.len());
        for i in 0..tri.len() {
            builder.append_value(!tri.is_null(i) && tri.value(i));
        }
        builder.finish()
    }

    #[test]
    fn evaluate_mask_matches_reference_for_null_free_and_nullable_inputs() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("non_null_flag", DataType::Utf8, false),
            Field::new("nullable_flag", DataType::Utf8, true),
        ]));
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(vec!["A", "B", "A", "C", "A"])),
                Arc::new(StringArray::from(vec![
                    Some("A"),
                    None,
                    Some("B"),
                    Some("A"),
                    None,
                ])),
            ],
        )
        .expect("batch");

        // Null-free predicate evaluation fast path.
        let pred_non_null = RowPredicate::parse("non_null_flag = 'A'").expect("parse");
        let tri_non_null = pred_non_null.evaluate(&batch).expect("eval");
        assert_eq!(tri_non_null.null_count(), 0);
        let mask_non_null = pred_non_null.evaluate_mask(&batch).expect("mask");
        assert_eq!(mask_non_null.null_count(), 0);
        assert!(mask_non_null.nulls().is_none());
        assert_eq!(mask_non_null, reference_collapse(&tri_non_null));

        // Nullable predicate evaluation collapses NULLs to false.
        let pred_nullable = RowPredicate::parse("nullable_flag = 'A'").expect("parse");
        let tri_nullable = pred_nullable.evaluate(&batch).expect("eval");
        assert_eq!(tri_nullable.null_count(), 2);
        let mask_nullable = pred_nullable.evaluate_mask(&batch).expect("mask");
        assert_eq!(mask_nullable.null_count(), 0);
        assert!(mask_nullable.nulls().is_none());
        assert_eq!(mask_nullable, reference_collapse(&tri_nullable));
        assert_eq!(
            (0..mask_nullable.len())
                .map(|i| mask_nullable.value(i))
                .collect::<Vec<_>>(),
            vec![true, false, false, true, false]
        );

        // Compound three-valued logic with nullable column (TRUE OR NULL => TRUE, FALSE OR NULL => NULL -> false).
        let pred_or =
            RowPredicate::parse("nullable_flag = 'A' OR non_null_flag = 'C'").expect("parse");
        let tri_or = pred_or.evaluate(&batch).expect("eval");
        let mask_or = pred_or.evaluate_mask(&batch).expect("mask");
        assert_eq!(mask_or.null_count(), 0);
        assert!(mask_or.nulls().is_none());
        assert_eq!(mask_or, reference_collapse(&tri_or));

        // Empty batch.
        let empty = RecordBatch::new_empty(batch.schema());
        let empty_mask = pred_non_null.evaluate_mask(&empty).expect("empty mask");
        assert_eq!(empty_mask.len(), 0);
        assert!(empty_mask.nulls().is_none());
    }

    #[test]
    fn collapse_nulls_to_false_strips_all_valid_null_buffer_and_handles_slices() {
        // Explicit all-valid null buffer (null_count() == 0, nulls().is_some()).
        let mut builder = BooleanBuilder::with_capacity(4);
        builder.append_value(true);
        builder.append_value(false);
        builder.append_value(true);
        builder.append_null();
        let with_null = builder.finish();
        let sliced_all_valid = with_null.slice(0, 3);
        assert_eq!(sliced_all_valid.null_count(), 0);
        assert!(sliced_all_valid.nulls().is_some());

        let expected = reference_collapse(&sliced_all_valid);
        let collapsed = collapse_nulls_to_false(sliced_all_valid);
        assert_eq!(collapsed.null_count(), 0);
        assert!(collapsed.nulls().is_none());
        assert_eq!(collapsed, expected);

        // Sliced array with non-zero offset and remaining nulls.
        let sliced_with_null = with_null.slice(1, 3);
        assert_eq!(sliced_with_null.null_count(), 1);
        let expected_sliced = reference_collapse(&sliced_with_null);
        let collapsed_sliced = collapse_nulls_to_false(sliced_with_null);
        assert_eq!(collapsed_sliced.null_count(), 0);
        assert!(collapsed_sliced.nulls().is_none());
        assert_eq!(collapsed_sliced, expected_sliced);
    }

    fn reference_apply_ord(ord: std::cmp::Ordering, op: CompareOp) -> bool {
        match op {
            CompareOp::Eq => ord.is_eq(),
            CompareOp::Ne => ord.is_ne(),
            CompareOp::Lt => ord.is_lt(),
            CompareOp::Le => ord.is_le(),
            CompareOp::Gt => ord.is_gt(),
            CompareOp::Ge => ord.is_ge(),
        }
    }

    #[expect(clippy::float_cmp)]
    fn reference_apply_float(lhs: f64, rhs: f64, op: CompareOp) -> bool {
        match op {
            CompareOp::Eq => lhs == rhs,
            CompareOp::Ne => lhs != rhs,
            CompareOp::Lt => lhs < rhs,
            CompareOp::Le => lhs <= rhs,
            CompareOp::Gt => lhs > rhs,
            CompareOp::Ge => lhs >= rhs,
        }
    }

    #[expect(clippy::too_many_lines)]
    fn reference_eval_expr(expr: &PredicateExpr, batch: &RecordBatch) -> BooleanArray {
        let n = batch.num_rows();
        match expr {
            PredicateExpr::Or(lhs, rhs) => {
                let a = reference_eval_expr(lhs, batch);
                let b = reference_eval_expr(rhs, batch);
                let mut builder = BooleanBuilder::with_capacity(n);
                for i in 0..n {
                    let av = (!a.is_null(i)).then(|| a.value(i));
                    let bv = (!b.is_null(i)).then(|| b.value(i));
                    match (av, bv) {
                        (Some(true), _) | (_, Some(true)) => builder.append_value(true),
                        (Some(false), Some(false)) => builder.append_value(false),
                        _ => builder.append_null(),
                    }
                }
                builder.finish()
            }
            PredicateExpr::And(lhs, rhs) => {
                let a = reference_eval_expr(lhs, batch);
                let b = reference_eval_expr(rhs, batch);
                let mut builder = BooleanBuilder::with_capacity(n);
                for i in 0..n {
                    let av = (!a.is_null(i)).then(|| a.value(i));
                    let bv = (!b.is_null(i)).then(|| b.value(i));
                    match (av, bv) {
                        (Some(false), _) | (_, Some(false)) => builder.append_value(false),
                        (Some(true), Some(true)) => builder.append_value(true),
                        _ => builder.append_null(),
                    }
                }
                builder.finish()
            }
            PredicateExpr::Not(inner) => {
                let a = reference_eval_expr(inner, batch);
                let mut builder = BooleanBuilder::with_capacity(n);
                for i in 0..n {
                    if a.is_null(i) {
                        builder.append_null();
                    } else {
                        builder.append_value(!a.value(i));
                    }
                }
                builder.finish()
            }
            PredicateExpr::IsNull { column, negated } => {
                let idx = batch.schema().index_of(column).expect("col");
                let arr = batch.column(idx);
                let mut builder = BooleanBuilder::with_capacity(n);
                for i in 0..n {
                    let is_null = arr.is_null(i);
                    builder.append_value(if *negated { !is_null } else { is_null });
                }
                builder.finish()
            }
            PredicateExpr::Compare {
                column,
                op,
                literal,
            } => {
                let idx = batch.schema().index_of(column).expect("col");
                let arr = batch.column(idx).as_ref();
                let mut builder = BooleanBuilder::with_capacity(n);
                match arr.data_type() {
                    DataType::Utf8 => {
                        let Literal::String(t) = literal else {
                            unreachable!()
                        };
                        let a = arr.as_any().downcast_ref::<StringArray>().expect("utf8");
                        for i in 0..n {
                            if a.is_null(i) {
                                builder.append_null();
                            } else {
                                builder.append_value(reference_apply_ord(
                                    a.value(i).cmp(t.as_str()),
                                    *op,
                                ));
                            }
                        }
                    }
                    DataType::LargeUtf8 => {
                        let Literal::String(t) = literal else {
                            unreachable!()
                        };
                        let a = arr
                            .as_any()
                            .downcast_ref::<LargeStringArray>()
                            .expect("large_utf8");
                        for i in 0..n {
                            if a.is_null(i) {
                                builder.append_null();
                            } else {
                                builder.append_value(reference_apply_ord(
                                    a.value(i).cmp(t.as_str()),
                                    *op,
                                ));
                            }
                        }
                    }
                    DataType::Boolean => {
                        let Literal::Bool(t) = literal else {
                            unreachable!()
                        };
                        let a = arr.as_any().downcast_ref::<BooleanArray>().expect("bool");
                        for i in 0..n {
                            if a.is_null(i) {
                                builder.append_null();
                            } else {
                                builder.append_value(reference_apply_ord(a.value(i).cmp(t), *op));
                            }
                        }
                    }
                    DataType::Float32 => {
                        let t = expect_float(column, literal).expect("f");
                        let a = arr.as_any().downcast_ref::<Float32Array>().expect("f32");
                        for i in 0..n {
                            if a.is_null(i) {
                                builder.append_null();
                            } else {
                                builder.append_value(reference_apply_float(
                                    f64::from(a.value(i)),
                                    t,
                                    *op,
                                ));
                            }
                        }
                    }
                    DataType::Float64 => {
                        let t = expect_float(column, literal).expect("f");
                        let a = arr.as_any().downcast_ref::<Float64Array>().expect("f64");
                        for i in 0..n {
                            if a.is_null(i) {
                                builder.append_null();
                            } else {
                                builder.append_value(reference_apply_float(a.value(i), t, *op));
                            }
                        }
                    }
                    _ => {
                        for i in 0..n {
                            let val: Option<i64> = match arr.data_type() {
                                DataType::Int8 => {
                                    let a = arr.as_any().downcast_ref::<Int8Array>().expect("i8");
                                    (!a.is_null(i)).then(|| i64::from(a.value(i)))
                                }
                                DataType::Int16 => {
                                    let a = arr.as_any().downcast_ref::<Int16Array>().expect("i16");
                                    (!a.is_null(i)).then(|| i64::from(a.value(i)))
                                }
                                DataType::Int32 => {
                                    let a = arr.as_any().downcast_ref::<Int32Array>().expect("i32");
                                    (!a.is_null(i)).then(|| i64::from(a.value(i)))
                                }
                                DataType::Int64 => {
                                    let a = arr.as_any().downcast_ref::<Int64Array>().expect("i64");
                                    (!a.is_null(i)).then(|| a.value(i))
                                }
                                DataType::UInt8 => {
                                    let a = arr.as_any().downcast_ref::<UInt8Array>().expect("u8");
                                    (!a.is_null(i)).then(|| i64::from(a.value(i)))
                                }
                                DataType::Date32 => {
                                    let a =
                                        arr.as_any().downcast_ref::<Date32Array>().expect("date32");
                                    (!a.is_null(i)).then(|| i64::from(a.value(i)))
                                }
                                DataType::Timestamp(TimeUnit::Microsecond, None) => {
                                    let a = arr
                                        .as_any()
                                        .downcast_ref::<TimestampMicrosecondArray>()
                                        .expect("ts_us");
                                    (!a.is_null(i)).then(|| a.value(i))
                                }
                                DataType::Timestamp(TimeUnit::Nanosecond, None) => {
                                    let a = arr
                                        .as_any()
                                        .downcast_ref::<TimestampNanosecondArray>()
                                        .expect("ts_ns");
                                    (!a.is_null(i)).then(|| a.value(i))
                                }
                                _ => unreachable!(),
                            };
                            match (val, literal) {
                                (None, _) => builder.append_null(),
                                (Some(v), Literal::Int(t)) => {
                                    builder.append_value(reference_apply_ord(v.cmp(t), *op));
                                }
                                #[expect(clippy::cast_precision_loss)]
                                (Some(v), Literal::Float(t)) => {
                                    builder.append_value(reference_apply_float(v as f64, *t, *op));
                                }
                                _ => unreachable!(),
                            }
                        }
                    }
                }
                builder.finish()
            }
            PredicateExpr::InList { .. } | PredicateExpr::Rlike { .. } => unreachable!(),
        }
    }

    fn assert_tri_eq(actual: &BooleanArray, expected: &BooleanArray, ctx: &str) {
        assert_eq!(actual.len(), expected.len(), "len mismatch for {ctx}");
        for i in 0..actual.len() {
            let a = (!actual.is_null(i)).then(|| actual.value(i));
            let e = (!expected.is_null(i)).then(|| expected.value(i));
            assert_eq!(a, e, "row {i} mismatch for {ctx}");
        }
    }

    fn assert_equiv(expr: &PredicateExpr, batch: &RecordBatch, label: &str) {
        let expected = reference_eval_expr(expr, batch);
        let unbound = expr.evaluate(batch).expect("unbound eval");
        assert_tri_eq(&unbound, &expected, &format!("unbound {label}"));

        let bound = expr.bind(batch.schema_ref().as_ref()).expect("bind");
        let bound_res = bound.evaluate(batch).expect("bound eval");
        assert_tri_eq(&bound_res, &expected, &format!("bound {label}"));

        let expected_mask = reference_collapse(&expected);
        let unbound_mask = expr.evaluate_mask(batch).expect("unbound mask");
        let bound_mask = bound.evaluate_mask(batch).expect("bound mask");
        assert_eq!(unbound_mask, expected_mask, "unbound mask {label}");
        assert_eq!(bound_mask, expected_mask, "bound mask {label}");
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn all_13_arrow_types_match_scalar_reference_across_nulls_slices_empty_and_nan() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("utf8", DataType::Utf8, true),
            Field::new("large_utf8", DataType::LargeUtf8, true),
            Field::new("bool_col", DataType::Boolean, true),
            Field::new("i8_col", DataType::Int8, true),
            Field::new("i16_col", DataType::Int16, true),
            Field::new("i32_col", DataType::Int32, true),
            Field::new("i64_col", DataType::Int64, true),
            Field::new("u8_col", DataType::UInt8, true),
            Field::new("date32_col", DataType::Date32, true),
            Field::new(
                "ts_us_col",
                DataType::Timestamp(TimeUnit::Microsecond, None),
                true,
            ),
            Field::new(
                "ts_ns_col",
                DataType::Timestamp(TimeUnit::Nanosecond, None),
                true,
            ),
            Field::new("f32_col", DataType::Float32, true),
            Field::new("f64_col", DataType::Float64, true),
        ]));

        let nullable_batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(StringArray::from(vec![
                    Some("a"),
                    Some("b"),
                    None,
                    Some("c"),
                    Some(""),
                ])),
                Arc::new(LargeStringArray::from(vec![
                    Some("a"),
                    None,
                    Some("b"),
                    Some("c"),
                    Some(""),
                ])),
                Arc::new(BooleanArray::from(vec![
                    Some(false),
                    Some(true),
                    None,
                    Some(true),
                    Some(false),
                ])),
                Arc::new(Int8Array::from(vec![
                    Some(i8::MIN),
                    Some(0),
                    None,
                    Some(i8::MAX),
                    Some(42),
                ])),
                Arc::new(Int16Array::from(vec![
                    Some(i16::MIN),
                    Some(0),
                    None,
                    Some(i16::MAX),
                    Some(42),
                ])),
                Arc::new(Int32Array::from(vec![
                    Some(i32::MIN),
                    Some(0),
                    None,
                    Some(i32::MAX),
                    Some(42),
                ])),
                Arc::new(Int64Array::from(vec![
                    Some(i64::MIN),
                    Some(0),
                    None,
                    Some(i64::MAX),
                    Some(42),
                ])),
                Arc::new(UInt8Array::from(vec![
                    Some(0),
                    Some(1),
                    None,
                    Some(u8::MAX),
                    Some(42),
                ])),
                Arc::new(Date32Array::from(vec![
                    Some(i32::MIN),
                    Some(0),
                    None,
                    Some(i32::MAX),
                    Some(19_000),
                ])),
                Arc::new(TimestampMicrosecondArray::from(vec![
                    Some(-100),
                    Some(0),
                    None,
                    Some(100),
                    Some(42),
                ])),
                Arc::new(TimestampNanosecondArray::from(vec![
                    Some(-100),
                    Some(0),
                    None,
                    Some(100),
                    Some(42),
                ])),
                Arc::new(Float32Array::from(vec![
                    Some(-0.0_f32),
                    Some(0.0_f32),
                    None,
                    Some(f32::NAN),
                    Some(3.5_f32),
                ])),
                Arc::new(Float64Array::from(vec![
                    Some(-0.0_f64),
                    Some(0.0_f64),
                    None,
                    Some(f64::NAN),
                    Some(3.5_f64),
                ])),
            ],
        )
        .expect("nullable batch");

        let non_null_batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(StringArray::from(vec!["a", "b", "c", "d", ""])),
                Arc::new(LargeStringArray::from(vec!["a", "b", "c", "d", ""])),
                Arc::new(BooleanArray::from(vec![false, true, false, true, true])),
                Arc::new(Int8Array::from(vec![i8::MIN, -1, 0, 42, i8::MAX])),
                Arc::new(Int16Array::from(vec![i16::MIN, -1, 0, 42, i16::MAX])),
                Arc::new(Int32Array::from(vec![i32::MIN, -1, 0, 42, i32::MAX])),
                Arc::new(Int64Array::from(vec![i64::MIN, -1, 0, 42, i64::MAX])),
                Arc::new(UInt8Array::from(vec![0, 1, 42, 200, u8::MAX])),
                Arc::new(Date32Array::from(vec![i32::MIN, -1, 0, 19_000, i32::MAX])),
                Arc::new(TimestampMicrosecondArray::from(vec![-100, 0, 1, 42, 100])),
                Arc::new(TimestampNanosecondArray::from(vec![-100, 0, 1, 42, 100])),
                Arc::new(Float32Array::from(vec![
                    -0.0_f32,
                    0.0_f32,
                    f32::NAN,
                    f32::INFINITY,
                    3.5_f32,
                ])),
                Arc::new(Float64Array::from(vec![
                    -0.0_f64,
                    0.0_f64,
                    f64::NAN,
                    f64::NEG_INFINITY,
                    3.5_f64,
                ])),
            ],
        )
        .expect("non-null batch");

        let sliced_nullable = nullable_batch.slice(1, 4);
        let empty_batch = RecordBatch::new_empty(Arc::clone(&schema));
        let batches = [
            ("nullable", &nullable_batch),
            ("non_null", &non_null_batch),
            ("sliced", &sliced_nullable),
            ("empty", &empty_batch),
        ];

        let ops = [
            CompareOp::Eq,
            CompareOp::Ne,
            CompareOp::Lt,
            CompareOp::Le,
            CompareOp::Gt,
            CompareOp::Ge,
        ];

        let cases: Vec<(&str, Vec<Literal>)> = vec![
            ("utf8", vec![Literal::String("b".to_owned())]),
            ("large_utf8", vec![Literal::String("b".to_owned())]),
            ("bool_col", vec![Literal::Bool(true), Literal::Bool(false)]),
            (
                "i8_col",
                vec![
                    Literal::Int(-129),
                    Literal::Int(-128),
                    Literal::Int(42),
                    Literal::Int(127),
                    Literal::Int(128),
                    Literal::Float(42.0),
                    Literal::Float(f64::NAN),
                ],
            ),
            (
                "i16_col",
                vec![
                    Literal::Int(-32_769),
                    Literal::Int(-32_768),
                    Literal::Int(42),
                    Literal::Int(32_767),
                    Literal::Int(32_768),
                    Literal::Float(42.5),
                ],
            ),
            (
                "i32_col",
                vec![
                    Literal::Int(i64::from(i32::MIN) - 1),
                    Literal::Int(i64::from(i32::MIN)),
                    Literal::Int(42),
                    Literal::Int(i64::from(i32::MAX)),
                    Literal::Int(i64::from(i32::MAX) + 1),
                    Literal::Float(42.5),
                ],
            ),
            (
                "i64_col",
                vec![
                    Literal::Int(i64::MIN),
                    Literal::Int(42),
                    Literal::Int(i64::MAX),
                    Literal::Float(42.0),
                    Literal::Float(f64::NAN),
                ],
            ),
            (
                "u8_col",
                vec![
                    Literal::Int(-1),
                    Literal::Int(0),
                    Literal::Int(42),
                    Literal::Int(255),
                    Literal::Int(256),
                    Literal::Float(42.5),
                ],
            ),
            (
                "date32_col",
                vec![
                    Literal::Int(i64::from(i32::MIN) - 1),
                    Literal::Int(19_000),
                    Literal::Int(i64::from(i32::MAX) + 1),
                    Literal::Float(19_000.0),
                ],
            ),
            (
                "ts_us_col",
                vec![
                    Literal::Int(42),
                    Literal::Float(42.0),
                    Literal::Float(f64::NAN),
                ],
            ),
            ("ts_ns_col", vec![Literal::Int(42), Literal::Float(42.0)]),
            (
                "f32_col",
                vec![
                    Literal::Float(0.0),
                    Literal::Float(-0.0),
                    Literal::Float(3.5),
                    Literal::Float(f64::NAN),
                    Literal::Int(0),
                ],
            ),
            (
                "f64_col",
                vec![
                    Literal::Float(0.0),
                    Literal::Float(-0.0),
                    Literal::Float(3.5),
                    Literal::Float(f64::NAN),
                    Literal::Int(0),
                ],
            ),
        ];

        for (batch_name, batch) in &batches {
            for (col, lits) in &cases {
                for lit in lits {
                    for &op in &ops {
                        let expr = PredicateExpr::Compare {
                            column: (*col).to_owned(),
                            op,
                            literal: lit.clone(),
                        };
                        assert_equiv(&expr, batch, &format!("{batch_name}:{col}:{op:?}:{lit:?}"));
                    }
                }
                for negated in [false, true] {
                    let expr = PredicateExpr::IsNull {
                        column: (*col).to_owned(),
                        negated,
                    };
                    assert_equiv(
                        &expr,
                        batch,
                        &format!("{batch_name}:{col}:isnull={negated}"),
                    );
                }
            }
        }
    }

    #[test]
    fn kleene_three_valued_logic_combinators_match_reference_across_all_9_states() {
        // 9-row cartesian product of {Some(true), Some(false), None} x {Some(true), Some(false), None},
        // plus non-null columns to exercise every nullability combination (None/None, Some/None, None/Some, Some/Some).
        let schema = Arc::new(Schema::new(vec![
            Field::new("a_null", DataType::Boolean, true),
            Field::new("b_null", DataType::Boolean, true),
            Field::new("a_nonnull", DataType::Boolean, false),
            Field::new("b_nonnull", DataType::Boolean, false),
        ]));
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(BooleanArray::from(vec![
                    Some(true),
                    Some(true),
                    Some(true),
                    Some(false),
                    Some(false),
                    Some(false),
                    None,
                    None,
                    None,
                ])),
                Arc::new(BooleanArray::from(vec![
                    Some(true),
                    Some(false),
                    None,
                    Some(true),
                    Some(false),
                    None,
                    Some(true),
                    Some(false),
                    None,
                ])),
                Arc::new(BooleanArray::from(vec![
                    true, true, true, false, false, false, true, false, true,
                ])),
                Arc::new(BooleanArray::from(vec![
                    true, false, true, true, false, false, false, true, false,
                ])),
            ],
        )
        .expect("3vl batch");

        let sliced = batch.slice(1, 7);
        for (tag, b) in [("full", &batch), ("sliced", &sliced)] {
            for expr_str in [
                "a_null = TRUE OR b_null = TRUE",
                "a_null = TRUE AND b_null = TRUE",
                "a_null = TRUE OR b_nonnull = TRUE",
                "a_nonnull = TRUE OR b_null = TRUE",
                "a_null = TRUE AND b_nonnull = TRUE",
                "a_nonnull = TRUE AND b_null = TRUE",
                "a_nonnull = TRUE OR b_nonnull = TRUE",
                "a_nonnull = TRUE AND b_nonnull = TRUE",
                "NOT (a_null = TRUE)",
                "NOT (a_null = TRUE AND b_null = TRUE)",
                "NOT (a_null = TRUE OR b_null = TRUE)",
                "a_null IS NULL OR b_null IS NOT NULL",
            ] {
                let pred = RowPredicate::parse(expr_str).expect("parse");
                assert_equiv(pred.expr(), b, &format!("{tag}:{expr_str}"));
            }
        }
    }

    #[test]
    fn short_circuit_preserves_error_parity_on_invalid_rhs_and_bound_errors() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("x", DataType::Int32, false),
            Field::new("flag", DataType::Boolean, false),
            Field::new("raw", DataType::Binary, false),
        ]));
        let batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int32Array::from(vec![10, 20, 30])),
                Arc::new(BooleanArray::from(vec![true, true, true])),
                Arc::new(arrow_array::BinaryArray::from_vec(vec![b"a", b"b", b"c"])),
            ],
        )
        .expect("batch");
        let empty = RecordBatch::new_empty(Arc::clone(&schema));

        let invalid_cases = [
            // OR short-circuit (LHS all-true) with invalid RHS
            "flag = TRUE OR missing_col = 1",
            "flag = TRUE OR x = 'wrong_type'",
            "flag = TRUE OR raw = 'unsupported_type'",
            "flag = TRUE OR x RLIKE '^abc$'",
            "flag = TRUE OR x IN ('not_a_number')",
            // AND short-circuit (LHS all-false) with invalid RHS
            "flag = FALSE AND missing_col = 1",
            "flag = FALSE AND x = 'wrong_type'",
            "flag = FALSE AND raw = 'unsupported_type'",
            "flag = FALSE AND x RLIKE '^abc$'",
            "flag = FALSE AND x IN ('not_a_number')",
        ];

        for expr in invalid_cases {
            let pred = RowPredicate::parse(expr).expect("parse");
            assert!(
                matches!(
                    pred.evaluate(&batch),
                    Err(PolicyError::PredicateEvaluation { .. })
                ),
                "expected PredicateEvaluation on non-empty batch for `{expr}`"
            );
            assert!(
                matches!(
                    pred.evaluate(&empty),
                    Err(PolicyError::PredicateEvaluation { .. })
                ),
                "expected PredicateEvaluation on empty batch for `{expr}`"
            );
            assert!(
                matches!(
                    pred.bind(schema.as_ref()),
                    Err(PolicyError::PredicateEvaluation { .. })
                ),
                "expected PredicateEvaluation on bind for `{expr}`"
            );
        }

        // BoundPredicate detects mismatched runtime batch schemas cleanly.
        let valid = RowPredicate::parse("x > 5 AND flag = TRUE").expect("parse");
        let bound = valid.bind(schema.as_ref()).expect("bind");
        let narrower_batch = RecordBatch::try_new(
            Arc::new(Schema::new(vec![Field::new("x", DataType::Int32, false)])),
            vec![Arc::new(Int32Array::from(vec![10]))],
        )
        .expect("narrower");
        assert!(matches!(
            bound.evaluate(&narrower_batch),
            Err(PolicyError::PredicateEvaluation { .. })
        ));

        let wrong_type_batch = RecordBatch::try_new(
            Arc::new(Schema::new(vec![
                Field::new("x", DataType::Utf8, false),
                Field::new("flag", DataType::Boolean, false),
            ])),
            vec![
                Arc::new(StringArray::from(vec!["10"])),
                Arc::new(BooleanArray::from(vec![true])),
            ],
        )
        .expect("wrong type");
        assert!(matches!(
            bound.evaluate(&wrong_type_batch),
            Err(PolicyError::PredicateEvaluation { .. })
        ));
    }

    #[test]
    fn enforces_max_rlike_clauses_before_compiling_overflow() {
        let at_limit = (0..MAX_RLIKE_CLAUSES)
            .map(|i| format!("col RLIKE '^v{i}$'"))
            .collect::<Vec<_>>()
            .join(" AND ");
        assert!(RowPredicate::parse(&at_limit).is_ok());

        // The overflowing clause uses a lookahead that CompiledRegex::compile would reject with
        // PolicyError::InvalidRegex; receiving PolicyError::InvalidPredicate proves compilation
        // stops before touching the overflowing clause.
        let over_limit = format!("{at_limit} AND col RLIKE '(?=foo)bar'");
        let err = RowPredicate::parse(&over_limit).expect_err("expected RLIKE clause cap error");
        match err {
            PolicyError::InvalidPredicate { reason } => {
                assert!(
                    reason.contains(&MAX_RLIKE_CLAUSES.to_string()),
                    "unexpected error reason: {reason}"
                );
            }
            other => panic!("expected PolicyError::InvalidPredicate, got {other:?}"),
        }

        // Nested groups, NOT, AND, and OR share the global RLIKE clause budget, while 'RLIKE'
        // string literals and "RLIKE" quoted identifiers do not consume any of that budget.
        let nested_at_limit = format!(
            "\"RLIKE\" = 'RLIKE' AND ({}) OR NOT ({})",
            (0..MAX_RLIKE_CLAUSES / 2)
                .map(|i| format!("(col RLIKE '^a{i}$' OR col = 'RLIKE')"))
                .collect::<Vec<_>>()
                .join(" AND "),
            (MAX_RLIKE_CLAUSES / 2..MAX_RLIKE_CLAUSES)
                .map(|i| format!("(\"RLIKE\" != 'RLIKE' AND col RLIKE '^b{i}$')"))
                .collect::<Vec<_>>()
                .join(" OR "),
        );
        assert!(RowPredicate::parse(&nested_at_limit).is_ok());

        let nested_over_limit = format!("({nested_at_limit}) AND NOT (col RLIKE '(?=foo)bar')");
        assert!(matches!(
            RowPredicate::parse(&nested_over_limit),
            Err(PolicyError::InvalidPredicate { .. })
        ));
    }
}
