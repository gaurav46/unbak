//! Prometheus / OpenMetrics exposition registry and scrape router for `unbak-server`.

use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::extract::State;
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::service::TowerToHyperService;
use jiff::Timestamp;
use prometheus_client::encoding::EncodeLabelSet;
use prometheus_client::encoding::text::encode;
use prometheus_client::metrics::counter::Counter;
use prometheus_client::metrics::family::Family;
use prometheus_client::metrics::gauge::Gauge;
use prometheus_client::metrics::histogram::Histogram;
use prometheus_client::metrics::info::Info;
use prometheus_client::registry::Registry;
use tokio_util::sync::CancellationToken;
use tower::ServiceExt as _;

use crate::store::MetadataStore;

/// Content-Type header returned by `GET /metrics` (OpenMetrics text exposition format).
pub const PROMETHEUS_CONTENT_TYPE: &str =
    "application/openmetrics-text; version=1.0.0; charset=utf-8";

/// Fallback `path` label value used when a request does not match any registered Axum route,
/// preventing unbounded cardinality from arbitrary 404 URLs.
pub const UNMATCHED_PATH_LABEL: &str = "unmatched";

/// Fallback `method` label value used when a request carries a non-standard HTTP method,
/// preventing unbounded cardinality from arbitrary HTTP verbs.
pub const OTHER_METHOD_LABEL: &str = "OTHER";

/// Default timeout for reading HTTP/1 request headers before closing stalled connections.
pub const DEFAULT_HTTP1_HEADER_READ_TIMEOUT: Duration = Duration::from_secs(10);

/// Normalize an HTTP method string to a bounded static label value.
///
/// Standard HTTP methods (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS`) are
/// preserved verbatim; any other method is mapped to [`OTHER_METHOD_LABEL`] (`"OTHER"`) to
/// prevent unbounded Prometheus metric cardinality from arbitrary HTTP verbs.
#[must_use]
pub fn normalize_http_method(method: &str) -> &'static str {
    match method {
        "GET" => "GET",
        "POST" => "POST",
        "PUT" => "PUT",
        "PATCH" => "PATCH",
        "DELETE" => "DELETE",
        "HEAD" => "HEAD",
        "OPTIONS" => "OPTIONS",
        _ => OTHER_METHOD_LABEL,
    }
}

/// Default HTTP request duration histogram buckets in seconds.
const HTTP_DURATION_BUCKETS: &[f64] = &[
    0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0,
];

/// Label set for control-plane HTTP request counters and latency histograms.
#[derive(Clone, Debug, Hash, PartialEq, Eq, EncodeLabelSet)]
struct HttpRequestLabels {
    method: &'static str,
    path: String,
    status: u16,
}

struct ServerMetricsInner {
    registry: Registry,
    http_requests: Family<HttpRequestLabels, Counter>,
    http_request_duration_seconds: Family<HttpRequestLabels, Histogram>,
    workers_active: Gauge,
    workers_stale: Gauge,
}

/// Thread-safe, cheaply cloneable Prometheus metrics registry for `unbak-server`.
#[derive(Clone)]
pub struct ServerMetrics {
    inner: Arc<ServerMetricsInner>,
}

impl fmt::Debug for ServerMetrics {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ServerMetrics").finish_non_exhaustive()
    }
}

impl Default for ServerMetrics {
    fn default() -> Self {
        Self::new()
    }
}

