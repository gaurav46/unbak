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

### State Security & Transport Hardening

- **`terraform.tfstate` plaintext storage**: In Terraform, `Sensitive: true` suppresses values from CLI plan/apply output, **not** from `terraform.tfstate`. Attributes such as `unbak_notification_channel.url` are persisted in plaintext in state. Always store Terraform state in an encrypted remote backend (for example S3 with KMS, GCS with CMEK, or HCP Terraform) with strict access controls.
- **Write-only key material**: `unbak_key_ref.ciphertext_hex` and `unbak_key_ref.wrapped_dek_hex` are marked `WriteOnly: true` (in addition to `Sensitive: true`), so Terraform 1.11+ never persists them to `terraform.tfstate`. For production credentials, prefer external secret backends (`aws_secrets_manager`, `gcp_secret_manager`, `hashicorp_vault`) or PQC-sealed uploads via the UI/CLI.
- **HTTPS & redirects**: Non-loopback `http://` endpoints are rejected by default to prevent transmitting bearer tokens in plaintext. Set `allow_insecure_http = true` only for isolated test environments (which emits a provider warning). HTTP redirects are refused on all API requests to prevent token leakage or scheme downgrade.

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
