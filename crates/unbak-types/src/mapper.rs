//! Native type descriptors, the [`TypeMapper`] trait, and [`TypeMapperRegistry`].

use std::collections::BTreeMap;
use std::sync::Arc;

use crate::error::TypeError;
use crate::logical::LogicalType;
use crate::mssql::MssqlTypeMapper;

/// Source-native column type metadata as discovered from a catalog or backup header.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct NativeType {
    /// Native type name in the source dialect (for example `"nvarchar"`, `"decimal"`).
    pub name: String,
    /// Optional declared length in bytes or characters (dialect-defined; `-1` denotes `(max)`
    /// in SQL Server).
    pub max_length: Option<i32>,
    /// Optional decimal or floating precision.
    pub precision: Option<u8>,
    /// Optional decimal or temporal fractional-seconds scale.
    pub scale: Option<i8>,
    /// Whether the source column permits `NULL`.
    pub nullable: bool,
}

impl NativeType {
    /// Create a non-nullable [`NativeType`] with no length, precision, or scale parameters.
    pub fn new(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            max_length: None,
            precision: None,
            scale: None,
            nullable: false,
        }
    }

    /// Set `max_length`.
    #[must_use]
    pub fn with_max_length(mut self, max_length: i32) -> Self {
        self.max_length = Some(max_length);
        self
    }

    /// Set decimal `precision` and `scale`.
    #[must_use]
    pub fn with_precision_scale(mut self, precision: u8, scale: i8) -> Self {
        self.precision = Some(precision);
        self.scale = Some(scale);
        self
    }

    /// Set temporal or fractional `scale`.
    #[must_use]
    pub fn with_scale(mut self, scale: i8) -> Self {
        self.scale = Some(scale);
        self
    }

    /// Set whether the column is nullable.
    #[must_use]
    pub fn with_nullable(mut self, nullable: bool) -> Self {
        self.nullable = nullable;
        self
    }
}

/// Maps between connector-native types and unbak's canonical [`LogicalType`].
///
/// Sources implement [`Self::to_logical`] to normalize native catalog types into
/// [`LogicalType`]. Sinks implement [`Self::to_sink_ddl`] to render a [`LogicalType`] into
/// target DDL. Default implementations return an explicit unsupported error so mappers only
/// need to implement the direction(s) they support.
pub trait TypeMapper: Send + Sync {
    /// Connector or dialect identifier (for example `"mssql"`, `"clickhouse"`, `"iceberg"`).
    fn kind(&self) -> &'static str;

    /// Map a source-native type to the canonical [`LogicalType`].
    ///
    /// # Errors
    /// Returns [`TypeError::Unsupported`] or [`TypeError::InvalidNativeType`] /
    /// [`TypeError::InvalidDecimal`] if the native type is unsupported or malformed.
    fn to_logical(&self, native: &NativeType) -> Result<LogicalType, TypeError> {
        Err(TypeError::Unsupported {
            source_kind: self.kind(),
            native_type: native.name.clone(),
            reason: "type mapper does not support source-to-logical conversion",
        })
    }

    /// Render a [`LogicalType`] as a target DDL type expression.
    ///
    /// # Errors
    /// Returns [`TypeError::UnsupportedSinkType`] if this mapper does not implement sink DDL
    /// rendering or cannot represent `logical`.
    fn to_sink_ddl(&self, logical: &LogicalType, nullable: bool) -> Result<String, TypeError> {
        let _ = nullable;
        Err(TypeError::UnsupportedSinkType {
            sink_kind: self.kind(),
            logical_type: logical.to_string(),
            reason: "type mapper does not support logical-to-sink DDL conversion",
        })
    }
}

/// Registry of [`TypeMapper`] implementations keyed by [`TypeMapper::kind`].
#[derive(Default)]
pub struct TypeMapperRegistry {
    mappers: BTreeMap<&'static str, Arc<dyn TypeMapper>>,
}

impl TypeMapperRegistry {
    /// Create an empty registry.
    pub fn new() -> Self {
        Self::default()
    }

    /// Create a registry pre-populated with built-in type mappers (`mssql`).
    pub fn with_builtins() -> Self {
        let mut reg = Self::new();
        reg.register(Arc::new(MssqlTypeMapper));
        reg
    }

    /// Register a [`TypeMapper`], returning any previously registered mapper for the same kind.
    pub fn register(&mut self, mapper: Arc<dyn TypeMapper>) -> Option<Arc<dyn TypeMapper>> {
        self.mappers.insert(mapper.kind(), mapper)
    }

    /// Look up a registered [`TypeMapper`] by its `kind` identifier.
    pub fn get(&self, kind: &str) -> Option<&Arc<dyn TypeMapper>> {
        self.mappers.get(kind)
    }

    /// Iterate over all registered mapper kinds in deterministic sorted order.
    pub fn kinds(&self) -> impl Iterator<Item = &'static str> + '_ {
        self.mappers.keys().copied()
    }
}

impl std::fmt::Debug for TypeMapperRegistry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let kinds: Vec<&str> = self.kinds().collect();
        f.debug_struct("TypeMapperRegistry")
            .field("kinds", &kinds)
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_with_builtins_contains_mssql() {
        let reg = TypeMapperRegistry::with_builtins();
        let mapper = reg.get("mssql").expect("mssql mapper registered");
        assert_eq!(mapper.kind(), "mssql");
        assert_eq!(
            mapper.to_logical(&NativeType::new("int")).expect("int"),
            LogicalType::Int32
        );
        assert!(matches!(
            mapper.to_sink_ddl(&LogicalType::Int32, false),
            Err(TypeError::UnsupportedSinkType { .. })
        ));
    }

    struct SinkOnlyMapper;

    impl TypeMapper for SinkOnlyMapper {
        fn kind(&self) -> &'static str {
            "sink-only"
        }

        fn to_sink_ddl(&self, logical: &LogicalType, nullable: bool) -> Result<String, TypeError> {
            Ok(format!("{logical}:{nullable}"))
        }
    }

    #[test]
    fn default_to_logical_returns_unsupported_and_registry_debug_and_kinds_work() {
        let mut reg = TypeMapperRegistry::with_builtins();
        assert!(reg.register(Arc::new(SinkOnlyMapper)).is_none());
        // Replacing an existing mapper returns the previous one.
        assert!(reg.register(Arc::new(SinkOnlyMapper)).is_some());

        let kinds: Vec<&str> = reg.kinds().collect();
        assert_eq!(kinds, vec!["mssql", "sink-only"]);

        let dbg = format!("{reg:?}");
        assert!(dbg.contains("TypeMapperRegistry"));
        assert!(dbg.contains("mssql"));
        assert!(dbg.contains("sink-only"));

        let sink_mapper = reg.get("sink-only").expect("sink-only registered");
        let native = NativeType::new("int").with_nullable(true);
        assert!(native.nullable);
        assert!(matches!(
            sink_mapper.to_logical(&native),
            Err(TypeError::Unsupported {
                source_kind: "sink-only",
                ..
            })
        ));
        assert_eq!(
            sink_mapper
                .to_sink_ddl(&LogicalType::Int64, true)
                .expect("ddl"),
            "int64:true"
        );
    }
}
