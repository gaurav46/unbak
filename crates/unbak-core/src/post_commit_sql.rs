//! Strict SQL splitting and allowlist/blocklist validation for ClickHouse post-commit scripts.
//!
//! Enforced in both the control plane (`unbak-server`) and the ClickHouse sink (`sink-clickhouse`)
//! as defense in depth so post-commit scripts can only run explicitly permitted maintenance
//! statements scoped to the configured database and can never invoke destructive/administrative
//! DDL or external table functions.

use crate::error::{Error, Result};
use crate::sink::validate_ident;

const CONTEXT: &str = "post_commit_sql::validate";

/// ClickHouse external and side-effecting table functions that must never be invoked from
/// post-commit SQL scripts (all lowercase for case-insensitive matching).
const BLOCKED_TABLE_FUNCTIONS: &[&str] = &[
    "url",
    "s3",
    "s3cluster",
    "remote",
    "remotesecure",
    "file",
    "filecluster",
    "hdfs",
    "hdfscluster",
    "jdbc",
    "odbc",
    "mysql",
    "postgresql",
    "input",
    "cluster",
    "clusterallreplicas",
    "azureblobstorage",
    "azureblobstoragecluster",
    "gcs",
    "oss",
    "cosn",
    "deltalake",
    "iceberg",
    "icebergs3",
    "hudi",
    "sqlite",
    "mongodb",
    "redis",
    "executable",
];

