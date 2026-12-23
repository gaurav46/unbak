//! Bounded, clean-room `JSONPath` and `XPath` expression parsers for semi-structured masking rules.
//!
//! Both parsers enforce strict byte-length and segment-count limits to prevent pathological
//! inputs and return actionable, value-free syntax error messages suitable for policy compilation
//! and API validation.

use std::fmt;

/// Maximum permitted byte length of a `JSONPath` or `XPath` expression.
pub const MAX_PATH_EXPRESSION_BYTES: usize = 512;

/// Maximum permitted number of steps/segments in a `JSONPath` or `XPath` expression.
pub const MAX_PATH_SEGMENTS: usize = 64;

/// Maximum permitted number of recursive descent segments (`..field`, `..*`, or `//...`) in a
/// single `JSONPath` or `XPath` expression.
pub const MAX_RECURSIVE_DESCENT_SEGMENTS: usize = 3;

/// Maximum number of path rules allowed in a single `json_mask` or `xml_mask` column rule.
pub const MAX_PATH_RULES: usize = 64;

/// A single navigation segment in a parsed [`JsonPath`].
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum JsonPathSegment {
    /// Direct object property access (`.field` or `['field']` or `["field"]`).
    Field(String),
    /// Direct array element index (`[0]`, `[1]`, ...).
    Index(usize),
    /// Wildcard matching all object properties or array elements (`.*` or `[*]`).
    Wildcard,
    /// Recursive descent matching any descendant property with the given name (`..field`).
    RecursiveField(String),
    /// Recursive descent wildcard matching all descendants (`..*`).
    RecursiveWildcard,
}

/// Parsed, validated `JSONPath` expression (always rooted at `$`).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct JsonPath {
    segments: Vec<JsonPathSegment>,
}

impl JsonPath {
    /// Parse and validate a `JSONPath` expression.
    ///
    /// Supported syntax:
    /// - Root `$` followed by one or more segments:
    ///   - `.field_name` (unquoted identifier `[A-Za-z0-9_\-]+`)
    ///   - `.*` (wildcard)
    ///   - `..field_name` or `..*` (recursive descent)
    ///   - `[index]` (non-negative integer index)
    ///   - `[*]` (wildcard)
    ///   - `['quoted name']` or `["quoted name"]` (with `\\`, `\'`, `\"` escapes)
    ///
    /// # Errors
    /// Returns a human-readable syntax error message if the expression is empty, exceeds bounds,
    /// does not start with `$`, targets zero segments, or contains invalid syntax.
    pub fn parse(input: &str) -> std::result::Result<Self, String> {
        let trimmed = input.trim();
        if trimmed.is_empty() {
            return Err("JSONPath expression must not be empty".to_owned());
        }
        if trimmed.len() > MAX_PATH_EXPRESSION_BYTES {
            return Err(format!(
                "JSONPath expression exceeds maximum length of {MAX_PATH_EXPRESSION_BYTES} bytes"
            ));
        }
        let bytes = trimmed.as_bytes();
        if bytes.first() != Some(&b'$') {
            return Err("JSONPath expression must start with `$`".to_owned());
        }

        let mut pos = 1_usize;
        let mut segments = Vec::new();
        let mut recursive_descent_count = 0_usize;

        while pos < bytes.len() {
            if segments.len() >= MAX_PATH_SEGMENTS {
                return Err(format!(
                    "JSONPath expression exceeds maximum of {MAX_PATH_SEGMENTS} segments"
                ));
            }
            match bytes.get(pos).copied() {
                Some(b'.') => {
                    if bytes.get(pos + 1) == Some(&b'.') {
                        pos += 2;
                        let seg = parse_json_recursive_segment(trimmed, &mut pos)?;
                        recursive_descent_count += 1;
                        if recursive_descent_count > MAX_RECURSIVE_DESCENT_SEGMENTS {
                            return Err(format!(
                                "JSONPath expression exceeds maximum of {MAX_RECURSIVE_DESCENT_SEGMENTS} recursive descent segments"
                            ));
                        }
                        if matches!(seg, JsonPathSegment::RecursiveWildcard)
                            && matches!(segments.last(), Some(JsonPathSegment::RecursiveWildcard))
                        {
                            return Err(
                                "JSONPath expression must not contain consecutive recursive wildcard segments (`..*..*`)"
                                    .to_owned(),
                            );
                        }
                        segments.push(seg);
                    } else {
                        pos += 1;
                        let seg = parse_json_dot_segment(trimmed, &mut pos)?;
                        segments.push(seg);
                    }
                }
                Some(b'[') => {
                    pos += 1;
                    let seg = parse_json_bracket_segment(trimmed, &mut pos)?;
                    segments.push(seg);
                }
                Some(other) => {
                    return Err(format!(
                        "unexpected character `{}` at byte {pos} in JSONPath (expected `.` or `[`)",
                        other as char
                    ));
                }
                None => break,
            }
        }

        if segments.is_empty() {
            return Err(
                "JSONPath expression must target at least one path segment after `$`".to_owned(),
            );
        }

        Ok(Self { segments })
    }

