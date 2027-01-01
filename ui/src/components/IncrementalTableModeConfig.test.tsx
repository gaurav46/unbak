import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import { setProbePollIntervalMs, DEFAULT_PROBE_POLL_INTERVAL_MS } from '../api/hooks';
import type { CatalogTable, PolicyTableRule } from '../api/types';
import { SessionProvider } from '../context/SessionContext';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';
import {
  defaultIncrementalConfig,
  evaluateIncrementalWatermarkValidation,
  isEligibleWatermarkClassification,
  isOrderableWatermarkType,
  isValidPostgresPublicationName,
  isValidPostgresReplicationSlot,
  type IncrementalSourceConnection,
} from '../lib/incrementalTableMode';
import { IncrementalTableModeConfig } from './IncrementalTableModeConfig';

describe('IncrementalTableModeConfig helpers', () => {
  it('identifies orderable watermark logical types', () => {
    expect(isOrderableWatermarkType('int64')).toBe(true);
    expect(isOrderableWatermarkType('timestamp_microsecond')).toBe(true);
    expect(isOrderableWatermarkType('timestamp[us]')).toBe(true);
    expect(isOrderableWatermarkType('date32')).toBe(true);
    expect(isOrderableWatermarkType('utf8')).toBe(false);
    expect(isOrderableWatermarkType('boolean')).toBe(false);
    expect(isOrderableWatermarkType('binary')).toBe(false);
  });

  it('classifies public, confidential, and phi.quasi as eligible and blocks sensitive or unclassified labels', () => {
    expect(isEligibleWatermarkClassification('public')).toBe(true);
    expect(isEligibleWatermarkClassification('confidential')).toBe(true);
    expect(isEligibleWatermarkClassification('phi.quasi')).toBe(true);

    expect(isEligibleWatermarkClassification('phi.direct')).toBe(false);
    expect(isEligibleWatermarkClassification('pii')).toBe(false);
    expect(isEligibleWatermarkClassification('secret')).toBe(false);
    expect(isEligibleWatermarkClassification('free_text_possible_phi')).toBe(false);
    expect(isEligibleWatermarkClassification(null)).toBe(false);
    expect(isEligibleWatermarkClassification(undefined)).toBe(false);
  });

  it('picks an eligible timestamp column and upsert strategy by default when primary key exists', () => {
    const cfg = defaultIncrementalConfig({
      id: 'tbl-1',
      schema_name: 'dbo',
      table_name: 'Claims',
      description: null,
      estimated_rows: 100,
      estimated_bytes: 1024,
      primary_key: ['claim_id'],
      foreign_keys: [],
      columns: [
        {
          id: 'c1',
          name: 'claim_id',
          ordinal: 1,
          logical_type: 'int64',
          native_type: 'bigint',
          nullable: false,
          is_primary_key: true,
          classification_label: 'public',
          description: null,
          unsupported_reason: null,
        },
        {
          id: 'c2',
          name: 'updated_at',
          ordinal: 2,
          logical_type: 'timestamp_microsecond',
          native_type: 'datetime2',
          nullable: false,
          is_primary_key: false,
          classification_label: 'public',
          description: null,
          unsupported_reason: null,
        },
      ],
    });
    expect(cfg).toEqual({
      watermark_column: 'updated_at',
      write_strategy: 'upsert',
      lookback_seconds: 300,
    });
  });

  it('skips sensitive and unclassified columns, preferring non-nullable eligible timestamps then integers', () => {
    const patientsCatalog: CatalogTable = {
      id: 'tbl-patients',
      schema_name: 'public',
      table_name: 'patients',
      description: null,
      estimated_rows: 500,
      estimated_bytes: 4096,
      primary_key: ['patient_id'],
      foreign_keys: [],
      columns: [
        {
          id: 'c1',
          name: 'birth_date',
          ordinal: 1,
          logical_type: 'date32',
          native_type: 'date',
          nullable: false,
          is_primary_key: false,
          classification_label: 'phi.direct',
          description: null,
          unsupported_reason: null,
        },
        {
          id: 'c2',
          name: 'admit_date',
          ordinal: 2,
          logical_type: 'timestamp_microsecond',
          native_type: 'timestamp',
          nullable: false,
          is_primary_key: false,
          classification_label: null,
          description: null,
          unsupported_reason: null,
        },
        {
          id: 'c3',
          name: 'nullable_updated_at',
          ordinal: 3,
          logical_type: 'timestamp_microsecond',
          native_type: 'timestamptz',
          nullable: true,
          is_primary_key: false,
          classification_label: 'public',
          description: null,
          unsupported_reason: null,
        },
        {
          id: 'c4',
          name: 'updated_at',
          ordinal: 4,
          logical_type: 'timestamp_microsecond',
          native_type: 'timestamptz',
          nullable: false,
          is_primary_key: false,
          classification_label: 'public',
          description: null,
          unsupported_reason: null,
        },
        {
          id: 'c5',
          name: 'patient_seq',
          ordinal: 5,
          logical_type: 'int64',
          native_type: 'int64',
          nullable: false,
          is_primary_key: false,
          classification_label: 'confidential',
          description: null,
          unsupported_reason: null,
        },
      ],
    };

    // Skips phi.direct birth_date and unclassified admit_date, and prefers non-nullable updated_at over nullable_updated_at.
    expect(defaultIncrementalConfig(patientsCatalog).watermark_column).toBe('updated_at');

    // Rule classification overrides catalog classification: if rule marks updated_at and nullable_updated_at sensitive,
    // default falls back to eligible integer patient_seq.
    expect(
      defaultIncrementalConfig(patientsCatalog, [
        { column: 'updated_at', action: 'date_shift', classification: 'phi.direct' },
        { column: 'nullable_updated_at', action: 'date_shift', classification: 'pii' },
      ]).watermark_column,
    ).toBe('patient_seq');

    // When only sensitive or unclassified orderable columns exist, leaves watermark_column empty.
    const sensitiveOnlyCatalog: CatalogTable = {
      ...patientsCatalog,
      columns: patientsCatalog.columns.slice(0, 2),
    };
    expect(defaultIncrementalConfig(sensitiveOnlyCatalog).watermark_column).toBe('');
  });
});

describe('PolicyEditorScreen Incremental table mode and watermark reset', () => {
  it('configures incremental watermark settings, filters by Incremental, and resets committed watermark', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'policies');

    // Select dbo.Encounters in the table list.
    const encountersBtn = await screen.findByRole('button', { name: 'dbo.Encounters' });
    await user.click(encountersBtn);

    // Switch table mode to Incremental.
    const modeSelect = await screen.findByLabelText('Table mode for dbo.Encounters');
    await user.selectOptions(modeSelect, 'incremental');

    // Verify Watermark active badge and inline config panel.
    expect(await screen.findByTestId('table-mode-watermark-badge')).toHaveTextContent(
      'Watermark active',
    );
    const panel = await screen.findByTestId('incremental-config-panel');

    // Watermark column dropdown should group eligible vs disabled ineligible columns and omit non-orderable diagnosis_code.
    const watermarkSelect = within(panel).getByLabelText('Watermark column');
    const optgroups = Array.from(watermarkSelect.querySelectorAll('optgroup'));
    expect(optgroups.map((g) => g.label)).toEqual([
      'Eligible watermark columns',
      'Ineligible (sensitive or unclassified)',
    ]);
    const eligibleOptions = Array.from(optgroups[0]!.querySelectorAll('option'));
    expect(eligibleOptions.map((o) => o.textContent)).toEqual([
      'encounter_id (bigint) · Public',
      'admit_date (datetime2) · Quasi-Identifier',
    ]);
    expect(eligibleOptions.every((o) => !o.disabled)).toBe(true);

    const ineligibleOptions = Array.from(optgroups[1]!.querySelectorAll('option'));
    expect(ineligibleOptions.map((o) => o.textContent)).toEqual([
      'patient_id (bigint) · Direct PHI',
    ]);
    expect(ineligibleOptions.every((o) => o.disabled)).toBe(true);

    const optionTexts = Array.from(watermarkSelect.querySelectorAll('option')).map(
      (o) => o.textContent,
    );
    expect(optionTexts.some((t) => t?.includes('diagnosis_code'))).toBe(false);

    // Default write strategy is Upsert by primary key with PK hint.
    expect(within(panel).getByText('Key: encounter_id')).toBeInTheDocument();
    const appendBtn = within(panel).getByRole('button', { name: 'Append only' });
    await user.click(appendBtn);
    expect(appendBtn).toHaveAttribute('aria-pressed', 'true');

    // Lookback overlap input updates cleanly.
    const lookbackInput = within(panel).getByLabelText('Lookback overlap (seconds)');
    await user.clear(lookbackInput);
    await user.type(lookbackInput, '600');
    expect(lookbackInput).toHaveValue(600);

    // Committed watermark status strip loads seeded watermark for dbo.Encounters.
    const statusStrip = screen.getByTestId('watermark-status-strip');
    // Persistent polite live region must already be mounted before any reset occurs.
    const resetStatus = within(statusStrip).getByTestId('watermark-reset-status');
    expect(resetStatus).toHaveAttribute('role', 'status');
    expect(resetStatus).toHaveAttribute('aria-live', 'polite');
    expect(resetStatus).toBeEmptyDOMElement();

    await waitFor(() => {
      expect(statusStrip).toHaveTextContent(
        'Last committed watermark: 2026-12-26 18:40:00 UTC · 14,280 delta rows on last run',
      );
    });

    // Reset watermark via inline confirmation and verify focus moves to fallbackFocusRef, not body.
    await user.click(within(statusStrip).getByRole('button', { name: 'Reset watermark' }));
    await user.click(within(statusStrip).getByRole('button', { name: 'Confirm reset' }));

    await waitFor(() => {
      expect(resetStatus).toHaveTextContent('Watermark cleared for dbo.Encounters');
    });
    await waitFor(() => {
      expect(statusStrip).toHaveTextContent(
        'Last committed watermark: None yet · Next run will perform an initial full load',
      );
    });
    expect(document.activeElement).toBe(resetStatus);
    expect(document.activeElement).not.toBe(document.body);
  });
});

function renderIncrementalConfig(rule: PolicyTableRule, catalog: CatalogTable) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const onChange = vi.fn();
  const view = render(
    <QueryClientProvider client={queryClient}>
      <SessionProvider initialSession={issueMockSession('casey.admin')}>
        <IncrementalTableModeConfig
          policyId=""
          rule={rule}
          catalog={catalog}
          editable
          onChange={onChange}
        />
      </SessionProvider>
    </QueryClientProvider>,
  );
  return { ...view, onChange };
}

