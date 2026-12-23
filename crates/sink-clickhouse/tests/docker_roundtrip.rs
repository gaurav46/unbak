//! Live Docker ClickHouse 26.7 round-trip smoke test (`#[ignore]`).
//!
//! Runs with:
//! `cargo test -p sink-clickhouse --all-features --locked -- --ignored smoke_`

#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};

use arrow_array::{
    BinaryArray, BooleanArray, Date32Array, Decimal128Array, FixedSizeBinaryArray, Float32Array,
    Float64Array, Int8Array, Int16Array, Int32Array, Int64Array, LargeBinaryArray,
    LargeStringArray, RecordBatch, StringArray, Time64NanosecondArray, TimestampMicrosecondArray,
    TimestampNanosecondArray, UInt8Array,
};
use arrow_schema::Schema;
use futures::stream;
use serde_json::Value;
use sink_clickhouse::{ClickHouseConfig, ClickHouseCredentials, ClickHouseSink};
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Ctx, Partition, PartitionSpec, Projection, RunId, Selection, Sink, TableId,
    TargetSchema, WriteMode,
};
use unbak_types::LogicalType;

// Keep in step with the `clickhouse` service in deploy/docker-compose.yml (tag and digest).
const CLICKHOUSE_IMAGE: &str = "clickhouse/clickhouse-server:26.7-alpine@sha256:6bbe0bff74fb1456b8113c30371aea860c5a8c7a84116b5b5508999ff838c474";
const ADMIN_USER: &str = "default";
const ADMIN_PASS: &str = "unbak_synthetic_admin_pw";
const WRITER_USER: &str = "unbak_writer";
const WRITER_PASS: &str = "unbak_synthetic_writer_pw";

/// RAII guard that unconditionally removes the ephemeral ClickHouse Docker container on drop.
struct DockerContainerGuard {
    container_id: String,
}

impl Drop for DockerContainerGuard {
    fn drop(&mut self) {
        let _ = Command::new("docker")
            .args(["rm", "-f", &self.container_id])
            .output();
    }
}

async fn start_clickhouse_container() -> (DockerContainerGuard, String) {
    let run = Command::new("docker")
        .args([
            "run",
            "-d",
            "--rm",
            "-p",
            "127.0.0.1::8123",
            "-e",
            &format!("CLICKHOUSE_USER={ADMIN_USER}"),
            "-e",
            &format!("CLICKHOUSE_PASSWORD={ADMIN_PASS}"),
            "-e",
            "CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1",
            CLICKHOUSE_IMAGE,
        ])
        .output()
        .expect("failed to invoke `docker run`");
    assert!(
        run.status.success(),
        "docker run failed: {}",
        String::from_utf8_lossy(&run.stderr)
    );
    let container_id = String::from_utf8(run.stdout)
        .expect("utf8 cid")
        .trim()
        .to_owned();
    assert!(!container_id.is_empty(), "empty container id");
    let guard = DockerContainerGuard {
        container_id: container_id.clone(),
    };

    let port_out = Command::new("docker")
        .args(["port", &container_id, "8123/tcp"])
        .output()
        .expect("docker port");
    assert!(
        port_out.status.success(),
        "docker port failed: {}",
        String::from_utf8_lossy(&port_out.stderr)
    );
    let mapping = String::from_utf8(port_out.stdout)
        .expect("utf8 port")
        .lines()
        .next()
        .expect("port mapping line")
        .trim()
        .to_owned();
    let endpoint = format!("http://{mapping}");

    // Poll /ping until ClickHouse HTTP server is accepting requests.
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .build()
        .expect("reqwest client");
    let deadline = Instant::now() + Duration::from_secs(45);
    loop {
        if let Ok(resp) = client.get(format!("{endpoint}/ping")).send().await
            && resp.status().is_success()
        {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "ClickHouse container failed to become ready within 45s"
        );
        tokio::time::sleep(Duration::from_millis(250)).await;
    }

    (guard, endpoint)
}