    /// Borrow the parsed path segments in evaluation order.
    #[must_use]
    pub fn segments(&self) -> &[JsonPathSegment] {
        &self.segments
    }
}

fn is_json_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

fn parse_json_dot_segment(
    input: &str,
    pos: &mut usize,
) -> std::result::Result<JsonPathSegment, String> {
    let bytes = input.as_bytes();
    match bytes.get(*pos).copied() {
        None => Err("JSONPath cannot end with a trailing `.`".to_owned()),
        Some(b'*') => {
            *pos += 1;
            Ok(JsonPathSegment::Wildcard)
        }
        Some(b) if is_json_ident_byte(b) => {
            let start = *pos;
            while let Some(ch) = bytes.get(*pos).copied() {
                if is_json_ident_byte(ch) {
                    *pos += 1;
                } else {
                    break;
                }
            }
            let name = input
                .get(start..*pos)
                .ok_or_else(|| "invalid UTF-8 boundary in JSONPath field".to_owned())?;
            Ok(JsonPathSegment::Field(name.to_owned()))
        }
        Some(other) => Err(format!(
            "invalid JSONPath property name starting with `{}` at byte {}",
            other as char, *pos
        )),
    }
}

fn parse_json_recursive_segment(
    input: &str,
    pos: &mut usize,
) -> std::result::Result<JsonPathSegment, String> {
    let bytes = input.as_bytes();
    match bytes.get(*pos).copied() {
        None => Err("JSONPath cannot end with `..`".to_owned()),
        Some(b'*') => {
            *pos += 1;
            Ok(JsonPathSegment::RecursiveWildcard)
        }
        Some(b) if is_json_ident_byte(b) => {
            let start = *pos;
            while let Some(ch) = bytes.get(*pos).copied() {
                if is_json_ident_byte(ch) {
                    *pos += 1;
                } else {
                    break;
                }
            }
            let name = input
                .get(start..*pos)
                .ok_or_else(|| "invalid UTF-8 boundary in JSONPath recursive field".to_owned())?;
            Ok(JsonPathSegment::RecursiveField(name.to_owned()))
        }
        Some(other) => Err(format!(
            "invalid recursive descent target `{}` at byte {} in JSONPath",
            other as char, *pos
        )),
    }
}

