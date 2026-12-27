import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { CatalogTable, PolicyTableRule } from '../api/types';
import { SessionProvider } from '../context/SessionContext';
import { issueMockSession } from '../mocks/handlers';
import { renderAppAs } from '../test/renderApp';
import {
  defaultIncrementalConfig,
  evaluateIncrementalWatermarkValidation,
  IncrementalTableModeConfig,
  isEligibleWatermarkClassification,
  isOrderableWatermarkType,
} from './IncrementalTableModeConfig';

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
    const panel = screen.getByTestId('incremental-config-panel');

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
      columns: [],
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
      columns: [],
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
      columns: [],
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