describe('IncrementalTableModeConfig validation ARIA associations and live announcements', () => {
  it('links no-orderable-columns blocking error via role="alert", aria-invalid, and aria-describedby', () => {
    const catalog: CatalogTable = {
      id: 'tbl-no-orderable',
      schema_name: 'dbo',
      table_name: 'Notes',
      description: null,
      estimated_rows: 10,
      estimated_bytes: 512,
      primary_key: ['note_text'],
      foreign_keys: [],
      columns: [
        {
          id: 'c1',
          name: 'note_text',
          ordinal: 1,
          logical_type: 'utf8',
          native_type: 'nvarchar',
          nullable: false,
          is_primary_key: true,
          classification_label: null,
          description: null,
          unsupported_reason: null,
        },
      ],
    };
    const rule: PolicyTableRule = {
      schema_name: 'dbo',
      table_name: 'Notes',
      mode: 'incremental',
      incremental: { watermark_column: '', write_strategy: 'upsert', lookback_seconds: 300 },
      columns: [
        {
          column: 'note_text',
          action: 'keep',
          classification: 'public',
          key_name: null,
          entity_type: null,
          transform_params: null,
          preset_id: null,
          comment: null,
          fk_override: false,
        },
      ],
      rows: [],
    };

    renderIncrementalConfig(rule, catalog);

    const watermarkSelect = screen.getByLabelText('Watermark column');
    expect(watermarkSelect).toHaveAttribute('aria-invalid', 'true');

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(/no orderable integer, date, or timestamp columns/i);
    expect(alert.id).toBeTruthy();

    const describedByIds = (watermarkSelect.getAttribute('aria-describedby') ?? '').split(/\s+/);
    expect(describedByIds).toContain(alert.id);
    expect(watermarkSelect).toHaveAccessibleDescription(
      /Control-plane watermarks persist as plaintext \(ADR 0006\/0008\).*No orderable integer, date, or timestamp columns/i,
    );
  });

  it('marks invalid selected watermark column with aria-invalid="true" and exposes nullable warning via persistent role="status"', () => {
    const catalog: CatalogTable = {
      id: 'tbl-nullable',
      schema_name: 'dbo',
      table_name: 'Events',
      description: null,
      estimated_rows: 50,
      estimated_bytes: 2048,
      primary_key: ['event_id'],
      foreign_keys: [],
      columns: [
        {
          id: 'c1',
          name: 'event_id',
          ordinal: 1,
          logical_type: 'int64',
          native_type: 'bigint',
          nullable: false,
          is_primary_key: true,
          classification_label: 'public',
          description: null,
          unsupported_reason: null,
        },
        {
          id: 'c2',
          name: 'updated_at',
          ordinal: 2,
          logical_type: 'timestamp_microsecond',
          native_type: 'datetime2',
          nullable: true,
          is_primary_key: false,
          classification_label: 'public',
          description: null,
          unsupported_reason: null,
        },
      ],
    };

    const { rerender } = renderIncrementalConfig(
      {
        schema_name: 'dbo',
        table_name: 'Events',
        mode: 'incremental',
        incremental: {
          watermark_column: 'legacy_text_col',
          write_strategy: 'upsert',
          lookback_seconds: 300,
        },
        columns: [],
        rows: [],
      },
      catalog,
    );

    const watermarkSelect = screen.getByLabelText('Watermark column');
    expect(watermarkSelect).toHaveAttribute('aria-invalid', 'true');
    // Persistent polite status element for nullable warning exists even before a nullable column is chosen.
    const statusRegionsBefore = screen.getAllByRole('status');
    expect(statusRegionsBefore.length).toBeGreaterThanOrEqual(2);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    rerender(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={issueMockSession('casey.admin')}>
          <IncrementalTableModeConfig
            policyId=""
            rule={{
              schema_name: 'dbo',
              table_name: 'Events',
              mode: 'incremental',
              incremental: {
                watermark_column: 'updated_at',
                write_strategy: 'upsert',
                lookback_seconds: 300,
              },
              columns: [],
              rows: [],
            }}
            catalog={catalog}
            editable
            onChange={vi.fn()}
          />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const updatedSelect = screen.getByLabelText('Watermark column');
    expect(updatedSelect).not.toHaveAttribute('aria-invalid', 'true');
    const warningStatus = screen
      .getAllByRole('status')
      .find((el) => /Selected watermark column is nullable/i.test(el.textContent ?? ''));
    expect(warningStatus).toBeDefined();
    expect(warningStatus?.id).toBeTruthy();
    expect((updatedSelect.getAttribute('aria-describedby') ?? '').split(/\s+/)).toContain(
      warningStatus!.id,
    );
  });

  it('links missing-primary-key upsert error via role="alert" and aria-describedby on Write strategy controls', () => {
    const catalog: CatalogTable = {
      id: 'tbl-no-pk',
      schema_name: 'dbo',
      table_name: 'AuditLog',
      description: null,
      estimated_rows: 100,
      estimated_bytes: 4096,
      primary_key: [],
      foreign_keys: [],
      columns: [
        {
          id: 'c1',
          name: 'created_at',
          ordinal: 1,
          logical_type: 'timestamp_microsecond',
          native_type: 'datetime2',
          nullable: false,
          is_primary_key: false,
          classification_label: 'public',
          description: null,
          unsupported_reason: null,
        },
      ],
    };
    const rule: PolicyTableRule = {
      schema_name: 'dbo',
      table_name: 'AuditLog',
      mode: 'incremental',
      incremental: {
        watermark_column: 'created_at',
        write_strategy: 'upsert',
        lookback_seconds: 300,
      },
      columns: [],
      rows: [],
    };

    renderIncrementalConfig(rule, catalog);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(/table has no primary key/i);
    expect(alert.id).toBeTruthy();

    const writeStrategyGroup = screen.getByRole('group', { name: 'Write strategy' });
    const upsertBtn = screen.getByRole('button', { name: 'Upsert by primary key' });
    expect(writeStrategyGroup).toHaveAttribute('aria-describedby', alert.id);
    expect(upsertBtn).toHaveAttribute('aria-describedby', alert.id);
    expect(evaluateIncrementalWatermarkValidation(rule, catalog).isReady).toBe(false);
  });

  it('shows actionable error and disabled ineligible optgroup when only sensitive or unclassified columns exist', () => {
    const catalog: CatalogTable = {
      id: 'tbl-sensitive-only',
      schema_name: 'public',
      table_name: 'patients',
      description: null,
      estimated_rows: 200,
      estimated_bytes: 2048,
      primary_key: ['patient_id'],
      foreign_keys: [],
      columns: [
        {
          id: 'c1',
          name: 'birth_date',
          ordinal: 1,
          logical_type: 'date32',
          native_type: 'date',
          nullable: false,
          is_primary_key: false,
          classification_label: 'phi.direct',
          description: null,
          unsupported_reason: null,
        },
        {
          id: 'c2',
          name: 'admit_date',
          ordinal: 2,
          logical_type: 'timestamp_microsecond',
          native_type: 'timestamp',
          nullable: false,
          is_primary_key: false,
          classification_label: null,
          description: null,
          unsupported_reason: null,
        },
      ],
    };
    const rule: PolicyTableRule = {
      schema_name: 'public',
      table_name: 'patients',
      mode: 'incremental',
      incremental: defaultIncrementalConfig(catalog),
      columns: [
        {
          column: 'patient_id',
          action: 'keep',
          classification: 'public',
          key_name: null,
          entity_type: null,
          transform_params: null,
          preset_id: null,
          comment: null,
          fk_override: false,
        },
      ],
      rows: [],
    };

    renderIncrementalConfig(rule, catalog);

    const watermarkSelect = screen.getByLabelText('Watermark column');
    expect(watermarkSelect).not.toBeDisabled();
    expect(watermarkSelect).toHaveValue('');
    expect(watermarkSelect).toHaveAttribute('aria-invalid', 'true');

    const optgroups = Array.from(watermarkSelect.querySelectorAll('optgroup'));
    expect(optgroups).toHaveLength(1);
    expect(optgroups[0]!.label).toBe('Ineligible (sensitive or unclassified)');
    const blockedOptions = Array.from(optgroups[0]!.querySelectorAll('option'));
    expect(blockedOptions.map((o) => o.textContent)).toEqual([
      'birth_date (date) · Direct PHI',
      'admit_date (timestamp) · Unclassified',
    ]);
    expect(blockedOptions.every((o) => o.disabled)).toBe(true);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(/no eligible watermark columns are available/i);
    expect(evaluateIncrementalWatermarkValidation(rule, catalog).isReady).toBe(false);
  });

  it('flags existing drafts referencing a sensitive or unclassified watermark column as invalid', () => {
    const catalog: CatalogTable = {
      id: 'tbl-draft-drift',
      schema_name: 'public',
      table_name: 'patients',
      description: null,
      estimated_rows: 200,
      estimated_bytes: 2048,
      primary_key: ['patient_id'],
      foreign_keys: [],
      columns: [
        {
          id: 'c1',
          name: 'birth_date',
          ordinal: 1,
          logical_type: 'date32',
          native_type: 'date',
          nullable: false,
          is_primary_key: false,
          classification_label: 'phi.direct',
          description: null,
          unsupported_reason: null,
        },
        {
          id: 'c2',
          name: 'admit_date',
          ordinal: 2,
          logical_type: 'timestamp_microsecond',
          native_type: 'timestamp',
          nullable: false,
          is_primary_key: false,
          classification_label: null,
          description: null,
          unsupported_reason: null,
        },
        {
          id: 'c3',
          name: 'updated_at',
          ordinal: 3,
          logical_type: 'timestamp_microsecond',
          native_type: 'timestamptz',
          nullable: false,
          is_primary_key: false,
          classification_label: 'public',
          description: null,
          unsupported_reason: null,
        },
      ],
    };

    const sensitiveRule: PolicyTableRule = {
      schema_name: 'public',
      table_name: 'patients',
      mode: 'incremental',
      incremental: {
        watermark_column: 'birth_date',
        write_strategy: 'upsert',
        lookback_seconds: 300,
      },
      columns: [
        {
          column: 'patient_id',
          action: 'keep',
          classification: 'public',
          key_name: null,
          entity_type: null,
          transform_params: null,
          preset_id: null,
          comment: null,
          fk_override: false,
        },
      ],
      rows: [],
    };

    const { unmount } = renderIncrementalConfig(sensitiveRule, catalog);
    const selectSensitive = screen.getByLabelText('Watermark column');
    expect(selectSensitive).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent(
      /Selected watermark column "birth_date" is classified as Direct PHI and cannot be stored as a plaintext watermark/i,
    );
    expect(evaluateIncrementalWatermarkValidation(sensitiveRule, catalog).isReady).toBe(false);
    unmount();

    const unclassifiedRule: PolicyTableRule = {
      ...sensitiveRule,
      incremental: {
        watermark_column: 'admit_date',
        write_strategy: 'upsert',
        lookback_seconds: 300,
      },
    };
    renderIncrementalConfig(unclassifiedRule, catalog);
    const selectUnclassified = screen.getByLabelText('Watermark column');
    expect(selectUnclassified).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent(
      /Selected watermark column "admit_date" is unclassified and cannot be stored as a plaintext watermark/i,
    );
    expect(evaluateIncrementalWatermarkValidation(unclassifiedRule, catalog).isReady).toBe(false);
  });
});

describe('PolicyEditorScreen table-mode watermark badge readiness', () => {
  it('switches header badge to amber Watermark setup needed when selected watermark becomes sensitive and returns to green once fixed', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'policies');

    // Select dbo.Encounters and switch to Incremental (defaults to eligible admit_date).
    await user.click(await screen.findByRole('button', { name: 'dbo.Encounters' }));
    const modeSelect = await screen.findByLabelText('Table mode for dbo.Encounters');
    await user.selectOptions(modeSelect, 'incremental');

    const badge = await screen.findByTestId('table-mode-watermark-badge');
    expect(badge).toHaveTextContent('Watermark active');
    expect(badge.className).toContain('bg-emerald-50');

    // Reclassify admit_date to phi.direct in the column rules editor.
    const admitClassification = screen.getByLabelText('Classification for admit_date');
    await user.selectOptions(admitClassification, 'phi.direct');

    // Header badge switches to amber "Watermark setup needed" and watermark picker flags the error.
    expect(badge).toHaveTextContent('Watermark setup needed');
    expect(badge.className).toContain('bg-amber-50');
    const panel = screen.getByTestId('incremental-config-panel');
    expect(within(panel).getByLabelText('Watermark column')).toHaveAttribute(
      'aria-invalid',
      'true',
    );
    expect(within(panel).getByRole('alert')).toHaveTextContent(
      /Selected watermark column "admit_date" is classified as Direct PHI/i,
    );

    // Selecting eligible encounter_id restores green "Watermark active".
    await user.selectOptions(within(panel).getByLabelText('Watermark column'), 'encounter_id');
    expect(badge).toHaveTextContent('Watermark active');
    expect(badge.className).toContain('bg-emerald-50');
    expect(within(panel).getByLabelText('Watermark column')).not.toHaveAttribute(
      'aria-invalid',
      'true',
    );
  });
});

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const SAMPLE_INCREMENTAL_CATALOG: CatalogTable = {
  id: 'tbl-encounters',
  schema_name: 'dbo',
  table_name: 'Encounters',
  description: null,
  estimated_rows: 1000,
  estimated_bytes: 16384,
  primary_key: ['encounter_id'],
  foreign_keys: [],
  columns: [
    {
      id: 'c1',
      name: 'encounter_id',
      ordinal: 1,
      logical_type: 'int64',
      native_type: 'bigint',
      nullable: false,
      is_primary_key: true,
      classification_label: null,
      description: null,
      unsupported_reason: null,
    },
    {
      id: 'c2',
      name: 'admit_date',
      ordinal: 2,
      logical_type: 'timestamp_microsecond',
      native_type: 'datetime2',
      nullable: false,
      is_primary_key: false,
      classification_label: null,
      description: null,
      unsupported_reason: null,
    },
  ],
};