fn parse_json_bracket_segment(
    input: &str,
    pos: &mut usize,
) -> std::result::Result<JsonPathSegment, String> {
    let bytes = input.as_bytes();
    match bytes.get(*pos).copied() {
        None => Err("unclosed `[` in JSONPath".to_owned()),
        Some(b'*') => {
            *pos += 1;
            if bytes.get(*pos) != Some(&b']') {
                return Err("expected `]` after `[*` in JSONPath".to_owned());
            }
            *pos += 1;
            Ok(JsonPathSegment::Wildcard)
        }
        Some(quote @ (b'\'' | b'"')) => {
            *pos += 1;
            let name = parse_quoted_string(input, pos, quote, "JSONPath bracket key")?;
            if name.is_empty() {
                return Err("JSONPath bracket property name must not be empty".to_owned());
            }
            if bytes.get(*pos) != Some(&b']') {
                return Err("expected `]` after quoted property name in JSONPath".to_owned());
            }
            *pos += 1;
            Ok(JsonPathSegment::Field(name))
        }
        Some(b) if b.is_ascii_digit() => {
            let start = *pos;
            while let Some(ch) = bytes.get(*pos).copied() {
                if ch.is_ascii_digit() {
                    *pos += 1;
                } else {
                    break;
                }
            }
            if bytes.get(*pos) != Some(&b']') {
                return Err("expected `]` after array index in JSONPath".to_owned());
            }
            let digits = input
                .get(start..*pos)
                .ok_or_else(|| "invalid index slice in JSONPath".to_owned())?;
            let idx = digits
                .parse::<usize>()
                .map_err(|_| format!("invalid array index `{digits}` in JSONPath"))?;
            *pos += 1;
            Ok(JsonPathSegment::Index(idx))
        }
        Some(other) => Err(format!(
            "invalid JSONPath bracket expression starting with `{}` at byte {}",
            other as char, *pos
        )),
    }
}

fn parse_quoted_string(
    input: &str,
    pos: &mut usize,
    quote: u8,
    context: &str,
) -> std::result::Result<String, String> {
    let mut out = String::new();
    let rest = input
        .get(*pos..)
        .ok_or_else(|| format!("unterminated string in {context}"))?;
    let mut chars = rest.char_indices();
    while let Some((rel_idx, ch)) = chars.next() {
        if ch as u32 == u32::from(quote) {
            *pos += rel_idx + ch.len_utf8();
            return Ok(out);
        }
        if ch == '\\' {
            let Some((_, escaped)) = chars.next() else {
                return Err(format!("trailing backslash escape in {context}"));
            };
            match escaped {
                '\\' => out.push('\\'),
                '\'' => out.push('\''),
                '"' => out.push('"'),
                'n' => out.push('\n'),
                'r' => out.push('\r'),
                't' => out.push('\t'),
                other => out.push(other),
            }
        } else {
            out.push(ch);
        }
    }
    Err(format!("unterminated quoted string in {context}"))
}

/// Optional predicate filter on an [`XPathStep`].
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum XPathPredicate {
    /// 1-based positional index (`[1]`, `[2]`, ...).
    Position(usize),
    /// Attribute equality filter (`[@attr='value']` or `[@attr="value"]`).
    AttrEquals {
        /// Attribute name (without leading `@`).
        name: String,
        /// Expected attribute value.
        value: String,
    },
}

/// Axis selector for an [`XPathStep`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum XPathAxis {
    /// Direct child (`/`).
    Child,
    /// Descendant-or-self (`//`).
    Descendant,
}

/// Target node matcher for an [`XPathStep`].
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum XPathNodeTest {
    /// Specific element name (including optional namespace prefix, e.g. `hl7:patient`).
    Element(String),
    /// Any element (`*`).
    AnyElement,
    /// Specific attribute (`@mrn`). Only valid as the final step.
    Attribute(String),
    /// Any attribute (`@*`). Only valid as the final step.
    AnyAttribute,
    /// Explicit leaf text selector (`text()`). Only valid as the final step.
    Text,
}

/// A single step in a parsed [`XPath`].
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct XPathStep {
    /// Navigation axis (`/` or `//`).
    pub axis: XPathAxis,
    /// Node test (element, wildcard, attribute, or `text()`).
    pub test: XPathNodeTest,
    /// Optional predicate (`[1]` or `[@attr='val']`).
    pub predicate: Option<XPathPredicate>,
}

