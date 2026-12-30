//! End-to-end offline hello-world pipeline test: fake in-memory [`Source`] streaming Arrow
//! [`RecordBatch`]es into [`ClickHouseSink`] against a local mock HTTP/1.1 server.

#![expect(clippy::expect_used, clippy::unwrap_used)]

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use arrow_array::{
    BooleanArray, Decimal128Array, Int64Array, RecordBatch, StringArray, TimestampMicrosecondArray,
};
use arrow_schema::Schema;
use async_trait::async_trait;
use futures::stream;
use sink_clickhouse::{ClickHouseConfig, ClickHouseCredentials, ClickHouseSink};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Catalog, ColumnMeta, Ctx, Error, ErrorKind, Partition, PartitionSpec, Projection,
    ReadMode, ReadPlan, Result, RunId, SampleRequest, Selection, SendableBatchStream, Sink, Source,
    SourceCaps, TableId, TableMeta, TargetSchema, WriteMode,
};
use unbak_types::{LogicalType, NativeType};

/// Recorded HTTP request captured by the mock ClickHouse server.
#[derive(Debug, Clone)]
struct RecordedRequest {
    method: String,
    target: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

/// Scripted HTTP response returned by the mock ClickHouse server.
#[derive(Debug, Clone)]
struct MockResponse {
    status_line: &'static str,
    extra_headers: Vec<(&'static str, &'static str)>,
    body: &'static str,
}

impl MockResponse {
    fn ok() -> Self {
        Self {
            status_line: "200 OK",
            extra_headers: Vec::new(),
            body: "",
        }
    }
}

struct MockServer {
    endpoint: String,
    requests: Arc<Mutex<Vec<RecordedRequest>>>,
    next_responses: Arc<Mutex<Vec<MockResponse>>>,
    shutdown: CancellationToken,
}

impl MockServer {
    async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock");
        let addr = listener.local_addr().expect("local_addr");
        let requests = Arc::new(Mutex::new(Vec::new()));
        let next_responses = Arc::new(Mutex::new(Vec::new()));
        let shutdown = CancellationToken::new();

        let reqs_clone = Arc::clone(&requests);
        let resps_clone = Arc::clone(&next_responses);
        let cancel_clone = shutdown.clone();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    () = cancel_clone.cancelled() => break,
                    accept = listener.accept() => {
                        let Ok((mut stream, _)) = accept else { break };
                        let reqs = Arc::clone(&reqs_clone);
                        let resps = Arc::clone(&resps_clone);
                        tokio::spawn(async move {
                            if let Some(req) = read_http_request(&mut stream).await {
                                reqs.lock().expect("lock").push(req);
                                let resp = {
                                    let mut guard = resps.lock().expect("lock");
                                    if guard.is_empty() {
                                        MockResponse::ok()
                                    } else {
                                        guard.remove(0)
                                    }
                                };
                                let mut raw = format!(
                                    "HTTP/1.1 {}\r\nContent-Length: {}\r\nConnection: close\r\n",
                                    resp.status_line,
                                    resp.body.len()
                                );
                                for (k, v) in resp.extra_headers {
                                    raw.push_str(&format!("{k}: {v}\r\n"));
                                }
                                raw.push_str("\r\n");
                                raw.push_str(resp.body);
                                let _ = stream.write_all(raw.as_bytes()).await;
                                let _ = stream.shutdown().await;
                            }
                        });
                    }
                }
            }
        });

        Self {
            endpoint: format!("http://{addr}"),
            requests,
            next_responses,
            shutdown,
        }
    }

    fn push_response(&self, resp: MockResponse) {
        self.next_responses.lock().expect("lock").push(resp);
    }

    fn recorded(&self) -> Vec<RecordedRequest> {
        self.requests.lock().expect("lock").clone()
    }
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.shutdown.cancel();
    }
}

async fn read_http_request(stream: &mut tokio::net::TcpStream) -> Option<RecordedRequest> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];

    let header_end = loop {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.array_windows().position(|w| w == b"\r\n\r\n") {
            break pos;
        }
    };

    let header_text = std::str::from_utf8(&buf[..header_end]).ok()?;
    let mut lines = header_text.split("\r\n");
    let request_line = lines.next()?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_owned();
    let target = parts.next()?.to_owned();

    let mut headers = HashMap::new();
    let mut content_length: usize = 0;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().to_owned();
            if key == "content-length" {
                content_length = val.parse().unwrap_or(0);
            }
            headers.insert(key, val);
        }
    }

    let body_start = header_end + 4;
    while buf.len() < body_start + content_length {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
    }

    let body = buf[body_start..body_start + content_length].to_vec();
    Some(RecordedRequest {
        method,
        target,
        headers,
        body,
    })
}

