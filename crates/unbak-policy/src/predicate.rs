//! Safe recursive-descent row-predicate parser and Apache Arrow evaluator.
//!
//! Supports `=`, `!=`, `<>`, `<`, `<=`, `>`, `>=`, `AND`, `OR`, `NOT`, `IS NULL`, `IS NOT NULL`,
//! `IN (...)`, `NOT IN (...)`, and ReDoS-safe `RLIKE 'regex'` (using finite automata with strict
//! compiled size limits).

use std::collections::{BTreeSet, HashSet};
use std::fmt;

use arrow_array::builder::BooleanBuilder;
use arrow_array::{
    Array, BooleanArray, Date32Array, Float32Array, Float64Array, Int8Array, Int16Array,
    Int32Array, Int64Array, LargeStringArray, RecordBatch, StringArray, TimestampMicrosecondArray,
    TimestampNanosecondArray, UInt8Array,
};
use arrow_schema::{DataType, TimeUnit};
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
#[allow(clippy::float_cmp)]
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
                            #[allow(clippy::cast_precision_loss)]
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

    /// Evaluate this predicate over `batch` using SQL three-valued logic (`Some(true)`,
    /// `Some(false)`, or `None` for `NULL`).
    ///
    /// # Errors
    /// Returns [`PolicyError::PredicateEvaluation`] if a referenced column is missing or has an
    /// incompatible Arrow data type for the comparison.
    pub fn evaluate(&self, batch: &RecordBatch) -> Result<BooleanArray> {
        let num_rows = batch.num_rows();
        match self {
            Self::Or(lhs, rhs) => {
                let a = lhs.evaluate(batch)?;
                let b = rhs.evaluate(batch)?;
                let mut builder = BooleanBuilder::with_capacity(num_rows);
                for i in 0..num_rows {
                    let av = (!a.is_null(i)).then(|| a.value(i));
                    let bv = (!b.is_null(i)).then(|| b.value(i));
                    match (av, bv) {
                        (Some(true), _) | (_, Some(true)) => builder.append_value(true),
                        (Some(false), Some(false)) => builder.append_value(false),
                        _ => builder.append_null(),
                    }
                }
                Ok(builder.finish())
            }
            Self::And(lhs, rhs) => {
                let a = lhs.evaluate(batch)?;
                let b = rhs.evaluate(batch)?;
                let mut builder = BooleanBuilder::with_capacity(num_rows);
                for i in 0..num_rows {
                    let av = (!a.is_null(i)).then(|| a.value(i));
                    let bv = (!b.is_null(i)).then(|| b.value(i));
                    match (av, bv) {
                        (Some(false), _) | (_, Some(false)) => builder.append_value(false),
                        (Some(true), Some(true)) => builder.append_value(true),
                        _ => builder.append_null(),
                    }
                }
                Ok(builder.finish())
            }
            Self::Not(inner) => {
                let a = inner.evaluate(batch)?;
                let mut builder = BooleanBuilder::with_capacity(num_rows);
                for i in 0..num_rows {
                    if a.is_null(i) {
                        builder.append_null();
                    } else {
                        builder.append_value(!a.value(i));
                    }
                }
                Ok(builder.finish())
            }
            Self::IsNull { column, negated } => {
                let arr = lookup_column(batch, column)?;
                let mut builder = BooleanBuilder::with_capacity(num_rows);
                for i in 0..num_rows {
                    let is_null = arr.is_null(i);
                    builder.append_value(if *negated { !is_null } else { is_null });
                }
                Ok(builder.finish())
            }
            Self::Compare {
                column,
                op,
                literal,
            } => eval_compare(batch, column, *op, literal),
            Self::InList {
                column,
                values,
                negated,
            } => eval_in_list(batch, column, values, *negated),
            Self::Rlike { column, regex } => eval_rlike(batch, column, regex),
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
}

impl<'a> Parser<'a> {
    fn new(tokens: &'a [Token]) -> Self {
        Self { tokens, pos: 0 }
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
// Arrow RecordBatch Evaluator
// ---------------------------------------------------------------------------

fn lookup_column<'a>(batch: &'a RecordBatch, column: &str) -> Result<&'a dyn Array> {
    let idx = batch
        .schema()
        .index_of(column)
        .map_err(|_| PolicyError::PredicateEvaluation {
            column: column.to_owned(),
            reason: "column not present in input batch".to_owned(),
        })?;
    Ok(batch.column(idx).as_ref())
}

fn eval_rlike(batch: &RecordBatch, column: &str, regex: &CompiledRegex) -> Result<BooleanArray> {
    let arr = lookup_column(batch, column)?;
    let n = arr.len();
    let mut builder = BooleanBuilder::with_capacity(n);

    match arr.data_type() {
        DataType::Utf8 => {
            let typed = arr.as_any().downcast_ref::<StringArray>().ok_or_else(|| {
                PolicyError::PredicateEvaluation {
                    column: column.to_owned(),
                    reason: "unexpected downcast failure for Utf8 column".to_owned(),
                }
            })?;
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    builder.append_value(regex.is_match(typed.value(i)));
                }
            }
        }
        DataType::LargeUtf8 => {
            let typed = arr
                .as_any()
                .downcast_ref::<LargeStringArray>()
                .ok_or_else(|| PolicyError::PredicateEvaluation {
                    column: column.to_owned(),
                    reason: "unexpected downcast failure for LargeUtf8 column".to_owned(),
                })?;
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    builder.append_value(regex.is_match(typed.value(i)));
                }
            }
        }
        other => {
            return Err(PolicyError::PredicateEvaluation {
                column: column.to_owned(),
                reason: format!("RLIKE requires a UTF-8 column, got {other:?}"),
            });
        }
    }
    Ok(builder.finish())
}

