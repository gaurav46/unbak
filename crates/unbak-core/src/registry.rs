//! In-process registry for [`Source`] and [`Sink`] connectors keyed by kind.

use std::collections::BTreeMap;
use std::fmt;
use std::sync::Arc;

use crate::error::{Error, Result};
use crate::traits::{Sink, Source};

/// Registry of in-process [`Source`] and [`Sink`] connectors keyed by their `kind()` string.
#[derive(Default)]
pub struct ConnectorRegistry {
    sources: BTreeMap<&'static str, Arc<dyn Source>>,
    sinks: BTreeMap<&'static str, Arc<dyn Sink>>,
}

impl ConnectorRegistry {
    /// Create an empty connector registry.
    pub fn new() -> Self {
        Self::default()
    }

    /// Register a [`Source`] connector, returning any previously registered source with the same
    /// kind.
    ///
    /// Enforces ADR 0006 structurally: a source must declare
    /// `capabilities().projection_pushdown == true` to be registered.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] if `source.capabilities().projection_pushdown` is `false`.
    pub fn register_source(&mut self, source: Arc<dyn Source>) -> Result<Option<Arc<dyn Source>>> {
        if !source.capabilities().projection_pushdown {
            return Err(Error::data(
                "ConnectorRegistry::register_source",
                format!(
                    "source `{}` must declare projection_pushdown (ADR 0006)",
                    source.kind()
                ),
            ));
        }
        Ok(self.sources.insert(source.kind(), source))
    }

    /// Register a [`Sink`] connector, returning any previously registered sink with the same kind.
    pub fn register_sink(&mut self, sink: Arc<dyn Sink>) -> Option<Arc<dyn Sink>> {
        self.sinks.insert(sink.kind(), sink)
    }

    /// Look up a registered [`Source`] by its `kind` identifier.
    ///
    /// # Errors
    /// Returns [`Error::ConnectorNotFound`] if no source is registered under `kind`.
    pub fn source(&self, kind: &str) -> Result<Arc<dyn Source>> {
        self.sources
            .get(kind)
            .cloned()
            .ok_or_else(|| Error::ConnectorNotFound {
                role: "source",
                kind: kind.to_owned(),
            })
    }

    /// Look up a registered [`Sink`] by its `kind` identifier.
    ///
    /// # Errors
    /// Returns [`Error::ConnectorNotFound`] if no sink is registered under `kind`.
    pub fn sink(&self, kind: &str) -> Result<Arc<dyn Sink>> {
        self.sinks
            .get(kind)
            .cloned()
            .ok_or_else(|| Error::ConnectorNotFound {
                role: "sink",
                kind: kind.to_owned(),
            })
    }

    /// Iterate over registered source kinds in deterministic sorted order.
    pub fn source_kinds(&self) -> impl Iterator<Item = &'static str> + '_ {
        self.sources.keys().copied()
    }

    /// Iterate over registered sink kinds in deterministic sorted order.
    pub fn sink_kinds(&self) -> impl Iterator<Item = &'static str> + '_ {
        self.sinks.keys().copied()
    }
}

impl fmt::Debug for ConnectorRegistry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let sources: Vec<&str> = self.source_kinds().collect();
        let sinks: Vec<&str> = self.sink_kinds().collect();
        f.debug_struct("ConnectorRegistry")
            .field("sources", &sources)
            .field("sinks", &sinks)
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use async_trait::async_trait;

    use super::*;
    use crate::catalog::{Catalog, SourceCaps};
    use crate::ctx::Ctx;
    use crate::error::ErrorKind;
    use crate::plan::{Partition, ReadMode, ReadPlan, SampleRequest, Selection};
    use crate::traits::SendableBatchStream;

    struct NoPushdownSource;

    #[async_trait]
    impl Source for NoPushdownSource {
        fn kind(&self) -> &'static str {
            "no-pushdown"
        }

        async fn discover(&self, _ctx: &Ctx) -> Result<Catalog> {
            Ok(Catalog::default())
        }

        async fn sample(&self, _ctx: &Ctx, _req: SampleRequest) -> Result<SendableBatchStream> {
            Ok(Box::pin(futures::stream::empty()))
        }

        async fn plan(&self, _ctx: &Ctx, _sel: &Selection) -> Result<ReadPlan> {
            Ok(ReadPlan {
                mode: ReadMode::Selective,
                partitions: vec![],
                estimated_bytes: None,
                estimated_rows: None,
                warnings: vec![],
            })
        }

        async fn read(&self, _ctx: &Ctx, _part: &Partition) -> Result<SendableBatchStream> {
            Ok(Box::pin(futures::stream::empty()))
        }

        fn capabilities(&self) -> SourceCaps {
            SourceCaps {
                projection_pushdown: false,
                ..SourceCaps::default()
            }
        }
    }

    #[tokio::test]
    async fn register_source_rejects_source_without_projection_pushdown() {
        let mut reg = ConnectorRegistry::new();
        let src = Arc::new(NoPushdownSource);
        let Err(err) = reg.register_source(Arc::clone(&src) as Arc<dyn Source>) else {
            unreachable!("source without projection_pushdown must be rejected");
        };
        assert_eq!(err.kind(), ErrorKind::Data);
        assert!(reg.source("no-pushdown").is_err());
        assert!(matches!(
            reg.sink("missing-sink"),
            Err(Error::ConnectorNotFound { role: "sink", .. })
        ));
        assert_eq!(reg.source_kinds().count(), 0);
        assert_eq!(reg.sink_kinds().count(), 0);
        assert!(format!("{reg:?}").contains("ConnectorRegistry"));

        // Exercise stub trait methods on NoPushdownSource to verify contract behavior.
        let budget = Arc::new(crate::budget::ByteBudget::new(1024).expect("budget"));
        let ctx = Ctx::new(
            crate::ctx::RunId::new("run-stub"),
            budget,
            tokio_util::sync::CancellationToken::new(),
        );
        assert!(
            src.discover(&ctx)
                .await
                .expect("discover")
                .tables
                .is_empty()
        );
        let table = crate::catalog::TableId::new("dbo", "t");
        let proj = crate::plan::Projection::new(vec!["id".to_owned()]).expect("proj");
        let sel = Selection::new(table.clone(), proj.clone());
        let _ = src
            .sample(&ctx, SampleRequest::new(table, proj, 1).expect("sample"))
            .await
            .expect("sample");
        let plan = src.plan(&ctx, &sel).await.expect("plan");
        assert!(plan.partitions.is_empty());
        let part = Partition::new(
            "no-pushdown",
            sel,
            crate::plan::PartitionSpec::Range {
                ordinal: 0,
                start_offset: 0,
                end_offset: 1,
            },
            None,
        );
        let _ = src.read(&ctx, &part).await.expect("read");
    }
}