/// Minimal in-memory fake [`Source`] used to drive the P0 hello-world pipeline end-to-end.
struct InMemorySource {
    table: TableMeta,
    batches_by_partition: Vec<Vec<RecordBatch>>,
}

#[async_trait]
impl Source for InMemorySource {
    fn kind(&self) -> &'static str {
        "in-memory-fake"
    }

    async fn discover(&self, _ctx: &Ctx) -> Result<Catalog> {
        Ok(Catalog {
            source_kind: self.kind().to_owned(),
            database_name: Some("synthetic_src".to_owned()),
            snapshot_id: Some("snap-0001".to_owned()),
            tables: vec![self.table.clone()],
        })
    }

    async fn sample(&self, _ctx: &Ctx, _req: SampleRequest) -> Result<SendableBatchStream> {
        let first = self
            .batches_by_partition
            .first()
            .cloned()
            .unwrap_or_default();
        Ok(Box::pin(stream::iter(first.into_iter().map(Ok))))
    }

    async fn plan(&self, _ctx: &Ctx, sel: &Selection) -> Result<ReadPlan> {
        let partitions = (0..self.batches_by_partition.len())
            .map(|idx| {
                let ord = u64::try_from(idx).expect("ordinal");
                Partition::new(
                    self.kind(),
                    sel.clone(),
                    PartitionSpec::Range {
                        ordinal: ord,
                        start_offset: ord * 100,
                        end_offset: (ord + 1) * 100,
                    },
                    Some(1024),
                )
            })
            .collect();

        Ok(ReadPlan {
            mode: ReadMode::Streaming,
            partitions,
            estimated_bytes: Some(2048),
            estimated_rows: Some(4),
            warnings: Vec::new(),
        })
    }

    async fn read(&self, _ctx: &Ctx, part: &Partition) -> Result<SendableBatchStream> {
        let idx = match part.spec {
            PartitionSpec::Range { ordinal, .. } => usize::try_from(ordinal).expect("idx"),
            _ => return Err(Error::data("InMemorySource::read", "unsupported spec")),
        };
        let batches = self
            .batches_by_partition
            .get(idx)
            .cloned()
            .unwrap_or_default();
        Ok(Box::pin(stream::iter(batches.into_iter().map(Ok))))
    }

    fn capabilities(&self) -> SourceCaps {
        SourceCaps {
            projection_pushdown: true,
            predicate_pushdown: false,
            partitionable: true,
            selective_read: false,
            columnstore: false,
            incremental: false,
        }
    }
}

fn build_fake_source() -> (InMemorySource, TargetSchema) {
    let table_id = TableId::new("dbo", "synthetic_orders");
    let columns = vec![
        ColumnMeta {
            name: "order_id".to_owned(),
            ordinal: 0,
            native_type: NativeType::new("bigint"),
            logical_type: LogicalType::Int64,
            nullable: false,
            is_primary_key: true,
        },
        ColumnMeta {
            name: "status".to_owned(),
            ordinal: 1,
            native_type: NativeType::new("nvarchar").with_nullable(true),
            logical_type: LogicalType::Utf8,
            nullable: true,
            is_primary_key: false,
        },
        ColumnMeta {
            name: "amount".to_owned(),
            ordinal: 2,
            native_type: NativeType::new("decimal").with_precision_scale(18, 4),
            logical_type: LogicalType::decimal(18, 4).unwrap(),
            nullable: false,
            is_primary_key: false,
        },
        ColumnMeta {
            name: "is_paid".to_owned(),
            ordinal: 3,
            native_type: NativeType::new("bit").with_nullable(true),
            logical_type: LogicalType::Boolean,
            nullable: true,
            is_primary_key: false,
        },
        ColumnMeta {
            name: "created_at".to_owned(),
            ordinal: 4,
            native_type: NativeType::new("datetime2"),
            logical_type: LogicalType::TimestampMicrosecond,
            nullable: false,
            is_primary_key: false,
        },
    ];

    let table_meta = TableMeta {
        id: table_id.clone(),
        columns,
        primary_key: vec!["order_id".to_owned()],
        foreign_keys: Vec::new(),
        estimated_rows: Some(4),
        estimated_bytes: Some(512),
    };
    let arrow_schema = table_meta.to_arrow_schema().unwrap();

    let batch_p0 = RecordBatch::try_new(
        Arc::clone(&arrow_schema),
        vec![
            Arc::new(Int64Array::from(vec![1, 2])),
            Arc::new(StringArray::from(vec![Some("open"), None])),
            Arc::new(
                Decimal128Array::from(vec![1_999_500_i128, 420_000_i128])
                    .with_precision_and_scale(18, 4)
                    .unwrap(),
            ),
            Arc::new(BooleanArray::from(vec![Some(true), Some(false)])),
            Arc::new(TimestampMicrosecondArray::from(vec![
                1_700_000_000_000_000,
                1_700_000_001_500_000,
            ])),
        ],
    )
    .unwrap();

    let batch_p1 = RecordBatch::try_new(
        Arc::clone(&arrow_schema),
        vec![
            Arc::new(Int64Array::from(vec![3, 4])),
            Arc::new(StringArray::from(vec![Some("closed"), Some("pending")])),
            Arc::new(
                Decimal128Array::from(vec![0_i128, -52_500_i128])
                    .with_precision_and_scale(18, 4)
                    .unwrap(),
            ),
            Arc::new(BooleanArray::from(vec![None, Some(true)])),
            Arc::new(TimestampMicrosecondArray::from(vec![
                1_700_000_002_000_000,
                1_700_000_003_250_000,
            ])),
        ],
    )
    .unwrap();

    let target_schema = TargetSchema {
        table: table_id,
        arrow_schema,
        primary_key: vec!["order_id".to_owned()],
        destination_naming: None,
    };

    let source = InMemorySource {
        table: table_meta,
        batches_by_partition: vec![vec![batch_p0], vec![batch_p1]],
    };
    (source, target_schema)
}

