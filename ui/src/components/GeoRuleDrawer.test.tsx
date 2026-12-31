import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { previewPolicyColumns, useKeys } from '../api/hooks';
import type {
  CatalogTable,
  PolicyColumnRule,
  PolicyPreviewResponse,
  PolicyTableRule,
  SecretRef,
} from '../api/types';
import { useOptionalSession } from '../context/SessionContext';
import { GeoRuleDrawer } from './GeoRuleDrawer';

vi.mock('../api/hooks', () => ({
  previewPolicyColumns: vi.fn(),
  useKeys: vi.fn(),
}));

vi.mock('../context/SessionContext', () => ({
  useOptionalSession: vi.fn(),
}));

const MOCK_KEYS: SecretRef[] = [
  {
    id: 'key-1',
    name: 'geo-hmac-v1',
    purpose: 'tokenization',
    algorithm: 'hmac-sha256',
    version: 1,
    kek_id: 'kek-1',
    storage_backend: 'internal_envelope',
    used_by: [],
    created_at: '2026-01-01T00:00:00Z',
  },
  {
    id: 'key-2',
    name: 'patient-hmac-prod-v2',
    purpose: 'tokenization',
    algorithm: 'hmac-sha256',
    version: 2,
    kek_id: 'kek-1',
    storage_backend: 'internal_envelope',
    used_by: [],
    created_at: '2026-02-01T00:00:00Z',
  },
  {
    id: 'key-3',
    name: 'db-encryption-key',
    purpose: 'encryption',
    algorithm: 'aes-256-gcm',
    version: 1,
    kek_id: 'kek-1',
    storage_backend: 'internal_envelope',
    used_by: [],
    created_at: '2026-01-01T00:00:00Z',
  },
];

function mockKeysQuery(
  overrides: {
    data?: SecretRef[];
    isLoading?: boolean;
    error?: unknown;
    isFetching?: boolean;
  } = {},
) {
  vi.mocked(useKeys).mockReturnValue({
    data: MOCK_KEYS,
    isLoading: false,
    error: null,
    isFetching: false,
    refetch: vi.fn(),
    ...overrides,
  } as unknown as ReturnType<typeof useKeys>);
}

