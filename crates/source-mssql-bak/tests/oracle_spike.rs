//! Byte-exact oracle verification suite for P0 Workstream W0.3 (`source-mssql-bak`).
//!
//! Verifies every single row and column of:
//! - `dbo.p0_types_matrix` (30 rows x 24 columns covering all P0 SQL Server types)
//! - `dbo.p0_synthetic_patients` (50 rows x 11 columns covering synthetic PHI)
//!
//! across BOTH:
//! - `p0_none.bak` (uncompressed MTF `TAPE`)
//! - `p0_xpress.bak` (compressed `MSSQLBAK` v2 MS-XCA XPRESS)
//!
//! against the committed SQL Server 2022 restore-based canonical oracle JSON files.
//!
//! Also runs self-contained synthetic tests that always execute in CI even when external `.bak`
//! cache files are absent.

#![forbid(unsafe_code)]
#![allow(clippy::expect_used, clippy::panic, clippy::disallowed_methods)]

use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use arrow_array::cast::AsArray;
use arrow_array::types::{
    Date32Type, Decimal128Type, Float32Type, Float64Type, Int16Type, Int32Type, Int64Type,
    Time64NanosecondType, TimestampMicrosecondType, TimestampNanosecondType, UInt8Type,
};
use arrow_array::{Array, RecordBatch};
use arrow_ipc::writer::StreamWriter;
use futures::TryStreamExt;
use source_mssql_bak::{
    BakContainer, ContainerFormat, MssqlBakConfig, MssqlBakSource, PAGE_SIZE, Page, SliceReader,
    XpressHuffmanDecoder, extract_mqda_pages, parse_record,
};
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Ctx, Error as CoreError, Projection, RunId, SampleRequest, Selection, Source,
    TableId,
};
use unbak_types::LogicalType;

// ---------------------------------------------------------------------------
// Minimal zero-dependency RFC 8259 JSON parser for reading committed oracle JSONs
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
enum JsonVal {
    Null,
    Bool(bool),
    Num(String),
    Str(String),
    Arr(Vec<JsonVal>),
    Obj(BTreeMap<String, JsonVal>),
}

impl JsonVal {
    fn as_obj(&self) -> &BTreeMap<String, JsonVal> {
        match self {
            Self::Obj(m) => m,
            other => panic!("expected JSON object, got {other:?}"),
        }
    }

    fn as_arr(&self) -> &[JsonVal] {
        match self {
            Self::Arr(v) => v,
            other => panic!("expected JSON array, got {other:?}"),
        }
    }

    fn as_str(&self) -> &str {
        match self {
            Self::Str(s) => s,
            other => panic!("expected JSON string, got {other:?}"),
        }
    }
}