/// Parsed, validated `XPath` location path expression (rooted at `/` or `//`).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct XPath {
    steps: Vec<XPathStep>,
}

impl XPath {
    /// Parse and validate an `XPath` location path for XML leaf or attribute masking.
    ///
    /// Supported syntax:
    /// - Leading `/` (absolute from document root) or `//` (descendant-or-self).
    /// - Element steps separated by `/` or `//`, supporting element names (including namespace
    ///   prefixes such as `hl7:id`), `*`, optional 1-based position predicates `[1]` or attribute
    ///   equality predicates `[@type='mrn']`, and optional final `@attr`, `@*`, or `text()` step.
    ///
    /// # Errors
    /// Returns a human-readable syntax error message if the expression is empty, exceeds bounds,
    /// does not start with `/`, ends with `/`, places `@attr`/`text()` before the final step,
    /// or contains invalid tokens.
    pub fn parse(input: &str) -> std::result::Result<Self, String> {
        let trimmed = input.trim();
        if trimmed.is_empty() {
            return Err("XPath expression must not be empty".to_owned());
        }
        if trimmed.len() > MAX_PATH_EXPRESSION_BYTES {
            return Err(format!(
                "XPath expression exceeds maximum length of {MAX_PATH_EXPRESSION_BYTES} bytes"
            ));
        }
        let bytes = trimmed.as_bytes();
        if bytes.first() != Some(&b'/') {
            return Err("XPath expression must start with `/` or `//`".to_owned());
        }

        let mut pos = 0_usize;
        let mut steps = Vec::new();
        let mut recursive_descent_count = 0_usize;

        while pos < bytes.len() {
            if steps.len() >= MAX_PATH_SEGMENTS {
                return Err(format!(
                    "XPath expression exceeds maximum of {MAX_PATH_SEGMENTS} steps"
                ));
            }
            let axis = if bytes.get(pos) == Some(&b'/') && bytes.get(pos + 1) == Some(&b'/') {
                pos += 2;
                recursive_descent_count += 1;
                if recursive_descent_count > MAX_RECURSIVE_DESCENT_SEGMENTS {
                    return Err(format!(
                        "XPath expression exceeds maximum of {MAX_RECURSIVE_DESCENT_SEGMENTS} recursive descent steps"
                    ));
                }
                XPathAxis::Descendant
            } else if bytes.get(pos) == Some(&b'/') {
                pos += 1;
                XPathAxis::Child
            } else {
                return Err(format!(
                    "expected `/` or `//` at byte {pos} in XPath expression"
                ));
            };

            if pos >= bytes.len() {
                return Err("XPath expression cannot end with a trailing `/`".to_owned());
            }

            let test = parse_xpath_node_test(trimmed, &mut pos)?;
            let is_terminal = matches!(
                test,
                XPathNodeTest::Attribute(_) | XPathNodeTest::AnyAttribute | XPathNodeTest::Text
            );

            let predicate = if bytes.get(pos) == Some(&b'[') {
                if is_terminal {
                    return Err(
                        "XPath predicates are not supported on attribute or `text()` steps"
                            .to_owned(),
                    );
                }
                pos += 1;
                Some(parse_xpath_predicate(trimmed, &mut pos)?)
            } else {
                None
            };

            if is_terminal && pos < bytes.len() {
                return Err(
                    "XPath attribute (`@...`) or `text()` selector must be the final step"
                        .to_owned(),
                );
            }

            let step = XPathStep {
                axis,
                test,
                predicate,
            };
            if is_bare_recursive_wildcard_step(&step)
                && steps.last().is_some_and(is_bare_recursive_wildcard_step)
            {
                return Err(
                    "XPath expression must not contain consecutive recursive wildcard steps (`//*//*`)"
                        .to_owned(),
                );
            }
            steps.push(step);
        }

        if steps.is_empty() {
            return Err("XPath expression must contain at least one step".to_owned());
        }

        Ok(Self { steps })
    }

