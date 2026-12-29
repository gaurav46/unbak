import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { previewPolicyColumns } from '../api/hooks';
import type {
  CatalogTable,
  PolicyColumnRule,
  PolicyPreviewResponse,
  PolicyTableRule,
} from '../api/types';
import { GeoRuleDrawer } from './GeoRuleDrawer';

vi.mock('../api/hooks', () => ({
  previewPolicyColumns: vi.fn(),
}));

function makeGeoPreviewResponse(
  overrides: Partial<PolicyPreviewResponse> = {},
): PolicyPreviewResponse {
  return {
    policy_id: 'pol-1',
    snapshot_id: 'snap-1',
    schema_name: 'dbo',
    table_name: 'Patients',
    sample_source: 'synthetic',
    audit_entry_id: null,
    total_cached_rows: 0,
    matched_rows: 0,
    columns: [],
    rows: [],
    geo_previews: [
      {
        geo_group: 'patient_home',
        lat_column: 'home_lat',
        lon_column: 'home_lon',
        original_lat: '37.774900',
        original_lon: '-122.419400',
        masked_lat: '37.781200',
        masked_lon: '-122.411800',
        cell_status: 'Qualifying cell (k = 18)',
        is_fallback: false,
        source_cell_count: 18,
        target_cell_count: 18,
      },
      {
        geo_group: 'patient_home',
        lat_column: 'home_lat',
        lon_column: 'home_lon',
        original_lat: '38.581600',
        original_lon: '-121.494400',
        masked_lat: '37.804100',
        masked_lon: '-122.271900',
        cell_status: 'Sparse fallback → nearest cell (k = 18)',
        is_fallback: true,
        source_cell_count: 1,
        target_cell_count: 18,
      },
      {
        geo_group: 'patient_home',
        lat_column: 'home_lat',
        lon_column: 'home_lon',
        original_lat: null,
        original_lon: null,
        masked_lat: null,
        masked_lon: null,
        cell_status: 'Null preserved',
        is_fallback: false,
        source_cell_count: 0,
        target_cell_count: 0,
      },
    ],
    ...overrides,
  };
}

const patientsTable: PolicyTableRule = {
  schema_name: 'dbo',
  table_name: 'Patients',
  columns: [
    { column: 'patient_id', action: 'tokenize', classification: 'public' },
    {
      column: 'home_lat',
      action: 'geo',
      classification: 'phi.direct',
      key_name: 'geo-hmac-v1',
      transform_params: {
        role: 'latitude',
        geo_group: 'patient_home',
        grid_size_km: 10,
        min_cell_count: 15,
        consistent: true,
        preserve_nulls: true,
      },
    },
    {
      column: 'home_lon',
      action: 'geo',
      classification: 'phi.direct',
      key_name: 'geo-hmac-v1',
      transform_params: {
        role: 'longitude',
        geo_group: 'patient_home',
        grid_size_km: 10,
        min_cell_count: 15,
        consistent: true,
        preserve_nulls: true,
      },
    },
    { column: 'work_lon', action: 'keep', classification: 'pii' },
  ],
};

const patientsCatalog: CatalogTable = {
  id: 'tbl-patients',
  schema_name: 'dbo',
  table_name: 'Patients',
  primary_key: ['patient_id'],
  foreign_keys: [],
  columns: [
    {
      id: 'c1',
      ordinal: 0,
      name: 'patient_id',
      logical_type: 'Int64',
      native_type: 'BIGINT',
      nullable: false,
      is_primary_key: true,
    },
    {
      id: 'c2',
      ordinal: 1,
      name: 'home_lat',
      logical_type: 'Float64',
      native_type: 'FLOAT',
      nullable: true,
      is_primary_key: false,
    },
    {
      id: 'c3',
      ordinal: 2,
      name: 'home_lon',
      logical_type: 'Float64',
      native_type: 'FLOAT',
      nullable: true,
      is_primary_key: false,
    },
    {
      id: 'c4',
      ordinal: 3,
      name: 'work_lon',
      logical_type: 'Float64',
      native_type: 'FLOAT',
      nullable: true,
      is_primary_key: false,
    },
  ],
};