struct JsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonParser<'a> {
    fn new(src: &'a str) -> Self {
        Self {
            bytes: src.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_whitespace() {
            self.pos += 1;
        }
    }

    fn peek(&mut self) -> Option<u8> {
        self.skip_ws();
        self.bytes.get(self.pos).copied()
    }

    fn expect_byte(&mut self, expected: u8) {
        self.skip_ws();
        let got = self.bytes.get(self.pos).copied();
        assert_eq!(
            got,
            Some(expected),
            "JSON parse error at offset {}",
            self.pos
        );
        self.pos += 1;
    }

    fn parse_val(&mut self) -> JsonVal {
        match self.peek().expect("unexpected EOF in JSON") {
            b'{' => self.parse_obj(),
            b'[' => self.parse_arr(),
            b'"' => JsonVal::Str(self.parse_string()),
            b't' => {
                assert_eq!(&self.bytes[self.pos..self.pos + 4], b"true");
                self.pos += 4;
                JsonVal::Bool(true)
            }
            b'f' => {
                assert_eq!(&self.bytes[self.pos..self.pos + 5], b"false");
                self.pos += 5;
                JsonVal::Bool(false)
            }
            b'n' => {
                assert_eq!(&self.bytes[self.pos..self.pos + 4], b"null");
                self.pos += 4;
                JsonVal::Null
            }
            _ => JsonVal::Num(self.parse_num()),
        }
    }

    fn parse_obj(&mut self) -> JsonVal {
        self.expect_byte(b'{');
        let mut map = BTreeMap::new();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return JsonVal::Obj(map);
        }
        loop {
            let key = self.parse_string();
            self.expect_byte(b':');
            let val = self.parse_val();
            map.insert(key, val);
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    break;
                }
                other => panic!("expected ',' or '}}' in JSON object, got {other:?}"),
            }
        }
        JsonVal::Obj(map)
    }

    fn parse_arr(&mut self) -> JsonVal {
        self.expect_byte(b'[');
        let mut out = Vec::new();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return JsonVal::Arr(out);
        }
        loop {
            out.push(self.parse_val());
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    break;
                }
                other => panic!("expected ',' or ']' in JSON array, got {other:?}"),
            }
        }
        JsonVal::Arr(out)
    }

    fn parse_string(&mut self) -> String {
        self.expect_byte(b'"');
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            self.pos += 1;
            if b == b'"' {
                return out;
            }
            if b == b'\\' {
                let esc = self.bytes[self.pos];
                self.pos += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\u{0008}'),
                    b'f' => out.push('\u{000C}'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let hex = std::str::from_utf8(&self.bytes[self.pos..self.pos + 4])
                            .expect("utf8 hex");
                        self.pos += 4;
                        let code = u16::from_str_radix(hex, 16).expect("hex u16");
                        if (0xD800..=0xDBFF).contains(&code) {
                            // High surrogate followed by \uXXXX low surrogate.
                            assert_eq!(&self.bytes[self.pos..self.pos + 2], b"\\u");
                            self.pos += 2;
                            let low_hex = std::str::from_utf8(&self.bytes[self.pos..self.pos + 4])
                                .expect("utf8 hex");
                            self.pos += 4;
                            let low = u16::from_str_radix(low_hex, 16).expect("hex low u16");
                            let ch = char::decode_utf16([code, low])
                                .next()
                                .expect("surrogate")
                                .expect("valid surrogate pair");
                            out.push(ch);
                        } else {
                            out.push(char::from_u32(u32::from(code)).expect("valid scalar"));
                        }
                    }
                    other => panic!("unsupported JSON escape: {other}"),
                }
            } else {
                // Consume full UTF-8 character starting at `self.pos - 1`.
                let start = self.pos - 1;
                let rest = std::str::from_utf8(&self.bytes[start..]).expect("valid utf8 JSON");
                let ch = rest.chars().next().expect("char");
                out.push(ch);
                self.pos = start + ch.len_utf8();
            }
        }
        panic!("unterminated JSON string");
    }

    fn parse_num(&mut self) -> String {
        self.skip_ws();
        let start = self.pos;
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            if b.is_ascii_digit() || matches!(b, b'-' | b'+' | b'.' | b'e' | b'E') {
                self.pos += 1;
            } else {
                break;
            }
        }
        std::str::from_utf8(&self.bytes[start..self.pos])
            .expect("ascii num")
            .to_owned()
    }
}

// ---------------------------------------------------------------------------
// Testdata path resolution (ADR 0009 compliant: no hardcoded host paths)
// ---------------------------------------------------------------------------

fn resolve_p0_bak_dir() -> Option<PathBuf> {
    if let Ok(cache) = env::var("UNBAK_TESTDATA_CACHE") {
        let dir = PathBuf::from(cache).join("p0");
        if dir.join("p0_none.bak").is_file() && dir.join("p0_xpress.bak").is_file() {
            return Some(dir);
        }
    }
    if let Ok(home) = env::var("HOME") {
        let dir = PathBuf::from(home)
            .join(".cache")
            .join("unbak-testdata")
            .join("p0");
        if dir.join("p0_none.bak").is_file() && dir.join("p0_xpress.bak").is_file() {
            return Some(dir);
        }
    }
    None
}

fn oracle_path(filename: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("testdata")
        .join("factory")
        .join("oracle")
        .join(filename)
}

fn make_ctx() -> Ctx {
    let budget = Arc::new(ByteBudget::new(64 * 1024 * 1024).expect("budget"));
    Ctx::new(
        RunId::new("p0-oracle-spike"),
        budget,
        CancellationToken::new(),
    )
}

// ---------------------------------------------------------------------------
// Exact proleptic Gregorian calendar formatting (Howard Hinnant algorithm)
// ---------------------------------------------------------------------------

