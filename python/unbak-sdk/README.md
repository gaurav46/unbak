# unbak-sdk

Typed synchronous (`UnbakClient`) and asynchronous (`AsyncUnbakClient`) Python HTTP clients for the unbak REST API, backed by `httpx` and `pydantic` v2.

## Features

- Bearer token authentication (`Authorization: Bearer <token>`) with automatic secret redaction in error messages and `__repr__`.
- HTTPS enforced by default for non-loopback hosts (`allow_http=True` opt-in for non-loopback `http://`), TLS certificate verification enabled by default, and `follow_redirects=False`.
- Bounded exponential backoff retries restricted to safe/idempotent requests (`GET`, `abort_run`); non-idempotent `start_run` (`POST /api/pipelines/{id}/runs`) is never retried.
- Full typed models aligned with unbak's OpenAPI specification for pipelines, runs, compliance reports, and column lineage.

## Installation

```bash
pip install -e python/unbak-sdk
```

See [python/README.md](../README.md) and [docs/integrations/orchestration.md](../../docs/integrations/orchestration.md) for usage examples.