async fn ch_query_admin(client: &reqwest::Client, endpoint: &str, sql: &str) -> String {
    let resp = client
        .post(format!("{endpoint}/?database=default"))
        .header("X-ClickHouse-User", ADMIN_USER)
        .header("X-ClickHouse-Key", ADMIN_PASS)
        .body(sql.to_owned())
        .send()
        .await
        .expect("http query");
    let status = resp.status();
    let body = resp.text().await.expect("body text");
    assert!(
        status.is_success(),
        "ClickHouse query failed ({status}): {body}"
    );
    body
}

#[tokio::test]
#[ignore = "requires Docker (clickhouse/clickhouse-server:26.7-alpine); run in integration-smoke"]
async fn smoke_clickhouse_native_roundtrip() {
    let (_guard, endpoint) = start_clickhouse_container().await;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .expect("reqwest client");

    // Create a least-privilege writer user that only has INSERT on `default.*`
    ch_query_admin(
        &client,
        &endpoint,
        &format!(
            "CREATE USER IF NOT EXISTS `{WRITER_USER}` IDENTIFIED WITH plaintext_password BY '{WRITER_PASS}'"
        ),
    )
    .await;
    ch_query_admin(
        &client,
        &endpoint,
        &format!("GRANT INSERT ON `default`.* TO `{WRITER_USER}`"),
    )
    .await;

    // Build a multi-type synthetic Arrow schema covering all 19 LogicalType variants + NULLs.
    let uuid_row0: [u8; 16] = [
        0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0xfe, 0xdc, 0xba, 0x98, 0x76, 0x54, 0x32,
        0x10,
    ];
    let uuid_row1: [u8; 16] = [
        0x55, 0x0e, 0x84, 0x00, 0xe2, 0x9b, 0x41, 0xd4, 0xa7, 0x16, 0x44, 0x66, 0x55, 0x44, 0x00,
        0x00,
    ];

    let arrow_schema = Arc::new(Schema::new(vec![
        LogicalType::Int64.to_arrow_field("id", false).unwrap(),
        LogicalType::Boolean.to_arrow_field("c_bool", true).unwrap(),
        LogicalType::UInt8.to_arrow_field("c_u8", true).unwrap(),
        LogicalType::Int8.to_arrow_field("c_i8", true).unwrap(),
        LogicalType::Int16.to_arrow_field("c_i16", true).unwrap(),
        LogicalType::Int32.to_arrow_field("c_i32", true).unwrap(),
        LogicalType::Int64.to_arrow_field("c_i64", true).unwrap(),
        LogicalType::Float32.to_arrow_field("c_f32", true).unwrap(),
        LogicalType::Float64.to_arrow_field("c_f64", true).unwrap(),
        LogicalType::decimal(9, 2)
            .unwrap()
            .to_arrow_field("c_dec32", true)
            .unwrap(),
        LogicalType::decimal(18, 4)
            .unwrap()
            .to_arrow_field("c_dec64", true)
            .unwrap(),
        LogicalType::decimal(38, 6)
            .unwrap()
            .to_arrow_field("c_dec128", true)
            .unwrap(),
        LogicalType::Utf8.to_arrow_field("c_utf8", true).unwrap(),
        LogicalType::LargeUtf8
            .to_arrow_field("c_lutf8", true)
            .unwrap(),
        LogicalType::Binary.to_arrow_field("c_bin", true).unwrap(),
        LogicalType::LargeBinary
            .to_arrow_field("c_lbin", true)
            .unwrap(),
        LogicalType::fixed_size_binary(4)
            .unwrap()
            .to_arrow_field("c_fsb", true)
            .unwrap(),
        LogicalType::Uuid.to_arrow_field("c_uuid", true).unwrap(),
        LogicalType::Date32.to_arrow_field("c_date", true).unwrap(),
        LogicalType::Time64Nanosecond
            .to_arrow_field("c_time_ns", true)
            .unwrap(),
        LogicalType::TimestampMicrosecond
            .to_arrow_field("c_ts_us", true)
            .unwrap(),
        LogicalType::TimestampNanosecond
            .to_arrow_field("c_ts_ns", true)
            .unwrap(),
    ]));

    let batch = RecordBatch::try_new(
        Arc::clone(&arrow_schema),
        vec![
            Arc::new(Int64Array::from(vec![1, 2, 3])),
            Arc::new(BooleanArray::from(vec![Some(true), Some(false), None])),
            Arc::new(UInt8Array::from(vec![Some(0), Some(255), None])),
            Arc::new(Int8Array::from(vec![Some(-128), Some(127), None])),
            Arc::new(Int16Array::from(vec![Some(-32_768), Some(32_767), None])),
            Arc::new(Int32Array::from(vec![
                Some(-2_147_483_648),
                Some(2_147_483_647),
                None,
            ])),
            Arc::new(Int64Array::from(vec![
                Some(-9_000_000_000_001),
                Some(9_000_000_000_002),
                None,
            ])),
            Arc::new(Float32Array::from(vec![Some(1.5), Some(-0.25), None])),
            Arc::new(Float64Array::from(vec![Some(3.125), Some(-1024.5), None])),
            Arc::new(
                Decimal128Array::from(vec![Some(123_456_789_i128), Some(-99_i128), None])
                    .with_precision_and_scale(9, 2)
                    .unwrap(),
            ),
            Arc::new(
                Decimal128Array::from(vec![
                    Some(1_234_567_890_123_456_i128),
                    Some(-9_876_543_i128),
                    None,
                ])
                .with_precision_and_scale(18, 4)
                .unwrap(),
            ),
            Arc::new(
                Decimal128Array::from(vec![
                    Some(12_345_678_901_234_567_890_123_456_i128),
                    Some(-42_000_001_i128),
                    None,
                ])
                .with_precision_and_scale(38, 6)
                .unwrap(),
            ),
            Arc::new(StringArray::from(vec![
                Some("hello café 🚀"),
                Some(""),
                None,
            ])),
            Arc::new(LargeStringArray::from(vec![
                Some("large-string-0"),
                Some("large-string-1"),
                None,
            ])),
            Arc::new(BinaryArray::from(vec![
                Some(&b"\x00\x01\xfe\xff"[..]),
                Some(&b""[..]),
                None,
            ])),
            Arc::new(LargeBinaryArray::from(vec![
                Some(&b"\xde\xad\xbe\xef"[..]),
                Some(&b"\x42"[..]),
                None,
            ])),
            Arc::new(
                FixedSizeBinaryArray::try_from_sparse_iter_with_size(
                    vec![
                        Some(b"\x01\x02\x03\x04".as_slice()),
                        Some(b"UNBK".as_slice()),
                        None,
                    ]
                    .into_iter(),
                    4,
                )
                .unwrap(),
            ),
            Arc::new(
                FixedSizeBinaryArray::try_from_sparse_iter_with_size(
                    vec![Some(uuid_row0.as_slice()), Some(uuid_row1.as_slice()), None].into_iter(),
                    16,
                )
                .unwrap(),
            ),
            Arc::new(Date32Array::from(vec![Some(20_000), Some(-1), None])),
            Arc::new(Time64NanosecondArray::from(vec![
                Some(45_296_123_456_789),
                Some(0),
                None,
            ])),
            Arc::new(TimestampMicrosecondArray::from(vec![
                Some(1_700_000_000_123_456),
                Some(0),
                None,
            ])),
            Arc::new(TimestampNanosecondArray::from(vec![
                Some(1_700_000_000_123_456_789),
                Some(1_000_000_001),
                None,
            ])),
        ],
    )
    .unwrap();

    let target_table = TableId::new("default", "smoke_roundtrip");
    let target_schema = TargetSchema {
        table: target_table.clone(),
        arrow_schema: Arc::clone(&arrow_schema),
        primary_key: vec!["id".to_owned()],
        destination_naming: None,
    };

    let sink = ClickHouseSink::new(
        ClickHouseConfig::new(&endpoint, "default")
            .with_insert_credentials(ClickHouseCredentials::new(WRITER_USER, WRITER_PASS))
            .with_commit_credentials(ClickHouseCredentials::new(ADMIN_USER, ADMIN_PASS)),
    )
    .unwrap();

    let budget = Arc::new(ByteBudget::new(4 * 1024 * 1024).unwrap());
    let ctx = Ctx::new(
        RunId::new("smoke-run-001"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );

    // 1. Prepare target & stage tables
    let handle = sink
        .prepare(&ctx, &target_schema, WriteMode::Raw)
        .await
        .expect("prepare");
    let stage_name = handle.stage_id.clone();

    // Seed a stale row in the target table to verify EXCHANGE TABLES atomically replaces it.
    ch_query_admin(
        &client,
        &endpoint,
        "INSERT INTO `default`.`smoke_roundtrip` (`id`) VALUES (999)",
    )
    .await;

    // 2. Write partition using least-privilege writer credentials
    let selection = Selection::new(
        target_table.clone(),
        Projection::new(
            arrow_schema
                .fields()
                .iter()
                .map(|f| f.name().clone())
                .collect(),
        )
        .unwrap(),
    );
    let partition = Partition::new(
        "synthetic-smoke",
        selection,
        PartitionSpec::Range {
            ordinal: 0,
            start_offset: 0,
            end_offset: 3,
        },
        None,
    );

    let pw = sink
        .write(
            &ctx,
            &handle,
            &partition,
            Box::pin(stream::iter(vec![Ok(batch.clone())])),
        )
        .await
        .expect("initial write");
    assert_eq!(pw.rows_written, 3);
    assert_eq!(budget.stats().in_use, 0);

    // 2b. Simulate an idempotent retry of the exact same partition (same dedup token!).
    // ClickHouse's non_replicated_deduplication_window must deduplicate the second insert so
    // the committed table still contains exactly 3 rows, not 6!
    let pw_retry = sink
        .write(
            &ctx,
            &handle,
            &partition,
            Box::pin(stream::iter(vec![Ok(batch)])),
        )
        .await
        .expect("idempotent retry write");
    assert_eq!(pw_retry.artifact_ids, pw.artifact_ids);
    assert_eq!(budget.stats().in_use, 0);

    // 3. Atomic EXCHANGE TABLES commit + stage table cleanup
    let commit = sink.commit(&ctx, handle, vec![pw]).await.expect("commit");
    assert_eq!(commit.partitions_committed, 1);
    assert_eq!(commit.total_rows, 3);

    // Verify staging table was dropped after swap
    let stage_exists = ch_query_admin(
        &client,
        &endpoint,
        &format!("EXISTS TABLE `default`.`{stage_name}`"),
    )
    .await;
    assert_eq!(stage_exists.trim(), "0", "staging table must be dropped");

    // 4. Query target table back and assert 100% exact cell-by-cell round-trip equality!
    // ClickHouse 25.8 changed the default of `output_format_json_quote_64bit_integers` to 0, so
    // the query sets it explicitly: 64-bit integers stay JSON strings on every server version.
    let json_rows_text = ch_query_admin(
        &client,
        &endpoint,
        "SELECT \
            `id`, \
            `c_bool`, \
            `c_u8`, \
            `c_i8`, \
            `c_i16`, \
            `c_i32`, \
            `c_i64`, \
            `c_f32`, \
            `c_f64`, \
            toString(`c_dec32`) AS c_dec32, \
            toString(`c_dec64`) AS c_dec64, \
            toString(`c_dec128`) AS c_dec128, \
            `c_utf8`, \
            `c_lutf8`, \
            hex(`c_bin`) AS c_bin_hex, \
            hex(`c_lbin`) AS c_lbin_hex, \
            hex(`c_fsb`) AS c_fsb_hex, \
            `c_uuid`, \
            `c_date`, \
            `c_time_ns`, \
            `c_ts_us`, \
            `c_ts_ns` \
         FROM `default`.`smoke_roundtrip` \
         ORDER BY `id` \
         SETTINGS output_format_json_quote_64bit_integers = 1 \
         FORMAT JSONEachRow",
    )
    .await;

    let rows: Vec<Value> = json_rows_text
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str::<Value>(l).expect("valid json row"))
        .collect();

    // Must be exactly 3 rows (stale row 999 gone, duplicate retry deduplicated!).
    assert_eq!(rows.len(), 3, "expected 3 rows, got: {rows:?}");

    // Row 0
    let r0 = &rows[0];
    assert_eq!(r0["id"], "1");
    assert_eq!(r0["c_bool"], true);
    assert_eq!(r0["c_u8"], 0);
    assert_eq!(r0["c_i8"], -128);
    assert_eq!(r0["c_i16"], -32768);
    assert_eq!(r0["c_i32"], -2_147_483_648_i64);
    assert_eq!(r0["c_i64"], "-9000000000001");
    assert_eq!(r0["c_f32"], 1.5);
    assert_eq!(r0["c_f64"], 3.125);
    assert_eq!(r0["c_dec32"], "1234567.89");
    assert_eq!(r0["c_dec64"], "123456789012.3456");
    assert_eq!(r0["c_dec128"], "12345678901234567890.123456");
    assert_eq!(r0["c_utf8"], "hello café 🚀");
    assert_eq!(r0["c_lutf8"], "large-string-0");
    assert_eq!(r0["c_bin_hex"], "0001FEFF");
    assert_eq!(r0["c_lbin_hex"], "DEADBEEF");
    assert_eq!(r0["c_fsb_hex"], "01020304");
    assert_eq!(r0["c_uuid"], "01234567-89ab-cdef-fedc-ba9876543210");
    assert_eq!(r0["c_date"], "2024-10-04");
    assert_eq!(r0["c_time_ns"], "45296123456789");
    assert_eq!(r0["c_ts_us"], "2023-11-14 22:13:20.123456");
    assert_eq!(r0["c_ts_ns"], "2023-11-14 22:13:20.123456789");

    // Row 1
    let r1 = &rows[1];
    assert_eq!(r1["id"], "2");
    assert_eq!(r1["c_bool"], false);
    assert_eq!(r1["c_u8"], 255);
    assert_eq!(r1["c_i8"], 127);
    assert_eq!(r1["c_i16"], 32767);
    assert_eq!(r1["c_i32"], 2_147_483_647);
    assert_eq!(r1["c_i64"], "9000000000002");
    assert_eq!(r1["c_f32"], -0.25);
    assert_eq!(r1["c_f64"], -1024.5);
    assert_eq!(r1["c_dec32"], "-0.99");
    assert_eq!(r1["c_dec64"], "-987.6543");
    assert_eq!(r1["c_dec128"], "-42.000001");
    assert_eq!(r1["c_utf8"], "");
    assert_eq!(r1["c_lutf8"], "large-string-1");
    assert_eq!(r1["c_bin_hex"], "");
    assert_eq!(r1["c_lbin_hex"], "42");
    assert_eq!(r1["c_fsb_hex"], "554E424B");
    assert_eq!(r1["c_uuid"], "550e8400-e29b-41d4-a716-446655440000");
    assert_eq!(r1["c_date"], "1969-12-31");
    assert_eq!(r1["c_time_ns"], "0");
    assert_eq!(r1["c_ts_us"], "1970-01-01 00:00:00.000000");
    assert_eq!(r1["c_ts_ns"], "1970-01-01 00:00:01.000000001");

    // Row 2: every nullable column is NULL!
    let r2 = &rows[2];
    assert_eq!(r2["id"], "3");
    for col in [
        "c_bool",
        "c_u8",
        "c_i8",
        "c_i16",
        "c_i32",
        "c_i64",
        "c_f32",
        "c_f64",
        "c_dec32",
        "c_dec64",
        "c_dec128",
        "c_utf8",
        "c_lutf8",
        "c_bin_hex",
        "c_lbin_hex",
        "c_fsb_hex",
        "c_uuid",
        "c_date",
        "c_time_ns",
        "c_ts_us",
        "c_ts_ns",
    ] {
        assert!(
            r2[col].is_null(),
            "expected column `{col}` to be NULL in row 2, got: {}",
            r2[col]
        );
    }
}
