import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type { CatalogTable, PolicyTableRule } from '../api/types';
import { SessionProvider } from '../context/SessionContext';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';
import {
  defaultIncrementalConfig,
  IncrementalTableModeConfig,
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

  it('picks a timestamp column and upsert strategy by default when primary key exists', () => {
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
          classification_label: null,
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
          classification_label: null,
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

    // Watermark column dropdown should only include orderable columns (not varchar diagnosis_code).
    const watermarkSelect = within(panel).getByLabelText('Watermark column');
    const optionTexts = Array.from(watermarkSelect.querySelectorAll('option')).map(
      (o) => o.textContent,
    );
    expect(optionTexts.some((t) => t?.includes('admit_date'))).toBe(true);
    expect(optionTexts.some((t) => t?.includes('encounter_id'))).toBe(true);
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

  it('moves focus to the visible role="alert" banner when watermark reset fails', async () => {
    const user = userEvent.setup();
    server.use(
      http.delete(`${API_BASE}/pipelines/:id/watermarks/:schema/:table`, () =>
        HttpResponse.json(
          { error: { code: 'internal_error', message: 'Watermark store unavailable' } },
          { status: 500 },
        ),
      ),
    );

    renderAppAs('casey.admin', 'policies');

    await user.click(await screen.findByRole('button', { name: 'dbo.Encounters' }));
    await user.selectOptions(
      await screen.findByLabelText('Table mode for dbo.Encounters'),
      'incremental',
    );

    const statusStrip = screen.getByTestId('watermark-status-strip');
    await waitFor(() => {
      expect(statusStrip).toHaveTextContent('Last committed watermark: 2026-12-26 18:40:00 UTC');
    });

    await user.click(within(statusStrip).getByRole('button', { name: 'Reset watermark' }));
    await user.click(within(statusStrip).getByRole('button', { name: 'Confirm reset' }));

    const alert = await within(statusStrip).findByRole('alert');
    expect(alert).toHaveTextContent('Watermark store unavailable');
    expect(within(statusStrip).getByTestId('watermark-reset-status')).toBeEmptyDOMElement();
    await waitFor(() => {
      expect(document.activeElement).toBe(alert);
    });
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
      /Tracks source high-watermark in control plane.*No orderable integer, date, or timestamp columns/i,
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
          classification_label: null,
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
          classification_label: null,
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
          classification_label: null,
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
  });
});
