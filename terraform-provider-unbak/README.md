# `terraform-provider-unbak`

Official OpenAPI-aligned Terraform Plugin Framework provider for managing [`unbak`](../README.md) control-plane resources as code.

## Supported Resources & Data Sources

| Type | Resource | Data Source | Import ID |
| --- | --- | --- | --- |
| Source connection | `unbak_connection` | `data.unbak_connection` | `<connection_uuid>` |
| Target sink | `unbak_sink` | `data.unbak_sink` | `<sink_uuid>` |
| Policy header | `unbak_policy` | `data.unbak_policy` | `<policy_uuid>` |
| Policy version | `unbak_policy_version` | `data.unbak_policy_version` | `<policy_uuid>/<version>` |
| Pipeline | `unbak_pipeline` | `data.unbak_pipeline` | `<pipeline_uuid>` |
| Key / secret reference | `unbak_key_ref` | `data.unbak_key_ref` | `<secret_uuid>` |
| Notification channel | `unbak_notification_channel` | `data.unbak_notification_channel` | `<channel_uuid>` |

## Authentication

Configure `endpoint` and `token` (an `unbak_pqt_...` personal API token minted via `unbak auth token create`) in the provider block or via environment variables:

```bash
export UNBAK_SERVER_URL="https://unbak.internal"
export UNBAK_TOKEN="unbak_pqt_..."
```

All secret attributes (`provider.token`, `unbak_key_ref.ciphertext_hex`, `unbak_key_ref.wrapped_dek_hex`, and `unbak_notification_channel.url`) are marked `Sensitive: true` so raw values never appear in Terraform plan or apply diffs.

## Four-Eyes Policy Governance

`unbak-server` enforces four-eyes separation of duties for policy approval. `unbak_policy_version` can create drafts and optionally submit them for review (`submit_for_review = true`), transitioning the version to `in_review`. A separate approver must approve the version via the UI or API before an `unbak_pipeline` binds to it. Neither the CLI nor the Terraform provider can self-approve a policy version.

## Local Development & Verification

```bash
cd terraform-provider-unbak
go vet ./...
go test -v ./...
```

To run the live acceptance suite against a running `unbak-server`:

```bash
UNBAK_ACC_SERVER_URL="http://127.0.0.1:8080" \
UNBAK_ACC_TOKEN="unbak_pqt_admin..." \
UNBAK_ACC_APPROVER_TOKEN="unbak_pqt_approver..." \
go test -v -run TestAcc ./internal/provider/...
```