const SAMPLE_INCREMENTAL_RULE: PolicyTableRule = {
  schema_name: 'dbo',
  table_name: 'Encounters',
  mode: 'incremental',
  incremental: {
    watermark_column: 'admit_date',
    write_strategy: 'upsert',
    lookback_seconds: 300,
  },
  columns: [],
  rows: [],
};

function makeMockPipeline(id: string, name: string, policyId: string) {
  return {
    id,
    name,
    connection_id: 'conn-1',
    sink_id: 'sink-1',
    policy_id: policyId,
    policy_version: 1,
    schedule_cron: null,
    schedule_timezone: null,
    schedule_enabled: false,
    next_run_at: null,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  };
}

function renderBoundIncrementalConfig(
  policyId = 'policy-inc-1',
  rule: PolicyTableRule = SAMPLE_INCREMENTAL_RULE,
  catalog: CatalogTable = SAMPLE_INCREMENTAL_CATALOG,
  options?: {
    sourceConnection?: IncrementalSourceConnection | null;
    onOpenConnection?: () => void;
    editable?: boolean;
  },
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const onChange = vi.fn();
  const onOpenConnection = options?.onOpenConnection ?? vi.fn();
  const view = render(
    <QueryClientProvider client={queryClient}>
      <SessionProvider initialSession={issueMockSession('casey.admin')}>
        <IncrementalTableModeConfig
          policyId={policyId}
          rule={rule}
          catalog={catalog}
          sourceConnection={options?.sourceConnection ?? null}
          editable={options?.editable ?? true}
          onOpenConnection={onOpenConnection}
          onChange={onChange}
        />
      </SessionProvider>
    </QueryClientProvider>,
  );
  return { ...view, queryClient, onChange, onOpenConnection };
}

