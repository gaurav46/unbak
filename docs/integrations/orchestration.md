# External Orchestration: Apache Airflow & Dagster

unbak ships a shared typed Python SDK (`unbak-sdk`) alongside native integrations for Apache Airflow (`apache-airflow-providers-unbak`) and Dagster (`dagster-unbak`). These packages use unbak's existing REST API and personal API tokens (`Authorization: Bearer <token>`), requiring no changes to `unbak-server`.

## Prerequisites: least-privilege API token

Create a dedicated personal API token via `POST /api/auth/tokens` (or the unbak UI) scoped strictly to the permissions needed for external orchestration:

- `catalog:read` — list pipelines (`GET /api/pipelines`), poll run status (`GET /api/runs/{id}`), and fetch compliance reports and lineage (`GET /api/runs/{id}/compliance-report`, `GET /api/runs/{id}/lineage`).
- `runs:execute` — start pipeline runs (`POST /api/pipelines/{id}/runs`) and abort active runs on task cancellation or timeout (`POST /api/runs/{id}/abort`).

Store the token in your orchestrator's secret backend (Airflow connection password or Dagster `EnvVar`). Never place tokens in URL query parameters or plaintext logs. HTTPS is required by default for non-loopback hosts (pass `allow_http=True` only when explicitly targeting non-loopback HTTP), redirects are disabled (`follow_redirects=False`), and TLS certificate verification is enabled by default.

---

## Apache Airflow (`apache-airflow-providers-unbak`)

### 1. Install

```bash
pip install -e python/unbak-sdk -e python/apache-airflow-providers-unbak
```

### 2. Configure the Airflow connection

Create an Airflow connection with `conn_type="unbak"`:

```bash
airflow connections add unbak_default \
  --conn-type unbak \
  --conn-host "https://unbak.example.com" \
  --conn-password "$UNBAK_API_TOKEN" \
  --conn-extra '{"verify_ssl": true, "timeout": 30.0, "max_retries": 3}'
```

### 3. Deferrable DAG example

`UnbakTriggerRunOperator` with `deferrable=True` starts the run via `POST /api/pipelines/{id}/runs`, frees the Airflow worker slot while `UnbakRunTrigger` polls `GET /api/runs/{id}`, succeeds when status reaches `committed`, and calls `POST /api/runs/{id}/abort` if the Airflow task is cancelled or times out.

```python
from datetime import datetime
from airflow import DAG
from airflow.providers.unbak import UnbakTriggerRunOperator

with DAG(
    dag_id="unbak_deid_before_warehouse",
    start_date=datetime(2026, 1, 1),
    schedule="@daily",
    catchup=False,
) as dag:
    deidentify_orders = UnbakTriggerRunOperator(
        task_id="deidentify_orders",
        unbak_conn_id="unbak_default",
        pipeline_id="11111111-1111-4111-8111-111111111111",
        partition_count=4,
        selected_tables=["dbo.orders"],
        deferrable=True,
        poll_interval=10.0,
        timeout=3600.0,
    )
```

### 4. Asynchronous trigger + separate sensor example

For workflows that separate triggering from monitoring across a longer window, set `asynchronous=True` on `UnbakTriggerRunOperator` (which pushes the run UUID to XCom) and pass it to `UnbakRunSensor`:

```python
from datetime import datetime
from airflow import DAG
from airflow.providers.unbak import UnbakRunSensor, UnbakTriggerRunOperator

with DAG(
    dag_id="unbak_async_with_sensor",
    start_date=datetime(2026, 1, 1),
    schedule="@daily",
    catchup=False,
) as dag:
    trigger_run = UnbakTriggerRunOperator(
        task_id="trigger_orders_run",
        unbak_conn_id="unbak_default",
        pipeline_id="11111111-1111-4111-8111-111111111111",
        asynchronous=True,
    )

    wait_for_commit = UnbakRunSensor(
        task_id="wait_for_orders_commit",
        unbak_conn_id="unbak_default",
        run_id="{{ ti.xcom_pull(task_ids='trigger_orders_run') }}",
        deferrable=True,
        poke_interval=15.0,
        timeout=7200.0,
    )

    trigger_run >> wait_for_commit
```

---

## Dagster (`dagster-unbak`)

### 1. Install

```bash
pip install -e python/unbak-sdk -e python/dagster-unbak
```

### 2. Definitions example

`UnbakWorkspace` discovers pipelines from `GET /api/pipelines` and caches metadata during repository load. `build_unbak_assets_definitions` mirrors `dagster-airbyte`'s `build_airbyte_assets_definitions` pattern, emitting `MaterializeResult` metadata (`run_id`, `status`, `rows_in`, `rows_out`, `bytes_written`, `partitions_completed`, `partitions_total`, `commit_id`, `data_committed`, and compliance report identifiers) and aborting active runs if materialization is cancelled.

```python
import dagster as dg
from dagster_unbak import (
    UnbakResource,
    UnbakWorkspace,
    build_unbak_assets_definitions,
)

unbak_resource = UnbakResource(
    base_url=dg.EnvVar("UNBAK_BASE_URL"),
    api_token=dg.EnvVar("UNBAK_API_TOKEN"),
    verify_ssl=True,
    poll_interval=10.0,
)

unbak_workspace = UnbakWorkspace(resource=unbak_resource)

unbak_assets = build_unbak_assets_definitions(
    workspace=unbak_workspace,
    key_prefix=["warehouse", "deid"],
    group_name="unbak_deid",
)


@dg.asset(deps=[dg.AssetKey(["warehouse", "deid", "orders_deid"])])
def downstream_analytics_rollup() -> None:
    """Runs after the de-identified orders pipeline commits."""


defs = dg.Definitions(
    assets=[*unbak_assets, downstream_analytics_rollup],
    resources={"unbak": unbak_resource},
)
```

---

## Contract Verification

The Python SDK models are validated against [docs/api/openapi.json](../api/openapi.json) in CI via `python/tests/test_openapi_contract.py` so changes to `unbak-server` wire schemas are caught automatically.