fn civil_from_unix_days(days_since_1970: i64) -> (i64, u32, u32) {
    let z = days_since_1970 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = u64::try_from(z.rem_euclid(146_097)).expect("doe >= 0");
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = i64::try_from(yoe).expect("yoe") + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (
        year,
        u32::try_from(m).expect("month"),
        u32::try_from(d).expect("day"),
    )
}

fn format_decimal128(val: i128, scale: i8) -> String {
    let neg = val < 0;
    let abs = val.unsigned_abs();
    let s = usize::try_from(scale).expect("non-negative scale");
    if s == 0 {
        return if neg {
            format!("-{abs}")
        } else {
            abs.to_string()
        };
    }
    let factor = 10u128.pow(u32::try_from(s).expect("scale u32"));
    let int_part = abs / factor;
    let frac_part = abs % factor;
    if neg {
        format!("-{int_part}.{frac_part:0>width$}", width = s)
    } else {
        format!("{int_part}.{frac_part:0>width$}", width = s)
    }
}

fn format_hex_0x(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(2 + bytes.len() * 2);
    s.push_str("0x");
    for &b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut s, "{b:02X}");
    }
    s
}

fn format_uuid_rfc(bytes: &[u8]) -> String {
    assert_eq!(bytes.len(), 16);
    format!(
        "{:02X}{:02X}{:02X}{:02X}-{:02X}{:02X}-{:02X}{:02X}-{:02X}{:02X}-{:02X}{:02X}{:02X}{:02X}{:02X}{:02X}",
        bytes[0],
        bytes[1],
        bytes[2],
        bytes[3],
        bytes[4],
        bytes[5],
        bytes[6],
        bytes[7],
        bytes[8],
        bytes[9],
        bytes[10],
        bytes[11],
        bytes[12],
        bytes[13],
        bytes[14],
        bytes[15],
    )
}

fn format_timestamp_us(us: i64, encoding: &str) -> String {
    let days = us.div_euclid(86_400_000_000);
    let rem_us = us.rem_euclid(86_400_000_000);
    let (year, month, day) = civil_from_unix_days(days);
    let total_secs = rem_us / 1_000_000;
    let frac_us = rem_us % 1_000_000;
    let hour = total_secs / 3600;
    let minute = (total_secs % 3600) / 60;
    let second = total_secs % 60;

    match encoding {
        "iso8601_datetime_ms" => {
            let ms = frac_us / 1000;
            format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{ms:03}")
        }
        "iso8601_datetime_s" => {
            assert_eq!(
                frac_us, 0,
                "smalldatetime must have zero sub-second microseconds"
            );
            format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}")
        }
        "iso8601_datetime_us" => {
            format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{frac_us:06}")
        }
        other => panic!("unexpected timestamp encoding {other}"),
    }
}