describe('IncrementalTableModeConfig loading skeletons, retry alerts, and scoped reset state', () => {
  it('renders a loading skeleton with role="status" while pipelinesQuery loads and hides unbound text', async () => {
    const pipelinesDeferred = createDeferred<Response>();
    server.use(
      http.get(`${API_BASE}/pipelines`, () => pipelinesDeferred.promise),
      http.get(`${API_BASE}/pipelines/pipe-1/watermarks`, () =>
        HttpResponse.json({
          pipeline_id: 'pipe-1',
          items: [
            {
              schema_name: 'dbo',
              table_name: 'Encounters',
              watermark_column: 'admit_date',
              watermark_value: '2026-12-26T18:40:00Z',
              last_delta_rows: 420,
              updated_at: '2026-12-26T18:40:00Z',
            },
          ],
        }),
      ),
    );

    renderBoundIncrementalConfig('policy-inc-1');

    const statusStrip = screen.getByTestId('watermark-status-strip');
    expect(within(statusStrip).getByTestId('watermark-status-loading')).toBeInTheDocument();
    const loadingStatus = within(statusStrip)
      .getAllByRole('status')
      .find((el) => /loading bound pipelines/i.test(el.textContent ?? ''));
    expect(loadingStatus).toBeDefined();
    expect(statusStrip).not.toHaveTextContent(/no pipeline bound to this policy yet/i);
    expect(
      within(statusStrip).queryByRole('button', { name: 'Reset watermark' }),
    ).not.toBeInTheDocument();

    pipelinesDeferred.resolve(
      HttpResponse.json([makeMockPipeline('pipe-1', 'nightly-incremental', 'policy-inc-1')]),
    );

    await waitFor(() => {
      expect(statusStrip).toHaveTextContent(
        'Last committed watermark: 2026-12-26 18:40:00 UTC · 420 delta rows on last run',
      );
    });
  });

  it('renders a compact QueryErrorBanner when pipelinesQuery fails, retries with busy state, and restores focus on recovery', async () => {
    const user = userEvent.setup();
    let attempts = 0;
    const retryDeferred = createDeferred<Response>();

    server.use(
      http.get(`${API_BASE}/pipelines`, () => {
        attempts += 1;
        if (attempts === 1) {
          return HttpResponse.json(
            {
              error: { code: 'unavailable', message: 'Pipelines service temporarily unavailable' },
            },
            { status: 503 },
          );
        }
        return retryDeferred.promise;
      }),
      http.get(`${API_BASE}/pipelines/pipe-1/watermarks`, () =>
        HttpResponse.json({
          pipeline_id: 'pipe-1',
          items: [
            {
              schema_name: 'dbo',
              table_name: 'Encounters',
              watermark_column: 'admit_date',
              watermark_value: '2026-12-26T18:40:00Z',
              last_delta_rows: 1250,
              updated_at: '2026-12-26T18:40:00Z',
            },
          ],
        }),
      ),
    );

    renderBoundIncrementalConfig('policy-inc-1');

    const statusStrip = screen.getByTestId('watermark-status-strip');
    const alert = await within(statusStrip).findByRole('alert');
    expect(alert).toHaveTextContent('Unable to load bound pipelines.');
    expect(alert).toHaveTextContent('Pipelines service temporarily unavailable');
    expect(statusStrip).not.toHaveTextContent(/no pipeline bound to this policy yet/i);
    expect(
      within(statusStrip).queryByRole('button', { name: 'Reset watermark' }),
    ).not.toBeInTheDocument();

    const retryButton = within(alert).getByRole('button', { name: 'Retry' });
    await user.click(retryButton);

    await waitFor(() => {
      expect(attempts).toBe(2);
      const retryingButton = within(alert).getByRole('button', { name: /retrying/i });
      expect(retryingButton).toHaveAttribute('aria-busy', 'true');
    });

    retryDeferred.resolve(
      HttpResponse.json([makeMockPipeline('pipe-1', 'nightly-incremental', 'policy-inc-1')]),
    );

    await waitFor(() => {
      expect(within(statusStrip).queryByRole('alert')).not.toBeInTheDocument();
      expect(statusStrip).toHaveTextContent(
        'Last committed watermark: 2026-12-26 18:40:00 UTC · 1,250 delta rows on last run',
      );
    });
    expect(document.activeElement).toBe(statusStrip);
    expect(document.activeElement).not.toBe(document.body);
  });

  it('renders a loading skeleton with role="status" while watermarksQuery loads and hides Reset watermark', async () => {
    const watermarksDeferred = createDeferred<Response>();

    server.use(
      http.get(`${API_BASE}/pipelines`, () =>
        HttpResponse.json([makeMockPipeline('pipe-1', 'nightly-incremental', 'policy-inc-1')]),
      ),
      http.get(`${API_BASE}/pipelines/pipe-1/watermarks`, () => watermarksDeferred.promise),
    );

    renderBoundIncrementalConfig('policy-inc-1');

    const statusStrip = screen.getByTestId('watermark-status-strip');
    await waitFor(() => {
      const loadingStatus = within(statusStrip)
        .getAllByRole('status')
        .find((el) => /loading committed watermark/i.test(el.textContent ?? ''));
      expect(loadingStatus).toBeDefined();
    });
    expect(within(statusStrip).getByTestId('watermark-status-loading')).toBeInTheDocument();
    expect(statusStrip).not.toHaveTextContent(/last committed watermark: none yet/i);
    expect(
      within(statusStrip).queryByRole('button', { name: 'Reset watermark' }),
    ).not.toBeInTheDocument();

    watermarksDeferred.resolve(
      HttpResponse.json({
        pipeline_id: 'pipe-1',
        items: [
          {
            schema_name: 'dbo',
            table_name: 'Encounters',
            watermark_column: 'admit_date',
            watermark_value: '2026-12-26T18:40:00Z',
            last_delta_rows: 95,
            updated_at: '2026-12-26T18:40:00Z',
          },
        ],
      }),
    );

    await waitFor(() => {
      expect(statusStrip).toHaveTextContent(
        'Last committed watermark: 2026-12-26 18:40:00 UTC · 95 delta rows on last run',
      );
      expect(within(statusStrip).getByRole('button', { name: 'Reset watermark' })).toBeVisible();
    });
  });

  it('renders a compact QueryErrorBanner when watermarksQuery fails without showing empty text, retries, and restores focus', async () => {
    const user = userEvent.setup();
    let watermarkAttempts = 0;
    const retryDeferred = createDeferred<Response>();

    server.use(
      http.get(`${API_BASE}/pipelines`, () =>
        HttpResponse.json([makeMockPipeline('pipe-1', 'nightly-incremental', 'policy-inc-1')]),
      ),
      http.get(`${API_BASE}/pipelines/pipe-1/watermarks`, () => {
        watermarkAttempts += 1;
        if (watermarkAttempts === 1) {
          return HttpResponse.json(
            { error: { code: 'internal', message: 'Watermark store timed out' } },
            { status: 500 },
          );
        }
        return retryDeferred.promise;
      }),
    );

    renderBoundIncrementalConfig('policy-inc-1');

    const statusStrip = screen.getByTestId('watermark-status-strip');
    const alert = await within(statusStrip).findByRole('alert');
    expect(alert).toHaveTextContent('Unable to load committed watermark.');
    expect(alert).toHaveTextContent('Watermark store timed out');
    expect(statusStrip).not.toHaveTextContent(/last committed watermark: none yet/i);
    expect(
      within(statusStrip).queryByRole('button', { name: 'Reset watermark' }),
    ).not.toBeInTheDocument();

    await user.click(within(alert).getByRole('button', { name: 'Retry' }));

    await waitFor(() => {
      expect(watermarkAttempts).toBe(2);
      const retryingButton = within(alert).getByRole('button', { name: /retrying/i });
      expect(retryingButton).toHaveAttribute('aria-busy', 'true');
    });

    retryDeferred.resolve(
      HttpResponse.json({
        pipeline_id: 'pipe-1',
        items: [
          {
            schema_name: 'dbo',
            table_name: 'Encounters',
            watermark_column: 'admit_date',
            watermark_value: '2026-12-26T18:40:00Z',
            last_delta_rows: 310,
            updated_at: '2026-12-26T18:40:00Z',
          },
        ],
      }),
    );

    await waitFor(() => {
      expect(within(statusStrip).queryByRole('alert')).not.toBeInTheDocument();
      expect(statusStrip).toHaveTextContent(
        'Last committed watermark: 2026-12-26 18:40:00 UTC · 310 delta rows on last run',
      );
      expect(within(statusStrip).getByRole('button', { name: 'Reset watermark' })).toBeVisible();
    });
    expect(document.activeElement).toBe(statusStrip);
    expect(document.activeElement).not.toBe(document.body);
  });

  it('clears visible reset banner immediately when switching pipelines and discards in-flight reset results for a previous pipeline', async () => {
    const user = userEvent.setup();
    let deleteCallCount = 0;
    const secondDeleteDeferred = createDeferred<Response>();

    server.use(
      http.get(`${API_BASE}/pipelines`, () =>
        HttpResponse.json([
          makeMockPipeline('pipe-a', 'pipeline-alpha', 'policy-inc-1'),
          makeMockPipeline('pipe-b', 'pipeline-beta', 'policy-inc-1'),
        ]),
      ),
      http.get(`${API_BASE}/pipelines/pipe-a/watermarks`, () =>
        HttpResponse.json({
          pipeline_id: 'pipe-a',
          items: [
            {
              schema_name: 'dbo',
              table_name: 'Encounters',
              watermark_column: 'admit_date',
              watermark_value: '2026-12-26T10:00:00Z',
              last_delta_rows: 100,
              updated_at: '2026-12-26T10:00:00Z',
            },
          ],
        }),
      ),
      http.get(`${API_BASE}/pipelines/pipe-b/watermarks`, () =>
        HttpResponse.json({
          pipeline_id: 'pipe-b',
          items: [
            {
              schema_name: 'dbo',
              table_name: 'Encounters',
              watermark_column: 'admit_date',
              watermark_value: '2026-12-26T12:00:00Z',
              last_delta_rows: 200,
              updated_at: '2026-12-26T12:00:00Z',
            },
          ],
        }),
      ),
      http.delete(`${API_BASE}/pipelines/:id/watermarks/:schema/:table`, () => {
        deleteCallCount += 1;
        if (deleteCallCount === 1) {
          return new HttpResponse(null, { status: 204 });
        }
        return secondDeleteDeferred.promise;
      }),
    );

    renderBoundIncrementalConfig('policy-inc-1');

    const statusStrip = screen.getByTestId('watermark-status-strip');
    const resetStatus = within(statusStrip).getByTestId('watermark-reset-status');
    await waitFor(() => {
      expect(statusStrip).toHaveTextContent(
        'Last committed watermark: 2026-12-26 10:00:00 UTC · 100 delta rows on last run',
      );
    });

    // Complete a reset on pipeline-alpha so the reset banner is visible.
    await user.click(within(statusStrip).getByRole('button', { name: 'Reset watermark' }));
    await user.click(within(statusStrip).getByRole('button', { name: 'Confirm reset' }));
    await waitFor(() => {
      expect(resetStatus).toHaveTextContent('Watermark cleared for dbo.Encounters');
    });

    // Switching to pipeline-beta clears the visible reset banner immediately.
    const pipelineSelect = within(statusStrip).getByLabelText('Pipeline for watermark status');
    await user.selectOptions(pipelineSelect, 'pipe-b');
    expect(resetStatus).toBeEmptyDOMElement();
    await waitFor(() => {
      expect(statusStrip).toHaveTextContent(
        'Last committed watermark: 2026-12-26 12:00:00 UTC · 200 delta rows on last run',
      );
    });

    // Start an in-flight reset on pipeline-beta, then switch back to pipeline-alpha before completion.
    await user.click(within(statusStrip).getByRole('button', { name: 'Reset watermark' }));
    await user.click(within(statusStrip).getByRole('button', { name: 'Confirm reset' }));
    await waitFor(() => {
      expect(deleteCallCount).toBe(2);
    });

    await user.selectOptions(pipelineSelect, 'pipe-a');
    expect(resetStatus).toBeEmptyDOMElement();

    // Resolve the in-flight reset for pipeline-beta; pipeline-alpha must NOT display a stale banner.
    secondDeleteDeferred.resolve(new HttpResponse(null, { status: 204 }));
    await waitFor(() => {
      expect(statusStrip).toHaveTextContent(
        'Last committed watermark: 2026-12-26 10:00:00 UTC · 100 delta rows on last run',
      );
    });
    expect(resetStatus).toBeEmptyDOMElement();
  });

  it('resets local status state when switching incremental tables in PolicyEditorScreen and discards in-flight resets', async () => {
    const user = userEvent.setup();
    let deleteCallCount = 0;
    const inFlightDeleteDeferred = createDeferred<Response>();

    server.use(
      http.delete(`${API_BASE}/pipelines/:id/watermarks/:schema/:table`, () => {
        deleteCallCount += 1;
        if (deleteCallCount === 1) {
          return new HttpResponse(null, { status: 204 });
        }
        return inFlightDeleteDeferred.promise;
      }),
    );

    renderAppAs('casey.admin', 'policies');

    // Configure dbo.Encounters as Incremental and complete a reset.
    const encountersBtn = await screen.findByRole('button', { name: 'dbo.Encounters' });
    await user.click(encountersBtn);
    const encountersModeSelect = await screen.findByLabelText('Table mode for dbo.Encounters');
    await user.selectOptions(encountersModeSelect, 'incremental');

    const statusStrip = screen.getByTestId('watermark-status-strip');
    await waitFor(() => {
      expect(within(statusStrip).getByRole('button', { name: 'Reset watermark' })).toBeVisible();
    });
    await user.click(within(statusStrip).getByRole('button', { name: 'Reset watermark' }));
    await user.click(within(statusStrip).getByRole('button', { name: 'Confirm reset' }));
    await waitFor(() => {
      expect(within(statusStrip).getByTestId('watermark-reset-status')).toHaveTextContent(
        'Watermark cleared for dbo.Encounters',
      );
    });

    // Switch to dbo.Patients and enable Incremental mode; the previous table's banner must not leak.
    const patientsBtn = await screen.findByRole('button', { name: 'dbo.Patients' });
    await user.click(patientsBtn);
    const patientsModeSelect = await screen.findByLabelText('Table mode for dbo.Patients');
    await user.selectOptions(patientsModeSelect, 'incremental');

    const patientsStrip = screen.getByTestId('watermark-status-strip');
    expect(within(patientsStrip).getByTestId('watermark-reset-status')).toBeEmptyDOMElement();

    // Switch back to dbo.Encounters, start an in-flight reset, then switch away before it finishes.
    await user.click(encountersBtn);
    const encountersStripAgain = screen.getByTestId('watermark-status-strip');
    await waitFor(() => {
      expect(
        within(encountersStripAgain).getByRole('button', { name: 'Reset watermark' }),
      ).toBeVisible();
    });
    await user.click(within(encountersStripAgain).getByRole('button', { name: 'Reset watermark' }));
    await user.click(within(encountersStripAgain).getByRole('button', { name: 'Confirm reset' }));
    await waitFor(() => {
      expect(deleteCallCount).toBe(2);
    });

    await user.click(patientsBtn);
    const patientsStripAfterSwitch = screen.getByTestId('watermark-status-strip');
    expect(
      within(patientsStripAfterSwitch).getByTestId('watermark-reset-status'),
    ).toBeEmptyDOMElement();

    await act(async () => {
      inFlightDeleteDeferred.resolve(new HttpResponse(null, { status: 204 }));
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(
      within(patientsStripAfterSwitch).getByTestId('watermark-reset-status'),
    ).toBeEmptyDOMElement();
  });

  it('edits and saves a watermark cursor inline with reason, handles validation errors, and cancels on Escape', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'policies');

    const encountersBtn = await screen.findByRole('button', { name: 'dbo.Encounters' });
    await user.click(encountersBtn);
    const modeSelect = await screen.findByLabelText('Table mode for dbo.Encounters');
    await user.selectOptions(modeSelect, 'incremental');

    const statusStrip = screen.getByTestId('watermark-status-strip');
    const editBtn = await within(statusStrip).findByRole('button', { name: 'Edit watermark' });
    expect(within(statusStrip).getByRole('button', { name: 'Reset watermark' })).toBeVisible();

    // Open inline editor; value input is pre-filled and focused.
    await user.click(editBtn);
    const editorForm = within(statusStrip).getByTestId('watermark-editor-form');
    const valueInput = within(editorForm).getByLabelText('New watermark value');
    const reasonInput = within(editorForm).getByLabelText('Reason (optional)');
    expect(valueInput).toHaveValue('2026-12-26T18:40:00Z');
    expect(reasonInput).toHaveValue('');
    expect(valueInput).toHaveFocus();

    // Pressing Escape closes the editor and restores focus to Edit watermark.
    await user.keyboard('{Escape}');
    expect(within(statusStrip).queryByTestId('watermark-editor-form')).not.toBeInTheDocument();
    expect(within(statusStrip).getByRole('button', { name: 'Edit watermark' })).toHaveFocus();

    // Reopen and submit an invalid value -> shows error and keeps editor open.
    await user.click(within(statusStrip).getByRole('button', { name: 'Edit watermark' }));
    const reopenedForm = within(statusStrip).getByTestId('watermark-editor-form');
    const reopenedValueInput = within(reopenedForm).getByLabelText('New watermark value');
    await user.clear(reopenedValueInput);
    await user.type(reopenedValueInput, 'not-a-timestamp');
    await user.click(within(reopenedForm).getByRole('button', { name: 'Save watermark' }));

    await waitFor(() => {
      expect(within(reopenedForm).getByText(/not a valid RFC 3339/i)).toBeInTheDocument();
    });
    expect(reopenedValueInput).toHaveAttribute('aria-invalid', 'true');
    expect(within(statusStrip).queryByRole('alert')).not.toBeInTheDocument();
    expect(within(statusStrip).getByTestId('watermark-editor-form')).toBeInTheDocument();

    // Correct the value, add a reason, and save -> updates display, restores focus, and announces success.
    await user.clear(reopenedValueInput);
    await user.type(reopenedValueInput, '2026-12-25T00:00:00Z');
    await user.type(
      within(reopenedForm).getByLabelText('Reason (optional)'),
      'Backfill corrected encounter records from Dec 25',
    );
    await user.click(within(reopenedForm).getByRole('button', { name: 'Save watermark' }));

    await waitFor(() => {
      expect(within(statusStrip).queryByTestId('watermark-editor-form')).not.toBeInTheDocument();
    });
    expect(within(statusStrip).getByRole('button', { name: 'Edit watermark' })).toHaveFocus();
    await waitFor(() => {
      expect(statusStrip).toHaveTextContent('Last committed watermark: 2026-12-25 00:00:00 UTC');
    });
    expect(within(statusStrip).getByTestId('watermark-reset-status')).toHaveTextContent(
      'Watermark updated for dbo.Encounters to 2026-12-25 00:00:00 UTC.',
    );
  });

  it('hides Edit watermark for users without pipelines:manage permission', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    const encountersBtn = await screen.findByRole('button', { name: 'dbo.Encounters' });
    await user.click(encountersBtn);
    const modeSelect = await screen.findByLabelText('Table mode for dbo.Encounters');
    await user.selectOptions(modeSelect, 'incremental');

    const statusStrip = screen.getByTestId('watermark-status-strip');
    await waitFor(() => {
      expect(statusStrip).toHaveTextContent('Last committed watermark: 2026-12-26 18:40:00 UTC');
    });
    expect(
      within(statusStrip).queryByRole('button', { name: 'Edit watermark' }),
    ).not.toBeInTheDocument();
    expect(
      within(statusStrip).queryByRole('button', { name: 'Reset watermark' }),
    ).not.toBeInTheDocument();
  });
});

