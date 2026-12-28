//! Prometheus / OpenMetrics exposition registry and scrape router for `unbak-worker`.

use std::fmt;
use std::sync::Arc;

use axum::Router;
use axum::extract::State;
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use prometheus_client::encoding::text::encode;
use prometheus_client::metrics::counter::Counter;
use prometheus_client::metrics::gauge::Gauge;
use prometheus_client::metrics::info::Info;
use prometheus_client::registry::Registry;
use unbak_core::BudgetStats;

/// Content-Type header returned by `GET /metrics` (OpenMetrics text exposition format).
pub const PROMETHEUS_CONTENT_TYPE: &str =
    "application/openmetrics-text; version=1.0.0; charset=utf-8";

struct WorkerMetricsInner {
    registry: Registry,
    partitions_leased: Counter,
    partitions_completed: Counter,
    partitions_failed: Counter,
    poll_iterations: Counter,
    byte_budget_capacity_bytes: Gauge,
    byte_budget_in_use_bytes: Gauge,
}

/// Thread-safe, cheaply cloneable Prometheus metrics registry for `unbak-worker`.
#[derive(Clone)]
pub struct WorkerMetrics {
    inner: Arc<WorkerMetricsInner>,
}

impl fmt::Debug for WorkerMetrics {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WorkerMetrics").finish_non_exhaustive()
    }
}

impl Default for WorkerMetrics {
    fn default() -> Self {
        Self::new()
    }
}

impl WorkerMetrics {
    /// Construct a fresh [`WorkerMetrics`] registry with all worker metrics registered.
    #[must_use]
    pub fn new() -> Self {
        let mut registry = Registry::default();

        let partitions_leased = Counter::default();
        registry.register(
            "unbak_worker_partitions_leased",
            "Total number of partitions leased by this worker",
            partitions_leased.clone(),
        );

        let partitions_completed = Counter::default();
        registry.register(
            "unbak_worker_partitions_completed",
            "Total number of partitions completed by this worker",
            partitions_completed.clone(),
        );

        let partitions_failed = Counter::default();
        registry.register(
            "unbak_worker_partitions_failed",
            "Total number of failed partition execution attempts (including retryable failures) by this worker",
            partitions_failed.clone(),
        );

        let poll_iterations = Counter::default();
        registry.register(
            "unbak_worker_poll_iterations",
            "Total number of lease-loop poll iterations executed by this worker",
            poll_iterations.clone(),
        );

        let byte_budget_capacity_bytes = Gauge::default();
        registry.register(
            "unbak_worker_byte_budget_capacity_bytes",
            "Configured ByteBudget capacity in bytes for this worker (temporarily reflects partition_budget during per-pipeline overrides)",
            byte_budget_capacity_bytes.clone(),
        );

        let byte_budget_in_use_bytes = Gauge::default();
        registry.register(
            "unbak_worker_byte_budget_in_use_bytes",
            "Bytes currently reserved in this worker's active ByteBudget (temporarily reflects partition_budget during per-pipeline overrides)",
            byte_budget_in_use_bytes.clone(),
        );

        let build_info = Info::new(vec![("version", env!("CARGO_PKG_VERSION").to_owned())]);
        registry.register(
            "unbak_worker_build",
            "Build information for unbak-worker",
            build_info,
        );

        Self {
            inner: Arc::new(WorkerMetricsInner {
                registry,
                partitions_leased,
                partitions_completed,
                partitions_failed,
                poll_iterations,
                byte_budget_capacity_bytes,
                byte_budget_in_use_bytes,
            }),
        }
    }

    /// Increment the counter of partitions leased by this worker.
    pub fn inc_partitions_leased(&self) {
        self.inner.partitions_leased.inc();
    }

    /// Increment the counter of partitions completed by this worker.
    pub fn inc_partitions_completed(&self) {
        self.inner.partitions_completed.inc();
    }

    /// Increment the counter of partitions failed by this worker.
    pub fn inc_partitions_failed(&self) {
        self.inner.partitions_failed.inc();
    }

    /// Increment the counter of lease-loop poll iterations executed by this worker.
    pub fn inc_poll_iterations(&self) {
        self.inner.poll_iterations.inc();
    }

    /// Update the `ByteBudget` capacity and in-use byte gauges from a [`BudgetStats`] snapshot.
    pub fn update_byte_budget(&self, stats: BudgetStats) {
        let capacity = i64::try_from(stats.capacity).unwrap_or(i64::MAX);
        let in_use = i64::try_from(stats.in_use).unwrap_or(i64::MAX);
        self.inner.byte_budget_capacity_bytes.set(capacity);
        self.inner.byte_budget_in_use_bytes.set(in_use);
    }

    /// Encode all registered worker metrics into OpenMetrics / Prometheus text format.
    ///
    /// # Errors
    /// Returns [`fmt::Error`] if writing into the output string fails.
    pub fn render(&self) -> std::result::Result<String, fmt::Error> {
        let mut buf = String::new();
        encode(&mut buf, &self.inner.registry)?;
        Ok(buf)
    }
}

/// Build the lightweight Axum router serving `GET /metrics` for `unbak-worker`.
pub fn build_metrics_router(metrics: WorkerMetrics) -> Router {
    Router::new()
        .route("/metrics", get(scrape_metrics))
        .with_state(metrics)
}

async fn scrape_metrics(State(metrics): State<WorkerMetrics>) -> Response {
    match metrics.render() {
        Ok(body) => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, PROMETHEUS_CONTENT_TYPE)],
            body,
        )
            .into_response(),
        Err(err) => {
            tracing::error!(error = %err, "failed to encode worker Prometheus metrics");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "failed to encode Prometheus metrics\n",
            )
                .into_response()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worker_metrics_renders_counters_gauges_and_build_info() {
        let metrics = WorkerMetrics::new();
        metrics.inc_poll_iterations();
        metrics.inc_poll_iterations();
        metrics.inc_partitions_leased();
        metrics.inc_partitions_completed();
        metrics.inc_partitions_failed();
        metrics.update_byte_budget(BudgetStats {
            capacity: 1_048_576,
            in_use: 4096,
            peak_in_use: 8192,
            waits: 0,
            rejections: 0,
        });

        let rendered = metrics.render().expect("render worker metrics");
        assert!(rendered.contains("unbak_worker_poll_iterations_total 2"));
        assert!(rendered.contains("unbak_worker_partitions_leased_total 1"));
        assert!(rendered.contains("unbak_worker_partitions_completed_total 1"));
        assert!(rendered.contains("unbak_worker_partitions_failed_total 1"));
        assert!(rendered.contains("unbak_worker_byte_budget_capacity_bytes 1048576"));
        assert!(rendered.contains("unbak_worker_byte_budget_in_use_bytes 4096"));
        assert!(rendered.contains("unbak_worker_build_info{version=\""));
    }
}