/// Compare one decoded Arrow cell against the expected oracle JSON cell with exact typed equality.
fn assert_cell_matches_oracle(
    batch: &RecordBatch,
    col_idx: usize,
    row_idx: usize,
    col_name: &str,
    encoding: &str,
    expected: &JsonVal,
) {
    let field = batch.schema().field(col_idx).clone();
    let logical = LogicalType::from_arrow_field(&field).expect("logical type from field");
    let array = batch.column(col_idx);

    if matches!(expected, JsonVal::Null) {
        assert!(
            array.is_null(row_idx),
            "col `{col_name}` row {row_idx}: expected NULL, got non-null"
        );
        return;
    }

    assert!(
        !array.is_null(row_idx),
        "col `{col_name}` row {row_idx}: expected non-null, got NULL"
    );

    match logical {
        LogicalType::Boolean => {
            let got = array.as_boolean().value(row_idx);
            let JsonVal::Bool(exp) = *expected else {
                panic!("expected bool in oracle for {col_name}");
            };
            assert_eq!(got, exp, "mismatch at col `{col_name}` row {row_idx}");
        }
        LogicalType::UInt8 => {
            let got = array.as_primitive::<UInt8Type>().value(row_idx);
            let JsonVal::Num(s) = expected else {
                panic!("expected num in oracle for {col_name}");
            };
            let exp: u8 = s.parse().expect("u8");
            assert_eq!(got, exp, "mismatch at col `{col_name}` row {row_idx}");
        }
        LogicalType::Int16 => {
            let got = array.as_primitive::<Int16Type>().value(row_idx);
            let JsonVal::Num(s) = expected else {
                panic!("expected num in oracle for {col_name}");
            };
            let exp: i16 = s.parse().expect("i16");
            assert_eq!(got, exp, "mismatch at col `{col_name}` row {row_idx}");
        }
        LogicalType::Int32 => {
            let got = array.as_primitive::<Int32Type>().value(row_idx);
            let JsonVal::Num(s) = expected else {
                panic!("expected num in oracle for {col_name}");
            };
            let exp: i32 = s.parse().expect("i32");
            assert_eq!(got, exp, "mismatch at col `{col_name}` row {row_idx}");
        }
        LogicalType::Int64 => {
            let got = array.as_primitive::<Int64Type>().value(row_idx);
            let JsonVal::Num(s) = expected else {
                panic!("expected num in oracle for {col_name}");
            };
            let exp: i64 = s.parse().expect("i64");
            assert_eq!(got, exp, "mismatch at col `{col_name}` row {row_idx}");
        }
        LogicalType::Float32 => {
            let got = array.as_primitive::<Float32Type>().value(row_idx);
            let JsonVal::Num(s) = expected else {
                panic!("expected num in oracle for {col_name}");
            };
            let exp: f32 = s.parse().expect("f32");
            assert_eq!(
                got.to_bits(),
                exp.to_bits(),
                "f32 bit mismatch at col `{col_name}` row {row_idx}: got={got}, exp={exp}"
            );
        }
        LogicalType::Float64 => {
            let got = array.as_primitive::<Float64Type>().value(row_idx);
            let JsonVal::Num(s) = expected else {
                panic!("expected num in oracle for {col_name}");
            };
            let exp: f64 = s.parse().expect("f64");
            assert_eq!(
                got.to_bits(),
                exp.to_bits(),
                "f64 bit mismatch at col `{col_name}` row {row_idx}: got={got}, exp={exp}"
            );
        }
        LogicalType::Decimal { scale, .. } => {
            let raw = array.as_primitive::<Decimal128Type>().value(row_idx);
            let got = format_decimal128(raw, scale);
            let exp = expected.as_str();
            assert_eq!(
                got, exp,
                "decimal mismatch at col `{col_name}` row {row_idx}"
            );
        }
        LogicalType::Utf8 => {
            let got = array.as_string::<i32>().value(row_idx);
            let exp = expected.as_str();
            assert_eq!(got, exp, "utf8 mismatch at col `{col_name}` row {row_idx}");
        }
        LogicalType::Binary => {
            let got = format_hex_0x(array.as_binary::<i32>().value(row_idx));
            let exp = expected.as_str();
            assert_eq!(
                got, exp,
                "binary mismatch at col `{col_name}` row {row_idx}"
            );
        }
        LogicalType::FixedSizeBinary(_) => {
            let got = format_hex_0x(array.as_fixed_size_binary().value(row_idx));
            let exp = expected.as_str();
            assert_eq!(
                got, exp,
                "fixed_binary mismatch at col `{col_name}` row {row_idx}"
            );
        }
        LogicalType::Uuid => {
            let got = format_uuid_rfc(array.as_fixed_size_binary().value(row_idx));
            let exp = expected.as_str();
            assert_eq!(got, exp, "uuid mismatch at col `{col_name}` row {row_idx}");
        }
        LogicalType::Date32 => {
            let days = array.as_primitive::<Date32Type>().value(row_idx);
            let (y, m, d) = civil_from_unix_days(i64::from(days));
            let got = format!("{y:04}-{m:02}-{d:02}");
            let exp = expected.as_str();
            assert_eq!(got, exp, "date mismatch at col `{col_name}` row {row_idx}");
        }
        LogicalType::Time64Nanosecond => {
            let ns = array.as_primitive::<Time64NanosecondType>().value(row_idx);
            let total_secs = ns / 1_000_000_000;
            let ticks_100ns = (ns % 1_000_000_000) / 100;
            let h = total_secs / 3600;
            let m = (total_secs % 3600) / 60;
            let s = total_secs % 60;
            let got = format!("{h:02}:{m:02}:{s:02}.{ticks_100ns:07}");
            let exp = expected.as_str();
            assert_eq!(got, exp, "time mismatch at col `{col_name}` row {row_idx}");
        }
        LogicalType::TimestampMicrosecond => {
            let us = array
                .as_primitive::<TimestampMicrosecondType>()
                .value(row_idx);
            let got = format_timestamp_us(us, encoding);
            let exp = expected.as_str();
            assert_eq!(
                got, exp,
                "timestamp_us mismatch at col `{col_name}` row {row_idx}"
            );
        }
        LogicalType::TimestampNanosecond => {
            let ns = array
                .as_primitive::<TimestampNanosecondType>()
                .value(row_idx);
            let got = format_timestamp_us(ns / 1000, encoding);
            let exp = expected.as_str();
            assert_eq!(
                got, exp,
                "timestamp_ns mismatch at col `{col_name}` row {row_idx}"
            );
        }
        other => panic!("unexpected logical type {other:?} in P0 oracle"),
    }
}