impl ServerMetrics {
    /// Construct a fresh [`ServerMetrics`] registry with all control-plane metrics registered.
    #[must_use]
    pub fn new() -> Self {
        let mut registry = Registry::default();

        let http_requests = Family::<HttpRequestLabels, Counter>::default();
        registry.register(
            "unbak_http_requests",
            "Total number of HTTP requests handled by unbak-server",
            http_requests.clone(),
        );

        let http_request_duration_seconds =
            Family::<HttpRequestLabels, Histogram>::new_with_constructor(|| {
                Histogram::new(HTTP_DURATION_BUCKETS.iter().copied())
            });
        registry.register(
            "unbak_http_request_duration_seconds",
            "HTTP request latency in seconds observed by unbak-server",
            http_request_duration_seconds.clone(),
        );

        let build_info = Info::new(vec![("version", env!("CARGO_PKG_VERSION").to_owned())]);
        registry.register(
            "unbak_server_build",
            "Build information for unbak-server",
            build_info,
        );

        let workers_active = Gauge::default();
        registry.register(
            "unbak_workers_active",
            "Number of active workers currently registered with unbak-server",
            workers_active.clone(),
        );

        let workers_stale = Gauge::default();
        registry.register(
            "unbak_workers_stale",
            "Number of stale workers currently registered with unbak-server",
            workers_stale.clone(),
        );

        Self {
            inner: Arc::new(ServerMetricsInner {
                registry,
                http_requests,
                http_request_duration_seconds,
                workers_active,
                workers_stale,
            }),
        }
    }

    /// Record a completed HTTP request in the request counter and duration histogram.
    ///
    /// Non-standard HTTP methods are normalized via [`normalize_http_method`] to `"OTHER"` so
    /// arbitrary request verbs cannot grow metric label cardinality without bound.
    pub fn record_http_request(&self, method: &str, path: &str, status: u16, duration: Duration) {
        let labels = HttpRequestLabels {
            method: normalize_http_method(method),
            path: path.to_owned(),
            status,
        };
        self.inner.http_requests.get_or_create(&labels).inc();
        self.inner
            .http_request_duration_seconds
            .get_or_create(&labels)
            .observe(duration.as_secs_f64());
    }

    /// Update the worker fleet active and stale gauges.
    pub fn set_worker_fleet(&self, active_workers: u32, stale_workers: u32) {
        self.inner.workers_active.set(i64::from(active_workers));
        self.inner.workers_stale.set(i64::from(stale_workers));
    }

    /// Encode all registered metrics into OpenMetrics / Prometheus text format.
    ///
    /// # Errors
    /// Returns [`fmt::Error`] if writing into the output string fails.
    pub fn render(&self) -> std::result::Result<String, fmt::Error> {
        let mut buf = String::new();
        encode(&mut buf, &self.inner.registry)?;
        Ok(buf)
    }
}

#[derive(Clone)]
struct MetricsState {
    metrics: ServerMetrics,
    store: Arc<dyn MetadataStore>,
}

/// Build the dedicated Axum router serving `GET /metrics` for `unbak-server`.
///
/// The router is intended to be bound on a separate internal scrape listener (`--metrics-bind` /
/// `UNBAK_METRICS_BIND`) rather than mounted on the public control-plane API port.
pub fn build_metrics_router(metrics: ServerMetrics, store: Arc<dyn MetadataStore>) -> Router {
    Router::new()
        .route("/metrics", get(scrape_metrics))
        .with_state(MetricsState { metrics, store })
}

async fn scrape_metrics(State(state): State<MetricsState>) -> Response {
    let fleet_result = state.store.worker_fleet_summary(Timestamp::now()).await;
    scrape_metrics_with_fleet_result(&state.metrics, fleet_result)
}

fn scrape_metrics_with_fleet_result(
    metrics: &ServerMetrics,
    fleet_result: crate::error::Result<crate::models::WorkerFleetSummary>,
) -> Response {
    match fleet_result {
        Ok(summary) => {
            metrics.set_worker_fleet(summary.active_workers_count, summary.stale_workers_count);
        }
        Err(err) => {
            tracing::warn!(
                error = %err,
                "failed to refresh worker fleet summary during Prometheus metrics scrape; serving last known gauges"
            );
        }
    }

    match metrics.render() {
        Ok(body) => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, PROMETHEUS_CONTENT_TYPE)],
            body,
        )
            .into_response(),
        Err(err) => {
            tracing::error!(error = %err, "failed to encode Prometheus metrics");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "failed to encode Prometheus metrics\n",
            )
                .into_response()
        }
    }
}