#[allow(clippy::too_many_lines)]
fn eval_in_list(
    batch: &RecordBatch,
    column: &str,
    list: &CompiledInList,
    negated: bool,
) -> Result<BooleanArray> {
    let arr = lookup_column(batch, column)?;
    let n = arr.len();
    let mut builder = BooleanBuilder::with_capacity(n);

    match arr.data_type() {
        DataType::Utf8 => {
            let set = expect_str_lookup(column, &list.lookup)?;
            let typed = downcast::<StringArray>(arr, column)?;
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let matched = set.is_some_and(|s| s.contains(typed.value(i)));
                    builder.append_value(if negated { !matched } else { matched });
                }
            }
        }
        DataType::LargeUtf8 => {
            let set = expect_str_lookup(column, &list.lookup)?;
            let typed = downcast::<LargeStringArray>(arr, column)?;
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let matched = set.is_some_and(|s| s.contains(typed.value(i)));
                    builder.append_value(if negated { !matched } else { matched });
                }
            }
        }
        DataType::Boolean => {
            let (has_false, has_true) = expect_bool_lookup(column, &list.lookup)?;
            let typed = downcast::<BooleanArray>(arr, column)?;
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let matched = if typed.value(i) { has_true } else { has_false };
                    builder.append_value(if negated { !matched } else { matched });
                }
            }
        }
        DataType::Int8 => {
            let typed = downcast::<Int8Array>(arr, column)?;
            eval_int_in_list(column, &list.lookup, negated, n, &mut builder, |i| {
                (!typed.is_null(i)).then(|| i64::from(typed.value(i)))
            })?;
        }
        DataType::Int16 => {
            let typed = downcast::<Int16Array>(arr, column)?;
            eval_int_in_list(column, &list.lookup, negated, n, &mut builder, |i| {
                (!typed.is_null(i)).then(|| i64::from(typed.value(i)))
            })?;
        }
        DataType::Int32 => {
            let typed = downcast::<Int32Array>(arr, column)?;
            eval_int_in_list(column, &list.lookup, negated, n, &mut builder, |i| {
                (!typed.is_null(i)).then(|| i64::from(typed.value(i)))
            })?;
        }
        DataType::Int64 => {
            let typed = downcast::<Int64Array>(arr, column)?;
            eval_int_in_list(column, &list.lookup, negated, n, &mut builder, |i| {
                (!typed.is_null(i)).then(|| typed.value(i))
            })?;
        }
        DataType::UInt8 => {
            let typed = downcast::<UInt8Array>(arr, column)?;
            eval_int_in_list(column, &list.lookup, negated, n, &mut builder, |i| {
                (!typed.is_null(i)).then(|| i64::from(typed.value(i)))
            })?;
        }
        DataType::Date32 => {
            let typed = downcast::<Date32Array>(arr, column)?;
            eval_int_in_list(column, &list.lookup, negated, n, &mut builder, |i| {
                (!typed.is_null(i)).then(|| i64::from(typed.value(i)))
            })?;
        }
        DataType::Timestamp(TimeUnit::Microsecond, None) => {
            let typed = downcast::<TimestampMicrosecondArray>(arr, column)?;
            eval_int_in_list(column, &list.lookup, negated, n, &mut builder, |i| {
                (!typed.is_null(i)).then(|| typed.value(i))
            })?;
        }
        DataType::Timestamp(TimeUnit::Nanosecond, None) => {
            let typed = downcast::<TimestampNanosecondArray>(arr, column)?;
            eval_int_in_list(column, &list.lookup, negated, n, &mut builder, |i| {
                (!typed.is_null(i)).then(|| typed.value(i))
            })?;
        }
        DataType::Float32 => {
            let bits_set = expect_float_lookup(column, &list.lookup)?;
            let typed = downcast::<Float32Array>(arr, column)?;
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let matched = bits_set.is_some_and(|set| {
                        canonical_f64_bits(f64::from(typed.value(i)))
                            .is_some_and(|bits| set.contains(&bits))
                    });
                    builder.append_value(if negated { !matched } else { matched });
                }
            }
        }
        DataType::Float64 => {
            let bits_set = expect_float_lookup(column, &list.lookup)?;
            let typed = downcast::<Float64Array>(arr, column)?;
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    let matched = bits_set.is_some_and(|set| {
                        canonical_f64_bits(typed.value(i)).is_some_and(|bits| set.contains(&bits))
                    });
                    builder.append_value(if negated { !matched } else { matched });
                }
            }
        }
        other => {
            return Err(PolicyError::PredicateEvaluation {
                column: column.to_owned(),
                reason: format!("unsupported column type {other:?} in predicate comparison"),
            });
        }
    }

    Ok(builder.finish())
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