async fn verify_table_against_oracle(
    source: &MssqlBakSource,
    ctx: &Ctx,
    oracle_file: &str,
) -> usize {
    let raw_json = fs::read_to_string(oracle_path(oracle_file)).expect("read oracle json");
    let parsed = JsonParser::new(&raw_json).parse_val();
    let root = parsed.as_obj();

    let schema = root.get("schema").expect("schema").as_str();
    let table = root.get("table").expect("table").as_str();
    let table_id = TableId::new(schema, table);

    let oracle_cols: Vec<(String, String)> = root
        .get("columns")
        .expect("columns")
        .as_arr()
        .iter()
        .map(|c| {
            let obj = c.as_obj();
            (
                obj.get("name").expect("name").as_str().to_owned(),
                obj.get("encoding").expect("encoding").as_str().to_owned(),
            )
        })
        .collect();
    let oracle_rows = root.get("rows").expect("rows").as_arr();

    let col_names: Vec<String> = oracle_cols.iter().map(|(n, _)| n.clone()).collect();
    let projection = Projection::for_table(&table_id, col_names).expect("projection");
    let selection = Selection::new(table_id.clone(), projection);

    let plan = source.plan(ctx, &selection).await.expect("plan");
    assert!(!plan.partitions.is_empty());

    let mut all_batches = Vec::new();
    for part in &plan.partitions {
        let stream = source.read(ctx, part).await.expect("read partition");
        let mut part_batches: Vec<RecordBatch> = stream.try_collect().await.expect("collect");
        all_batches.append(&mut part_batches);
    }

    // Collect (pk_value, batch_idx, row_idx) and sort by PK (column 0 is `id` or `patient_id`).
    let mut row_locs: Vec<(i32, usize, usize)> = Vec::new();
    for (b_idx, batch) in all_batches.iter().enumerate() {
        assert_eq!(batch.num_columns(), oracle_cols.len());
        let pk_arr = batch.column(0).as_primitive::<Int32Type>();
        for r_idx in 0..batch.num_rows() {
            row_locs.push((pk_arr.value(r_idx), b_idx, r_idx));
        }
    }
    row_locs.sort_by_key(|&(pk, _, _)| pk);
    assert_eq!(
        row_locs.len(),
        oracle_rows.len(),
        "row count mismatch for {table_id}"
    );

    let mut cells_checked = 0usize;
    for (logical_row, &(_pk, b_idx, r_idx)) in row_locs.iter().enumerate() {
        let batch = &all_batches[b_idx];
        let exp_row = oracle_rows[logical_row].as_obj();
        for (c_idx, (col_name, encoding)) in oracle_cols.iter().enumerate() {
            let exp_val = exp_row.get(col_name).expect("oracle column present");
            assert_cell_matches_oracle(batch, c_idx, r_idx, col_name, encoding, exp_val);
            cells_checked += 1;
        }
    }

    // Budget must return cleanly to 0 in_use after reading.
    assert_eq!(ctx.budget().stats().in_use, 0);
    cells_checked
}

fn serialize_batches_to_ipc(batches: &[RecordBatch]) -> Vec<u8> {
    assert!(!batches.is_empty());
    let mut out = Vec::new();
    let mut writer = StreamWriter::try_new(&mut out, &batches[0].schema()).expect("ipc writer");
    for b in batches {
        writer.write(b).expect("ipc write");
    }
    writer.finish().expect("ipc finish");
    out
}