/// Serve an Axum [`Router`] on a bound [`tokio::net::TcpListener`] with an HTTP/1 header read
/// timeout and graceful connection draining on shutdown.
///
/// Shared by `unbak-server` (control-plane API and metrics listeners) and `unbak-worker`
/// (metrics listener) so slowloris/stalled header reads are bounded uniformly.
///
/// # Errors
/// Currently infallible (`Ok(())`); returns [`anyhow::Result`] for ergonomic composition with
/// binary entrypoints.
pub async fn serve_listener_with_timeouts<F>(
    listener: tokio::net::TcpListener,
    app: axum::Router,
    shutdown_token: CancellationToken,
    shutdown: F,
    header_read_timeout: Duration,
) -> anyhow::Result<()>
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    let (drain_tx, mut drain_rx) = tokio::sync::mpsc::channel::<()>(1);
    let mut shutdown = std::pin::pin!(shutdown);

    loop {
        tokio::select! {
            biased;
            () = &mut shutdown => {
                shutdown_token.cancel();
                break;
            }
            accepted = listener.accept() => {
                let (stream, peer_addr) = match accepted {
                    Ok(conn) => conn,
                    Err(err) => {
                        tracing::warn!(error = %err, "failed to accept incoming TCP connection");
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        continue;
                    }
                };
                let _ = stream.set_nodelay(true);
                let io = TokioIo::new(stream);
                let tower_service = app
                    .clone()
                    .map_request(move |mut req: http::Request<Incoming>| {
                        req.extensions_mut()
                            .insert(axum::extract::ConnectInfo(peer_addr));
                        req.map(axum::body::Body::new)
                    });
                let hyper_service = TowerToHyperService::new(tower_service);

                let conn_shutdown = shutdown_token.clone();
                let drain_guard = drain_tx.clone();
                tokio::spawn(async move {
                    let _drain_guard = drain_guard;
                    let mut builder = http1::Builder::new();
                    builder
                        .timer(TokioTimer::new())
                        .header_read_timeout(header_read_timeout);

                    let conn = builder
                        .serve_connection(io, hyper_service)
                        .with_upgrades();
                    tokio::pin!(conn);

                    tokio::select! {
                        res = &mut conn => {
                            if let Err(err) = res {
                                tracing::debug!(peer = %peer_addr, error = %err, "HTTP/1 connection closed with error");
                            }
                        }
                        () = conn_shutdown.cancelled() => {
                            conn.as_mut().graceful_shutdown();
                            if let Err(err) = conn.await {
                                tracing::debug!(peer = %peer_addr, error = %err, "HTTP/1 connection closed during shutdown");
                            }
                        }
                    }
                });
            }
        }
    }

    drop(drain_tx);
    let _ = drain_rx.recv().await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::InMemoryStore;
    use crate::error::ServerError;
    use crate::models::WorkerActivityKind;
    use axum::body::Body;
    use axum::http::Request;

    #[test]
    fn server_metrics_renders_http_build_and_worker_gauges() {
        let metrics = ServerMetrics::new();
        metrics.record_http_request("GET", "/healthz", 200, Duration::from_millis(12));
        metrics.record_http_request("GET", UNMATCHED_PATH_LABEL, 404, Duration::from_millis(3));
        metrics.set_worker_fleet(3, 1);

        let rendered = metrics.render().expect("render metrics");
        assert!(rendered.contains("unbak_server_build_info{version=\""));
        assert!(rendered.contains(
            "unbak_http_requests_total{method=\"GET\",path=\"/healthz\",status=\"200\"} 1"
        ));
        assert!(rendered.contains(
            "unbak_http_requests_total{method=\"GET\",path=\"unmatched\",status=\"404\"} 1"
        ));
        assert!(rendered.contains(
            "unbak_http_request_duration_seconds_count{method=\"GET\",path=\"/healthz\",status=\"200\"} 1"
        ));
        assert!(rendered.contains("unbak_workers_active 3"));
        assert!(rendered.contains("unbak_workers_stale 1"));
    }

    #[tokio::test]
    async fn metrics_router_refreshes_worker_fleet_gauges_on_scrape() {
        let store = Arc::new(InMemoryStore::new());
        let _ = store
            .record_worker_activity("worker-1", WorkerActivityKind::Idle, None, Timestamp::now())
            .await
            .expect("record worker activity");

        let metrics = ServerMetrics::new();
        let router = build_metrics_router(metrics, store);

        let resp = router
            .oneshot(
                Request::builder()
                    .uri("/metrics")
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("response");
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some(PROMETHEUS_CONTENT_TYPE)
        );
        let body = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .expect("body");
        let text = String::from_utf8(body.to_vec()).expect("utf8");
        assert!(text.contains("unbak_workers_active 1"));
        assert!(text.contains("unbak_workers_stale 0"));
    }

    #[tokio::test]
    async fn scrape_returns_200_with_http_metrics_when_worker_fleet_summary_fails() {
        let metrics = ServerMetrics::new();
        metrics.record_http_request("GET", "/healthz", 200, Duration::from_millis(5));
        metrics.set_worker_fleet(2, 0);

        let resp = scrape_metrics_with_fleet_result(
            &metrics,
            Err(ServerError::Internal("simulated store error".to_owned())),
        );
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some(PROMETHEUS_CONTENT_TYPE)
        );
        let body = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .expect("body");
        let text = String::from_utf8(body.to_vec()).expect("utf8");
        assert!(text.contains(
            "unbak_http_requests_total{method=\"GET\",path=\"/healthz\",status=\"200\"} 1"
        ));
        assert!(text.contains("unbak_server_build_info{version=\""));
        assert!(text.contains("unbak_workers_active 2"));
    }

    #[test]
    fn normalize_http_method_allowlists_standard_verbs_and_bounds_custom_methods() {
        for standard in ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] {
            assert_eq!(normalize_http_method(standard), standard);
        }
        for custom in ["PROPFIND", "PURGE", "FOOBAR", "ARBITRARY_VERB", "get", ""] {
            assert_eq!(normalize_http_method(custom), OTHER_METHOD_LABEL);
        }

        let metrics = ServerMetrics::new();
        metrics.record_http_request(
            "FOOBAR",
            UNMATCHED_PATH_LABEL,
            405,
            Duration::from_millis(1),
        );
        metrics.record_http_request(
            "PROPFIND",
            UNMATCHED_PATH_LABEL,
            405,
            Duration::from_millis(2),
        );
        let rendered = metrics.render().expect("render metrics");
        assert!(rendered.contains(
            "unbak_http_requests_total{method=\"OTHER\",path=\"unmatched\",status=\"405\"} 2"
        ));
        assert!(!rendered.contains("FOOBAR"));
        assert!(!rendered.contains("PROPFIND"));
    }

    #[tokio::test]
    async fn api_middleware_maps_non_standard_http_methods_to_other() {
        let store = Arc::new(InMemoryStore::new());
        let metrics = ServerMetrics::new();
        let state = crate::AppState::new(store).with_metrics(metrics.clone());
        let router = crate::build_router(state);

        let custom_method = axum::http::Method::from_bytes(b"FOOBAR").expect("custom method");
        let resp = router
            .oneshot(
                Request::builder()
                    .method(custom_method)
                    .uri("/nonexistent-path")
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("response");
        let status = resp.status().as_u16();
        let rendered = metrics.render().expect("render metrics");
        assert!(
            rendered.contains(&format!(
                "unbak_http_requests_total{{method=\"OTHER\",path=\"unmatched\",status=\"{status}\"}} 1"
            )),
            "expected method=\"OTHER\" in rendered metrics:\n{rendered}"
        );
        assert!(!rendered.contains("FOOBAR"));
    }
}
