import { describe, expect, it } from 'vitest';
import type { SecretUsageRef } from '../api/types';
import {
  CREATABLE_SECRET_PURPOSES,
  EXTERNAL_SECRET_BACKENDS,
  INTERNAL_ENVELOPE_BACKEND,
  formatSecretOptionLabel,
  formatSecretPurposeLabel,
  formatSecretResourceCardLabel,
  formatSecretUpdatedStatusMessage,
  formatUsageChipLabel,
  getSecretBackendMetadata,
  getSecretDeleteWarningCopy,
  getSecretEditImpactCopy,
  getSecretPurposeBadgeClass,
  humanizeIdentifier,
  isServerGeneratedPurpose,
  summarizeUsageImpact,
  type SecretPurposeValue,
} from './secretMetadata';

describe('secretMetadata', () => {
  it('provides concise labels, detailed create labels, and badge classes for all 9 creatable purposes', () => {
    expect(CREATABLE_SECRET_PURPOSES).toHaveLength(9);

    const expected: Record<SecretPurposeValue, { label: string; serverGenerated: boolean }> = {
      tokenization: { label: 'Tokenization key', serverGenerated: true },
      date_shift: { label: 'Date-shift key', serverGenerated: true },
      fake_seed: { label: 'Fake-data seed key', serverGenerated: true },
      connection_credential: { label: 'Connection credential', serverGenerated: false },
      backup_cert: { label: 'Backup / TDE certificate', serverGenerated: false },
      webhook_signing: { label: 'Webhook signing secret', serverGenerated: false },
      smtp_credential: { label: 'SMTP relay credential', serverGenerated: false },
      ssh_tunnel_credential: { label: 'SSH tunnel credential', serverGenerated: false },
      tls_client_cert: { label: 'TLS client certificate', serverGenerated: false },
    };

    for (const entry of CREATABLE_SECRET_PURPOSES) {
      expect(formatSecretPurposeLabel(entry.value)).toBe(expected[entry.value].label);
      expect(isServerGeneratedPurpose(entry.value)).toBe(expected[entry.value].serverGenerated);
      expect(entry.createLabel.length).toBeGreaterThan(entry.label.length);
      expect(getSecretPurposeBadgeClass(entry.value)).toContain('border-');
    }
  });

  it('covers system server-generated purposes and legacy connector purposes', () => {
    expect(formatSecretPurposeLabel('audit_signing')).toBe('Audit signing key');
    expect(isServerGeneratedPurpose('audit_signing')).toBe(true);

    expect(formatSecretPurposeLabel('token_signing')).toBe('Token signing key');
    expect(isServerGeneratedPurpose('token_signing')).toBe(true);

    expect(formatSecretPurposeLabel('credential_kem')).toBe('Credential KEM key');
    expect(isServerGeneratedPurpose('credential_kem')).toBe(true);

    expect(formatSecretPurposeLabel('sink_credential')).toBe('Sink credential');
    expect(isServerGeneratedPurpose('sink_credential')).toBe(false);

    expect(formatSecretPurposeLabel('connection_auth')).toBe('Connection auth');
    expect(isServerGeneratedPurpose('connection_auth')).toBe(false);
  });

  it('humanizes unknown snake_case identifiers with acronym preservation', () => {
    expect(humanizeIdentifier('custom_kms_kek')).toBe('Custom KMS KEK');
    expect(humanizeIdentifier('vault_mtls_token')).toBe('Vault mTLS Token');
    expect(humanizeIdentifier('  __external-api_id__ ')).toBe('External API ID');
    expect(humanizeIdentifier('   ')).toBe('Unknown');

    expect(formatSecretPurposeLabel('future_hmac_secret')).toBe('Future HMAC Secret');
    expect(getSecretPurposeBadgeClass('future_hmac_secret')).toBe(
      'bg-slate-100 text-slate-700 border-slate-200',
    );
    expect(isServerGeneratedPurpose('future_hmac_secret')).toBe(false);
  });

  it('formats usage chips for all 6 known usage kinds including smtp_settings and unknown kinds', () => {
    const cases: Array<[SecretUsageRef, string]> = [
      [
        { resource_kind: 'connection', resource_id: '1', resource_name: 'pg-prod' },
        'Conn: pg-prod',
      ],
      [{ resource_kind: 'sink', resource_id: '2', resource_name: 'ch-dev' }, 'Sink: ch-dev'],
      [
        { resource_kind: 'policy', resource_id: '3', resource_name: 'clinical-v1' },
        'Policy: clinical-v1',
      ],
      [
        { resource_kind: 'notification_channel', resource_id: '4', resource_name: 'PagerDuty' },
        'Alert: PagerDuty',
      ],
      [
        { resource_kind: 'smtp_settings', resource_id: '5', resource_name: 'Workspace SMTP Relay' },
        'SMTP: Workspace SMTP Relay',
      ],
      [
        { resource_kind: 'probe_job', resource_id: '6', resource_name: 'probe-12' },
        'Probe: probe-12',
      ],
      [
        { resource_kind: 'webhook_relay_job', resource_id: '7', resource_name: 'relay-1' },
        'Webhook Relay Job: relay-1',
      ],
    ];

    for (const [usage, expected] of cases) {
      expect(formatUsageChipLabel(usage)).toBe(expected);
    }
  });

  it('summarizes usage impact with explicit singular/plural counts across all 6 known kinds and generic fallback', () => {
    expect(summarizeUsageImpact([])).toBeNull();

    expect(
      summarizeUsageImpact([
        { resource_kind: 'smtp_settings', resource_id: '1', resource_name: 'Workspace SMTP' },
      ]),
    ).toEqual({
      prefix: 'Used by 1 SMTP setting: ',
      names: ['Workspace SMTP'],
    });

    expect(
      summarizeUsageImpact([
        { resource_kind: 'connection', resource_id: '1', resource_name: 'pg-a' },
        { resource_kind: 'connection', resource_id: '2', resource_name: 'pg-b' },
        { resource_kind: 'sink', resource_id: '3', resource_name: 'ch-a' },
        { resource_kind: 'policy', resource_id: '4', resource_name: 'pol-1' },
        { resource_kind: 'policy', resource_id: '5', resource_name: 'pol-2' },
        { resource_kind: 'notification_channel', resource_id: '6', resource_name: 'Slack' },
        { resource_kind: 'notification_channel', resource_id: '7', resource_name: 'PagerDuty' },
        { resource_kind: 'smtp_settings', resource_id: '8', resource_name: 'Relay A' },
        { resource_kind: 'smtp_settings', resource_id: '9', resource_name: 'Relay B' },
        { resource_kind: 'probe_job', resource_id: '10', resource_name: 'probe-1' },
        { resource_kind: 'custom_worker', resource_id: '11', resource_name: 'worker-x' },
      ]),
    ).toEqual({
      prefix:
        'Used by 2 connections, 1 sink, 2 policies, 2 alert channels, 2 SMTP settings, 1 probe job, and 1 resource: ',
      names: [
        'pg-a',
        'pg-b',
        'ch-a',
        'pol-1',
        'pol-2',
        'Slack',
        'PagerDuty',
        'Relay A',
        'Relay B',
        'probe-1',
        'worker-x',
      ],
    });
  });

  it('returns purpose-aware and usage-aware edit impact copy for unused and active states', () => {
    expect(getSecretEditImpactCopy('webhook_signing', [])).toEqual({
      usageSummary: null,
      detail: 'Not currently referenced by any alert channel.',
    });

    const activeWebhook = getSecretEditImpactCopy('webhook_signing', [
      { resource_kind: 'notification_channel', resource_id: '1', resource_name: 'SIEM Webhook' },
    ]);
    expect(activeWebhook.usageSummary?.prefix).toBe('Used by 1 alert channel: ');
    expect(activeWebhook.detail).toContain('webhook deliveries');
    expect(activeWebhook.detail).not.toContain('connections');

    expect(getSecretEditImpactCopy('smtp_credential', [])).toEqual({
      usageSummary: null,
      detail: 'Not currently referenced by SMTP relay settings.',
    });

    const activeSmtp = getSecretEditImpactCopy('smtp_credential', [
      { resource_kind: 'smtp_settings', resource_id: '1', resource_name: 'Workspace SMTP' },
    ]);
    expect(activeSmtp.usageSummary?.prefix).toBe('Used by 1 SMTP setting: ');
    expect(activeSmtp.detail).toContain('SMTP relay settings');

    const activeTokenization = getSecretEditImpactCopy('tokenization', [
      { resource_kind: 'policy', resource_id: '1', resource_name: 'Clinical Policy' },
    ]);
    expect(activeTokenization.usageSummary?.prefix).toBe('Used by 1 policy: ');
    expect(activeTokenization.detail).toContain('logical label only');
    expect(activeTokenization.detail).toContain('policies remain unchanged');

    expect(getSecretEditImpactCopy('future_purpose', [])).toEqual({
      usageSummary: null,
      detail: 'Not currently referenced by any active resource.',
    });
  });

  it('formats backend-aware secret update status messages without encryption copy for external refs', () => {
    expect(
      formatSecretUpdatedStatusMessage(
        { name: 'internal-db-pass', version: 3, storage_backend: 'internal_envelope' },
        true,
      ),
    ).toBe('Updated "internal-db-pass" to v3 with a newly encrypted secret value.');

    expect(
      formatSecretUpdatedStatusMessage(
        { name: 'internal-db-pass', version: 3, storage_backend: 'internal_envelope' },
        false,
      ),
    ).toBe('Updated "internal-db-pass" metadata.');

    for (const backend of EXTERNAL_SECRET_BACKENDS) {
      const updated = formatSecretUpdatedStatusMessage(
        { name: 'prod-external-cred', version: 4, storage_backend: backend.value },
        true,
      );
      expect(updated).toContain('Updated "prod-external-cred" to v4');
      expect(updated).toContain('external secret reference');
      expect(updated).toContain(backend.label);
      expect(updated.toLowerCase()).not.toContain('encrypt');

      expect(
        formatSecretUpdatedStatusMessage(
          { name: 'prod-external-cred', version: 4, storage_backend: backend.value },
          false,
        ),
      ).toBe('Updated "prod-external-cred" metadata.');
    }
  });

  it('returns backend-aware delete confirmation warnings preserving remote secrets for external backends', () => {
    const internalWarning = getSecretDeleteWarningCopy('internal_envelope');
    expect(internalWarning).toContain('envelope-encrypted material');
    expect(getSecretDeleteWarningCopy(undefined)).toBe(internalWarning);

    for (const backend of EXTERNAL_SECRET_BACKENDS) {
      const externalWarning = getSecretDeleteWarningCopy(backend.value);
      expect(externalWarning).toContain('removes only the stored reference pointer in Unbak');
      expect(externalWarning).toContain(`remote secret in ${backend.label} is not deleted`);
      expect(externalWarning.toLowerCase()).not.toContain('envelope');
    }
  });

  it('formats dropdown option labels concisely for internal secrets and appends backend short labels for external secrets', () => {
    expect(
      formatSecretOptionLabel(
        {
          name: 'billing-ro',
          version: 2,
          purpose: 'connection_credential',
          storage_backend: 'internal_envelope',
        },
        { includePurpose: true },
      ),
    ).toBe('billing-ro (Connection credential · v2)');

    expect(
      formatSecretOptionLabel({
        name: 'pagerduty-hmac',
        version: 1,
        purpose: 'webhook_signing',
        storage_backend: 'internal_envelope',
      }),
    ).toBe('pagerduty-hmac (v1)');

    const expectedShortLabels = [
      ['aws_secrets_manager', 'AWS SM'],
      ['gcp_secret_manager', 'GCP SM'],
      ['azure_key_vault', 'Azure KV'],
      ['hashicorp_vault', 'Vault'],
    ] as const;

    for (const [backend, shortLabel] of expectedShortLabels) {
      expect(
        formatSecretOptionLabel(
          {
            name: 'prod-cred',
            version: 3,
            purpose: 'connection_credential',
            storage_backend: backend,
          },
          { includePurpose: true },
        ),
      ).toBe(`prod-cred (Connection credential · v3 · ${shortLabel})`);

      expect(
        formatSecretOptionLabel({
          name: 'prod-hook',
          version: 4,
          purpose: 'webhook_signing',
          storage_backend: backend,
        }),
      ).toBe(`prod-hook (v4 · ${shortLabel})`);
    }

    expect(
      formatSecretOptionLabel(
        {
          name: 'legacy-key',
          version: 1,
          purpose: 'tokenization',
          storage_backend: 'hashicorp_vault',
        },
        { includePurpose: true, prefix: '⚠', suffixNote: 'not allowed for connectors' },
      ),
    ).toBe('⚠ legacy-key (Tokenization key · v1 · Vault — not allowed for connectors)');

    expect(
      formatSecretOptionLabel(
        {
          name: 'legacy-hook',
          version: 2,
          purpose: 'tokenization',
          storage_backend: 'aws_secrets_manager',
        },
        { includePurpose: true, includeVersion: false },
      ),
    ).toBe('legacy-hook (Tokenization key · AWS SM)');

    // Missing or null storage_backend falls back safely to internal_envelope.
    expect(
      formatSecretOptionLabel({
        name: 'fallback-secret',
        version: 1,
        purpose: 'smtp_credential',
        storage_backend: undefined,
      }),
    ).toBe('fallback-secret (v1)');
    expect(getSecretBackendMetadata(undefined)).toEqual(INTERNAL_ENVELOPE_BACKEND);
    expect(getSecretBackendMetadata(null)).toEqual(INTERNAL_ENVELOPE_BACKEND);

    expect(formatSecretResourceCardLabel({ name: 'billing-ro', version: 2 })).toBe(
      'billing-ro (v2)',
    );
  });
});