#[tokio::test]
async fn byte_exact_oracle_verification_none_and_xpress() {
    let Some(dir) = resolve_p0_bak_dir() else {
        eprintln!(
            "Skipping real-.bak oracle test: p0_none.bak / p0_xpress.bak not present \
             (set UNBAK_TESTDATA_CACHE to run full SQL Server 2022 oracle checks)."
        );
        return;
    };

    let ctx = make_ctx();

    for bak_name in ["p0_none.bak", "p0_xpress.bak"] {
        let source = MssqlBakSource::from_path(dir.join(bak_name));
        assert_eq!(source.kind(), "mssql-bak");
        assert!(source.capabilities().projection_pushdown);
        assert!(source.capabilities().partitionable);

        // 1. Automatic catalog discovery directly from the `.bak` file.
        let catalog = source.discover(&ctx).await.expect("discover catalog");
        assert_eq!(catalog.database_name.as_deref(), Some("unbak_p0_factory"));
        assert_eq!(catalog.tables.len(), 2);

        let patients_meta = catalog
            .table(&TableId::new("dbo", "p0_synthetic_patients"))
            .expect("dbo.p0_synthetic_patients discovered");
        assert_eq!(patients_meta.columns.len(), 11);
        assert_eq!(patients_meta.primary_key, vec!["patient_id".to_owned()]);
        assert_eq!(patients_meta.estimated_rows, Some(50));

        let matrix_meta = catalog
            .table(&TableId::new("dbo", "p0_types_matrix"))
            .expect("dbo.p0_types_matrix discovered");
        assert_eq!(matrix_meta.columns.len(), 24);
        assert_eq!(matrix_meta.primary_key, vec!["id".to_owned()]);
        assert_eq!(matrix_meta.estimated_rows, Some(30));

        // 2. Byte-exact cell-by-cell comparison against both SQL Server 2022 restore oracles!
        let matrix_cells =
            verify_table_against_oracle(&source, &ctx, "p0_types_matrix.oracle.json").await;
        assert_eq!(matrix_cells, 30 * 24);

        let patient_cells =
            verify_table_against_oracle(&source, &ctx, "p0_synthetic_patients.oracle.json").await;
        assert_eq!(patient_cells, 50 * 11);
    }
}

#[tokio::test]
async fn projection_pushdown_and_deterministic_reread_are_byte_identical() {
    let Some(dir) = resolve_p0_bak_dir() else {
        return;
    };

    let ctx = make_ctx();
    let source = MssqlBakSource::from_path(dir.join("p0_xpress.bak"));

    // Request only 3 columns in non-ordinal order (ADR 0006 mandatory projection pushdown).
    let table_id = TableId::new("dbo", "p0_types_matrix");
    let proj = Projection::for_table(
        &table_id,
        vec![
            "col_nvarchar".to_owned(),
            "id".to_owned(),
            "col_decimal".to_owned(),
        ],
    )
    .expect("projection");
    let selection = Selection::new(table_id, proj);

    let plan1 = source.plan(&ctx, &selection).await.expect("plan1");
    let plan2 = source.plan(&ctx, &selection).await.expect("plan2");
    assert_eq!(
        plan1, plan2,
        "ReadPlan and PartitionIds must be deterministic"
    );

    let part = &plan1.partitions[0];
    let run1: Vec<RecordBatch> = source
        .read(&ctx, part)
        .await
        .expect("read1")
        .try_collect()
        .await
        .expect("collect1");
    let run2: Vec<RecordBatch> = source
        .read(&ctx, part)
        .await
        .expect("read2")
        .try_collect()
        .await
        .expect("collect2");

    // Schema must have ONLY the 3 requested columns in the exact requested order.
    assert_eq!(run1[0].num_columns(), 3);
    assert_eq!(run1[0].schema().field(0).name(), "col_nvarchar");
    assert_eq!(run1[0].schema().field(1).name(), "id");
    assert_eq!(run1[0].schema().field(2).name(), "col_decimal");
    let total_rows: usize = run1.iter().map(RecordBatch::num_rows).sum();
    assert_eq!(total_rows, 30);

    // Re-reading the same partition produces byte-identical Arrow IPC output (ADR 0010).
    let ipc1 = serialize_batches_to_ipc(&run1);
    let ipc2 = serialize_batches_to_ipc(&run2);
    assert_eq!(ipc1, ipc2);

    // Verify projected values against the oracle JSON.
    let raw_json = fs::read_to_string(oracle_path("p0_types_matrix.oracle.json")).expect("json");
    let root = JsonParser::new(&raw_json).parse_val();
    let oracle_rows = root.as_obj().get("rows").expect("rows").as_arr();
    for (b_idx, batch) in run1.iter().enumerate() {
        let id_arr = batch.column(1).as_primitive::<Int32Type>();
        for r_idx in 0..batch.num_rows() {
            let id = usize::try_from(id_arr.value(r_idx)).expect("positive id");
            let exp_row = oracle_rows[id - 1].as_obj();
            assert_cell_matches_oracle(
                batch,
                0,
                r_idx,
                "col_nvarchar",
                "string",
                exp_row.get("col_nvarchar").expect("col"),
            );
            assert_cell_matches_oracle(
                batch,
                2,
                r_idx,
                "col_decimal",
                "decimal_string",
                exp_row.get("col_decimal").expect("col"),
            );
            let _ = b_idx;
        }
    }
}

