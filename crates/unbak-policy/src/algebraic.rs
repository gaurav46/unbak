//! Compile-time safe arithmetic expression parser and validator for [`crate::ColumnRule::Algebraic`].
//!
//! Compiles an arithmetic formula such as `"subtotal + tax - discount"` or
//! `"(unit_price * quantity) / 100"` into a bounded AST ([`CompiledAlgebraicExpr`]) at policy
//! compile time so runtime Arrow evaluation incurs zero parsing overhead per row.
//!
//! Supported grammar:
//! - Binary operators with standard precedence: `+`, `-` (additive), `*`, `/` (multiplicative)
//! - Unary operators: `-`, `+`
//! - Parentheses: `(` ... `)`
//! - Numeric literals: integers (e.g. `42`) and decimals (e.g. `1.0825`)
//! - Sibling column identifiers: `[A-Za-z_][A-Za-z0-9_]*`
//!
//! Safety invariants:
//! - Expression byte length is bounded by [`MAX_ALGEBRAIC_BYTES`].
//! - Token count is bounded by [`MAX_ALGEBRAIC_TOKENS`].
//! - Nesting depth is bounded by [`MAX_ALGEBRAIC_DEPTH`].
//! - No function calls, loops, assignments, or arbitrary scripting.
//! - Errors never embed raw cell values.

use std::collections::BTreeSet;
use std::fmt;

/// Maximum permitted UTF-8 byte length of an algebraic expression (`4 KiB`).
pub const MAX_ALGEBRAIC_BYTES: usize = 4096;

/// Maximum permitted number of tokens in one algebraic expression.
pub const MAX_ALGEBRAIC_TOKENS: usize = 256;

/// Maximum permitted recursive nesting depth (parentheses / unary chains).
pub const MAX_ALGEBRAIC_DEPTH: usize = 32;

/// Binary arithmetic operator supported in [`CompiledAlgebraicExpr`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AlgebraicOp {
    /// Addition (`+`).
    Add,
    /// Subtraction (`-`).
    Sub,
    /// Multiplication (`*`).
    Mul,
    /// Division (`/`).
    Div,
}

impl AlgebraicOp {
    /// Canonical operator symbol.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Add => "+",
            Self::Sub => "-",
            Self::Mul => "*",
            Self::Div => "/",
        }
    }
}

/// Exact numeric literal parsed from an algebraic expression.
///
/// Stored as an exact scaled `i128` (`unscaled * 10^(-scale)`) so integer and `Decimal128`
/// evaluation never loses precision through binary floating-point rounding.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AlgebraicLiteral {
    /// Exact unscaled integer value (always non-negative; unary negation is represented by
    /// [`AlgebraicExpr::UnaryNeg`]).
    pub unscaled: i128,
    /// Number of fractional decimal digits (`0` for integer literals, `0..=18`).
    pub scale: u8,
}

impl AlgebraicLiteral {
    /// Convert this literal to `f64` for floating-point target evaluation.
    #[must_use]
    #[expect(clippy::cast_precision_loss)]
    pub fn to_f64(self) -> f64 {
        let base = self.unscaled as f64;
        if self.scale == 0 {
            base
        } else {
            base / 10_f64.powi(i32::from(self.scale))
        }
    }
}

/// Parsed arithmetic expression AST node.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AlgebraicExpr {
    /// Exact numeric literal.
    Literal(AlgebraicLiteral),
    /// Reference to a transformed sibling column in the same table.
    Column(String),
    /// Unary negation (`-expr`).
    UnaryNeg(Box<Self>),
    /// Binary arithmetic operation (`left <op> right`).
    Binary {
        /// Arithmetic operator.
        op: AlgebraicOp,
        /// Left operand.
        left: Box<Self>,
        /// Right operand.
        right: Box<Self>,
    },
}