#[tokio::test]
async fn hello_world_pipeline_prepare_write_commit_separates_credentials_and_budgets_memory() {
    let server = MockServer::start().await;
    let (source, target_schema) = build_fake_source();

    let sink = ClickHouseSink::new(
        ClickHouseConfig::new(&server.endpoint, "analytics")
            .with_insert_credentials(ClickHouseCredentials::new(
                "unbak_inserter",
                "SYNTHETIC_INSERT_PW",
            ))
            .with_commit_credentials(ClickHouseCredentials::new(
                "unbak_committer",
                "SYNTHETIC_COMMIT_PW",
            )),
    )
    .unwrap();

    let budget = Arc::new(ByteBudget::new(1024 * 1024).unwrap());
    let ctx = Ctx::new(
        RunId::new("run-hello-001"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );

    let catalog = source.discover(&ctx).await.unwrap();
    assert_eq!(catalog.tables.len(), 1);

    let selection = Selection::new(
        target_schema.table.clone(),
        Projection::new(vec![
            "order_id".to_owned(),
            "status".to_owned(),
            "amount".to_owned(),
            "is_paid".to_owned(),
            "created_at".to_owned(),
        ])
        .unwrap(),
    );
    let plan = source.plan(&ctx, &selection).await.unwrap();
    assert_eq!(plan.partitions.len(), 2);

    // 1. Prepare
    let handle = sink
        .prepare(&ctx, &target_schema, WriteMode::Raw)
        .await
        .unwrap();
    assert_eq!(
        handle.stage_id,
        "__unbak_stage_run_hello_001_dbo_synthetic_orders"
    );

    // 2. Write each partition
    let mut writes = Vec::new();
    for part in &plan.partitions {
        let stream = source.read(&ctx, part).await.unwrap();
        let pw = sink.write(&ctx, &handle, part, stream).await.unwrap();
        assert_eq!(pw.rows_written, 2);
        assert!(pw.bytes_written > 0);
        assert_eq!(pw.artifact_ids, vec![format!("{}-0", part.id.to_hex())]);
        writes.push(pw);
    }

    // All ByteBudget permits must be released once writes complete.
    assert_eq!(budget.stats().in_use, 0);
    assert!(budget.stats().peak_in_use > 0);

    // 3. Commit
    let commit_info = sink.commit(&ctx, handle, writes.clone()).await.unwrap();
    assert_eq!(commit_info.partitions_committed, 2);
    assert_eq!(commit_info.total_rows, 4);
    assert_eq!(
        commit_info.total_bytes,
        writes[0].bytes_written + writes[1].bytes_written
    );

    // Inspect recorded HTTP sequence:
    // 0: CREATE target, 1: DROP stage, 2: CREATE stage (commit creds)
    // 3: INSERT part 0, 4: INSERT part 1 (insert creds + dedup tokens + Native binary body)
    // 5: EXCHANGE TABLES, 6: DROP stage (commit creds)
    let reqs = server.recorded();
    assert_eq!(reqs.len(), 7);

    // Verify prepare requests use commit credentials
    for req in &reqs[0..3] {
        assert_eq!(req.method, "POST");
        assert_eq!(
            req.headers.get("x-clickhouse-user").map(String::as_str),
            Some("unbak_committer")
        );
        assert_eq!(
            req.headers.get("x-clickhouse-key").map(String::as_str),
            Some("SYNTHETIC_COMMIT_PW")
        );
    }
    let create_target = std::str::from_utf8(&reqs[0].body).unwrap();
    assert!(
        create_target.contains("CREATE TABLE IF NOT EXISTS `analytics`.`dbo_synthetic_orders`")
    );
    assert!(create_target.contains("ENGINE = MergeTree()"));
    assert!(create_target.contains("ORDER BY (`order_id`)"));

    let drop_stage = std::str::from_utf8(&reqs[1].body).unwrap();
    assert_eq!(
        drop_stage,
        "DROP TABLE IF EXISTS `analytics`.`__unbak_stage_run_hello_001_dbo_synthetic_orders`"
    );

    let create_stage = std::str::from_utf8(&reqs[2].body).unwrap();
    assert!(create_stage.contains(
        "CREATE TABLE IF NOT EXISTS `analytics`.`__unbak_stage_run_hello_001_dbo_synthetic_orders`"
    ));
    assert!(create_stage.contains("non_replicated_deduplication_window = 1000"));

    // Verify write requests use insert credentials, dedup tokens, and Native binary payloads
    for (idx, req) in reqs[3..5].iter().enumerate() {
        assert_eq!(
            req.headers.get("x-clickhouse-user").map(String::as_str),
            Some("unbak_inserter")
        );
        assert_eq!(
            req.headers.get("x-clickhouse-key").map(String::as_str),
            Some("SYNTHETIC_INSERT_PW")
        );
        let expected_token = format!("insert_deduplication_token={}-0", plan.partitions[idx].id);
        assert!(
            req.target.contains(&expected_token),
            "target `{}` missing `{expected_token}`",
            req.target
        );
        assert!(req.target.contains("FORMAT+Native") || req.target.contains("FORMAT%20Native"));
        // Native header starts with num_columns = 5, num_rows = 2
        assert_eq!(&req.body[..2], &[5u8, 2u8]);
    }

    // Verify commit requests use commit credentials and execute EXCHANGE + DROP
    for req in &reqs[5..7] {
        assert_eq!(
            req.headers.get("x-clickhouse-user").map(String::as_str),
            Some("unbak_committer")
        );
    }
    let exchange_sql = std::str::from_utf8(&reqs[5].body).unwrap();
    assert_eq!(
        exchange_sql,
        "EXCHANGE TABLES `analytics`.`dbo_synthetic_orders` AND `analytics`.`__unbak_stage_run_hello_001_dbo_synthetic_orders`"
    );
    let final_drop = std::str::from_utf8(&reqs[6].body).unwrap();
    assert_eq!(
        final_drop,
        "DROP TABLE IF EXISTS `analytics`.`__unbak_stage_run_hello_001_dbo_synthetic_orders`"
    );
}

#[tokio::test]
async fn abort_cleans_up_stage_even_after_cancellation_and_commit_rejects_duplicate_partitions() {
    let server = MockServer::start().await;
    let (_, target_schema) = build_fake_source();
    let sink = ClickHouseSink::new(ClickHouseConfig::new(&server.endpoint, "analytics")).unwrap();

    let budget = Arc::new(ByteBudget::new(64 * 1024).unwrap());
    let cancel = CancellationToken::new();
    let ctx = Ctx::new(RunId::new("run-abort-001"), budget, cancel.clone());

    let handle = sink
        .prepare(&ctx, &target_schema, WriteMode::Lake)
        .await
        .unwrap();

    // Verify duplicate partition rejection in commit
    let part = Partition::new(
        "in-memory-fake",
        Selection::new(
            target_schema.table.clone(),
            Projection::new(vec!["order_id".to_owned()]).unwrap(),
        ),
        PartitionSpec::Range {
            ordinal: 0,
            start_offset: 0,
            end_offset: 10,
        },
        None,
    );
    let dup_write = unbak_core::PartitionWrite {
        partition_id: part.id,
        rows_written: 1,
        bytes_written: 10,
        artifact_ids: vec!["tok-0".to_owned()],
    };
    let dup_err = sink
        .commit(&ctx, handle.clone(), vec![dup_write.clone(), dup_write])
        .await
        .unwrap_err();
    assert!(matches!(dup_err, Error::DuplicatePartition { .. }));

    // Trigger cancellation and confirm abort still drops the staging table
    cancel.cancel();
    sink.abort(&ctx, handle).await.unwrap();

    let reqs = server.recorded();
    let last_body = std::str::from_utf8(&reqs.last().expect("req").body).unwrap();
    assert_eq!(
        last_body,
        "DROP TABLE IF EXISTS `analytics`.`__unbak_stage_run_abort_001_dbo_synthetic_orders`"
    );
}

#[tokio::test]
async fn http_errors_scrub_response_bodies_and_classify_transient_vs_data() {
    let server = MockServer::start().await;
    let sink = ClickHouseSink::new(ClickHouseConfig::new(&server.endpoint, "default")).unwrap();

    let schema = TargetSchema {
        table: TableId::new("default", "t"),
        arrow_schema: Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).unwrap(),
        ])),
        primary_key: vec!["id".to_owned()],
        destination_naming: None,
    };
    let ctx = Ctx::new(
        RunId::new("run-err-001"),
        Arc::new(ByteBudget::new(64 * 1024).unwrap()),
        CancellationToken::new(),
    );

    // 400 error with canary value in response body -> must be scrubbed and classified as Data
    server.push_response(MockResponse {
        status_line: "400 Bad Request",
        extra_headers: vec![("X-ClickHouse-Exception-Code", "62")],
        body: "Code: 62. DB::Exception: failed near SYNTHETIC_CANARY_VALUE_999",
    });
    let err = sink
        .prepare(&ctx, &schema, WriteMode::Raw)
        .await
        .unwrap_err();
    assert_eq!(err.kind(), ErrorKind::Data);
    assert!(!err.is_retryable());
    let msg = format!("{err}");
    assert!(msg.contains("400"));
    assert!(msg.contains("exception_code=62"));
    assert!(!msg.contains("SYNTHETIC_CANARY_VALUE_999"));

    // 503 error -> must be classified as retryable Transient
    server.push_response(MockResponse {
        status_line: "503 Service Unavailable",
        extra_headers: vec![("X-ClickHouse-Exception-Code", "159")],
        body: "overloaded",
    });
    let err503 = sink
        .prepare(&ctx, &schema, WriteMode::Raw)
        .await
        .unwrap_err();
    assert_eq!(err503.kind(), ErrorKind::Transient);
    assert!(err503.is_retryable());

    // 302 redirect -> must NOT be followed (Policy::none()) so credentials never leak
    let count_before_redirect = server.recorded().len();
    server.push_response(MockResponse {
        status_line: "302 Found",
        extra_headers: vec![("Location", "http://127.0.0.1:1/leak")],
        body: "",
    });
    let err302 = sink
        .prepare(&ctx, &schema, WriteMode::Raw)
        .await
        .unwrap_err();
    assert_eq!(err302.kind(), ErrorKind::Data);
    assert_eq!(server.recorded().len(), count_before_redirect + 1);
}