#[tokio::test]
async fn multi_partition_streaming_and_sampling_work_without_duplicates() {
    let Some(dir) = resolve_p0_bak_dir() else {
        return;
    };

    let ctx = make_ctx();
    // Force 10 chunks per partition -> 6 independent partitions on p0_xpress.bak!
    let source = MssqlBakSource::from_path(dir.join("p0_xpress.bak")).with_config(MssqlBakConfig {
        chunks_per_partition: 10,
        ..MssqlBakConfig::default()
    });

    let table_id = TableId::new("dbo", "p0_synthetic_patients");
    let proj = Projection::for_table(
        &table_id,
        vec!["patient_id".to_owned(), "first_name".to_owned()],
    )
    .expect("proj");
    let sel = Selection::new(table_id.clone(), proj.clone());

    let plan = source.plan(&ctx, &sel).await.expect("plan");
    assert!(
        plan.partitions.len() > 1,
        "expected multiple streaming partitions"
    );

    let mut seen_ids = Vec::new();
    for part in &plan.partitions {
        let batches: Vec<RecordBatch> = source
            .read(&ctx, part)
            .await
            .expect("read")
            .try_collect()
            .await
            .expect("collect");
        for batch in batches {
            let ids = batch.column(0).as_primitive::<Int32Type>();
            for i in 0..batch.num_rows() {
                seen_ids.push(ids.value(i));
            }
        }
    }
    seen_ids.sort_unstable();
    assert_eq!(seen_ids, (1..=50).collect::<Vec<i32>>());

    // Bounded sampling respects max_rows and projection.
    let sample_req = SampleRequest::new(table_id, proj, 7).expect("sample req");
    let sample_batches: Vec<RecordBatch> = source
        .sample(&ctx, sample_req)
        .await
        .expect("sample")
        .try_collect()
        .await
        .expect("collect sample");
    let sample_rows: usize = sample_batches.iter().map(RecordBatch::num_rows).sum();
    assert_eq!(sample_rows, 7);
    assert_eq!(sample_batches[0].num_columns(), 2);
}

