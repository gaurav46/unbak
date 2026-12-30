# unbak Python SDK & Orchestrator Packages

This directory contains three isolated Python packages for triggering and monitoring unbak de-identification runs from external orchestrators:

- **`unbak-sdk`** (`python/unbak-sdk`): Typed synchronous (`UnbakClient`) and asynchronous (`AsyncUnbakClient`) HTTP clients backed by `httpx` and `pydantic` v2.
- **`apache-airflow-providers-unbak`** (`python/apache-airflow-providers-unbak`): Native Apache Airflow provider exposing `UnbakHook`, `UnbakTriggerRunOperator` (sync, async, and deferrable), `UnbakRunSensor` (poke, reschedule, and deferrable), and `UnbakRunTrigger`.
- **`dagster-unbak`** (`python/dagster-unbak`): Native Dagster integration exposing `UnbakResource`, `UnbakWorkspace`, `UnbakTranslator`, and `build_unbak_assets_definitions`.

See [docs/integrations/orchestration.md](../docs/integrations/orchestration.md) for minimal working Airflow DAG and Dagster `Definitions` examples using least-privilege API tokens (`catalog:read` and `runs:execute`).

## Local installation

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -e python/unbak-sdk \
            -e python/apache-airflow-providers-unbak \
            -e python/dagster-unbak
```

## Running tests & OpenAPI contract checks

```bash
pip install pytest pytest-asyncio ruff
cd python
pytest -v
ruff check .
```

The OpenAPI contract suite (`python/tests/test_openapi_contract.py`) verifies that `unbak-sdk` request/response models and `RunStatus` states remain aligned with [docs/api/openapi.json](../docs/api/openapi.json).