function mockSessionPermissions(canReadKeys: boolean) {
  vi.mocked(useOptionalSession).mockReturnValue({
    hasPermission: (perm: string) => (perm === 'keys:read' ? canReadKeys : true),
  } as unknown as ReturnType<typeof useOptionalSession>);
}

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
  mockSessionPermissions(true);
  mockKeysQuery();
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
    expect(
      screen.getByRole('table', { name: 'Live paired coordinate preview' }),
    ).toBeInTheDocument();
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
    const keyNameSelect = screen.getByLabelText(/Tokenization key/i);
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
    await user.selectOptions(keyNameSelect, '');

    for (const control of [
      pairedSelect,
      geoGroupInput,
      gridSizeInput,
      minCellInput,
      keyNameSelect,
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
      expect(screen.getAllByRole('status').map((el) => el.textContent ?? '')).toContain(
        'Preview loaded: 3 paired coordinate rows with 1 warning.',
      );
    });

    // All preview table headers have scope="col"
    const headers = screen.getAllByRole('columnheader');
    expect(headers).toHaveLength(3);
    for (const header of headers) {
      expect(header).toHaveAttribute('scope', 'col');
    }

    // Warnings render inside a mounted polite live region with registered amber tokens
    const warningItem = screen.getByText(/Sparse cells detected in sample/i);
    const warningList = warningItem.closest('ul');
    expect(warningList?.className).toContain('text-amber-900');
    expect(warningList?.parentElement).toHaveAttribute('aria-live', 'polite');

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
    expect(screen.getAllByRole('status').map((el) => el.textContent ?? '')).toContain(
      'Refreshing paired coordinate preview…',
    );

    // Resolve refresh with 0 rows and verify persistent 0-row status message
    resolveRefresh(makeGeoPreviewResponse({ geo_previews: [], columns: [] }));
    await waitFor(() => {
      expect(refreshBtn).not.toHaveAttribute('aria-busy', 'true');
    });
    expect(screen.getAllByRole('status').map((el) => el.textContent ?? '')).toContain(
      'Preview loaded with 0 sample rows.',
    );
  });

  it('re-pairing an existing geo column shows an inline unlink notice, updates live preview cleanly, and emits a third unlink patch', async () => {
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

    // No unlink notice initially while still paired with home_lon
    expect(screen.queryByText(/Re-pairing will unlink previous sibling/i)).not.toBeInTheDocument();

    // Re-pair home_lat from home_lon to work_lon
    const pairedSelect = screen.getByLabelText(/Paired longitude column/i);
    await user.selectOptions(pairedSelect, 'work_lon');

    // Inline notice warns that home_lon will be reverted back to Keep
    const notice = screen.getByRole('note');
    expect(notice).toHaveTextContent(/Re-pairing will unlink previous sibling/i);
    expect(notice).toHaveTextContent('home_lon');
    expect(notice).toHaveTextContent(/back to Keep on apply/i);

    // Live preview request includes the unlink patch so home_lon is reverted to keep
    await waitFor(() => {
      const calls = vi.mocked(previewPolicyColumns).mock.calls;
      const latestReq = calls.at(-1)?.[1];
      const homeLonInPreview = latestReq?.table_rule.columns.find((c) => c.column === 'home_lon');
      const workLonInPreview = latestReq?.table_rule.columns.find((c) => c.column === 'work_lon');
      expect(homeLonInPreview?.action).toBe('keep');
      expect(homeLonInPreview?.key_name).toBeNull();
      expect(homeLonInPreview?.transform_params).toBeNull();
      expect(workLonInPreview?.action).toBe('geo');
      expect(workLonInPreview?.transform_params?.role).toBe('longitude');
    });

    // Apply emits 3 patches: current column, new sibling, and unlinked previous sibling
    await user.click(screen.getByRole('button', { name: /Apply to both columns/i }));
    expect(onApplyPair).toHaveBeenCalledTimes(1);
    const [patches] = onApplyPair.mock.calls[0] as [
      Array<{ column: string; patch: Partial<PolicyColumnRule> }>,
    ];
    expect(patches).toHaveLength(3);
    expect(patches[0]?.column).toBe('home_lat');
    expect(patches[0]?.patch.action).toBe('geo');
    expect(patches[1]?.column).toBe('work_lon');
    expect(patches[1]?.patch.action).toBe('geo');
    expect(patches[1]?.patch.transform_params?.role).toBe('longitude');
    expect(patches[2]).toEqual({
      column: 'home_lon',
      patch: {
        action: 'keep',
        key_name: null,
        transform_params: null,
      },
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('blocks colliding geo_group names and rejects selecting a sibling already paired in another geo_group', async () => {
    const user = userEvent.setup();
    const multiPairTable: PolicyTableRule = {
      schema_name: 'dbo',
      table_name: 'Patients',
      columns: [
        ...patientsTable.columns.slice(0, 3),
        {
          column: 'work_lat',
          action: 'geo',
          classification: 'pii',
          transform_params: {
            role: 'latitude',
            geo_group: 'patient_work',
            grid_size_km: 10,
            min_cell_count: 15,
            consistent: false,
            preserve_nulls: true,
          },
        },
        {
          column: 'work_lon',
          action: 'geo',
          classification: 'pii',
          transform_params: {
            role: 'longitude',
            geo_group: 'patient_work',
            grid_size_km: 10,
            min_cell_count: 15,
            consistent: false,
            preserve_nulls: true,
          },
        },
      ],
    };
    const multiPairCatalog: CatalogTable = {
      ...patientsCatalog,
      columns: [
        ...patientsCatalog.columns,
        {
          id: 'c5',
          ordinal: 4,
          name: 'work_lat',
          logical_type: 'Float64',
          native_type: 'FLOAT',
          nullable: true,
          is_primary_key: false,
        },
      ],
    };

    render(
      <GeoRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="lower-env"
        tableRule={multiPairTable}
        columnRule={multiPairTable.columns[1] as PolicyColumnRule}
        catalogTable={multiPairCatalog}
        editable={true}
        canPreview={false}
        onApplyPair={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const applyBtn = screen.getByRole('button', { name: /Apply to both columns/i });
    expect(applyBtn).not.toBeDisabled();

    // Entering a colliding geo_group name disables Apply and shows inline error
    const geoGroupInput = screen.getByLabelText(/Geo group name/i);
    await user.clear(geoGroupInput);
    await user.type(geoGroupInput, 'patient_work');
    expect(
      screen.getByText(/Geo group "patient_work" is already used by work_lat, work_lon/i),
    ).toBeInTheDocument();
    expect(applyBtn).toBeDisabled();

    // Restore valid group name, then try selecting work_lon (which is paired with work_lat)
    await user.clear(geoGroupInput);
    await user.type(geoGroupInput, 'patient_home');
    expect(applyBtn).not.toBeDisabled();

    const pairedSelect = screen.getByLabelText(/Paired longitude column/i);
    await user.selectOptions(pairedSelect, 'work_lon');
    expect(
      screen.getByText(
        /Column work_lon is already paired with work_lat in geo group "patient_work"/i,
      ),
    ).toBeInTheDocument();
    expect(applyBtn).toBeDisabled();
  });

  it('restricts sibling candidates strictly to Float32, Float64, and Decimal columns and shows guidance when none exist', () => {
    const mixedTypesTable: PolicyTableRule = {
      schema_name: 'dbo',
      table_name: 'Locations',
      columns: [
        { column: 'lat', action: 'geo', classification: 'pii' },
        { column: 'int_col', action: 'keep', classification: 'public' },
        { column: 'str_col', action: 'keep', classification: 'public' },
        { column: 'lon_f32', action: 'keep', classification: 'pii' },
        { column: 'lon_dec', action: 'keep', classification: 'pii' },
      ],
    };
    const mixedTypesCatalog: CatalogTable = {
      id: 'tbl-loc',
      schema_name: 'dbo',
      table_name: 'Locations',
      primary_key: ['int_col'],
      foreign_keys: [],
      columns: [
        {
          id: 'l1',
          ordinal: 0,
          name: 'lat',
          logical_type: 'Float64',
          native_type: 'FLOAT',
          nullable: true,
          is_primary_key: false,
        },
        {
          id: 'l2',
          ordinal: 1,
          name: 'int_col',
          logical_type: 'Int64',
          native_type: 'BIGINT',
          nullable: false,
          is_primary_key: true,
        },
        {
          id: 'l3',
          ordinal: 2,
          name: 'str_col',
          logical_type: 'Utf8',
          native_type: 'VARCHAR',
          nullable: true,
          is_primary_key: false,
        },
        {
          id: 'l4',
          ordinal: 3,
          name: 'lon_f32',
          logical_type: 'Float32',
          native_type: 'REAL',
          nullable: true,
          is_primary_key: false,
        },
        {
          id: 'l5',
          ordinal: 4,
          name: 'lon_dec',
          logical_type: 'Decimal(18,6)',
          native_type: 'DECIMAL(18,6)',
          nullable: true,
          is_primary_key: false,
        },
      ],
    };

    const { unmount } = render(
      <GeoRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="lower-env"
        tableRule={mixedTypesTable}
        columnRule={mixedTypesTable.columns[0] as PolicyColumnRule}
        catalogTable={mixedTypesCatalog}
        editable={true}
        canPreview={false}
        onApplyPair={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const pairedSelect = screen.getByLabelText(/Paired longitude column/i);
    const optionValues = Array.from(pairedSelect.querySelectorAll('option')).map((o) => o.value);
    expect(optionValues).toContain('lon_f32');
    expect(optionValues).toContain('lon_dec');
    expect(optionValues).not.toContain('int_col');
    expect(optionValues).not.toContain('str_col');
    expect(
      screen.getByText(/Only Float32, Float64, and Decimal columns are eligible/i),
    ).toBeInTheDocument();

    unmount();

    // Table with only integer and string siblings shows inline guidance and disables Apply
    const noFloatTable: PolicyTableRule = {
      schema_name: 'dbo',
      table_name: 'LegacyCoords',
      columns: [
        { column: 'lat', action: 'geo', classification: 'pii' },
        { column: 'int_col', action: 'keep', classification: 'public' },
        { column: 'str_col', action: 'keep', classification: 'public' },
      ],
    };
    const noFloatCatalog: CatalogTable = {
      ...mixedTypesCatalog,
      table_name: 'LegacyCoords',
      columns: mixedTypesCatalog.columns.slice(0, 3),
    };

    render(
      <GeoRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="lower-env"
        tableRule={noFloatTable}
        columnRule={noFloatTable.columns[0] as PolicyColumnRule}
        catalogTable={noFloatCatalog}
        editable={true}
        canPreview={false}
        onApplyPair={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(
      screen.getByText(
        /No compatible Float32, Float64, or Decimal sibling columns exist in LegacyCoords/i,
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Apply to both columns/i })).toBeDisabled();
  });

  it('uses workspace tokenization key picker with no hardcoded geo-hmac-v1 default and handles missing keys:read gracefully', async () => {
    const user = userEvent.setup();
    const unconfiguredTable: PolicyTableRule = {
      schema_name: 'dbo',
      table_name: 'Patients',
      columns: [
        { column: 'home_lat', action: 'geo', classification: 'pii' },
        { column: 'home_lon', action: 'keep', classification: 'pii' },
      ],
    };

    const { unmount } = render(
      <GeoRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="prod-analytics"
        tableRule={unconfiguredTable}
        columnRule={unconfiguredTable.columns[0] as PolicyColumnRule}
        catalogTable={patientsCatalog}
        editable={true}
        canPreview={false}
        onApplyPair={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    // Enable consistent mode: key should default to empty (NOT 'geo-hmac-v1')
    const consistentSwitch = screen.getByRole('switch', {
      name: /Consistent \(deterministic HMAC-SHA256\)/i,
    });
    await user.click(consistentSwitch);

    const keySelect = screen.getByLabelText<HTMLSelectElement>(/Tokenization key/i);
    expect(keySelect.value).toBe('');
    expect(
      screen.getByText(/Select a registered tokenization key when consistent deterministic mode/i),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Apply to both columns/i })).toBeDisabled();

    // Only tokenization keys appear (not encryption keys)
    const keyOptionValues = Array.from(keySelect.querySelectorAll('option')).map((o) => o.value);
    expect(keyOptionValues).toContain('patient-hmac-prod-v2');
    expect(keyOptionValues).not.toContain('db-encryption-key');

    // Selecting a registered key clears the error and enables Apply
    await user.selectOptions(keySelect, 'patient-hmac-prod-v2');
    expect(screen.getByRole('button', { name: /Apply to both columns/i })).not.toBeDisabled();

    unmount();

    // Without keys:read permission, existing key renders read-only with explicit permission notice
    mockSessionPermissions(false);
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

    const readOnlyKeyInput = screen.getByLabelText<HTMLInputElement>(/Tokenization key/i);
    expect(readOnlyKeyInput.tagName).toBe('INPUT');
    expect(readOnlyKeyInput.value).toBe('geo-hmac-v1');
    expect(readOnlyKeyInput).toBeDisabled();
    expect(
      screen.getByText(/requires keys:read permission to change tokenization keys/i),
    ).toBeInTheDocument();
  });

  it('never displays Lower-env safe for phi.direct with min_cell_count < 15 in a non-lower-env policy', async () => {
    const user = userEvent.setup();
    const prodTable: PolicyTableRule = {
      schema_name: 'dbo',
      table_name: 'Patients',
      columns: [
        {
          column: 'home_lat',
          action: 'geo',
          classification: 'phi.direct',
          transform_params: {
            role: 'latitude',
            geo_group: 'patient_home',
            grid_size_km: 4.9,
            min_cell_count: 5,
            consistent: false,
            preserve_nulls: true,
          },
        },
        {
          column: 'home_lon',
          action: 'geo',
          classification: 'phi.direct',
          transform_params: {
            role: 'longitude',
            geo_group: 'patient_home',
            grid_size_km: 4.9,
            min_cell_count: 5,
            consistent: false,
            preserve_nulls: true,
          },
        },
      ],
    };

    render(
      <GeoRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="prod-analytics"
        tableRule={prodTable}
        columnRule={prodTable.columns[0] as PolicyColumnRule}
        catalogTable={patientsCatalog}
        editable={true}
        canPreview={false}
        onApplyPair={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.queryByText(/^Lower-env safe:/i)).not.toBeInTheDocument();
    expect(
      screen.getByText(
        /Not lower-env safe: direct PHI columns require at least 15 records per cell in lower-env policies/i,
      ),
    ).toBeInTheDocument();
    // Apply is still allowed in prod
    expect(screen.getByRole('button', { name: /Apply to both columns/i })).not.toBeDisabled();

    // Raising min_cell_count to 15 restores Lower-env safe callout
    const minCellInput = screen.getByLabelText(/Minimum records per cell/i);
    await user.clear(minCellInput);
    await user.type(minCellInput, '15');

    expect(screen.getByText(/^Lower-env safe:/i)).toBeInTheDocument();
  });
});