    /// Borrow the parsed `XPath` steps in evaluation order.
    #[must_use]
    pub fn steps(&self) -> &[XPathStep] {
        &self.steps
    }
}

fn is_bare_recursive_wildcard_step(step: &XPathStep) -> bool {
    step.axis == XPathAxis::Descendant
        && step.test == XPathNodeTest::AnyElement
        && step.predicate.is_none()
}

fn is_xml_name_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

fn is_xml_name_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || b == b'.' || b == b':'
}

fn parse_xml_name(input: &str, pos: &mut usize, kind: &str) -> std::result::Result<String, String> {
    let bytes = input.as_bytes();
    let Some(first) = bytes.get(*pos).copied() else {
        return Err(format!("expected {kind} name in XPath"));
    };
    if !is_xml_name_start(first) {
        return Err(format!(
            "invalid {kind} name starting with `{}` at byte {} in XPath",
            first as char, *pos
        ));
    }
    let start = *pos;
    *pos += 1;
    while let Some(ch) = bytes.get(*pos).copied() {
        if is_xml_name_char(ch) {
            *pos += 1;
        } else {
            break;
        }
    }
    input
        .get(start..*pos)
        .map(str::to_owned)
        .ok_or_else(|| format!("invalid UTF-8 boundary in XPath {kind} name"))
}

fn parse_xpath_node_test(
    input: &str,
    pos: &mut usize,
) -> std::result::Result<XPathNodeTest, String> {
    let bytes = input.as_bytes();
    if input.get(*pos..).is_some_and(|s| s.starts_with("text()")) {
        *pos += 6;
        return Ok(XPathNodeTest::Text);
    }
    match bytes.get(*pos).copied() {
        Some(b'*') => {
            *pos += 1;
            Ok(XPathNodeTest::AnyElement)
        }
        Some(b'@') => {
            *pos += 1;
            if bytes.get(*pos) == Some(&b'*') {
                *pos += 1;
                Ok(XPathNodeTest::AnyAttribute)
            } else {
                let name = parse_xml_name(input, pos, "attribute")?;
                Ok(XPathNodeTest::Attribute(name))
            }
        }
        Some(_) => {
            let name = parse_xml_name(input, pos, "element")?;
            Ok(XPathNodeTest::Element(name))
        }
        None => Err("unexpected end of XPath step".to_owned()),
    }
}

fn parse_xpath_predicate(
    input: &str,
    pos: &mut usize,
) -> std::result::Result<XPathPredicate, String> {
    let bytes = input.as_bytes();
    skip_ascii_ws(bytes, pos);
    match bytes.get(*pos).copied() {
        None => Err("unclosed `[` predicate in XPath".to_owned()),
        Some(b'@') => {
            *pos += 1;
            let name = parse_xml_name(input, pos, "predicate attribute")?;
            skip_ascii_ws(bytes, pos);
            if bytes.get(*pos) != Some(&b'=') {
                return Err("expected `=` in XPath attribute predicate".to_owned());
            }
            *pos += 1;
            skip_ascii_ws(bytes, pos);
            let quote = match bytes.get(*pos).copied() {
                Some(q @ (b'\'' | b'"')) => {
                    *pos += 1;
                    q
                }
                _ => {
                    return Err(
                        "expected quoted string value in XPath attribute predicate".to_owned()
                    );
                }
            };
            let value = parse_quoted_string(input, pos, quote, "XPath attribute predicate")?;
            skip_ascii_ws(bytes, pos);
            if bytes.get(*pos) != Some(&b']') {
                return Err("expected `]` to close XPath attribute predicate".to_owned());
            }
            *pos += 1;
            Ok(XPathPredicate::AttrEquals { name, value })
        }
        Some(b) if b.is_ascii_digit() => {
            let start = *pos;
            while let Some(ch) = bytes.get(*pos).copied() {
                if ch.is_ascii_digit() {
                    *pos += 1;
                } else {
                    break;
                }
            }
            let digits = input
                .get(start..*pos)
                .ok_or_else(|| "invalid XPath position slice".to_owned())?;
            let index = digits
                .parse::<usize>()
                .map_err(|_| format!("invalid XPath position `{digits}`"))?;
            if index == 0 {
                return Err("XPath positional predicates are 1-based and must be >= 1".to_owned());
            }
            skip_ascii_ws(bytes, pos);
            if bytes.get(*pos) != Some(&b']') {
                return Err("expected `]` to close XPath positional predicate".to_owned());
            }
            *pos += 1;
            Ok(XPathPredicate::Position(index))
        }
        Some(other) => Err(format!(
            "unsupported XPath predicate starting with `{}` at byte {}",
            other as char, *pos
        )),
    }
}

