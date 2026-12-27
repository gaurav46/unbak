import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { renderAppAs } from '../test/renderApp';
import { defaultIncrementalConfig, isOrderableWatermarkType } from './IncrementalTableModeConfig';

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
    await waitFor(() => {
      expect(statusStrip).toHaveTextContent(
        'Last committed watermark: 2026-12-26 18:40:00 UTC · 14,280 delta rows on last run',
      );
    });

    // Reset watermark via inline confirmation.
    await user.click(within(statusStrip).getByRole('button', { name: 'Reset watermark' }));
    await user.click(within(statusStrip).getByRole('button', { name: 'Confirm reset' }));

    await waitFor(() => {
      expect(statusStrip).toHaveTextContent('Watermark cleared for dbo.Encounters');
    });
    await waitFor(() => {
      expect(statusStrip).toHaveTextContent(
        'Last committed watermark: None yet · Next run will perform an initial full load',
      );
    });
  });
});
