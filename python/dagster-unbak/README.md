# dagster-unbak

Dagster integration for discovering and materializing unbak pipelines as software-defined assets.

## Components

- `UnbakResource`: `ConfigurableResource` wrapping `unbak_sdk.UnbakClient` (Bearer token auth, HTTPS enforced by default, TLS verification enabled by default).
- `UnbakWorkspace`: Discovers and caches unbak pipeline definitions from `GET /api/pipelines`.
- `UnbakTranslator`: Maps unbak pipelines to Dagster `AssetSpec` objects.
- `build_unbak_assets_definitions`: Asset factory mirroring `dagster-airbyte`'s `build_airbyte_assets_definitions`, attaching run metrics and compliance report identifiers to `MaterializeResult` metadata and aborting active runs on cancellation.

## Installation

```bash
pip install -e python/unbak-sdk -e python/dagster-unbak
```

See [python/README.md](../README.md) and [docs/integrations/orchestration.md](../../docs/integrations/orchestration.md) for `Definitions` examples.