fn eval_int_in_list<F>(
    column: &str,
    lookup: &CompiledInLookup,
    negated: bool,
    len: usize,
    builder: &mut BooleanBuilder,
    mut get: F,
) -> Result<()>
where
    F: FnMut(usize) -> Option<i64>,
{
    match lookup {
        CompiledInLookup::Empty => {
            for i in 0..len {
                match get(i) {
                    None => builder.append_null(),
                    Some(_) => builder.append_value(negated),
                }
            }
            Ok(())
        }
        CompiledInLookup::Numeric {
            ints,
            float_only_bits,
            ..
        } => {
            if float_only_bits.is_empty() {
                for i in 0..len {
                    match get(i) {
                        None => builder.append_null(),
                        Some(v) => {
                            let matched = ints.contains(&v);
                            builder.append_value(if negated { !matched } else { matched });
                        }
                    }
                }
            } else if ints.is_empty() {
                for i in 0..len {
                    match get(i) {
                        None => builder.append_null(),
                        #[allow(clippy::cast_precision_loss)]
                        Some(v) => {
                            let matched = canonical_f64_bits(v as f64)
                                .is_some_and(|bits| float_only_bits.contains(&bits));
                            builder.append_value(if negated { !matched } else { matched });
                        }
                    }
                }
            } else {
                for i in 0..len {
                    match get(i) {
                        None => builder.append_null(),
                        #[allow(clippy::cast_precision_loss)]
                        Some(v) => {
                            let matched = ints.contains(&v)
                                || canonical_f64_bits(v as f64)
                                    .is_some_and(|bits| float_only_bits.contains(&bits));
                            builder.append_value(if negated { !matched } else { matched });
                        }
                    }
                }
            }
            Ok(())
        }
        _ => Err(PolicyError::PredicateEvaluation {
            column: column.to_owned(),
            reason: "numeric column requires numeric literal".to_owned(),
        }),
    }
}