beforeEach(() => {
  vi.mocked(previewPolicyColumns).mockReset().mockResolvedValue(makeGeoPreviewResponse());
});

describe('GeoRuleDrawer', () => {
  it('renders paired coordinate linking, live preview rows, and atomically applies both columns', async () => {
    const user = userEvent.setup();
    const onApplyPair = vi.fn();
    const onClose = vi.fn();

    render(
      <GeoRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="lower-env"
        tableRule={patientsTable}
        columnRule={patientsTable.columns[1] as PolicyColumnRule}
        catalogTable={patientsCatalog}
        editable={true}
        canPreview={true}
        onApplyPair={onApplyPair}
        onClose={onClose}
      />,
    );

    expect(screen.getByText('Configure Geo Rule')).toBeInTheDocument();
    expect(screen.getByText('dbo.Patients.home_lat')).toBeInTheDocument();

    // Live paired preview loads qualifying, fallback, and null-preserved rows
    await waitFor(() => {
      expect(screen.getByText('Qualifying cell (k = 18)')).toBeInTheDocument();
    });
    expect(screen.getByText('Sparse fallback → nearest cell (k = 18)')).toBeInTheDocument();
    expect(screen.getByText('Null preserved')).toBeInTheDocument();

    // Update grid size and apply to both columns
    const gridInput = screen.getByLabelText(/Grid cell size \(km\)/i);
    await user.clear(gridInput);
    await user.type(gridInput, '12.5');

    await user.click(screen.getByRole('button', { name: /Apply to both columns/i }));

    expect(onApplyPair).toHaveBeenCalledTimes(1);
    const [patches] = onApplyPair.mock.calls[0] as [
      Array<{ column: string; patch: Partial<PolicyColumnRule> }>,
    ];
    expect(patches).toHaveLength(2);
    const [primary, sibling] = patches as [
      { column: string; patch: Partial<PolicyColumnRule> },
      { column: string; patch: Partial<PolicyColumnRule> },
    ];
    expect(primary.column).toBe('home_lat');
    expect(sibling.column).toBe('home_lon');
    expect(primary.patch.action).toBe('geo');
    expect(sibling.patch.action).toBe('geo');
    expect(primary.patch.transform_params?.role).toBe('latitude');
    expect(sibling.patch.transform_params?.role).toBe('longitude');
    expect(primary.patch.transform_params?.grid_size_km).toBe(12.5);
    expect(sibling.patch.transform_params?.grid_size_km).toBe(12.5);
    expect(primary.patch.transform_params?.min_cell_count).toBe(15);
    expect(sibling.patch.transform_params?.min_cell_count).toBe(15);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('blocks Apply when min_cell_count < 15 on phi.direct in lower-env', async () => {
    const user = userEvent.setup();
    const onApplyPair = vi.fn();

    render(
      <GeoRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="lower-env"
        tableRule={patientsTable}
        columnRule={patientsTable.columns[1] as PolicyColumnRule}
        catalogTable={patientsCatalog}
        editable={true}
        canPreview={false}
        onApplyPair={onApplyPair}
        onClose={vi.fn()}
      />,
    );

    const minCellInput = screen.getByLabelText(/Minimum records per cell/i);
    await user.clear(minCellInput);
    await user.type(minCellInput, '10');

    expect(screen.getByText(/minimum records per cell >= 15/i)).toBeInTheDocument();
    const applyBtn = screen.getByRole('button', { name: /Apply to both columns/i });
    expect(applyBtn).toBeDisabled();
  });

  it('blocks Apply when column classification is secret in lower-env', () => {
    const secretTable: PolicyTableRule = {
      ...patientsTable,
      columns: patientsTable.columns.map((c) =>
        c.column === 'home_lat' ? { ...c, classification: 'secret' } : c,
      ),
    };

    render(
      <GeoRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="lower-env"
        tableRule={secretTable}
        columnRule={secretTable.columns[1] as PolicyColumnRule}
        catalogTable={patientsCatalog}
        editable={true}
        canPreview={false}
        onApplyPair={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(
      screen.getByText(/Geo coordinate resampling is not allowed on secret columns/i),
    ).toBeInTheDocument();
    const applyBtn = screen.getByRole('button', { name: /Apply to both columns/i });
    expect(applyBtn).toBeDisabled();
  });

  it('wires per-field aria-invalid, aria-describedby, polite FieldError, and helper text on all validated controls and Consistent switch', async () => {
    const user = userEvent.setup();

    render(
      <GeoRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="lower-env"
        tableRule={patientsTable}
        columnRule={patientsTable.columns[1] as PolicyColumnRule}
        catalogTable={patientsCatalog}
        editable={true}
        canPreview={false}
        onApplyPair={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const pairedSelect = screen.getByLabelText(/Paired longitude column/i);
    const geoGroupInput = screen.getByLabelText(/Geo group name/i);
    const gridSizeInput = screen.getByLabelText(/Grid cell size \(km\)/i);
    const minCellInput = screen.getByLabelText(/Minimum records per cell/i);
    const keyNameInput = screen.getByLabelText(/Key name/i);
    const consistentSwitch = screen.getByRole('switch', {
      name: /Consistent \(deterministic HMAC-SHA256\)/i,
    });

    // Helper text is programmatically linked on geoGroup and Consistent switch
    const initialGroupDescribedBy = geoGroupInput.getAttribute('aria-describedby');
    expect(initialGroupDescribedBy).toBeTruthy();
    const groupHintEl = document.getElementById(initialGroupDescribedBy!);
    expect(groupHintEl?.textContent).toMatch(/Links this latitude column with/i);

    const switchDescribedBy = consistentSwitch.getAttribute('aria-describedby');
    expect(switchDescribedBy).toBeTruthy();
    expect(document.getElementById(switchDescribedBy!)?.textContent).toMatch(
      /Repeat the same resampled coordinate pair across runs/i,
    );

    // Trigger invalid states across all 5 validated fields
    await user.selectOptions(pairedSelect, '');
    await user.clear(geoGroupInput);
    await user.clear(gridSizeInput);
    await user.type(gridSizeInput, '0');
    await user.clear(minCellInput);
    await user.type(minCellInput, '10');
    await user.clear(keyNameInput);

    for (const control of [
      pairedSelect,
      geoGroupInput,
      gridSizeInput,
      minCellInput,
      keyNameInput,
    ]) {
      expect(control).toHaveAttribute('aria-invalid', 'true');
      const describedByIds = (control.getAttribute('aria-describedby') ?? '')
        .split(/\s+/)
        .filter(Boolean);
      expect(describedByIds.length).toBeGreaterThan(0);
      const errorEl = describedByIds
        .map((id) => document.getElementById(id))
        .find((el) => el?.getAttribute('aria-live') === 'polite');
      expect(errorEl).toBeTruthy();
      expect(errorEl?.textContent?.trim()).not.toBe('');
      expect(errorEl).not.toHaveAttribute('role', 'alert');
    }

    // geoGroup merges both hint ID and error ID in aria-describedby
    const groupDescribedByIds = (geoGroupInput.getAttribute('aria-describedby') ?? '')
      .split(/\s+/)
      .filter(Boolean);
    expect(groupDescribedByIds.length).toBe(2);
    expect(document.getElementById(groupDescribedByIds[0]!)?.textContent).toMatch(
      /Links this latitude column with/i,
    );
    expect(document.getElementById(groupDescribedByIds[1]!)?.getAttribute('aria-live')).toBe(
      'polite',
    );
  });

  it('renders keyboard-focusable ScrollableRegion body and FormErrorSummary for policy and preview errors', async () => {
    vi.mocked(previewPolicyColumns).mockRejectedValueOnce(new Error('Preview service unavailable'));

    const { rerender } = render(
      <GeoRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="lower-env"
        tableRule={patientsTable}
        columnRule={patientsTable.columns[1] as PolicyColumnRule}
        catalogTable={patientsCatalog}
        editable={true}
        canPreview={true}
        onApplyPair={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const bodyRegion = screen.getByRole('region', { name: 'Configure Geo Rule' });
    expect(bodyRegion).toHaveAttribute('tabindex', '0');

    const previewAlert = await screen.findByRole('alert');
    expect(previewAlert).toHaveTextContent('Preview service unavailable');
    expect(previewAlert.className).toContain('border-rose-200');
    expect(previewAlert.className).toContain('bg-rose-50');
    expect(previewAlert.className).toContain('text-rose-800');

    const secretTable: PolicyTableRule = {
      ...patientsTable,
      columns: patientsTable.columns.map((c) =>
        c.column === 'home_lat' ? { ...c, classification: 'secret' } : c,
      ),
    };
    rerender(
      <GeoRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="lower-env"
        tableRule={secretTable}
        columnRule={secretTable.columns[1] as PolicyColumnRule}
        catalogTable={patientsCatalog}
        editable={true}
        canPreview={false}
        onApplyPair={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const secretAlert = screen.getByRole('alert');
    expect(secretAlert).toHaveTextContent(
      /Geo coordinate resampling is not allowed on secret columns/i,
    );
    expect(secretAlert.className).toContain('border-rose-200');
    expect(secretAlert.className).toContain('bg-rose-50');
  });

  it('preserves focus on Refresh preview while fetching and announces persistent status, warnings, and th scopes', async () => {
    const user = userEvent.setup();
    let resolveRefresh!: (value: PolicyPreviewResponse) => void;
    const pendingRefresh = new Promise<PolicyPreviewResponse>((resolve) => {
      resolveRefresh = resolve;
    });

    vi.mocked(previewPolicyColumns)
      .mockResolvedValueOnce(
        makeGeoPreviewResponse({
          columns: [
            {
              column: 'home_lat',
              action: 'geo',
              classification: 'phi.direct',
              dropped: false,
              key_name: 'geo-hmac-v1',
              logical_type: 'Float64',
              sample_source: 'synthetic',
              samples: [],
              warnings: ['Sparse cells detected in sample'],
            },
          ],
        }),
      )
      .mockImplementationOnce(() => pendingRefresh);

    render(
      <GeoRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="lower-env"
        tableRule={patientsTable}
        columnRule={patientsTable.columns[1] as PolicyColumnRule}
        catalogTable={patientsCatalog}
        editable={true}
        canPreview={true}
        onApplyPair={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    // Wait for initial preview to load
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent(
        'Preview loaded: 3 paired coordinate rows with 1 warning.',
      );
    });

    // All preview table headers have scope="col"
    const headers = screen.getAllByRole('columnheader');
    expect(headers).toHaveLength(3);
    for (const header of headers) {
      expect(header).toHaveAttribute('scope', 'col');
    }

    // Warnings render in a labelled list with registered amber tokens (announced once via LiveStatusRegion)
    const warningList = screen.getByRole('list', { name: 'Preview warnings' });
    expect(warningList).toHaveTextContent(/Sparse cells detected in sample/i);
    expect(warningList.className).toContain('text-amber-900');
    expect(warningList.closest('[aria-live]')).toBeNull();

    // Focus and activate Refresh preview, then verify focus stays on the button during fetch
    const refreshBtn = screen.getByRole('button', { name: /Refresh preview/i });
    refreshBtn.focus();
    expect(refreshBtn).toHaveFocus();
    await user.click(refreshBtn);

    await waitFor(() => {
      expect(refreshBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(refreshBtn).toHaveAttribute('aria-disabled', 'true');
    expect(refreshBtn).toHaveAttribute('aria-label', 'Refreshing preview');
    expect(refreshBtn).not.toBeDisabled();
    expect(refreshBtn).toHaveFocus();
    expect(screen.getByRole('status')).toHaveTextContent('Refreshing paired coordinate preview…');

    // Resolve refresh with 0 rows and verify persistent 0-row status message
    resolveRefresh(makeGeoPreviewResponse({ geo_previews: [], columns: [] }));
    await waitFor(() => {
      expect(refreshBtn).not.toHaveAttribute('aria-busy', 'true');
    });
    expect(screen.getByRole('status')).toHaveTextContent('Preview loaded with 0 sample rows.');
  });
});
