# apache-airflow-providers-unbak

Apache Airflow provider for triggering, monitoring, and aborting unbak de-identification runs.

## Components

- `UnbakHook`: Airflow hook backed by the `unbak` connection type (Bearer token auth, HTTPS enforced by default, TLS verification enabled by default).
- `UnbakTriggerRunOperator`: Triggers an unbak pipeline run in synchronous, asynchronous (XCom), or deferrable mode.
- `UnbakRunSensor`: Monitors an existing unbak run in `poke`, `reschedule`, or `deferrable` mode (`abort_on_cancel=False` and `abort_on_timeout=False` by default so monitoring sensors do not abort externally owned runs).
- `UnbakRunTrigger`: Async trigger for deferrable execution in the Airflow triggerer.

## Installation

```bash
pip install -e python/unbak-sdk -e python/apache-airflow-providers-unbak
```

See [python/README.md](../README.md) and [docs/integrations/orchestration.md](../../docs/integrations/orchestration.md) for DAG examples.