/// Split a SQL script into non-empty, comment-stripped top-level statements separated by `;`.
///
/// Respects single-quoted literals (`'...'` with `''` and `\'` escapes), double-quoted
/// identifiers (`"..."` with `""` and `\"` escapes), backtick identifiers (`` `...` `` with
/// `` `` `` and `` \` `` escapes), `--` line comments, and nested `/* ... */` block comments.
///
/// # Errors
/// Returns [`Error::InvalidInput`] if the script contains a NUL byte or an unterminated string
/// literal, quoted identifier, or block comment.
pub fn split_sql_statements(sql: &str) -> Result<Vec<String>> {
    if sql.contains('\0') {
        return Err(Error::data(
            CONTEXT,
            "post-commit SQL must not contain NUL bytes",
        ));
    }

    let mut statements = Vec::new();
    let mut current = String::new();
    let mut chars = sql.chars().peekable();
    let mut in_single = false;
    let mut in_double = false;
    let mut in_backtick = false;
    let mut in_line_comment = false;
    let mut block_comment_depth: usize = 0;

    while let Some(ch) = chars.next() {
        if in_line_comment {
            if ch == '\n' {
                in_line_comment = false;
                current.push(ch);
            }
            continue;
        }
        if block_comment_depth > 0 {
            if ch == '/' && chars.peek() == Some(&'*') {
                let _ = chars.next();
                block_comment_depth = block_comment_depth.saturating_add(1);
            } else if ch == '*' && chars.peek() == Some(&'/') {
                let _ = chars.next();
                block_comment_depth -= 1;
                if block_comment_depth == 0 {
                    current.push(' ');
                }
            }
            continue;
        }
        if in_single {
            current.push(ch);
            if ch == '\\' {
                if let Some(escaped) = chars.next() {
                    current.push(escaped);
                }
            } else if ch == '\'' {
                if chars.peek() == Some(&'\'') {
                    if let Some(doubled) = chars.next() {
                        current.push(doubled);
                    }
                } else {
                    in_single = false;
                }
            }
            continue;
        }
        if in_double {
            current.push(ch);
            if ch == '\\' {
                if let Some(escaped) = chars.next() {
                    current.push(escaped);
                }
            } else if ch == '"' {
                if chars.peek() == Some(&'"') {
                    if let Some(doubled) = chars.next() {
                        current.push(doubled);
                    }
                } else {
                    in_double = false;
                }
            }
            continue;
        }
        if in_backtick {
            current.push(ch);
            if ch == '\\' {
                if let Some(escaped) = chars.next() {
                    current.push(escaped);
                }
            } else if ch == '`' {
                if chars.peek() == Some(&'`') {
                    if let Some(doubled) = chars.next() {
                        current.push(doubled);
                    }
                } else {
                    in_backtick = false;
                }
            }
            continue;
        }

        if ch == '-' && chars.peek() == Some(&'-') {
            let _ = chars.next();
            in_line_comment = true;
            continue;
        }
        if ch == '/' && chars.peek() == Some(&'*') {
            let _ = chars.next();
            block_comment_depth = 1;
            continue;
        }
        if ch == '\'' {
            in_single = true;
            current.push(ch);
            continue;
        }
        if ch == '"' {
            in_double = true;
            current.push(ch);
            continue;
        }
        if ch == '`' {
            in_backtick = true;
            current.push(ch);
            continue;
        }
        if ch == ';' {
            let trimmed = current.trim();
            if !trimmed.is_empty() {
                statements.push(trimmed.to_owned());
            }
            current.clear();
            continue;
        }
        current.push(ch);
    }

    if in_single {
        return Err(Error::data(
            CONTEXT,
            "unterminated single-quoted string literal in post-commit SQL",
        ));
    }
    if in_double {
        return Err(Error::data(
            CONTEXT,
            "unterminated double-quoted identifier in post-commit SQL",
        ));
    }
    if in_backtick {
        return Err(Error::data(
            CONTEXT,
            "unterminated backtick-quoted identifier in post-commit SQL",
        ));
    }
    if block_comment_depth > 0 {
        return Err(Error::data(
            CONTEXT,
            "unterminated block comment in post-commit SQL",
        ));
    }

    let trimmed = current.trim();
    if !trimmed.is_empty() {
        statements.push(trimmed.to_owned());
    }
    Ok(statements)
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum SqlToken {
    /// Unquoted keyword or identifier.
    Word(String),
    /// Double-quoted or backtick-quoted identifier (unquoted payload).
    QuotedIdent(String),
    /// Single-quoted string literal (unquoted payload).
    StringLiteral(String),
    /// Unsigned integer literal.
    Number(String),
    /// Period separator (`.`).
    Dot,
    /// Opening parenthesis (`(`).
    LParen,
    /// Closing parenthesis (`)`).
    RParen,
    /// Other single-character punctuation/operator.
    Punct(char),
}

impl SqlToken {
    fn is_keyword(&self, expected_upper: &str) -> bool {
        matches!(self, Self::Word(w) if w.eq_ignore_ascii_case(expected_upper))
    }

    fn as_ident(&self) -> Option<&str> {
        match self {
            Self::Word(s) | Self::QuotedIdent(s) => Some(s.as_str()),
            _ => None,
        }
    }
}

fn tokenize_statement(stmt: &str) -> Result<Vec<SqlToken>> {
    let mut tokens = Vec::new();
    let mut chars = stmt.chars().peekable();

    while let Some(&ch) = chars.peek() {
        if ch.is_whitespace() {
            let _ = chars.next();
            continue;
        }
        if ch.is_control() {
            return Err(Error::data(
                CONTEXT,
                "post-commit SQL contains disallowed control characters",
            ));
        }

        match ch {
            '.' => {
                let _ = chars.next();
                tokens.push(SqlToken::Dot);
            }
            '(' => {
                let _ = chars.next();
                tokens.push(SqlToken::LParen);
            }
            ')' => {
                let _ = chars.next();
                tokens.push(SqlToken::RParen);
            }
            '\'' => {
                let _ = chars.next();
                let mut lit = String::new();
                let mut closed = false;
                while let Some(c) = chars.next() {
                    if c == '\\' {
                        let Some(escaped) = chars.next() else {
                            return Err(Error::data(
                                CONTEXT,
                                "unterminated escape in single-quoted literal",
                            ));
                        };
                        lit.push(escaped);
                    } else if c == '\'' {
                        if chars.peek() == Some(&'\'') {
                            let _ = chars.next();
                            lit.push('\'');
                        } else {
                            closed = true;
                            break;
                        }
                    } else {
                        lit.push(c);
                    }
                }
                if !closed {
                    return Err(Error::data(
                        CONTEXT,
                        "unterminated single-quoted string literal in post-commit SQL",
                    ));
                }
                tokens.push(SqlToken::StringLiteral(lit));
            }
            '"' | '`' => {
                let quote = ch;
                let _ = chars.next();
                let mut ident = String::new();
                let mut closed = false;
                while let Some(c) = chars.next() {
                    if c == '\\' {
                        let Some(escaped) = chars.next() else {
                            return Err(Error::data(
                                CONTEXT,
                                "unterminated escape in quoted identifier",
                            ));
                        };
                        ident.push(escaped);
                    } else if c == quote {
                        if chars.peek() == Some(&quote) {
                            let _ = chars.next();
                            ident.push(quote);
                        } else {
                            closed = true;
                            break;
                        }
                    } else {
                        ident.push(c);
                    }
                }
                if !closed {
                    return Err(Error::data(
                        CONTEXT,
                        "unterminated quoted identifier in post-commit SQL",
                    ));
                }
                tokens.push(SqlToken::QuotedIdent(ident));
            }
            c if c.is_ascii_alphabetic() || c == '_' => {
                let mut word = String::new();
                while let Some(&next) = chars.peek() {
                    if next.is_ascii_alphanumeric() || next == '_' {
                        word.push(next);
                        let _ = chars.next();
                    } else {
                        break;
                    }
                }
                tokens.push(SqlToken::Word(word));
            }
            c if c.is_ascii_digit() => {
                let mut num = String::new();
                while let Some(&next) = chars.peek() {
                    if next.is_ascii_digit() {
                        num.push(next);
                        let _ = chars.next();
                    } else {
                        break;
                    }
                }
                tokens.push(SqlToken::Number(num));
            }
            other => {
                let _ = chars.next();
                tokens.push(SqlToken::Punct(other));
            }
        }
    }

    Ok(tokens)
}

fn check_blocked_table_functions(tokens: &[SqlToken]) -> Result<()> {
    for [first, second] in tokens.array_windows() {
        if let (Some(name), SqlToken::LParen) = (first.as_ident(), second) {
            let lower = name.to_ascii_lowercase();
            if BLOCKED_TABLE_FUNCTIONS.contains(&lower.as_str()) {
                return Err(Error::data(
                    CONTEXT,
                    format!(
                        "ClickHouse external table function `{lower}()` is not permitted in post-commit SQL"
                    ),
                ));
            }
        }
    }
    Ok(())
}

/// Parse a target identifier `[db.]object` starting at `pos`, validate identifier syntax, and
/// enforce database scoping against `allowed_database`. Returns the next token index.
fn parse_scoped_target(
    tokens: &[SqlToken],
    pos: usize,
    allowed_database: Option<&str>,
    role: &'static str,
) -> Result<usize> {
    let Some(first) = tokens.get(pos).and_then(SqlToken::as_ident) else {
        return Err(Error::data(
            CONTEXT,
            format!("expected {role} identifier in ClickHouse post-commit SQL"),
        ));
    };

    if matches!(tokens.get(pos + 1), Some(SqlToken::Dot)) {
        let db = first;
        validate_ident(db, "database")?;
        let Some(obj) = tokens.get(pos + 2).and_then(SqlToken::as_ident) else {
            return Err(Error::data(
                CONTEXT,
                format!("expected {role} name after `{db}.` in ClickHouse post-commit SQL"),
            ));
        };
        validate_ident(obj, role)?;

        match allowed_database {
            Some(expected_db) => {
                if db != expected_db {
                    return Err(Error::data(
                        CONTEXT,
                        format!(
                            "cross-database reference `{db}.{obj}` is not permitted; statements must target configured database `{expected_db}`"
                        ),
                    ));
                }
            }
            None => {
                return Err(Error::data(
                    CONTEXT,
                    format!(
                        "database-qualified reference `{db}.{obj}` requires a configured ClickHouse database on the sink"
                    ),
                ));
            }
        }
        Ok(pos + 3)
    } else {
        validate_ident(first, role)?;
        Ok(pos + 1)
    }
}

fn validate_single_statement(tokens: &[SqlToken], allowed_database: Option<&str>) -> Result<()> {
    if tokens.is_empty() {
        return Err(Error::data(
            CONTEXT,
            "post-commit SQL script contains an empty statement",
        ));
    }

    // Defense in depth: explicitly reject external table functions before statement matching so
    // callers receive a clear diagnostic regardless of where the call appears.
    check_blocked_table_functions(tokens)?;

    // 1. SYSTEM REFRESH VIEW [db.]view
    //    SYSTEM WAIT VIEW [db.]view
    //    SYSTEM RELOAD DICTIONARY [db.]dict
    //    SYSTEM RELOAD DICTIONARIES
    if tokens[0].is_keyword("SYSTEM") {
        if tokens.len() >= 3
            && (tokens[1].is_keyword("REFRESH") || tokens[1].is_keyword("WAIT"))
            && tokens[2].is_keyword("VIEW")
        {
            let next = parse_scoped_target(tokens, 3, allowed_database, "view")?;
            if next != tokens.len() {
                return Err(Error::data(
                    CONTEXT,
                    "unexpected trailing tokens in `SYSTEM REFRESH/WAIT VIEW` statement",
                ));
            }
            return Ok(());
        }

        if tokens.len() == 3
            && tokens[1].is_keyword("RELOAD")
            && tokens[2].is_keyword("DICTIONARIES")
        {
            return Ok(());
        }

        if tokens.len() >= 3 && tokens[1].is_keyword("RELOAD") && tokens[2].is_keyword("DICTIONARY")
        {
            let next = parse_scoped_target(tokens, 3, allowed_database, "dictionary")?;
            if next != tokens.len() {
                return Err(Error::data(
                    CONTEXT,
                    "unexpected trailing tokens in `SYSTEM RELOAD DICTIONARY` statement",
                ));
            }
            return Ok(());
        }

        return Err(Error::data(
            CONTEXT,
            "unsupported `SYSTEM` command in ClickHouse post-commit SQL; only `SYSTEM REFRESH VIEW`, `SYSTEM WAIT VIEW`, `SYSTEM RELOAD DICTIONARY`, and `SYSTEM RELOAD DICTIONARIES` are allowed",
        ));
    }

    // 2. REFRESH MATERIALIZED VIEW [db.]view
    if tokens.len() >= 3
        && tokens[0].is_keyword("REFRESH")
        && tokens[1].is_keyword("MATERIALIZED")
        && tokens[2].is_keyword("VIEW")
    {
        let next = parse_scoped_target(tokens, 3, allowed_database, "view")?;
        if next != tokens.len() {
            return Err(Error::data(
                CONTEXT,
                "unexpected trailing tokens in `REFRESH MATERIALIZED VIEW` statement",
            ));
        }
        return Ok(());
    }

    // 3. OPTIMIZE TABLE [db.]table [PARTITION [ID] <value>] [FINAL] [DEDUPLICATE]
    if tokens.len() >= 2 && tokens[0].is_keyword("OPTIMIZE") && tokens[1].is_keyword("TABLE") {
        let mut pos = parse_scoped_target(tokens, 2, allowed_database, "table")?;

        if tokens.get(pos).is_some_and(|t| t.is_keyword("PARTITION")) {
            pos += 1;
            if tokens.get(pos).is_some_and(|t| t.is_keyword("ID")) {
                pos += 1;
            }
            match tokens.get(pos) {
                Some(
                    SqlToken::StringLiteral(_)
                    | SqlToken::Number(_)
                    | SqlToken::Word(_)
                    | SqlToken::QuotedIdent(_),
                ) => {
                    pos += 1;
                }
                _ => {
                    return Err(Error::data(
                        CONTEXT,
                        "expected partition literal or identifier after `PARTITION` in `OPTIMIZE TABLE`",
                    ));
                }
            }
        }

        if tokens.get(pos).is_some_and(|t| t.is_keyword("FINAL")) {
            pos += 1;
        }
        if tokens.get(pos).is_some_and(|t| t.is_keyword("DEDUPLICATE")) {
            pos += 1;
        }

        if pos != tokens.len() {
            return Err(Error::data(
                CONTEXT,
                "unexpected trailing tokens in `OPTIMIZE TABLE` statement",
            ));
        }
        return Ok(());
    }

    Err(Error::data(
        CONTEXT,
        "ClickHouse post-commit SQL only permits maintenance statements (`SYSTEM REFRESH VIEW`, `SYSTEM WAIT VIEW`, `SYSTEM RELOAD DICTIONARY`, `SYSTEM RELOAD DICTIONARIES`, `REFRESH MATERIALIZED VIEW`, `OPTIMIZE TABLE`) scoped to the configured database",
    ))
}

/// Split and validate a ClickHouse post-commit SQL script against the strict maintenance allowlist
/// and external table-function blocklist.
///
/// Only the following statements are permitted:
/// - `SYSTEM REFRESH VIEW [db.]view`
/// - `SYSTEM WAIT VIEW [db.]view`
/// - `SYSTEM RELOAD DICTIONARY [db.]dict`
/// - `SYSTEM RELOAD DICTIONARIES`
/// - `REFRESH MATERIALIZED VIEW [db.]view`
/// - `OPTIMIZE TABLE [db.]table [PARTITION [ID] <literal>] [FINAL] [DEDUPLICATE]`
///
/// Any database-qualified identifier must match `allowed_database` (and is rejected when
/// `allowed_database` is `None`). Destructive/administrative DDL (`DROP`, `TRUNCATE`, `ALTER`,
/// `CREATE`, `GRANT`, `REVOKE`, `ATTACH`, `DETACH`, `KILL`, `SELECT`, `INSERT`, etc.) and external
/// table functions (`url()`, `s3()`, `s3Cluster()`, `remote()`, `remoteSecure()`, `file()`,
/// `hdfs()`, `jdbc()`, `odbc()`, `mysql()`, `postgresql()`, `input()`, etc.) are rejected.
///
/// Returns the comment-stripped statements ready for execution.
///
/// # Errors
/// Returns [`Error::InvalidInput`] if the script is empty, malformed, references another database,
/// calls a blocked table function, or contains any statement outside the allowlist.
pub fn validate_clickhouse_post_commit_sql(
    sql: &str,
    allowed_database: Option<&str>,
) -> Result<Vec<String>> {
    if let Some(db) = allowed_database {
        validate_ident(db, "database")?;
    }

    let statements = split_sql_statements(sql)?;
    if statements.is_empty() {
        return Err(Error::data(
            CONTEXT,
            "post-commit SQL script contains no executable statements",
        ));
    }

    for stmt in &statements {
        let tokens = tokenize_statement(stmt)?;
        validate_single_statement(&tokens, allowed_database)?;
    }

    Ok(statements)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::ErrorKind;

    #[test]
    fn split_sql_statements_handles_quotes_comments_and_rejects_unterminated() {
        let script = r#"
            -- leading comment with ; semicolon
            SYSTEM REFRESH VIEW mv_one;
            /* multi-line /* nested */ comment ; */
            OPTIMIZE TABLE analytics.orders PARTITION '2026;01' FINAL;
        "#;
        let stmts = split_sql_statements(script).expect("split");
        assert_eq!(stmts.len(), 2);
        assert_eq!(stmts[0], "SYSTEM REFRESH VIEW mv_one");
        assert_eq!(
            stmts[1],
            "OPTIMIZE TABLE analytics.orders PARTITION '2026;01' FINAL"
        );

        assert!(split_sql_statements("SELECT 'unterminated").is_err());
        assert!(split_sql_statements("SELECT \"unterminated").is_err());
        assert!(split_sql_statements("SELECT `unterminated").is_err());
        assert!(split_sql_statements("/* unterminated comment").is_err());
        assert!(split_sql_statements("/* outer /* inner */ still open").is_err());
        assert!(split_sql_statements("SYSTEM REFRESH VIEW mv_a\0").is_err());
    }

    #[test]
    fn allows_valid_maintenance_statements_scoped_to_database() {
        let sql = r#"
            -- Refresh materialized views after commit
            system refresh view mv_daily;
            SYSTEM WAIT VIEW `analytics`.`mv_daily`;
            /* mixed case and double quotes */
            Refresh Materialized View "analytics"."mv_orders";
            OPTIMIZE TABLE analytics.orders FINAL DEDUPLICATE;
            OPTIMIZE TABLE orders PARTITION '202601' FINAL;
            OPTIMIZE TABLE orders PARTITION ID '202601';
            SYSTEM RELOAD DICTIONARY analytics.dict_codes;
            SYSTEM RELOAD DICTIONARIES;
        "#;
        let stmts =
            validate_clickhouse_post_commit_sql(sql, Some("analytics")).expect("valid maintenance");
        assert_eq!(stmts.len(), 8);
    }

    #[test]
    fn rejects_destructive_and_administrative_ddl() {
        let dangerous = [
            "DROP TABLE IF EXISTS analytics.orders",
            "TRUNCATE TABLE analytics.orders",
            "ALTER USER default IDENTIFIED WITH no_password",
            "CREATE USER attacker IDENTIFIED WITH plaintext_password BY 'pw'",
            "GRANT SELECT ON analytics.* TO bi_readers",
            "REVOKE SELECT ON analytics.* FROM bi_readers",
            "ATTACH TABLE analytics.orders",
            "DETACH TABLE analytics.orders",
            "KILL QUERY WHERE 1=1",
            "SELECT 'unbak_clickhouse_marker'",
            "INSERT INTO analytics.orders VALUES (1)",
            "CREATE TABLE analytics.evil (x Int32) ENGINE = Memory",
            "SYSTEM SHUTDOWN",
            "SYSTEM DROP MARK CACHE",
            "OPTIMIZE TABLE analytics.orders ON CLUSTER prod FINAL",
            "OPTIMIZE TABLE analytics.orders FINAL INTO OUTFILE '/tmp/x'",
            "SYSTEM REFRESH VIEW mv_a FORMAT TabSeparated",
            "SYSTEM REFRESH VIEW mv_a; DROP TABLE analytics.orders;",
        ];
        for sql in dangerous {
            let err = validate_clickhouse_post_commit_sql(sql, Some("analytics"))
                .expect_err(&format!("expected rejection for: {sql}"));
            assert_eq!(err.kind(), ErrorKind::Data, "sql: {sql}");
        }
    }

    #[test]
    fn rejects_external_table_functions_including_evasions() {
        let payloads = [
            "SELECT * FROM url('http://127.0.0.1:1/unbak-marker', 'RawBLOB')",
            "SELECT * FROM URL ('http://127.0.0.1:1/marker', 'RawBLOB')",
            "SELECT * FROM `url` /* comment */ ('http://127.0.0.1:1/marker', 'RawBLOB')",
            "SELECT * FROM \"s3\"('https://bucket.example/a.parquet')",
            "SELECT * FROM s3Cluster('default', 'https://bucket.example/a.parquet')",
            "SELECT * FROM remote('127.0.0.1:9000', 'system', 'tables')",
            "SELECT * FROM remoteSecure('127.0.0.1:9440', 'system', 'tables')",
            "SELECT * FROM file('/etc/passwd', 'LineAsString')",
            "SELECT * FROM hdfs('hdfs://nn/path', 'Parquet')",
            "SELECT * FROM jdbc('pg', 'SELECT 1')",
            "SELECT * FROM odbc('dsn', 'db', 'tbl')",
            "SELECT * FROM mysql('host:3306', 'db', 'tbl', 'u', 'p')",
            "SELECT * FROM postgresql('host:5432', 'db', 'tbl', 'u', 'p')",
            "INSERT INTO t SELECT * FROM input('x Int32')",
        ];
        for sql in payloads {
            let err = validate_clickhouse_post_commit_sql(sql, Some("analytics"))
                .expect_err(&format!("expected table-function rejection for: {sql}"));
            assert_eq!(err.kind(), ErrorKind::Data, "sql: {sql}");
            assert!(
                err.to_string().contains("external table function"),
                "unexpected error for {sql}: {err}"
            );
        }
    }

    #[test]
    fn rejects_cross_database_references() {
        let cross_db = [
            "SYSTEM REFRESH VIEW other_db.mv_orders",
            "SYSTEM REFRESH VIEW `system`.`mv_orders`",
            "REFRESH MATERIALIZED VIEW \"prod\".\"mv_orders\"",
            "OPTIMIZE TABLE other_db.orders FINAL",
            "SYSTEM RELOAD DICTIONARY other_db.dict_a",
        ];
        for sql in cross_db {
            let err = validate_clickhouse_post_commit_sql(sql, Some("analytics"))
                .expect_err(&format!("expected cross-db rejection for: {sql}"));
            assert!(
                err.to_string().contains("cross-database reference"),
                "unexpected error for {sql}: {err}"
            );
        }

        // Qualified identifier when sink has no configured database must also be rejected.
        let err = validate_clickhouse_post_commit_sql("SYSTEM REFRESH VIEW analytics.mv_a", None)
            .expect_err("qualified without allowed_database");
        assert!(
            err.to_string()
                .contains("requires a configured ClickHouse database")
        );

        // Unqualified identifier is allowed when sink has no configured database.
        assert!(validate_clickhouse_post_commit_sql("SYSTEM REFRESH VIEW mv_a", None).is_ok());
    }

    #[test]
    fn rejects_empty_or_comment_only_scripts() {
        assert!(validate_clickhouse_post_commit_sql("", Some("analytics")).is_err());
        assert!(
            validate_clickhouse_post_commit_sql("   ;  -- just comment", Some("analytics"))
                .is_err()
        );
        assert!(
            validate_clickhouse_post_commit_sql("/* only block */", Some("analytics")).is_err()
        );
    }
}