/// Typed parse/validation error returned by [`CompiledAlgebraicExpr::parse`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AlgebraicParseError {
    /// Expression string is empty or whitespace-only.
    EmptyExpression,
    /// Expression exceeds [`MAX_ALGEBRAIC_BYTES`].
    ExpressionTooLong {
        /// Actual UTF-8 byte length.
        bytes: usize,
        /// Maximum permitted byte length.
        max: usize,
    },
    /// Expression contains too many tokens.
    TooManyTokens {
        /// Actual token count.
        tokens: usize,
        /// Maximum permitted token count.
        max: usize,
    },
    /// Expression nesting exceeds [`MAX_ALGEBRAIC_DEPTH`].
    MaxDepthExceeded {
        /// Maximum permitted nesting depth.
        max: usize,
    },
    /// Unexpected character during lexing.
    UnexpectedChar {
        /// Offending character.
        ch: char,
        /// Zero-based byte offset.
        offset: usize,
    },
    /// Numeric literal is malformed or overflows exact `i128` / scale bounds.
    InvalidNumber {
        /// Zero-based byte offset.
        offset: usize,
        /// Actionable error detail.
        reason: String,
    },
    /// Unexpected token or end of input during parsing.
    UnexpectedToken {
        /// Description of what was expected.
        expected: &'static str,
        /// Zero-based byte offset.
        offset: usize,
    },
    /// Unclosed opening parenthesis `(`.
    UnclosedParen {
        /// Zero-based byte offset of the opening `(`.
        offset: usize,
    },
    /// Trailing tokens after a complete expression.
    TrailingTokens {
        /// Zero-based byte offset of the first trailing token.
        offset: usize,
    },
}

impl fmt::Display for AlgebraicParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::EmptyExpression => f.write_str("algebraic expression must not be empty"),
            Self::ExpressionTooLong { bytes, max } => write!(
                f,
                "algebraic expression exceeds maximum length of {max} bytes (got {bytes})"
            ),
            Self::TooManyTokens { tokens, max } => write!(
                f,
                "algebraic expression exceeds maximum token count of {max} (got {tokens})"
            ),
            Self::MaxDepthExceeded { max } => {
                write!(
                    f,
                    "algebraic expression exceeds maximum nesting depth of {max}"
                )
            }
            Self::UnexpectedChar { ch, offset } => {
                write!(f, "unexpected character `{ch}` at byte offset {offset}")
            }
            Self::InvalidNumber { offset, reason } => {
                write!(
                    f,
                    "invalid numeric literal at byte offset {offset}: {reason}"
                )
            }
            Self::UnexpectedToken { expected, offset } => {
                write!(f, "expected {expected} at byte offset {offset}")
            }
            Self::UnclosedParen { offset } => {
                write!(f, "unclosed `(` opened at byte offset {offset}")
            }
            Self::TrailingTokens { offset } => {
                write!(f, "unexpected trailing token at byte offset {offset}")
            }
        }
    }
}

impl std::error::Error for AlgebraicParseError {}

/// Compiled, validated arithmetic expression for [`crate::ColumnRule::Algebraic`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompiledAlgebraicExpr {
    expr: AlgebraicExpr,
    referenced_columns: Vec<String>,
}

impl CompiledAlgebraicExpr {
    /// Parse and validate an arithmetic expression string.
    ///
    /// # Errors
    /// Returns [`AlgebraicParseError`] if the expression is empty, exceeds bounds, or has invalid
    /// syntax.
    pub fn parse(input: &str) -> Result<Self, AlgebraicParseError> {
        if input.len() > MAX_ALGEBRAIC_BYTES {
            return Err(AlgebraicParseError::ExpressionTooLong {
                bytes: input.len(),
                max: MAX_ALGEBRAIC_BYTES,
            });
        }
        let tokens = tokenize(input)?;
        if tokens.is_empty() {
            return Err(AlgebraicParseError::EmptyExpression);
        }

        let mut parser = Parser {
            tokens: &tokens,
            pos: 0,
            depth: 0,
            end_offset: input.len(),
        };
        let expr = parser.parse_additive()?;
        if let Some(tok) = parser.peek() {
            return Err(AlgebraicParseError::TrailingTokens { offset: tok.offset });
        }

        let mut referenced_columns = Vec::new();
        let mut seen = BTreeSet::new();
        collect_columns(&expr, &mut seen, &mut referenced_columns);

        Ok(Self {
            expr,
            referenced_columns,
        })
    }