fn skip_ascii_ws(bytes: &[u8], pos: &mut usize) {
    while let Some(b) = bytes.get(*pos).copied() {
        if b.is_ascii_whitespace() {
            *pos += 1;
        } else {
            break;
        }
    }
}

impl fmt::Display for JsonPath {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("$")?;
        for seg in &self.segments {
            match seg {
                JsonPathSegment::Field(name) => write!(f, ".{name}")?,
                JsonPathSegment::Index(idx) => write!(f, "[{idx}]")?,
                JsonPathSegment::Wildcard => f.write_str("[*]")?,
                JsonPathSegment::RecursiveField(name) => write!(f, "..{name}")?,
                JsonPathSegment::RecursiveWildcard => f.write_str("..*")?,
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jsonpath_valid_expressions_parse() {
        let p = JsonPath::parse("$.patient.mrn").expect("simple path");
        assert_eq!(
            p.segments(),
            &[
                JsonPathSegment::Field("patient".to_owned()),
                JsonPathSegment::Field("mrn".to_owned()),
            ]
        );

        let p2 = JsonPath::parse("$.contacts[0].email").expect("array index");
        assert_eq!(
            p2.segments(),
            &[
                JsonPathSegment::Field("contacts".to_owned()),
                JsonPathSegment::Index(0),
                JsonPathSegment::Field("email".to_owned()),
            ]
        );

        let p3 = JsonPath::parse("$.items[*]['full name']").expect("wildcard + quoted");
        assert_eq!(
            p3.segments(),
            &[
                JsonPathSegment::Field("items".to_owned()),
                JsonPathSegment::Wildcard,
                JsonPathSegment::Field("full name".to_owned()),
            ]
        );

        let p4 = JsonPath::parse("$..ssn").expect("recursive descent");
        assert_eq!(
            p4.segments(),
            &[JsonPathSegment::RecursiveField("ssn".to_owned())]
        );
    }

    #[test]
    fn jsonpath_invalid_expressions_fail() {
        for bad in [
            "",
            "$",
            "patient.mrn",
            "$.",
            "$..",
            "$.patient.",
            "$.items[abc]",
            "$.items[0",
            "$.items['unterminated]",
            "$.items['']",
        ] {
            assert!(
                JsonPath::parse(bad).is_err(),
                "expected error for invalid JSONPath `{bad}`"
            );
        }
    }

    #[test]
    fn xpath_valid_expressions_parse() {
        let x1 = XPath::parse("//patient/mrn").expect("descendant + child");
        assert_eq!(x1.steps().len(), 2);
        assert_eq!(x1.steps()[0].axis, XPathAxis::Descendant);
        assert_eq!(
            x1.steps()[0].test,
            XPathNodeTest::Element("patient".to_owned())
        );

        let x2 = XPath::parse("/encounter/patient[@role='primary']/@mrn").expect("attr + pred");
        assert_eq!(x2.steps().len(), 3);
        assert_eq!(
            x2.steps()[1].predicate,
            Some(XPathPredicate::AttrEquals {
                name: "role".to_owned(),
                value: "primary".to_owned(),
            })
        );
        assert_eq!(
            x2.steps()[2].test,
            XPathNodeTest::Attribute("mrn".to_owned())
        );

        let x3 = XPath::parse("/root/items/item[1]/text()").expect("position + text()");
        assert_eq!(x3.steps().len(), 4);
        assert_eq!(x3.steps()[2].predicate, Some(XPathPredicate::Position(1)));
        assert_eq!(x3.steps()[3].test, XPathNodeTest::Text);
    }

    #[test]
    fn xpath_invalid_expressions_fail() {
        for bad in [
            "",
            "patient/mrn",
            "/",
            "//",
            "//patient/",
            "//patient/@mrn/child",
            "//patient/text()/more",
            "//patient[0]",
            "//patient[@id=unquoted]",
            "//patient[",
        ] {
            assert!(
                XPath::parse(bad).is_err(),
                "expected error for invalid XPath `{bad}`"
            );
        }
    }

    #[test]
    fn jsonpath_recursive_descent_limits_and_consecutive_wildcards() {
        // Legitimate paths within MAX_RECURSIVE_DESCENT_SEGMENTS succeed.
        assert!(JsonPath::parse("$..ssn").is_ok());
        assert!(JsonPath::parse("$..patient..mrn").is_ok());
        assert!(JsonPath::parse("$..a..b..c").is_ok());
        assert!(JsonPath::parse("$..*.field..ssn").is_ok());

        // Consecutive recursive wildcards are rejected.
        let consec_err = JsonPath::parse("$..*..*").expect_err("consecutive ..*..* must fail");
        assert!(
            consec_err.contains("consecutive recursive wildcard"),
            "unexpected error: {consec_err}"
        );
        assert!(JsonPath::parse("$.root..*..*.leaf").is_err());

        // Exceeding MAX_RECURSIVE_DESCENT_SEGMENTS is rejected.
        let too_many_fields =
            JsonPath::parse("$..a..b..c..d").expect_err("4 recursive fields must fail");
        assert!(
            too_many_fields.contains("recursive descent"),
            "unexpected error: {too_many_fields}"
        );
        let repeated_wildcards = format!("${}", "..*".repeat(14));
        assert!(JsonPath::parse(&repeated_wildcards).is_err());
        let alternating = "$..*..a..*..b";
        assert!(JsonPath::parse(alternating).is_err());
    }

    #[test]
    fn xpath_recursive_descent_limits_and_consecutive_wildcards() {
        // Legitimate paths within MAX_RECURSIVE_DESCENT_SEGMENTS succeed.
        assert!(XPath::parse("//patient//mrn").is_ok());
        assert!(XPath::parse("//a//b//c").is_ok());
        assert!(XPath::parse("//patient//contact//@mrn").is_ok());
        assert!(XPath::parse("//*[1]//*[1]").is_ok());

        // Consecutive bare recursive wildcards are rejected.
        let consec_err = XPath::parse("//*//*").expect_err("consecutive //*//* must fail");
        assert!(
            consec_err.contains("consecutive recursive wildcard"),
            "unexpected error: {consec_err}"
        );
        assert!(XPath::parse("/root//*//*").is_err());

        // Exceeding MAX_RECURSIVE_DESCENT_SEGMENTS is rejected.
        let too_many_elems =
            XPath::parse("//a//b//c//d").expect_err("4 descendant steps must fail");
        assert!(
            too_many_elems.contains("recursive descent"),
            "unexpected error: {too_many_elems}"
        );
        let repeated_wildcards = "//*".repeat(13);
        assert!(XPath::parse(&repeated_wildcards).is_err());
        let alternating = "//*//a//*//b";
        assert!(XPath::parse(alternating).is_err());
    }
}
