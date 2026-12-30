terraform {
  required_providers {
    unbak = {
      source  = "registry.terraform.io/gaurav46/unbak"
      version = "~> 0.1"
    }
  }
}

provider "unbak" {
  # Defaults to UNBAK_SERVER_URL and UNBAK_TOKEN environment variables.
  # endpoint = "https://unbak.example.com"
  # token    = var.unbak_token
}

resource "unbak_key_ref" "pg_creds" {
  name            = "prod-postgres-creds"
  purpose         = "connection_credential"
  storage_backend = "hashicorp_vault"
  external_ref    = "secret/data/unbak/prod-pg"
}

resource "unbak_connection" "prod_pg" {
  name        = "prod-postgres"
  kind        = "postgres"
  config_json = jsonencode({ host = "db.internal", port = 5432, database = "app" })
  secret_id   = unbak_key_ref.pg_creds.id
}

resource "unbak_sink" "staging_lake" {
  name             = "staging-lake"
  kind             = "parquet_lake"
  object_store_url = "file:///var/unbak/staging"
  config_json      = jsonencode({ format = "parquet" })
}

resource "unbak_policy" "users_anon" {
  name          = "users-anonymization"
  description   = "Anonymize PII columns in public.users"
  connection_id = unbak_connection.prod_pg.id
  sink_id       = unbak_sink.staging_lake.id
  environment   = "lower-env"
  target_mode   = "lake"
}

resource "unbak_policy_version" "users_anon_v1" {
  policy_id         = unbak_policy.users_anon.id
  submit_for_review = true
  definition_json = jsonencode({
    tables = [
      {
        schema_name = "public"
        table_name  = "users"
        columns = [
          { column = "email", action = "redact", classification = "pii" }
        ]
      }
    ]
  })
}

resource "unbak_notification_channel" "ops_alerts" {
  name    = "ops-webhook"
  kind    = "generic_webhook"
  url     = "https://hooks.example.internal/unbak"
  events  = ["run_failed", "schema_drift_detected"]
  enabled = true
}

data "unbak_policy" "users_anon" {
  id = unbak_policy.users_anon.id
}