describe('IncrementalTableModeConfig WAL CDC (pgoutput) mode', () => {
  const CONFIGURED_PG_SOURCE: IncrementalSourceConnection = {
    id: 'conn-pg-orders',
    name: 'prod-analytics-pg',
    kind: 'postgres',
    replicationSlot: 'prod_orders_slot',
    publicationName: 'unbak_orders_pub',
  };

  const UNCONFIGURED_PG_SOURCE: IncrementalSourceConnection = {
    id: 'conn-pg-empty',
    name: 'staging-pg',
    kind: 'postgres',
    replicationSlot: null,
    publicationName: null,
  };

  const MSSQL_SOURCE: IncrementalSourceConnection = {
    id: 'conn-mssql',
    name: 'clinical-backups-s3',
    kind: 'mssql-bak',
    replicationSlot: null,
    publicationName: null,
  };

  const ORDERS_CATALOG: CatalogTable = {
    id: 'tbl-orders',
    schema_name: 'public',
    table_name: 'orders',
    estimated_rows: 1000,
    estimated_bytes: 65536,
    primary_key: ['order_id'],
    foreign_keys: [],
    columns: [
      {
        id: 'col-order-id',
        name: 'order_id',
        ordinal: 0,
        logical_type: 'int64',
        native_type: 'bigint',
        nullable: false,
        is_primary_key: true,
        classification_label: 'public',
      },
      {
        id: 'col-status',
        name: 'status',
        ordinal: 1,
        logical_type: 'utf8',
        native_type: 'text',
        nullable: true,
        is_primary_key: false,
        classification_label: 'public',
      },
    ],
  };

  const ORDERS_WAL_RULE: PolicyTableRule = {
    schema_name: 'public',
    table_name: 'orders',
    mode: 'incremental',
    incremental: {
      replication_method: 'wal_cdc',
      watermark_column: '',
      write_strategy: 'upsert',
      delete_mode: 'tombstone',
    },
    columns: [
      { column: 'order_id', action: 'keep', classification: 'public' },
      { column: 'status', action: 'keep', classification: 'public' },
    ],
  };

  it('displays real connection slot & publication, starts Unverified without auto-probing, displays LSN checkpoint & slot lag, and resets LSN', async () => {
    const user = userEvent.setup();
    let deleteCalled = false;
    let probeCalls = 0;

    server.use(
      http.get(`${API_BASE}/pipelines`, () =>
        HttpResponse.json([makeMockPipeline('pipe-wal', 'pg-orders-cdc', 'policy-wal-1')]),
      ),
      http.get(`${API_BASE}/pipelines/pipe-wal/watermarks`, () =>
        HttpResponse.json({
          pipeline_id: 'pipe-wal',
          items: deleteCalled
            ? []
            : [
                {
                  pipeline_id: 'pipe-wal',
                  schema_name: 'public',
                  table_name: 'orders',
                  watermark_column: '_lsn',
                  watermark_value: '0/1A4F8B20',
                  watermark_type: 'pg_wal_lsn',
                  last_delta_rows: 14820,
                  updated_at: '2026-12-26T18:40:00Z',
                  replication_method: 'wal_cdc',
                  committed_lsn: '0/1A4F8B20',
                  slot_lag_bytes: 1258291,
                  replication_slot: 'prod_orders_slot',
                  publication_name: 'unbak_orders_pub',
                },
              ],
        }),
      ),
      http.delete(`${API_BASE}/pipelines/pipe-wal/watermarks/public/orders`, () => {
        deleteCalled = true;
        return new HttpResponse(null, { status: 204 });
      }),
      http.post(`${API_BASE}/connections/conn-pg-orders/test`, () => {
        probeCalls += 1;
        return HttpResponse.json({ ok: true, status: 'pass', steps: [] });
      }),
    );

    const { onChange } = renderBoundIncrementalConfig(
      'policy-wal-1',
      ORDERS_WAL_RULE,
      ORDERS_CATALOG,
      { sourceConnection: CONFIGURED_PG_SOURCE },
    );

    expect(screen.getByTestId('wal-cdc-config-grid')).toBeInTheDocument();
    expect(screen.getByTestId('wal-cdc-verification-badge')).toHaveTextContent('Unverified');
    expect(screen.queryByText('wal_level = logical verified')).not.toBeInTheDocument();
    expect(screen.getByTestId('wal-cdc-slot-value')).toHaveTextContent('prod_orders_slot');
    expect(screen.getByTestId('wal-cdc-publication-value')).toHaveTextContent('unbak_orders_pub');
    expect(screen.getByText('Key: order_id')).toBeInTheDocument();
    expect(probeCalls).toBe(0);

    const strip = screen.getByTestId('watermark-status-strip');
    await waitFor(() => {
      expect(strip).toHaveTextContent(
        'Last committed LSN: 0/1A4F8B20 · Slot lag: 1.2 MB · 14,820 changes on last run',
      );
    });

    await user.click(screen.getByRole('button', { name: 'Hard delete' }));
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ replication_method: 'wal_cdc', delete_mode: 'hard_delete' }),
    );

    await user.click(within(strip).getByRole('button', { name: 'Reset LSN checkpoint' }));
    await user.click(within(strip).getByRole('button', { name: 'Confirm reset' }));
    await waitFor(() => {
      expect(deleteCalled).toBe(true);
      expect(within(strip).getByTestId('watermark-reset-status')).toHaveTextContent(
        /LSN checkpoint cleared for public\.orders/i,
      );
    });
    expect(probeCalls).toBe(0);
  });

  it('disables WAL CDC (pgoutput) on non-PostgreSQL sources and prompts switching away on legacy drafts', async () => {
    const user = userEvent.setup();
    server.use(http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])));

    // 1. In watermark mode on an mssql-bak source, WAL CDC button is disabled with explanation.
    const { unmount } = renderBoundIncrementalConfig(
      'policy-mssql',
      SAMPLE_INCREMENTAL_RULE,
      SAMPLE_INCREMENTAL_CATALOG,
      { sourceConnection: MSSQL_SOURCE },
    );

    const walCdcBtn = screen.getByRole('button', { name: 'WAL CDC (pgoutput)' });
    expect(walCdcBtn).not.toBeDisabled();
    expect(walCdcBtn).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('wal-cdc-postgres-required-note')).toHaveTextContent(
      /WAL CDC \(pgoutput\) requires a PostgreSQL source connection/i,
    );
    unmount();

    // 2. Legacy draft already set to wal_cdc on non-Postgres source is not ready and prompts switching.
    const validation = evaluateIncrementalWatermarkValidation(
      ORDERS_WAL_RULE,
      ORDERS_CATALOG,
      MSSQL_SOURCE,
    );
    expect(validation.isPostgresSource).toBe(false);
    expect(validation.isReady).toBe(false);
    expect(validation.walCdcError).toMatch(/requires a PostgreSQL source connection/i);

    const { onChange } = renderBoundIncrementalConfig(
      'policy-mssql-legacy',
      ORDERS_WAL_RULE,
      ORDERS_CATALOG,
      { sourceConnection: MSSQL_SOURCE },
    );
    expect(screen.getByTestId('wal-cdc-unsupported-source-alert')).toHaveTextContent(
      /requires a PostgreSQL source connection/i,
    );
    await user.click(screen.getByRole('button', { name: 'Switch to Watermark column' }));
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ replication_method: 'watermark' }),
    );
  });

  it('shows Not configured (never fabricated names) and links to Connections when PostgreSQL replication settings are missing', async () => {
    const user = userEvent.setup();
    server.use(http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])));

    const validation = evaluateIncrementalWatermarkValidation(
      ORDERS_WAL_RULE,
      ORDERS_CATALOG,
      UNCONFIGURED_PG_SOURCE,
    );
    expect(validation.isPostgresSource).toBe(true);
    expect(validation.hasValidWalConfig).toBe(false);
    expect(validation.isReady).toBe(false);

    const { onOpenConnection } = renderBoundIncrementalConfig(
      'policy-pg-unconfigured',
      ORDERS_WAL_RULE,
      ORDERS_CATALOG,
      { sourceConnection: UNCONFIGURED_PG_SOURCE },
    );

    expect(screen.getByTestId('wal-cdc-verification-badge')).toHaveTextContent('Not configured');
    expect(screen.getByTestId('wal-cdc-slot-value')).toHaveTextContent('Not configured');
    expect(screen.getByTestId('wal-cdc-publication-value')).toHaveTextContent('Not configured');
    expect(screen.queryByText('unbak_orders_slot')).not.toBeInTheDocument();
    expect(screen.queryByText('unbak_pub')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Verify WAL CDC' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );

    await user.click(
      screen.getByRole('button', { name: /Configure replication settings in Connections/i }),
    );
    expect(onOpenConnection).toHaveBeenCalledTimes(1);
  });

  it('runs worker probe on clicking Verify WAL CDC, shows Checking, and transitions to green Verified only when wal_level = logical is confirmed', async () => {
    const user = userEvent.setup();
    setProbePollIntervalMs(10);
    let pollCount = 0;

    server.use(
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
      http.post(`${API_BASE}/connections/conn-pg-orders/test`, () =>
        HttpResponse.json({
          ok: false,
          status: 'warning',
          job_id: 'probe-job-wal-1',
          worker_id: null,
          steps: [
            {
              name: 'Configuration valid',
              status: 'pass',
              message: 'Required PostgreSQL fields verified',
              hint: null,
              latency_ms: 1,
            },
          ],
        }),
      ),
      http.get(`${API_BASE}/probe-jobs/probe-job-wal-1`, () => {
        pollCount += 1;
        if (pollCount === 1) {
          return HttpResponse.json({
            id: 'probe-job-wal-1',
            connector_kind: 'postgres',
            target_kind: 'connection',
            target_id: 'conn-pg-orders',
            status: 'leased',
            lease_owner: 'worker-1',
            steps: [],
            error_detail: null,
            created_at: '2026-12-28T12:00:00Z',
            finished_at: null,
          });
        }
        return HttpResponse.json({
          id: 'probe-job-wal-1',
          connector_kind: 'postgres',
          target_kind: 'connection',
          target_id: 'conn-pg-orders',
          status: 'completed',
          lease_owner: 'worker-1',
          steps: [
            {
              name: 'TLS & Credentials',
              status: 'pass',
              message: 'TLS 1.3 and SCRAM-SHA-256 verified',
              hint: null,
              latency_ms: 20,
            },
            {
              name: 'Read Access',
              status: 'pass',
              message:
                'Verified `SELECT 1`, schema visibility, and logical replication (`wal_level = logical`, `REPLICATION` privilege, publication)',
              hint: null,
              latency_ms: 12,
            },
          ],
          error_detail: null,
          created_at: '2026-12-28T12:00:00Z',
          finished_at: '2026-12-28T12:00:02Z',
        });
      }),
    );

    try {
      renderBoundIncrementalConfig('policy-wal-probe', ORDERS_WAL_RULE, ORDERS_CATALOG, {
        sourceConnection: CONFIGURED_PG_SOURCE,
      });

      expect(screen.getByTestId('wal-cdc-verification-badge')).toHaveTextContent('Unverified');

      await user.click(screen.getByRole('button', { name: 'Verify WAL CDC' }));

      await waitFor(() => {
        expect(screen.getByTestId('wal-cdc-verification-badge')).toHaveTextContent('Verified');
      });
      expect(screen.getByTestId('wal-cdc-verified-summary')).toHaveTextContent(
        /2026-12-28 12:00:02 UTC/,
      );
      expect(screen.getByRole('button', { name: 'Re-verify WAL CDC' })).toBeInTheDocument();
      expect(pollCount).toBeGreaterThanOrEqual(2);
    } finally {
      setProbePollIntervalMs(DEFAULT_PROBE_POLL_INTERVAL_MS);
    }
  });

  it('shows red Failed badge with worker error and recovery hint when WAL CDC probe fails', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
      http.post(`${API_BASE}/connections/conn-pg-orders/test`, () =>
        HttpResponse.json({
          ok: false,
          status: 'fatal',
          job_id: null,
          worker_id: 'worker-1',
          steps: [
            {
              name: 'Read Access',
              status: 'fatal',
              message: 'PostgreSQL `wal_level` is `replica` (required: `logical`)',
              hint: 'Set `wal_level = logical` in postgresql.conf and restart PostgreSQL before enabling WAL CDC.',
              latency_ms: 10,
            },
          ],
        }),
      ),
    );

    renderBoundIncrementalConfig('policy-wal-fail', ORDERS_WAL_RULE, ORDERS_CATALOG, {
      sourceConnection: CONFIGURED_PG_SOURCE,
    });

    await user.click(screen.getByRole('button', { name: 'Verify WAL CDC' }));

    await waitFor(() => {
      expect(screen.getByTestId('wal-cdc-verification-badge')).toHaveTextContent('Failed');
    });
    const alert = screen.getByTestId('wal-cdc-probe-error');
    expect(alert).toHaveTextContent('PostgreSQL `wal_level` is `replica` (required: `logical`)');
    expect(alert).toHaveTextContent(/Set `wal_level = logical` in postgresql\.conf/);
  });

  it('does not show Verified if Read Access passes without confirming wal_level = logical', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
      http.post(`${API_BASE}/connections/conn-pg-orders/test`, () =>
        HttpResponse.json({
          ok: true,
          status: 'pass',
          job_id: null,
          worker_id: 'worker-1',
          steps: [
            {
              name: 'Read Access',
              status: 'pass',
              message: 'Verified `SELECT 1` and schema visibility on PostgreSQL',
              hint: null,
              latency_ms: 10,
            },
          ],
        }),
      ),
    );

    renderBoundIncrementalConfig('policy-wal-basic-only', ORDERS_WAL_RULE, ORDERS_CATALOG, {
      sourceConnection: CONFIGURED_PG_SOURCE,
    });

    await user.click(screen.getByRole('button', { name: 'Verify WAL CDC' }));

    await waitFor(() => {
      expect(screen.getByTestId('wal-cdc-verification-badge')).toHaveTextContent('Failed');
    });
    expect(screen.getByTestId('wal-cdc-probe-error')).toHaveTextContent(
      /did not confirm wal_level = logical/i,
    );
  });

  it('enforces PostgreSQL identifier validation rules for slot and publication names', () => {
    expect(isValidPostgresReplicationSlot('prod_orders_slot_01')).toBe(true);
    expect(isValidPostgresReplicationSlot('UpperCaseSlot')).toBe(false);
    expect(isValidPostgresReplicationSlot('bad-slot')).toBe(false);
    expect(isValidPostgresReplicationSlot('a'.repeat(64))).toBe(false);

    expect(isValidPostgresPublicationName('unbak_orders_pub')).toBe(true);
    expect(isValidPostgresPublicationName('_Pub_01')).toBe(true);
    expect(isValidPostgresPublicationName('1starts_with_digit')).toBe(false);
    expect(isValidPostgresPublicationName('bad-pub')).toBe(false);
    expect(isValidPostgresPublicationName('a'.repeat(64))).toBe(false);

    const invalidSlotValidation = evaluateIncrementalWatermarkValidation(
      ORDERS_WAL_RULE,
      ORDERS_CATALOG,
      { ...CONFIGURED_PG_SOURCE, replicationSlot: 'Bad-Slot' },
    );
    expect(invalidSlotValidation.isReady).toBe(false);
    expect(invalidSlotValidation.walCdcError).toMatch(/\[a-z0-9_\]/);

    const validValidation = evaluateIncrementalWatermarkValidation(
      ORDERS_WAL_RULE,
      ORDERS_CATALOG,
      CONFIGURED_PG_SOURCE,
    );
    expect(validValidation.isReady).toBe(true);
    expect(validValidation.walCdcError).toBeNull();
  });

  it('requires a primary key for Hard delete in WAL CDC mode', () => {
    const catalog: CatalogTable = {
      id: 'tbl-events',
      schema_name: 'public',
      table_name: 'events',
      estimated_rows: 100,
      estimated_bytes: 4096,
      primary_key: [],
      foreign_keys: [],
      columns: [
        {
          id: 'col-payload',
          name: 'payload',
          ordinal: 0,
          logical_type: 'utf8',
          native_type: 'text',
          nullable: true,
          is_primary_key: false,
          classification_label: 'public',
        },
      ],
    };
    const rule: PolicyTableRule = {
      schema_name: 'public',
      table_name: 'events',
      mode: 'incremental',
      incremental: {
        replication_method: 'wal_cdc',
        watermark_column: '',
        write_strategy: 'append_only',
        delete_mode: 'hard_delete',
      },
      columns: [{ column: 'payload', action: 'keep', classification: 'public' }],
    };
    const validation = evaluateIncrementalWatermarkValidation(rule, catalog, CONFIGURED_PG_SOURCE);
    expect(validation.watermarkError).toBeNull();
    expect(validation.walCdcError).toBeNull();
    expect(validation.isMissingPrimaryKeyForHardDelete).toBe(true);
    expect(validation.isReady).toBe(false);
  });

  it('exposes Write strategy in WAL CDC mode, flags keyless upsert with one-click Switch to Append only, and clears error once append_only is selected', async () => {
    const user = userEvent.setup();
    server.use(http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])));

    const keylessCatalog: CatalogTable = {
      id: 'tbl-audit-events',
      schema_name: 'public',
      table_name: 'audit_events',
      estimated_rows: 500,
      estimated_bytes: 8192,
      primary_key: [],
      foreign_keys: [],
      columns: [
        {
          id: 'col-created-at',
          name: 'created_at',
          ordinal: 0,
          logical_type: 'timestamp_microsecond',
          native_type: 'timestamptz',
          nullable: false,
          is_primary_key: false,
          classification_label: 'public',
        },
        {
          id: 'col-payload',
          name: 'payload',
          ordinal: 1,
          logical_type: 'utf8',
          native_type: 'text',
          nullable: true,
          is_primary_key: false,
          classification_label: 'public',
        },
      ],
    };

    // Start in watermark mode with upsert, then switch to WAL CDC (preserving write_strategy: 'upsert').
    const watermarkRule: PolicyTableRule = {
      schema_name: 'public',
      table_name: 'audit_events',
      mode: 'incremental',
      incremental: {
        replication_method: 'watermark',
        watermark_column: 'created_at',
        write_strategy: 'upsert',
        lookback_seconds: 300,
      },
      columns: [
        { column: 'created_at', action: 'keep', classification: 'public' },
        { column: 'payload', action: 'keep', classification: 'public' },
      ],
    };

    const { onChange, unmount } = renderBoundIncrementalConfig(
      'policy-keyless-wal',
      watermarkRule,
      keylessCatalog,
      { sourceConnection: CONFIGURED_PG_SOURCE },
    );
    await user.click(screen.getByRole('button', { name: 'WAL CDC (pgoutput)' }));
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        replication_method: 'wal_cdc',
        write_strategy: 'upsert',
        delete_mode: 'tombstone',
      }),
    );
    unmount();

    const walUpsertRule: PolicyTableRule = {
      ...watermarkRule,
      incremental: {
        replication_method: 'wal_cdc',
        watermark_column: 'created_at',
        write_strategy: 'upsert',
        delete_mode: 'tombstone',
        lookback_seconds: 300,
      },
    };
    const invalidValidation = evaluateIncrementalWatermarkValidation(
      walUpsertRule,
      keylessCatalog,
      CONFIGURED_PG_SOURCE,
    );
    expect(invalidValidation.isMissingPrimaryKeyForUpsert).toBe(true);
    expect(invalidValidation.isMissingPrimaryKeyForHardDelete).toBe(false);
    expect(invalidValidation.isReady).toBe(false);
    expect(invalidValidation.upsertPrimaryKeyError).toMatch(/Table has no primary key/i);

    const walView = renderBoundIncrementalConfig(
      'policy-keyless-wal-2',
      walUpsertRule,
      keylessCatalog,
      { sourceConnection: CONFIGURED_PG_SOURCE },
    );
    const writeStrategyGroup = screen.getByRole('group', { name: 'Write strategy' });
    const upsertBtn = within(writeStrategyGroup).getByRole('button', {
      name: 'Upsert by primary key',
    });
    const appendOnlyBtn = within(writeStrategyGroup).getByRole('button', {
      name: 'Append only',
    });
    expect(upsertBtn).toHaveAttribute('aria-pressed', 'true');
    expect(appendOnlyBtn).toHaveAttribute('aria-pressed', 'false');

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(/Table has no primary key.*Append only/i);
    expect(writeStrategyGroup).toHaveAttribute('aria-describedby', alert.id);
    expect(upsertBtn).toHaveAttribute('aria-describedby', alert.id);

    await user.click(screen.getByRole('button', { name: 'Switch to Append only' }));
    expect(walView.onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        replication_method: 'wal_cdc',
        write_strategy: 'append_only',
      }),
    );
    expect(appendOnlyBtn).toHaveFocus();
    walView.unmount();

    const walAppendRule: PolicyTableRule = {
      ...walUpsertRule,
      incremental: {
        ...walUpsertRule.incremental!,
        write_strategy: 'append_only',
      },
    };
    const validValidation = evaluateIncrementalWatermarkValidation(
      walAppendRule,
      keylessCatalog,
      CONFIGURED_PG_SOURCE,
    );
    expect(validValidation.isMissingPrimaryKeyForUpsert).toBe(false);
    expect(validValidation.isReady).toBe(true);

    renderBoundIncrementalConfig('policy-keyless-wal-3', walAppendRule, keylessCatalog, {
      sourceConnection: CONFIGURED_PG_SOURCE,
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Append only' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('allows Append only on keyed WAL CDC tables without blocking', async () => {
    const user = userEvent.setup();
    server.use(http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])));

    const keyedAppendRule: PolicyTableRule = {
      ...ORDERS_WAL_RULE,
      incremental: {
        ...ORDERS_WAL_RULE.incremental!,
        write_strategy: 'append_only',
        delete_mode: 'tombstone',
      },
    };
    const validation = evaluateIncrementalWatermarkValidation(
      keyedAppendRule,
      ORDERS_CATALOG,
      CONFIGURED_PG_SOURCE,
    );
    expect(validation.isReady).toBe(true);
    expect(validation.isMissingPrimaryKeyForUpsert).toBe(false);

    const { onChange } = renderBoundIncrementalConfig(
      'policy-keyed-append',
      keyedAppendRule,
      ORDERS_CATALOG,
      { sourceConnection: CONFIGURED_PG_SOURCE },
    );
    expect(screen.getByRole('button', { name: 'Append only' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Upsert by primary key' }));
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        replication_method: 'wal_cdc',
        write_strategy: 'upsert',
      }),
    );
  });

  it('flags dropped primary key columns in both watermark and WAL CDC modes with named inline alerts and quick recovery actions', async () => {
    const user = userEvent.setup();
    server.use(http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])));

    const compositePkCatalog: CatalogTable = {
      id: 'tbl-tenant-orders',
      schema_name: 'public',
      table_name: 'tenant_orders',
      estimated_rows: 1000,
      estimated_bytes: 32768,
      primary_key: ['tenant_id', 'order_id'],
      foreign_keys: [],
      columns: [
        {
          id: 'c-tenant',
          name: 'tenant_id',
          ordinal: 0,
          logical_type: 'int64',
          native_type: 'bigint',
          nullable: false,
          is_primary_key: true,
          classification_label: 'public',
        },
        {
          id: 'c-order',
          name: 'order_id',
          ordinal: 1,
          logical_type: 'int64',
          native_type: 'bigint',
          nullable: false,
          is_primary_key: true,
          classification_label: 'public',
        },
        {
          id: 'c-updated',
          name: 'updated_at',
          ordinal: 2,
          logical_type: 'timestamp_microsecond',
          native_type: 'timestamptz',
          nullable: false,
          is_primary_key: false,
          classification_label: 'public',
        },
      ],
    };

    // 1. Watermark mode with one dropped PK column and upsert -> invalid, names dropped column.
    const watermarkDroppedPkRule: PolicyTableRule = {
      schema_name: 'public',
      table_name: 'tenant_orders',
      mode: 'incremental',
      incremental: {
        replication_method: 'watermark',
        watermark_column: 'updated_at',
        write_strategy: 'upsert',
        lookback_seconds: 300,
      },
      columns: [
        { column: 'tenant_id', action: 'keep', classification: 'public' },
        { column: 'order_id', action: 'drop', classification: 'public' },
        { column: 'updated_at', action: 'keep', classification: 'public' },
      ],
    };
    const wmValidation = evaluateIncrementalWatermarkValidation(
      watermarkDroppedPkRule,
      compositePkCatalog,
      CONFIGURED_PG_SOURCE,
    );
    expect(wmValidation.droppedPrimaryKeyColumns).toEqual(['order_id']);
    expect(wmValidation.isMissingPrimaryKeyForUpsert).toBe(true);
    expect(wmValidation.isReady).toBe(false);
    expect(wmValidation.upsertPrimaryKeyError).toMatch(
      /Primary key column "order_id" is set to Drop/i,
    );

    const wmView = renderBoundIncrementalConfig(
      'policy-wm-dropped-pk',
      watermarkDroppedPkRule,
      compositePkCatalog,
      { sourceConnection: CONFIGURED_PG_SOURCE },
    );
    expect(screen.getByRole('alert')).toHaveTextContent(
      /Primary key column "order_id" is set to Drop.*Append only/i,
    );
    await user.click(screen.getByRole('button', { name: 'Switch to Append only' }));
    expect(wmView.onChange).toHaveBeenCalledWith(
      expect.objectContaining({ write_strategy: 'append_only' }),
    );
    wmView.unmount();

    // 2. WAL CDC mode with both PK columns dropped and upsert + hard_delete -> both errors named & recoverable.
    const walDroppedCompositeRule: PolicyTableRule = {
      schema_name: 'public',
      table_name: 'tenant_orders',
      mode: 'incremental',
      incremental: {
        replication_method: 'wal_cdc',
        watermark_column: '',
        write_strategy: 'upsert',
        delete_mode: 'hard_delete',
      },
      columns: [
        { column: 'tenant_id', action: 'drop', classification: 'public' },
        { column: 'order_id', action: 'drop', classification: 'public' },
        { column: 'updated_at', action: 'keep', classification: 'public' },
      ],
    };
    const walValidation = evaluateIncrementalWatermarkValidation(
      walDroppedCompositeRule,
      compositePkCatalog,
      CONFIGURED_PG_SOURCE,
    );
    expect(walValidation.droppedPrimaryKeyColumns).toEqual(['tenant_id', 'order_id']);
    expect(walValidation.isMissingPrimaryKeyForUpsert).toBe(true);
    expect(walValidation.isMissingPrimaryKeyForHardDelete).toBe(true);
    expect(walValidation.isReady).toBe(false);

    const walView = renderBoundIncrementalConfig(
      'policy-wal-dropped-pk',
      walDroppedCompositeRule,
      compositePkCatalog,
      { sourceConnection: CONFIGURED_PG_SOURCE },
    );
    const alerts = screen.getAllByRole('alert');
    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toHaveTextContent(
      /Primary key columns "tenant_id", "order_id" are set to Drop.*Append only/i,
    );
    expect(alerts[1]).toHaveTextContent(
      /Primary key columns "tenant_id", "order_id" are set to Drop.*Soft delete tombstone/i,
    );

    await user.click(screen.getByRole('button', { name: 'Switch to Soft delete tombstone' }));
    expect(walView.onChange).toHaveBeenCalledWith(
      expect.objectContaining({ delete_mode: 'tombstone' }),
    );
    expect(screen.getByRole('button', { name: 'Soft delete tombstone' })).toHaveFocus();
    walView.unmount();

    // 3. Read-only mode still displays inline alerts but hides quick recovery buttons.
    const readOnlyView = renderBoundIncrementalConfig(
      'policy-wal-dropped-pk-ro',
      walDroppedCompositeRule,
      compositePkCatalog,
      { sourceConnection: CONFIGURED_PG_SOURCE, editable: false },
    );
    expect(screen.getAllByRole('alert')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Switch to Append only' })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Switch to Soft delete tombstone' }),
    ).not.toBeInTheDocument();
    readOnlyView.unmount();

    // 4. Dropped PK columns with append_only + tombstone in WAL CDC is valid.
    const walSafeDroppedRule: PolicyTableRule = {
      ...walDroppedCompositeRule,
      incremental: {
        replication_method: 'wal_cdc',
        watermark_column: '',
        write_strategy: 'append_only',
        delete_mode: 'tombstone',
      },
    };
    const safeValidation = evaluateIncrementalWatermarkValidation(
      walSafeDroppedRule,
      compositePkCatalog,
      CONFIGURED_PG_SOURCE,
    );
    expect(safeValidation.isMissingPrimaryKeyForUpsert).toBe(false);
    expect(safeValidation.isMissingPrimaryKeyForHardDelete).toBe(false);
    expect(safeValidation.isReady).toBe(true);
  });

  it('disables WAL CDC on non-PostgreSQL policies in PolicyEditorScreen and shows WAL CDC setup needed on unconfigured PostgreSQL policies', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'policies');

    // 1. Default policy uses mssql-bak (`clinical-backups-s3`): WAL CDC button is disabled.
    const encountersBtn = await screen.findByRole('button', { name: 'dbo.Encounters' });
    await user.click(encountersBtn);
    const modeSelect = await screen.findByLabelText('Table mode for dbo.Encounters');
    await user.selectOptions(modeSelect, 'incremental');

    const panel = await screen.findByTestId('incremental-config-panel');
    await waitFor(() => {
      const walBtn = within(panel).getByRole('button', { name: 'WAL CDC (pgoutput)' });
      expect(walBtn).not.toBeDisabled();
      expect(walBtn).toHaveAttribute('aria-disabled', 'true');
    });
    expect(within(panel).getByTestId('wal-cdc-postgres-required-note')).toHaveTextContent(
      /WAL CDC \(pgoutput\) requires a PostgreSQL source connection/i,
    );
  });

  describe('WCAG 2.2 accessibility regressions', () => {
    function renderStatefulIncrementalConfig(
      initialRule: PolicyTableRule,
      catalog: CatalogTable,
      sourceConnection: IncrementalSourceConnection | null,
    ) {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      function Harness() {
        const [rule, setRule] = useState(initialRule);
        return (
          <IncrementalTableModeConfig
            policyId="policy-a11y"
            rule={rule}
            catalog={catalog}
            sourceConnection={sourceConnection}
            editable
            onChange={(nextIncremental) =>
              setRule((prev) => ({ ...prev, incremental: nextIncremental }))
            }
          />
        );
      }

      return render(
        <QueryClientProvider client={queryClient}>
          <SessionProvider initialSession={issueMockSession('casey.admin')}>
            <Harness />
          </SessionProvider>
        </QueryClientProvider>,
      );
    }

    it('restores focus to the Watermark select (or falls back to Watermark column button when disabled) when switching from unsupported WAL CDC', async () => {
      const user = userEvent.setup();
      server.use(http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])));

      // 1. Table with orderable columns: Switch to Watermark column moves focus to Watermark select.
      const view1 = renderStatefulIncrementalConfig(ORDERS_WAL_RULE, ORDERS_CATALOG, MSSQL_SOURCE);
      const switchBtn = screen.getByRole('button', { name: 'Switch to Watermark column' });
      await user.click(switchBtn);

      expect(screen.queryByTestId('wal-cdc-unsupported-source-alert')).not.toBeInTheDocument();
      await waitFor(() => {
        expect(screen.getByLabelText('Watermark column')).toHaveFocus();
      });
      view1.unmount();

      // 2. Table with zero orderable columns: Watermark select is disabled, so focus falls back to the Watermark column toggle button.
      const noOrderableCatalog: CatalogTable = {
        ...ORDERS_CATALOG,
        id: 'tbl-no-orderable',
        columns: [
          {
            id: 'c-notes',
            name: 'notes',
            ordinal: 1,
            logical_type: 'utf8',
            native_type: 'text',
            nullable: true,
            is_primary_key: false,
            classification_label: 'public',
            description: null,
            unsupported_reason: null,
          },
        ],
      };
      const view2 = renderStatefulIncrementalConfig(
        ORDERS_WAL_RULE,
        noOrderableCatalog,
        MSSQL_SOURCE,
      );
      await user.click(screen.getByRole('button', { name: 'Switch to Watermark column' }));

      expect(screen.queryByTestId('wal-cdc-unsupported-source-alert')).not.toBeInTheDocument();
      expect(screen.getByLabelText('Watermark column')).toBeDisabled();
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Watermark column' })).toHaveFocus();
      });
      view2.unmount();

      // 3. Direct click on the top Watermark column toggle button keeps focus on that toggle button.
      const view3 = renderStatefulIncrementalConfig(ORDERS_WAL_RULE, ORDERS_CATALOG, MSSQL_SOURCE);
      const methodBtn = screen.getByRole('button', { name: 'Watermark column' });
      await user.click(methodBtn);
      expect(screen.queryByTestId('wal-cdc-unsupported-source-alert')).not.toBeInTheDocument();
      expect(methodBtn).toHaveFocus();
      view3.unmount();
    });

    it('keeps wal-cdc-verification-status mounted across unverified -> checking -> verified transitions and announces checking state', async () => {
      const user = userEvent.setup();
      const probeDeferred = createDeferred<Response>();

      server.use(
        http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
        http.post(`${API_BASE}/connections/conn-pg-orders/test`, () => probeDeferred.promise),
      );

      renderBoundIncrementalConfig('policy-wal-live-status', ORDERS_WAL_RULE, ORDERS_CATALOG, {
        sourceConnection: CONFIGURED_PG_SOURCE,
      });

      // Persistent role="status" container is mounted and empty while unverified.
      const statusNode = screen.getByTestId('wal-cdc-verification-status');
      expect(statusNode).toHaveAttribute('role', 'status');
      expect(statusNode).toHaveAttribute('aria-live', 'polite');
      expect(statusNode).toHaveAttribute('aria-atomic', 'true');
      expect(statusNode).toBeEmptyDOMElement();

      // Clicking Verify WAL CDC announces checking in the same persistent status node without duplicating visual text.
      await user.click(screen.getByRole('button', { name: 'Verify WAL CDC' }));
      await waitFor(() => {
        expect(screen.getByTestId('wal-cdc-verification-badge')).toHaveTextContent('Checking…');
      });
      expect(screen.getByTestId('wal-cdc-verification-status')).toBe(statusNode);
      expect(statusNode).toHaveTextContent('Checking PostgreSQL WAL CDC configuration…');
      expect(statusNode.className).toContain('sr-only');

      // Resolving probe updates the same persistent status node to verified.
      await act(async () => {
        probeDeferred.resolve(
          HttpResponse.json({
            ok: true,
            status: 'pass',
            job_id: null,
            worker_id: 'worker-1',
            steps: [
              {
                name: 'Read Access',
                status: 'pass',
                message:
                  'Verified `SELECT 1`, schema visibility, and logical replication (`wal_level = logical`, `REPLICATION` privilege, publication)',
                hint: null,
                latency_ms: 14,
              },
            ],
          }),
        );
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(screen.getByTestId('wal-cdc-verification-badge')).toHaveTextContent('Verified');
      });
      expect(screen.getByTestId('wal-cdc-verification-status')).toBe(statusNode);
      expect(screen.getByTestId('wal-cdc-verified-summary')).toBeInTheDocument();
      expect(statusNode).toHaveTextContent(/Verified/i);
      expect(statusNode.className).not.toContain('sr-only');
    });

    it('renders role="alert" combining message and hint on probe failure while keeping persistent status region mounted', async () => {
      const user = userEvent.setup();
      server.use(
        http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
        http.post(`${API_BASE}/connections/conn-pg-orders/test`, () =>
          HttpResponse.json({
            ok: false,
            status: 'fatal',
            job_id: null,
            worker_id: 'worker-1',
            steps: [
              {
                name: 'Read Access',
                status: 'fatal',
                message: 'PostgreSQL `wal_level` is `replica` (required: `logical`)',
                hint: 'Set `wal_level = logical` in postgresql.conf and restart PostgreSQL.',
                latency_ms: 8,
              },
            ],
          }),
        ),
      );

      renderBoundIncrementalConfig('policy-wal-live-alert', ORDERS_WAL_RULE, ORDERS_CATALOG, {
        sourceConnection: CONFIGURED_PG_SOURCE,
      });

      const statusNode = screen.getByTestId('wal-cdc-verification-status');
      expect(statusNode).toHaveAttribute('role', 'status');

      await user.click(screen.getByRole('button', { name: 'Verify WAL CDC' }));

      await waitFor(() => {
        expect(screen.getByTestId('wal-cdc-probe-error')).toBeInTheDocument();
      });
      const alert = screen.getByTestId('wal-cdc-probe-error');
      expect(alert).toHaveAttribute('role', 'alert');
      expect(alert).toHaveTextContent('PostgreSQL `wal_level` is `replica` (required: `logical`)');
      expect(alert).toHaveTextContent(
        'Set `wal_level = logical` in postgresql.conf and restart PostgreSQL.',
      );
      expect(screen.getByTestId('wal-cdc-verification-status')).toBe(statusNode);
      expect(statusNode).toBeEmptyDOMElement();
    });

    it('associates the Lookback overlap input with its helper paragraph via aria-describedby', () => {
      server.use(http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])));

      renderBoundIncrementalConfig(
        'policy-lookback-a11y',
        SAMPLE_INCREMENTAL_RULE,
        SAMPLE_INCREMENTAL_CATALOG,
        { sourceConnection: MSSQL_SOURCE },
      );

      const lookbackInput = screen.getByLabelText('Lookback overlap (seconds)');
      const describedById = lookbackInput.getAttribute('aria-describedby');
      expect(describedById).toBeTruthy();
      const helperParagraph = document.getElementById(describedById!);
      expect(helperParagraph).not.toBeNull();
      expect(helperParagraph).toHaveTextContent('Overlap window to re-read late-arriving updates');
    });

    it('keeps WAL CDC (pgoutput) keyboard-focusable via SoftDisabledButton with tooltip, Escape dismissal, and blocked activation', async () => {
      const user = userEvent.setup();
      server.use(http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])));

      const { onChange, unmount } = renderBoundIncrementalConfig(
        'policy-wal-soft-disabled',
        SAMPLE_INCREMENTAL_RULE,
        SAMPLE_INCREMENTAL_CATALOG,
        { sourceConnection: MSSQL_SOURCE },
      );

      const walBtn = screen.getByRole('button', { name: 'WAL CDC (pgoutput)' });
      expect(walBtn).not.toBeDisabled();
      expect(walBtn).toHaveAttribute('aria-disabled', 'true');
      expect(walBtn).toHaveAttribute('aria-describedby');
      expect(walBtn).toHaveAccessibleDescription(
        'WAL CDC (pgoutput) requires a PostgreSQL source connection.',
      );

      act(() => {
        walBtn.focus();
      });
      expect(walBtn).toHaveFocus();
      const tooltip = screen.getByRole('tooltip');
      expect(tooltip).toHaveTextContent(
        'WAL CDC (pgoutput) requires a PostgreSQL source connection.',
      );

      await user.keyboard('{Escape}');
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
      expect(walBtn).toHaveFocus();

      await user.keyboard('{Enter}');
      await user.keyboard(' ');
      await user.click(walBtn);
      expect(onChange).not.toHaveBeenCalled();
      unmount();

      // Read-only PostgreSQL source also exposes a soft-disabled reason.
      const readOnly = renderBoundIncrementalConfig(
        'policy-wal-readonly',
        SAMPLE_INCREMENTAL_RULE,
        SAMPLE_INCREMENTAL_CATALOG,
        { sourceConnection: CONFIGURED_PG_SOURCE, editable: false },
      );
      const readOnlyWalBtn = screen.getByRole('button', { name: 'WAL CDC (pgoutput)' });
      expect(readOnlyWalBtn).not.toBeDisabled();
      expect(readOnlyWalBtn).toHaveAttribute('aria-disabled', 'true');
      act(() => {
        readOnlyWalBtn.focus();
      });
      expect(screen.getByRole('tooltip')).toHaveTextContent('Policy version is read-only.');
      await user.keyboard('{Enter}');
      await user.keyboard(' ');
      await user.click(readOnlyWalBtn);
      expect(readOnly.onChange).not.toHaveBeenCalled();
    });
  });
});