    /// Root AST node of this compiled expression.
    #[must_use]
    pub const fn expr(&self) -> &AlgebraicExpr {
        &self.expr
    }

    /// Deduplicated sibling column names referenced by this expression in first-appearance order.
    #[must_use]
    pub fn referenced_columns_ordered(&self) -> &[String] {
        &self.referenced_columns
    }
}

fn collect_columns(expr: &AlgebraicExpr, seen: &mut BTreeSet<String>, out: &mut Vec<String>) {
    match expr {
        AlgebraicExpr::Literal(_) => {}
        AlgebraicExpr::Column(name) => {
            if seen.insert(name.clone()) {
                out.push(name.clone());
            }
        }
        AlgebraicExpr::UnaryNeg(inner) => collect_columns(inner, seen, out),
        AlgebraicExpr::Binary { left, right, .. } => {
            collect_columns(left, seen, out);
            collect_columns(right, seen, out);
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum TokenKind {
    Plus,
    Minus,
    Star,
    Slash,
    LParen,
    RParen,
    Number(AlgebraicLiteral),
    Ident(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Token {
    kind: TokenKind,
    offset: usize,
}

const MAX_LITERAL_SCALE: u8 = 18;

#[expect(clippy::too_many_lines)]
fn tokenize(input: &str) -> Result<Vec<Token>, AlgebraicParseError> {
    let bytes = input.as_bytes();
    let mut i = 0usize;
    let mut tokens = Vec::new();

    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if tokens.len() >= MAX_ALGEBRAIC_TOKENS {
            return Err(AlgebraicParseError::TooManyTokens {
                tokens: tokens.len() + 1,
                max: MAX_ALGEBRAIC_TOKENS,
            });
        }

        let start = i;
        match b {
            b'+' => {
                tokens.push(Token {
                    kind: TokenKind::Plus,
                    offset: start,
                });
                i += 1;
            }
            b'-' => {
                tokens.push(Token {
                    kind: TokenKind::Minus,
                    offset: start,
                });
                i += 1;
            }
            b'*' => {
                tokens.push(Token {
                    kind: TokenKind::Star,
                    offset: start,
                });
                i += 1;
            }
            b'/' => {
                tokens.push(Token {
                    kind: TokenKind::Slash,
                    offset: start,
                });
                i += 1;
            }
            b'(' => {
                tokens.push(Token {
                    kind: TokenKind::LParen,
                    offset: start,
                });
                i += 1;
            }
            b')' => {
                tokens.push(Token {
                    kind: TokenKind::RParen,
                    offset: start,
                });
                i += 1;
            }
            b'0'..=b'9' => {
                let mut has_dot = false;
                let mut frac_digits: u8 = 0;
                let mut unscaled: i128 = 0;
                let mut saw_digit_after_dot = false;

                while i < bytes.len() {
                    let c = bytes[i];
                    if c.is_ascii_digit() {
                        if has_dot {
                            saw_digit_after_dot = true;
                            frac_digits = frac_digits.checked_add(1).ok_or_else(|| {
                                AlgebraicParseError::InvalidNumber {
                                    offset: start,
                                    reason: format!(
                                        "fractional precision exceeds maximum of {MAX_LITERAL_SCALE} digits"
                                    ),
                                }
                            })?;
                            if frac_digits > MAX_LITERAL_SCALE {
                                return Err(AlgebraicParseError::InvalidNumber {
                                    offset: start,
                                    reason: format!(
                                        "fractional precision exceeds maximum of {MAX_LITERAL_SCALE} digits"
                                    ),
                                });
                            }
                        }
                        let digit = i128::from(c - b'0');
                        unscaled = unscaled
                            .checked_mul(10)
                            .and_then(|v| v.checked_add(digit))
                            .ok_or_else(|| AlgebraicParseError::InvalidNumber {
                                offset: start,
                                reason: "numeric literal overflows 128-bit exact range".to_owned(),
                            })?;
                        i += 1;
                    } else if c == b'.' && !has_dot {
                        has_dot = true;
                        i += 1;
                    } else {
                        break;
                    }
                }

                if has_dot && !saw_digit_after_dot {
                    return Err(AlgebraicParseError::InvalidNumber {
                        offset: start,
                        reason: "expected digits after decimal point".to_owned(),
                    });
                }
                if i < bytes.len()
                    && (bytes[i].is_ascii_alphabetic() || bytes[i] == b'_' || bytes[i] == b'.')
                {
                    return Err(AlgebraicParseError::InvalidNumber {
                        offset: start,
                        reason: "malformed numeric literal".to_owned(),
                    });
                }

                tokens.push(Token {
                    kind: TokenKind::Number(AlgebraicLiteral {
                        unscaled,
                        scale: frac_digits,
                    }),
                    offset: start,
                });
            }
            b'a'..=b'z' | b'A'..=b'Z' | b'_' => {
                i += 1;
                while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                    i += 1;
                }
                let ident = input[start..i].to_owned();
                tokens.push(Token {
                    kind: TokenKind::Ident(ident),
                    offset: start,
                });
            }
            _ => {
                let ch = input[start..].chars().next().unwrap_or('?');
                return Err(AlgebraicParseError::UnexpectedChar { ch, offset: start });
            }
        }
    }

    Ok(tokens)
}

struct Parser<'a> {
    tokens: &'a [Token],
    pos: usize,
    depth: usize,
    end_offset: usize,
}

impl<'a> Parser<'a> {
    fn peek(&self) -> Option<&'a Token> {
        self.tokens.get(self.pos)
    }

    fn next(&mut self) -> Option<&'a Token> {
        let tok = self.tokens.get(self.pos)?;
        self.pos += 1;
        Some(tok)
    }

    fn current_offset(&self) -> usize {
        self.peek().map_or(self.end_offset, |t| t.offset)
    }

    fn enter_depth(&mut self) -> Result<(), AlgebraicParseError> {
        self.depth += 1;
        if self.depth > MAX_ALGEBRAIC_DEPTH {
            return Err(AlgebraicParseError::MaxDepthExceeded {
                max: MAX_ALGEBRAIC_DEPTH,
            });
        }
        Ok(())
    }

    fn exit_depth(&mut self) {
        self.depth = self.depth.saturating_sub(1);
    }

    fn parse_additive(&mut self) -> Result<AlgebraicExpr, AlgebraicParseError> {
        let mut lhs = self.parse_multiplicative()?;
        while let Some(tok) = self.peek() {
            let op = match tok.kind {
                TokenKind::Plus => AlgebraicOp::Add,
                TokenKind::Minus => AlgebraicOp::Sub,
                _ => break,
            };
            self.next();
            let rhs = self.parse_multiplicative()?;
            lhs = AlgebraicExpr::Binary {
                op,
                left: Box::new(lhs),
                right: Box::new(rhs),
            };
        }
        Ok(lhs)
    }

    fn parse_multiplicative(&mut self) -> Result<AlgebraicExpr, AlgebraicParseError> {
        let mut lhs = self.parse_unary()?;
        while let Some(tok) = self.peek() {
            let op = match tok.kind {
                TokenKind::Star => AlgebraicOp::Mul,
                TokenKind::Slash => AlgebraicOp::Div,
                _ => break,
            };
            self.next();
            let rhs = self.parse_unary()?;
            lhs = AlgebraicExpr::Binary {
                op,
                left: Box::new(lhs),
                right: Box::new(rhs),
            };
        }
        Ok(lhs)
    }

    fn parse_unary(&mut self) -> Result<AlgebraicExpr, AlgebraicParseError> {
        if let Some(tok) = self.peek() {
            match tok.kind {
                TokenKind::Minus => {
                    self.next();
                    self.enter_depth()?;
                    let inner = self.parse_unary();
                    self.exit_depth();
                    return Ok(AlgebraicExpr::UnaryNeg(Box::new(inner?)));
                }
                TokenKind::Plus => {
                    self.next();
                    self.enter_depth()?;
                    let inner = self.parse_unary();
                    self.exit_depth();
                    return inner;
                }
                _ => {}
            }
        }
        self.parse_primary()
    }

    fn parse_primary(&mut self) -> Result<AlgebraicExpr, AlgebraicParseError> {
        let offset = self.current_offset();
        let Some(tok) = self.next() else {
            return Err(AlgebraicParseError::UnexpectedToken {
                expected: "column name, numeric literal, or `(`",
                offset,
            });
        };
        match &tok.kind {
            TokenKind::Number(lit) => Ok(AlgebraicExpr::Literal(*lit)),
            TokenKind::Ident(name) => Ok(AlgebraicExpr::Column(name.clone())),
            TokenKind::LParen => {
                let open_offset = tok.offset;
                self.enter_depth()?;
                let inner = self.parse_additive();
                self.exit_depth();
                let inner = inner?;
                match self.next() {
                    Some(Token {
                        kind: TokenKind::RParen,
                        ..
                    }) => Ok(inner),
                    _ => Err(AlgebraicParseError::UnclosedParen {
                        offset: open_offset,
                    }),
                }
            }
            _ => Err(AlgebraicParseError::UnexpectedToken {
                expected: "column name, numeric literal, or `(`",
                offset: tok.offset,
            }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_invoice_formula_and_tracks_columns() {
        let compiled = CompiledAlgebraicExpr::parse("subtotal + tax - discount")
            .expect("valid formula should parse");
        assert_eq!(
            compiled.referenced_columns_ordered(),
            &[
                "subtotal".to_owned(),
                "tax".to_owned(),
                "discount".to_owned()
            ]
        );
    }

    #[test]
    fn parses_precedence_unary_and_parentheses() {
        let compiled = CompiledAlgebraicExpr::parse("-(unit_price * quantity) / 100.00 + fee")
            .expect("valid complex formula should parse");
        assert_eq!(
            compiled.referenced_columns_ordered(),
            &[
                "unit_price".to_owned(),
                "quantity".to_owned(),
                "fee".to_owned()
            ]
        );
    }

    #[test]
    fn rejects_empty_and_malformed_expressions() {
        assert_eq!(
            CompiledAlgebraicExpr::parse("   ").unwrap_err(),
            AlgebraicParseError::EmptyExpression
        );
        assert!(matches!(
            CompiledAlgebraicExpr::parse("(a + b").unwrap_err(),
            AlgebraicParseError::UnclosedParen { .. }
        ));
        assert!(matches!(
            CompiledAlgebraicExpr::parse("a + * b").unwrap_err(),
            AlgebraicParseError::UnexpectedToken { .. }
        ));
        assert!(matches!(
            CompiledAlgebraicExpr::parse("a b").unwrap_err(),
            AlgebraicParseError::TrailingTokens { .. }
        ));
        assert!(matches!(
            CompiledAlgebraicExpr::parse("a + 1.").unwrap_err(),
            AlgebraicParseError::InvalidNumber { .. }
        ));
    }

    #[test]
    fn enforces_nesting_depth_limit() {
        let deep = format!(
            "{}a{}",
            "(".repeat(MAX_ALGEBRAIC_DEPTH + 1),
            ")".repeat(MAX_ALGEBRAIC_DEPTH + 1)
        );
        assert_eq!(
            CompiledAlgebraicExpr::parse(&deep).unwrap_err(),
            AlgebraicParseError::MaxDepthExceeded {
                max: MAX_ALGEBRAIC_DEPTH
            }
        );
    }
}