#[allow(clippy::too_many_lines)]
fn eval_compare(
    batch: &RecordBatch,
    column: &str,
    op: CompareOp,
    literal: &Literal,
) -> Result<BooleanArray> {
    let arr = lookup_column(batch, column)?;
    let n = arr.len();
    let mut builder = BooleanBuilder::with_capacity(n);

    match arr.data_type() {
        DataType::Utf8 => {
            let target = expect_str(column, literal)?;
            let typed = downcast::<StringArray>(arr, column)?;
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    builder.append_value(apply_ord(typed.value(i).cmp(target), op));
                }
            }
        }
        DataType::LargeUtf8 => {
            let target = expect_str(column, literal)?;
            let typed = downcast::<LargeStringArray>(arr, column)?;
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    builder.append_value(apply_ord(typed.value(i).cmp(target), op));
                }
            }
        }
        DataType::Boolean => {
            let target = expect_bool(column, literal)?;
            let typed = downcast::<BooleanArray>(arr, column)?;
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    builder.append_value(apply_ord(typed.value(i).cmp(&target), op));
                }
            }
        }
        DataType::Int8 => {
            let typed = downcast::<Int8Array>(arr, column)?;
            eval_int_col(column, op, literal, n, &mut builder, |i| {
                (!typed.is_null(i)).then(|| i64::from(typed.value(i)))
            })?;
        }
        DataType::Int16 => {
            let typed = downcast::<Int16Array>(arr, column)?;
            eval_int_col(column, op, literal, n, &mut builder, |i| {
                (!typed.is_null(i)).then(|| i64::from(typed.value(i)))
            })?;
        }
        DataType::Int32 => {
            let typed = downcast::<Int32Array>(arr, column)?;
            eval_int_col(column, op, literal, n, &mut builder, |i| {
                (!typed.is_null(i)).then(|| i64::from(typed.value(i)))
            })?;
        }
        DataType::Int64 => {
            let typed = downcast::<Int64Array>(arr, column)?;
            eval_int_col(column, op, literal, n, &mut builder, |i| {
                (!typed.is_null(i)).then(|| typed.value(i))
            })?;
        }
        DataType::UInt8 => {
            let typed = downcast::<UInt8Array>(arr, column)?;
            eval_int_col(column, op, literal, n, &mut builder, |i| {
                (!typed.is_null(i)).then(|| i64::from(typed.value(i)))
            })?;
        }
        DataType::Date32 => {
            let typed = downcast::<Date32Array>(arr, column)?;
            eval_int_col(column, op, literal, n, &mut builder, |i| {
                (!typed.is_null(i)).then(|| i64::from(typed.value(i)))
            })?;
        }
        DataType::Timestamp(TimeUnit::Microsecond, None) => {
            let typed = downcast::<TimestampMicrosecondArray>(arr, column)?;
            eval_int_col(column, op, literal, n, &mut builder, |i| {
                (!typed.is_null(i)).then(|| typed.value(i))
            })?;
        }
        DataType::Timestamp(TimeUnit::Nanosecond, None) => {
            let typed = downcast::<TimestampNanosecondArray>(arr, column)?;
            eval_int_col(column, op, literal, n, &mut builder, |i| {
                (!typed.is_null(i)).then(|| typed.value(i))
            })?;
        }
        DataType::Float32 => {
            let target = expect_float(column, literal)?;
            let typed = downcast::<Float32Array>(arr, column)?;
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    builder.append_value(apply_float(f64::from(typed.value(i)), target, op));
                }
            }
        }
        DataType::Float64 => {
            let target = expect_float(column, literal)?;
            let typed = downcast::<Float64Array>(arr, column)?;
            for i in 0..n {
                if typed.is_null(i) {
                    builder.append_null();
                } else {
                    builder.append_value(apply_float(typed.value(i), target, op));
                }
            }
        }
        other => {
            return Err(PolicyError::PredicateEvaluation {
                column: column.to_owned(),
                reason: format!("unsupported column type {other:?} in predicate comparison"),
            });
        }
    }

    Ok(builder.finish())
}

fn eval_int_col<F>(
    column: &str,
    op: CompareOp,
    literal: &Literal,
    len: usize,
    builder: &mut BooleanBuilder,
    mut get: F,
) -> Result<()>
where
    F: FnMut(usize) -> Option<i64>,
{
    match *literal {
        Literal::Int(target) => {
            for i in 0..len {
                match get(i) {
                    None => builder.append_null(),
                    Some(v) => builder.append_value(apply_ord(v.cmp(&target), op)),
                }
            }
            Ok(())
        }
        Literal::Float(target) => {
            for i in 0..len {
                match get(i) {
                    None => builder.append_null(),
                    #[allow(clippy::cast_precision_loss)]
                    Some(v) => builder.append_value(apply_float(v as f64, target, op)),
                }
            }
            Ok(())
        }
        _ => Err(PolicyError::PredicateEvaluation {
            column: column.to_owned(),
            reason: "numeric column requires numeric literal".to_owned(),
        }),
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
        #[allow(clippy::cast_precision_loss)]
        Literal::Int(i) => Ok(i as f64),
        _ => Err(PolicyError::PredicateEvaluation {
            column: column.to_owned(),
            reason: "floating-point column requires numeric literal".to_owned(),
        }),
    }
}

fn apply_ord(ord: std::cmp::Ordering, op: CompareOp) -> bool {
    match op {
        CompareOp::Eq => ord.is_eq(),
        CompareOp::Ne => ord.is_ne(),
        CompareOp::Lt => ord.is_lt(),
        CompareOp::Le => ord.is_le(),
        CompareOp::Gt => ord.is_gt(),
        CompareOp::Ge => ord.is_ge(),
    }
}

#[allow(clippy::float_cmp)]
fn apply_float(lhs: f64, rhs: f64, op: CompareOp) -> bool {
    match op {
        CompareOp::Eq => lhs == rhs,
        CompareOp::Ne => lhs != rhs,
        CompareOp::Lt => lhs < rhs,
        CompareOp::Le => lhs <= rhs,
        CompareOp::Gt => lhs > rhs,
        CompareOp::Ge => lhs >= rhs,
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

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
}