#[tokio::test]
async fn self_contained_synthetic_pipeline_and_cancellation_always_run_in_ci() {
    // Craft a minimal valid uncompressed MTF stream containing one synthetic 8 KiB SQL Server
    // page with a valid record, wrapped inside a synthetic MSSQLBAK v2 container!
    let mut page = [0u8; PAGE_SIZE];
    page[0] = 1; // header_version
    page[1] = 1; // PageType::Data
    page[6..8].copy_from_slice(&256u16.to_le_bytes()); // m_indexId
    page[22..24].copy_from_slice(&1u16.to_le_bytes()); // m_slotCnt = 1
    page[24..28].copy_from_slice(&100i32.to_le_bytes()); // m_objId
    page[32..36].copy_from_slice(&10i32.to_le_bytes()); // m_pageId
    page[36..38].copy_from_slice(&1i16.to_le_bytes()); // m_fileId
    // Slot 0 points to offset 96.
    page[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
    // Write a simple primary record at offset 96: fixed_len=8, i32=777, 1 col, not null.
    page[96] = 0x10; // Primary + has NULL bitmap
    page[97] = 0x00;
    page[98..100].copy_from_slice(&8u16.to_le_bytes());
    page[100..104].copy_from_slice(&777i32.to_le_bytes());
    page[104..106].copy_from_slice(&1u16.to_le_bytes());
    page[106] = 0x00;

    // Build MTF stream with MSDA + MQDA (2-byte prefix + 8192-byte page) + SPAD padded to 512 B.
    let mut mtf = Vec::new();
    let mut dblk = vec![0u8; 60];
    dblk[0..4].copy_from_slice(b"MSDA");
    dblk[8..10].copy_from_slice(&60u16.to_le_bytes());
    mtf.extend_from_slice(&dblk);

    let mut mqda_hdr = [0u8; 22];
    mqda_hdr[0..4].copy_from_slice(b"MQDA");
    mqda_hdr[8..16].copy_from_slice(&((PAGE_SIZE + 2) as u64).to_le_bytes());
    mtf.extend_from_slice(&mqda_hdr);
    mtf.extend_from_slice(&[0u8; 2]);
    mtf.extend_from_slice(&page);

    // Pad MTF to an exact multiple of 512 bytes using SPAD.
    let cur_after_spad_hdr = mtf.len() + 22;
    let target_len = cur_after_spad_hdr.div_ceil(512) * 512;
    let spad_payload = target_len - cur_after_spad_hdr;
    let mut spad_hdr = [0u8; 22];
    spad_hdr[0..4].copy_from_slice(b"SPAD");
    spad_hdr[8..16].copy_from_slice(&(spad_payload as u64).to_le_bytes());
    mtf.extend_from_slice(&spad_hdr);
    mtf.resize(target_len, 0);

    // Wrap into an MSSQLBAK v2 container with one uncompressed chunk (flags = 0x20).
    let sectors = u32::try_from(mtf.len() / 512).expect("sectors");
    let mut bak = vec![0u8; 0x1e0];
    bak[0..8].copy_from_slice(b"MSSQLBAK");
    bak[8..12].copy_from_slice(&2u32.to_le_bytes());
    bak[12..16].copy_from_slice(&3u32.to_le_bytes());
    let w0 = 0x20u32 | (sectors << 8);
    bak.extend_from_slice(&w0.to_le_bytes());
    bak.extend_from_slice(&[0u8; 24]);
    bak.extend_from_slice(&mtf);

    let container = BakContainer::parse(&bak).expect("parse container");
    assert!(matches!(
        container.format,
        ContainerFormat::MssqlBakV2 { .. }
    ));

    let mut xpress = XpressHuffmanDecoder::new();
    let mut zstd = None;
    let mut comp_scratch = Vec::new();
    let mut uncomp_scratch = Vec::new();
    let mut unpacked = Vec::new();
    container
        .decompress_chunk_range_from_reader(
            &SliceReader(&bak),
            0,
            container.chunks.len(),
            1024 * 1024,
            &mut xpress,
            &mut zstd,
            &mut comp_scratch,
            &mut uncomp_scratch,
            &mut unpacked,
            None,
        )
        .expect("unpack");
    let extracted_pages = extract_mqda_pages(&unpacked).expect("extract pages");
    assert_eq!(extracted_pages.len(), 1);

    let parsed_page = Page::parse(extracted_pages[0]).expect("parse page");
    let rec_slice = parsed_page
        .record_slice(0)
        .expect("slot 0")
        .expect("present");
    let rec = parse_record(rec_slice, 1, 10, 0).expect("parse record");
    assert_eq!(rec.fixed_slice(4, 4).expect("col 0"), &777i32.to_le_bytes());

    // Pre-cancelled context must fail immediately with Error::Cancelled.
    let cancel = CancellationToken::new();
    cancel.cancel();
    let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
    let cancelled_ctx = Ctx::new(RunId::new("cancel-test"), budget, cancel);
    let source = MssqlBakSource::from_bytes(bak);
    let err = source
        .discover(&cancelled_ctx)
        .await
        .expect_err("cancelled discover must fail");
    assert!(matches!(err, CoreError::Cancelled));
}
