//! `ConnectorRegistry`: connector factories by kind.

use std::collections::BTreeMap;
use std::fmt;
use std::sync::Arc;

use zeroize::Zeroizing;

use crate::connector::{Sink, Source};
use crate::error::{Error, Result};
use crate::sensitive::Sensitive;

/// A secret configuration value (password, token). Zeroized on drop, redacted when printed.
pub type SecretString = Sensitive<Zeroizing<String>>;

/// Configuration for one connector instance.
///
/// Plain options (paths, URLs, table prefixes) are separate from secrets so that options can be
/// logged and secrets cannot.
#[derive(Clone, Default)]
pub struct ConnectorConfig {
    /// Non-secret options.
    pub options: BTreeMap<String, String>,
    /// Secret options. Printing the config shows only their names.
    pub secrets: BTreeMap<String, SecretString>,
}

impl ConnectorConfig {
    /// The option `name`.
    #[must_use]
    pub fn option(&self, name: &str) -> Option<&str> {
        self.options.get(name).map(String::as_str)
    }

    /// The option `name`, or an error naming it.
    ///
    /// # Errors
    /// [`Error::InvalidInput`] if it is missing.
    pub fn require_option(&self, name: &str) -> Result<&str> {
        self.option(name).ok_or_else(|| {
            Error::invalid_input("connector config", format!("missing option {name}"))
        })
    }

    /// The secret `name`.
    #[must_use]
    pub fn secret(&self, name: &str) -> Option<&SecretString> {
        self.secrets.get(name)
    }
}

impl fmt::Debug for ConnectorConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConnectorConfig")
            .field("options", &self.options)
            .field("secrets", &self.secrets.keys().collect::<Vec<_>>())
            .finish()
    }
}

/// Builds [`Source`]s of one kind from configuration.
pub trait SourceFactory: Send + Sync {
    /// The kind it builds, for example `mssql-bak`.
    fn kind(&self) -> &'static str;

    /// Builds a source.
    ///
    /// # Errors
    /// [`Error::InvalidInput`] for bad configuration.
    fn create(&self, config: &ConnectorConfig) -> Result<Arc<dyn Source>>;
}

/// Builds [`Sink`]s of one kind from configuration.
pub trait SinkFactory: Send + Sync {
    /// The kind it builds, for example `clickhouse`.
    fn kind(&self) -> &'static str;

    /// Builds a sink.
    ///
    /// # Errors
    /// [`Error::InvalidInput`] for bad configuration.
    fn create(&self, config: &ConnectorConfig) -> Result<Arc<dyn Sink>>;
}

/// The connectors compiled into this binary, by kind. Each connector crate sits behind a Cargo
/// feature of the binary and registers its factories at start-up.
#[derive(Clone, Default)]
pub struct ConnectorRegistry {
    sources: BTreeMap<&'static str, Arc<dyn SourceFactory>>,
    sinks: BTreeMap<&'static str, Arc<dyn SinkFactory>>,
}

impl ConnectorRegistry {
    /// An empty registry.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers a source factory.
    ///
    /// # Errors
    /// [`Error::InvalidInput`] if the kind is already registered.
    pub fn register_source(&mut self, factory: Arc<dyn SourceFactory>) -> Result<()> {
        let kind = factory.kind();
        if self.sources.contains_key(kind) {
            return Err(Error::invalid_input(
                "connector registry",
                format!("source kind {kind} registered twice"),
            ));
        }
        self.sources.insert(kind, factory);
        Ok(())
    }

    /// Registers a sink factory.
    ///
    /// # Errors
    /// [`Error::InvalidInput`] if the kind is already registered.
    pub fn register_sink(&mut self, factory: Arc<dyn SinkFactory>) -> Result<()> {
        let kind = factory.kind();
        if self.sinks.contains_key(kind) {
            return Err(Error::invalid_input(
                "connector registry",
                format!("sink kind {kind} registered twice"),
            ));
        }
        self.sinks.insert(kind, factory);
        Ok(())
    }

    /// Builds a source of `kind`.
    ///
    /// # Errors
    /// [`Error::NotFound`] for an unknown kind, or the factory's error.
    pub fn source(&self, kind: &str, config: &ConnectorConfig) -> Result<Arc<dyn Source>> {
        self.sources
            .get(kind)
            .ok_or_else(|| Error::not_found(format!("source kind {kind}")))?
            .create(config)
    }

    /// Builds a sink of `kind`.
    ///
    /// # Errors
    /// [`Error::NotFound`] for an unknown kind, or the factory's error.
    pub fn sink(&self, kind: &str, config: &ConnectorConfig) -> Result<Arc<dyn Sink>> {
        self.sinks
            .get(kind)
            .ok_or_else(|| Error::not_found(format!("sink kind {kind}")))?
            .create(config)
    }

    /// Registered source kinds, sorted.
    pub fn source_kinds(&self) -> impl Iterator<Item = &'static str> + '_ {
        self.sources.keys().copied()
    }

    /// Registered sink kinds, sorted.
    pub fn sink_kinds(&self) -> impl Iterator<Item = &'static str> + '_ {
        self.sinks.keys().copied()
    }
}

impl fmt::Debug for ConnectorRegistry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConnectorRegistry")
            .field("sources", &self.sources.keys().collect::<Vec<_>>())
            .field("sinks", &self.sinks.keys().collect::<Vec<_>>())
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_debug_hides_secret_values() {
        let config = ConnectorConfig {
            options: BTreeMap::from([("path".to_owned(), "/data/x.bak".to_owned())]),
            secrets: BTreeMap::from([(
                "password".to_owned(),
                Sensitive::new(Zeroizing::new("canary-secret".to_owned())),
            )]),
        };
        let shown = format!("{config:?}");
        assert!(shown.contains("password"));
        assert!(!shown.contains("canary-secret"));
        assert_eq!(config.require_option("path").ok(), Some("/data/x.bak"));
        assert!(config.require_option("nope").is_err());
        assert!(config.secret("password").is_some());
    }
}