#[tokio::test]
async fn write_observes_cancellation_and_releases_byte_budget() {
    let server = MockServer::start().await;
    let (_, target_schema) = build_fake_source();
    let sink = ClickHouseSink::new(ClickHouseConfig::new(&server.endpoint, "analytics")).unwrap();

    let budget = Arc::new(ByteBudget::new(64 * 1024).unwrap());
    let cancel = CancellationToken::new();
    let ctx = Ctx::new(
        RunId::new("run-cancel-001"),
        Arc::clone(&budget),
        cancel.clone(),
    );

    let handle = sink
        .prepare(&ctx, &target_schema, WriteMode::Raw)
        .await
        .unwrap();

    let part = Partition::new(
        "in-memory-fake",
        Selection::new(
            target_schema.table.clone(),
            Projection::new(vec!["order_id".to_owned()]).unwrap(),
        ),
        PartitionSpec::Range {
            ordinal: 0,
            start_offset: 0,
            end_offset: 10,
        },
        None,
    );

    // Stream that stalls until cancelled.
    let pending_stream: SendableBatchStream = Box::pin(stream::pending());
    let cancel_trigger = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        cancel_trigger.cancel();
    });

    let err = sink
        .write(&ctx, &handle, &part, pending_stream)
        .await
        .unwrap_err();
    assert!(matches!(err, Error::Cancelled));
    assert_eq!(budget.stats().in_use, 0);
}
