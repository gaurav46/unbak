import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Database } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';
import type { Connection, ConnectionTestResponse, SecretRef } from '../api/types';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import {
  connectionToForm,
  emptyConnectionForm,
  validateAndBuildConnectionPayload,
} from '../lib/connectorFormState';
import { ConnectionStructuredFields } from './ConnectorFormFields';
import { ConnectorResourceSection } from './ConnectorResourceSection';
import { useConnectorResourceCrud } from './useConnectorResourceCrud';

const PRIMARY_SECRET_ID = '00000000-0000-4000-8013-000000000501';
const MTLS_SECRET_ID = '00000000-0000-4000-8013-000000000502';

const SAMPLE_KEYS: SecretRef[] = [
  {
    id: PRIMARY_SECRET_ID,
    name: 'billing-ro-creds',
    purpose: 'connection_credential',
    kek_id: 'kek-primary-2026',
    storage_backend: 'internal_envelope',
    algorithm: 'AES-256-GCM',
    version: 2,
    created_by: '00000000-0000-4000-8001-000000000005',
    created_at: '2026-11-02T09:46:00Z',
    rotated_at: null,
    used_by: [],
  },
  {
    id: MTLS_SECRET_ID,
    name: 'pg-client-cert',
    purpose: 'tls_client_cert',
    kek_id: 'kek-primary-2026',
    storage_backend: 'internal_envelope',
    algorithm: 'AES-256-GCM',
    version: 2,
    created_by: '00000000-0000-4000-8001-000000000005',
    created_at: '2026-11-02T09:46:00Z',
    rotated_at: null,
    used_by: [],
  },
];

const PG_CONNECTION: Connection = {
  id: '00000000-0000-4000-8001-000000000510',
  name: 'prod-clinical-pg',
  kind: 'postgres',
  config: {
    host: 'pg.synthetic.example',
    port: 5432,
    database: 'clinical_prod',
    sslmode: 'verify-full',
    ca_certificate: '-----BEGIN CERTIFICATE-----\nMAMCAQE=\n-----END CERTIFICATE-----',
    tls_client_secret_id: MTLS_SECRET_ID,
  },
  secret_id: PRIMARY_SECRET_ID,
  ssh_tunnel_secret_id: null,
  created_by: '00000000-0000-4000-8001-000000000005',
  created_at: '2026-11-02T09:46:00Z',
};

const SAMPLE_PROBE_RESULT: ConnectionTestResponse = {
  ok: true,
  status: 'pass',
  total_latency_ms: 24,
  steps: [{ name: 'Config Validation', status: 'pass', message: 'Syntax valid', latency_ms: 24 }],
};

interface PendingProbeControls {
  finishSuccess: (result?: ConnectionTestResponse) => void;
}

function SectionHarness({
  canManageKeys,
  canRegister = true,
  items = [PG_CONNECTION],
  keys = SAMPLE_KEYS,
  selectedItemId,
  getPipelineUsageCount,
  onOpenPipelines,
  isCreating = false,
  isUpdating = false,
  onUpdate,
  onTest = vi.fn(),
  onTestById = vi.fn(),
  onCaptureProbeControls,
  onCaptureRowProbeControls,
}: {
  canManageKeys: boolean;
  canRegister?: boolean;
  items?: readonly Connection[];
  keys?: readonly SecretRef[];
  selectedItemId?: string | null;
  getPipelineUsageCount?: (item: Connection) => number | null | undefined;
  onOpenPipelines?: (item: Connection) => void;
  isCreating?: boolean;
  isUpdating?: boolean;
  onUpdate: (vars: unknown) => void;
  onTest?: (vars: unknown) => void;
  onTestById?: (id: string) => void;
  onCaptureProbeControls?: (controls: PendingProbeControls) => void;
  onCaptureRowProbeControls?: (id: string, controls: PendingProbeControls) => void;
}) {
  const keysById = new Map(keys.map((k) => [k.id, k]));
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  );
  const [isTesting, setIsTesting] = useState(false);
  const [isTestingById, setIsTestingById] = useState(false);

  const crud = useConnectorResourceCrud({
    idPrefix: 'conn',
    emptyForm: emptyConnectionForm,
    itemToForm: connectionToForm,
    validatePayload: (form, opts) => {
      const built = validateAndBuildConnectionPayload(form, { ...opts, keys: SAMPLE_KEYS });
      if (built.error) {
        return { error: built.error, fieldErrors: built.fieldErrors };
      }
      return {
        create: built,
        test: built,
        update: built,
      };
    },
    canReadKeys: true,
    createMutation: { isPending: isCreating, mutate: vi.fn(), mutateAsync: vi.fn() },
    updateMutation: {
      isPending: isUpdating,
      mutate: (vars, opts) => {
        onUpdate(vars);
        opts?.onSuccess?.(vars);
      },
      mutateAsync: vi.fn(),
    },
    testMutation: {
      isPending: isTesting,
      mutate: (vars, opts) => {
        onTest(vars);
        setIsTesting(true);
        onCaptureProbeControls?.({
          finishSuccess: (result = SAMPLE_PROBE_RESULT) => {
            setIsTesting(false);
            opts?.onSuccess?.(result);
            opts?.onSettled?.();
          },
        });
      },
    },
    testByIdMutation: {
      isPending: isTestingById,
      mutate: (id, opts) => {
        onTestById(id);
        setIsTestingById(true);
        const controls: PendingProbeControls = {
          finishSuccess: (result = SAMPLE_PROBE_RESULT) => {
            setIsTestingById(false);
            opts?.onSuccess?.(result);
            opts?.onSettled?.();
          },
        };
        onCaptureProbeControls?.(controls);
        onCaptureRowProbeControls?.(id, controls);
      },
    },
  });

  return (
    <QueryClientProvider client={queryClient}>
      <LiveAnnouncerProvider>
        <ConnectorResourceSection
          headingId="sources-heading"
          title="Source Connections"
          subtitle="Backups and databases unbak reads from"
          headerIcon={Database}
          rowIcon={Database}
          kindBadgeClassName="bg-indigo-50 text-indigo-700"
          configSummaryClassName="text-slate-500"
          resourcePluralLabel="source connections"
          addButtonLabel="Add Source"
          addFormAriaLabel="Register source connection"
          editFormAriaLabel="Edit source connection"
          idPrefix="conn"
          testButtonLabel="Test Connection"
          saveAddButtonLabel="Save Source"
          loadingLabel="Loading…"
          errorTitle="Error"
          emptyState={{
            title: 'None',
            description: 'None',
            readOnlyDescription: 'None',
            actionLabel: 'Add',
            actionVariant: 'primary',
          }}
          items={items}
          isLoading={false}
          error={null}
          isFetching={false}
          onRetry={vi.fn()}
          canRegister={canRegister}
          keysById={keysById}
          crud={crud}
          selectedItemId={selectedItemId}
          getPipelineUsageCount={getPipelineUsageCount}
          onOpenPipelines={onOpenPipelines}
          renderFields={({
            mode,
            idPrefix,
            value,
            onChange,
            fieldErrors,
            baselineSecrets,
            onCreateSecret,
            onCreateSshTunnelSecret,
          }) => (
            <ConnectionStructuredFields
              mode={mode}
              baselineSecrets={baselineSecrets}
              idPrefix={idPrefix}
              value={value}
              onChange={onChange}
              fieldErrors={fieldErrors}
              canReadKeys={true}
              canManageKeys={canManageKeys}
              keys={SAMPLE_KEYS}
              onCreateSecret={onCreateSecret}
              onCreateSshTunnelSecret={onCreateSshTunnelSecret}
            />
          )}
          onRequestDelete={vi.fn()}
          onCreateSecret={vi.fn()}
        />
      </LiveAnnouncerProvider>
    </QueryClientProvider>
  );
}

describe('ConnectorResourceSection', () => {
  it('renders resolved mTLS Secret label and omits raw tls_client_secret_id UUID from configSummary', () => {
    render(<SectionHarness canManageKeys={false} onUpdate={vi.fn()} />);

    expect(screen.getByText(/host=pg\.synthetic\.example/i)).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(MTLS_SECRET_ID, 'i'))).not.toBeInTheDocument();
    expect(screen.queryByText(/tls_client_secret_id/i)).not.toBeInTheDocument();

    expect(screen.getByText('Secret:')).toBeInTheDocument();
    expect(screen.getByText('billing-ro-creds (v2)')).toBeInTheDocument();
    expect(screen.getByText('mTLS Secret:')).toBeInTheDocument();
    expect(screen.getByText('pg-client-cert (v2)')).toBeInTheDocument();
  });

  it('passes editBaselineSecrets to lock protected fields for Operator while saving editable name and database changes', async () => {
    const user = userEvent.setup();
    const onUpdate = vi.fn();

    render(<SectionHarness canManageKeys={false} onUpdate={onUpdate} />);

    await user.click(screen.getByRole('button', { name: 'Edit prod-clinical-pg' }));

    expect(
      screen.getByText(/target, tls, and bastion settings are locked/i).closest('[role="status"]'),
    ).not.toBeNull();
    expect(screen.getByLabelText('Source Kind')).toBeDisabled();
    expect(screen.getByLabelText('Host')).toBeDisabled();
    expect(screen.getByLabelText('Port')).toBeDisabled();
    expect(screen.getByLabelText('SSL Mode')).toBeDisabled();

    const nameInput = screen.getByLabelText('Connection Name');
    const dbInput = screen.getByLabelText('Database');
    expect(nameInput).toBeEnabled();
    expect(dbInput).toBeEnabled();

    await user.clear(nameInput);
    await user.type(nameInput, 'prod-clinical-pg-renamed');
    await user.clear(dbInput);
    await user.type(dbInput, 'clinical_analytics');
    await user.click(screen.getByRole('button', { name: 'Save Changes' }));

    expect(onUpdate).toHaveBeenCalledTimes(1);
    const [callArg] = onUpdate.mock.calls[0] as [
      {
        id: string;
        body: {
          name: string;
          secret_id: string | null;
          config: Record<string, unknown>;
        };
      },
    ];
    expect(callArg.id).toBe(PG_CONNECTION.id);
    expect(callArg.body.name).toBe('prod-clinical-pg-renamed');
    expect(callArg.body.secret_id).toBe(PRIMARY_SECRET_ID);
    expect(callArg.body.config).toMatchObject({
      host: 'pg.synthetic.example',
      port: 5432,
      database: 'clinical_analytics',
      sslmode: 'verify-full',
      tls_client_secret_id: MTLS_SECRET_ID,
    });
  });

  it('keeps focus on the row Test button while probing, blocks duplicate activations, and restores focus on dismiss', async () => {
    const user = userEvent.setup();
    const onTestById = vi.fn();
    let controls: PendingProbeControls | null = null;

    render(
      <SectionHarness
        canManageKeys={true}
        onUpdate={vi.fn()}
        onTestById={onTestById}
        onCaptureProbeControls={(next) => {
          controls = next;
        }}
      />,
    );

    const rowTestButton = screen.getByRole('button', { name: 'Test prod-clinical-pg' });
    rowTestButton.focus();
    await user.keyboard('{Enter}');

    expect(onTestById).toHaveBeenCalledTimes(1);
    expect(rowTestButton).toHaveFocus();
    expect(rowTestButton).toHaveAttribute('aria-disabled', 'true');
    expect(rowTestButton).toHaveAttribute('aria-busy', 'true');
    expect(rowTestButton).not.toBeDisabled();

    await user.keyboard('{Enter}');
    await user.click(rowTestButton);
    expect(onTestById).toHaveBeenCalledTimes(1);

    act(() => {
      controls?.finishSuccess();
    });

    expect(rowTestButton).not.toHaveAttribute('aria-disabled');
    expect(rowTestButton).not.toHaveAttribute('aria-busy');

    await user.click(screen.getByRole('button', { name: /dismiss test result/i }));
    expect(rowTestButton).toHaveFocus();
  });

  it('keeps focus on the edit-form Test Connection button while probing, blocks duplicates, and restores focus on dismiss', async () => {
    const user = userEvent.setup();
    const onTest = vi.fn();
    let controls: PendingProbeControls | null = null;

    render(
      <SectionHarness
        canManageKeys={true}
        onUpdate={vi.fn()}
        onTest={onTest}
        onCaptureProbeControls={(next) => {
          controls = next;
        }}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Edit prod-clinical-pg' }));
    const editTestButton = screen.getByRole('button', { name: 'Test Connection' });
    editTestButton.focus();
    await user.keyboard('{Enter}');

    expect(onTest).toHaveBeenCalledTimes(1);
    expect(editTestButton).toHaveFocus();
    expect(editTestButton).toHaveAttribute('aria-disabled', 'true');
    expect(editTestButton).toHaveAttribute('aria-busy', 'true');
    expect(editTestButton).not.toBeDisabled();

    await user.keyboard('{Enter}');
    await user.click(editTestButton);
    expect(onTest).toHaveBeenCalledTimes(1);

    act(() => {
      controls?.finishSuccess();
    });

    expect(editTestButton).not.toHaveAttribute('aria-disabled');
    expect(editTestButton).not.toHaveAttribute('aria-busy');

    await user.click(screen.getByRole('button', { name: /dismiss test result/i }));
    expect(editTestButton).toHaveFocus();
  });

  it('keeps focus on the add-form Test Connection button while probing, blocks duplicates, and restores focus on dismiss', async () => {
    const user = userEvent.setup();
    const onTest = vi.fn();
    let controls: PendingProbeControls | null = null;

    render(
      <SectionHarness
        canManageKeys={true}
        onUpdate={vi.fn()}
        onTest={onTest}
        onCaptureProbeControls={(next) => {
          controls = next;
        }}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Add Source' }));
    const uriInput = screen.getByLabelText(/backup uri/i);
    await user.click(uriInput);
    await user.paste('/backups/factory_full.bak');

    const addTestButton = screen.getByRole('button', { name: 'Test Connection' });
    addTestButton.focus();
    await user.keyboard('{Enter}');

    expect(onTest).toHaveBeenCalledTimes(1);
    expect(addTestButton).toHaveFocus();
    expect(addTestButton).toHaveAttribute('aria-disabled', 'true');
    expect(addTestButton).toHaveAttribute('aria-busy', 'true');
    expect(addTestButton).not.toBeDisabled();

    await user.keyboard('{Enter}');
    await user.click(addTestButton);
    expect(onTest).toHaveBeenCalledTimes(1);

    act(() => {
      controls?.finishSuccess();
    });

    expect(addTestButton).not.toHaveAttribute('aria-disabled');
    expect(addTestButton).not.toHaveAttribute('aria-busy');

    await user.click(screen.getByRole('button', { name: /dismiss test result/i }));
    expect(addTestButton).toHaveFocus();
  });

  it('preserves native disabled and disabledReason for read-only users, sample connectors, and sibling mutations', async () => {
    const user = userEvent.setup();
    const sampleConnection: Connection = {
      ...PG_CONNECTION,
      id: '00000000-0000-4000-8001-000000000511',
      name: 'sample-clinical-pg',
      is_sample: true,
    };

    const { rerender } = render(
      <SectionHarness
        canManageKeys={false}
        canRegister={false}
        items={[PG_CONNECTION]}
        onUpdate={vi.fn()}
      />,
    );

    const readOnlyRowTest = screen.getByRole('button', { name: 'Test prod-clinical-pg' });
    expect(readOnlyRowTest).toHaveAttribute('aria-disabled', 'true');
    expect(readOnlyRowTest).toHaveAccessibleDescription(
      'Testing source connections requires the Operator or Admin role.',
    );

    rerender(
      <SectionHarness
        canManageKeys={true}
        canRegister={true}
        items={[sampleConnection]}
        onUpdate={vi.fn()}
      />,
    );

    const sampleRowTest = screen.getByRole('button', { name: 'Test sample-clinical-pg' });
    expect(sampleRowTest).toHaveAttribute('aria-disabled', 'true');
    expect(sampleRowTest).toHaveAccessibleDescription(
      'Synthetic sample connectors use local fixtures and cannot run live probes.',
    );

    await user.click(screen.getByRole('button', { name: 'Edit sample-clinical-pg' }));
    const sampleEditTest = screen.getByRole('button', { name: 'Test Connection' });
    expect(sampleEditTest).toHaveAttribute('aria-disabled', 'true');
    expect(sampleEditTest).toHaveAccessibleDescription(
      'Synthetic sample connectors use local fixtures and cannot run live probes.',
    );

    rerender(
      <SectionHarness
        canManageKeys={true}
        canRegister={true}
        items={[PG_CONNECTION]}
        isUpdating={true}
        isCreating={true}
        onUpdate={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Edit prod-clinical-pg' }));
    expect(screen.getByRole('button', { name: 'Test Connection' })).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Add Source' }));
    const testButtons = screen.getAllByRole('button', { name: 'Test Connection' });
    expect(testButtons).toHaveLength(2);
    testButtons.forEach((btn) => {
      expect(btn).toBeDisabled();
    });
  });

  it('filters connectors by search text (name, kind, config) and kind pills, and resets filters from empty state', async () => {
    const user = userEvent.setup();
    const bakConnection: Connection = {
      id: '00000000-0000-4000-8001-000000000512',
      name: 'billing-bak-archive',
      kind: 'mssql-bak',
      config: { uri: 's3://synthetic-backups/billing-nightly.bak' },
      secret_id: null,
      ssh_tunnel_secret_id: null,
      created_by: '00000000-0000-4000-8001-000000000005',
      created_at: '2026-11-02T09:46:00Z',
    };
    const stagingPgConnection: Connection = {
      id: '00000000-0000-4000-8001-000000000513',
      name: 'staging-crm-pg',
      kind: 'postgres',
      config: { host: 'crm-staging.synthetic.example', port: 5432, database: 'crm_stage' },
      secret_id: null,
      ssh_tunnel_secret_id: null,
      created_by: '00000000-0000-4000-8001-000000000005',
      created_at: '2026-11-02T09:46:00Z',
    };

    render(
      <SectionHarness
        canManageKeys={true}
        items={[PG_CONNECTION, bakConnection, stagingPgConnection]}
        onUpdate={vi.fn()}
      />,
    );

    const searchInput = screen.getByRole('searchbox', { name: /search source connections/i });
    const kindGroup = screen.getByRole('group', { name: /filter source connections by kind/i });
    const allPill = screen.getByRole('button', { name: /^all$/i });
    const pgPill = screen.getByRole('button', { name: /^postgres$/i });
    const bakPill = screen.getByRole('button', { name: /^mssql-bak$/i });

    expect(kindGroup).toBeInTheDocument();
    expect(allPill).toHaveAttribute('aria-pressed', 'true');
    expect(pgPill).toHaveAttribute('aria-pressed', 'false');

    // Filter by kind pill
    await user.click(bakPill);
    expect(bakPill).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('billing-bak-archive')).toBeInTheDocument();
    expect(screen.queryByText('prod-clinical-pg')).not.toBeInTheDocument();
    expect(screen.queryByText('staging-crm-pg')).not.toBeInTheDocument();

    // Switch back to All and match by configSummary (case-insensitive)
    await user.click(allPill);
    await user.type(searchInput, 'CRM_STAGE');
    expect(screen.getByText('staging-crm-pg')).toBeInTheDocument();
    expect(screen.queryByText('prod-clinical-pg')).not.toBeInTheDocument();
    expect(screen.queryByText('billing-bak-archive')).not.toBeInTheDocument();

    // Zero-match filtered empty state with Clear filters button
    await user.clear(searchInput);
    await user.type(searchInput, 'nonexistent-connector');
    expect(screen.getByText(/no source connections match the current filter/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /clear filters/i }));
    expect(searchInput).toHaveValue('');
    expect(searchInput).toHaveFocus();
    expect(screen.getByText('prod-clinical-pg')).toBeInTheDocument();
    expect(screen.getByText('billing-bak-archive')).toBeInTheDocument();
    expect(screen.getByText('staging-crm-pg')).toBeInTheDocument();
  });

  it('keeps selectedItemId and actively edited rows visible even when filters do not match them', async () => {
    const user = userEvent.setup();
    const bakConnection: Connection = {
      id: '00000000-0000-4000-8001-000000000514',
      name: 'billing-bak-archive',
      kind: 'mssql-bak',
      config: { uri: 's3://synthetic-backups/billing-nightly.bak' },
      secret_id: null,
      ssh_tunnel_secret_id: null,
      created_by: '00000000-0000-4000-8001-000000000005',
      created_at: '2026-11-02T09:46:00Z',
    };

    render(
      <SectionHarness
        canManageKeys={true}
        items={[PG_CONNECTION, bakConnection]}
        selectedItemId={bakConnection.id}
        onUpdate={vi.fn()}
      />,
    );

    // Open inline edit on PG_CONNECTION, then apply a search filter that matches neither.
    await user.click(screen.getByRole('button', { name: 'Edit prod-clinical-pg' }));
    const searchInput = screen.getByRole('searchbox', { name: /search source connections/i });
    await user.type(searchInput, 'zzz-no-match');

    // Both the deep-linked selectedItemId and actively edited row remain visible.
    expect(screen.getByText('billing-bak-archive')).toBeInTheDocument();
    expect(screen.getByText('prod-clinical-pg')).toBeInTheDocument();
    expect(
      screen.getByRole('form', { name: /edit source connection prod-clinical-pg/i }),
    ).toBeInTheDocument();
  });

  it('renders pipeline usage badges (N pipelines, 1 pipeline, Unused) and invokes onOpenPipelines on click', async () => {
    const user = userEvent.setup();
    const onOpenPipelines = vi.fn();
    const bakConnection: Connection = {
      id: '00000000-0000-4000-8001-000000000515',
      name: 'billing-bak-archive',
      kind: 'mssql-bak',
      config: { uri: 's3://synthetic-backups/billing-nightly.bak' },
      secret_id: null,
      ssh_tunnel_secret_id: null,
      created_by: '00000000-0000-4000-8001-000000000005',
      created_at: '2026-11-02T09:46:00Z',
    };
    const unusedConnection: Connection = {
      id: '00000000-0000-4000-8001-000000000516',
      name: 'staging-crm-pg',
      kind: 'postgres',
      config: { host: 'crm.synthetic.example', port: 5432, database: 'crm' },
      secret_id: null,
      ssh_tunnel_secret_id: null,
      created_by: '00000000-0000-4000-8001-000000000005',
      created_at: '2026-11-02T09:46:00Z',
    };
    const counts = new Map<string, number>([
      [PG_CONNECTION.id, 3],
      [bakConnection.id, 1],
      [unusedConnection.id, 0],
    ]);

    render(
      <SectionHarness
        canManageKeys={true}
        items={[PG_CONNECTION, bakConnection, unusedConnection]}
        getPipelineUsageCount={(item) => counts.get(item.id)}
        onOpenPipelines={onOpenPipelines}
        onUpdate={vi.fn()}
      />,
    );

    const multiBadge = screen.getByRole('button', {
      name: /view 3 pipelines using prod-clinical-pg/i,
    });
    expect(multiBadge).toHaveTextContent('3 pipelines');
    await user.click(multiBadge);
    expect(onOpenPipelines).toHaveBeenCalledWith(PG_CONNECTION);

    const singleBadge = screen.getByRole('button', {
      name: /view 1 pipeline using billing-bak-archive/i,
    });
    expect(singleBadge).toHaveTextContent('1 pipeline');

    expect(screen.getByText('Unused')).toBeInTheDocument();
  });

  it('disables Add Cancel during add probe and isCreating, isolates Edit controls, and discards stale probe on field edit', async () => {
    const user = userEvent.setup();
    let controls: PendingProbeControls | null = null;

    const { rerender } = render(
      <SectionHarness
        canManageKeys={true}
        onUpdate={vi.fn()}
        onCaptureProbeControls={(next) => {
          controls = next;
        }}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Add Source' }));
    await user.click(screen.getByRole('button', { name: 'Edit prod-clinical-pg' }));

    const addForm = screen.getByRole('form', { name: 'Register source connection' });
    const editForm = screen.getByRole('form', {
      name: 'Edit source connection prod-clinical-pg',
    });

    const uriInput = within(addForm).getByLabelText(/backup uri/i);
    await user.click(uriInput);
    await user.paste('/backups/factory_full.bak');

    const addCancel = within(addForm).getByRole('button', { name: 'Cancel' });
    const editCancel = within(editForm).getByRole('button', { name: 'Cancel' });
    const addTestBtn = within(addForm).getByRole('button', { name: 'Test Connection' });
    const editTestBtn = within(editForm).getByRole('button', { name: 'Test Connection' });
    const saveAddBtn = within(addForm).getByRole('button', { name: 'Save Source' });
    const saveEditBtn = within(editForm).getByRole('button', { name: 'Save Changes' });

    expect(addCancel).toBeEnabled();
    expect(editCancel).toBeEnabled();

    await user.click(addTestBtn);

    // Add form controls reflect active add probe, while Edit form controls stay enabled.
    expect(addCancel).toBeDisabled();
    expect(saveAddBtn).toBeDisabled();
    expect(addTestBtn).toHaveAttribute('aria-busy', 'true');
    expect(editCancel).toBeEnabled();
    expect(saveEditBtn).toBeEnabled();
    expect(editTestBtn).not.toHaveAttribute('aria-busy');

    // Editing the Backup URI mid-probe re-enables Add Cancel and discards the stale probe result.
    await user.click(uriInput);
    await user.paste('_v2');
    expect(addCancel).toBeEnabled();
    expect(addTestBtn).not.toHaveAttribute('aria-busy');

    act(() => {
      controls?.finishSuccess();
    });
    expect(screen.queryByRole('button', { name: /dismiss test result/i })).not.toBeInTheDocument();

    // When isCreating is true, Add Cancel is disabled.
    rerender(
      <SectionHarness
        canManageKeys={true}
        isCreating={true}
        onUpdate={vi.fn()}
        onCaptureProbeControls={(next) => {
          controls = next;
        }}
      />,
    );
    expect(within(addForm).getByRole('button', { name: 'Cancel' })).toBeDisabled();
  });

  it('tracks independent row spinners and isolated results across concurrent row probes', async () => {
    const user = userEvent.setup();
    const onTestById = vi.fn();
    const rowControls = new Map<string, PendingProbeControls>();
    const secondConnection: Connection = {
      ...PG_CONNECTION,
      id: '00000000-0000-4000-8001-000000000517',
      name: 'staging-crm-pg',
    };

    render(
      <SectionHarness
        canManageKeys={true}
        items={[PG_CONNECTION, secondConnection]}
        onUpdate={vi.fn()}
        onTestById={onTestById}
        onCaptureRowProbeControls={(id, ctrl) => {
          rowControls.set(id, ctrl);
        }}
      />,
    );

    const testRowA = screen.getByRole('button', { name: 'Test prod-clinical-pg' });
    const testRowB = screen.getByRole('button', { name: 'Test staging-crm-pg' });

    await user.click(testRowA);
    await user.click(testRowB);

    expect(onTestById).toHaveBeenCalledTimes(2);
    expect(testRowA).toHaveAttribute('aria-busy', 'true');
    expect(testRowA).toHaveAttribute('aria-disabled', 'true');
    expect(testRowB).toHaveAttribute('aria-busy', 'true');
    expect(testRowB).toHaveAttribute('aria-disabled', 'true');

    // Duplicate click on row A while pending is ignored.
    await user.click(testRowA);
    expect(onTestById).toHaveBeenCalledTimes(2);

    // Resolve row B first: row B completes while row A remains busy.
    act(() => {
      rowControls.get(secondConnection.id)?.finishSuccess({
        ok: true,
        status: 'pass',
        total_latency_ms: 18,
        steps: [{ name: 'Staging Check', status: 'pass', message: 'Staging ok', latency_ms: 18 }],
      });
    });
    expect(testRowB).not.toHaveAttribute('aria-busy');
    expect(testRowA).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByText(/Staging ok/)).toBeInTheDocument();

    // Resolve row A: row A clears busy and renders its own result alongside row B.
    act(() => {
      rowControls.get(PG_CONNECTION.id)?.finishSuccess({
        ok: true,
        status: 'pass',
        total_latency_ms: 33,
        steps: [{ name: 'Prod Check', status: 'pass', message: 'Prod ok', latency_ms: 33 }],
      });
    });
    expect(testRowA).not.toHaveAttribute('aria-busy');
    expect(screen.getByText(/Prod ok/)).toBeInTheDocument();
    expect(screen.getByText(/Staging ok/)).toBeInTheDocument();
  });

  it('announces filtered connector counts, zero-match empty state, and clear actions without announcing on mount', async () => {
    const user = userEvent.setup();
    const mssqlConnection: Connection = {
      ...PG_CONNECTION,
      id: '22222222-2222-4222-8222-222222222222',
      name: 'prod-billing-bak',
      kind: 'mssql_bak',
      config: { path: '/backups/billing.bak' },
    };

    render(
      <SectionHarness
        canManageKeys={true}
        items={[PG_CONNECTION, mssqlConnection]}
        onUpdate={vi.fn()}
      />,
    );

    const announcer = screen.getByTestId('live-announcer');
    expect(announcer).toHaveTextContent('');

    // Clicking a kind chip announces immediately.
    await user.click(screen.getByRole('button', { name: 'mssql_bak' }));
    expect(announcer).toHaveTextContent('Showing 1 of 2 source connections.');

    // Typing a zero-match query announces the empty state after debounce without moving focus.
    const searchInput = screen.getByRole('searchbox', { name: 'Search source connections' });
    await user.type(searchInput, 'no-such-connector');
    expect(searchInput).toHaveFocus();
    await waitFor(() => {
      expect(announcer).toHaveTextContent('No source connections match the current filter.');
    });

    // Clicking Clear filters immediately announces restored count and returns focus to search.
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(announcer).toHaveTextContent('Showing 2 of 2 source connections.');
    expect(searchInput).toHaveFocus();
  });

  it('disables Save Changes and blocks submission while an edit form custom worker zone draft is invalid', async () => {
    const user = userEvent.setup();
    const onUpdate = vi.fn().mockResolvedValue({});

    render(<SectionHarness canManageKeys={true} items={[PG_CONNECTION]} onUpdate={onUpdate} />);

    await user.click(screen.getByRole('button', { name: 'Edit prod-clinical-pg' }));
    const editForm = screen.getByRole('form', { name: /edit source connection/i });
    const zoneSelect = within(editForm).getByTestId(
      `edit-conn-${PG_CONNECTION.id}-worker-zone-select`,
    );
    await user.selectOptions(zoneSelect, '__custom__');

    const customInput = within(editForm).getByTestId(
      `edit-conn-${PG_CONNECTION.id}-worker-zone-custom-input`,
    );
    await user.type(customInput, 'EU_Central');

    const saveBtn = within(editForm).getByRole('button', { name: /save changes/i });
    expect(saveBtn).toHaveAttribute('aria-disabled', 'true');
    expect(saveBtn).toHaveAccessibleDescription(/use lowercase letters, digits, and hyphens/i);

    // Programmatic form submission is also blocked and focuses the invalid custom input.
    fireEvent.submit(editForm);
    expect(onUpdate).not.toHaveBeenCalled();
    expect(customInput).toHaveFocus();

    // Switching back to Default clears the error and re-enables submission.
    await user.selectOptions(zoneSelect, '');
    expect(saveBtn).not.toHaveAttribute('aria-disabled');
    expect(saveBtn).toBeEnabled();
  });

  it('displays backend provenance badges for primary, mTLS, and SSH tunnel secrets on connector resource cards', () => {
    const sshSecretId = '00000000-0000-4000-8013-000000000503';
    const externalKeys: SecretRef[] = [
      {
        ...SAMPLE_KEYS[0]!,
        name: 'aws-billing-creds',
        storage_backend: 'aws_secrets_manager',
        external_ref: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:prod/billing-ro',
      },
      {
        ...SAMPLE_KEYS[1]!,
        name: 'azure-pg-client-cert',
        storage_backend: 'azure_key_vault',
        external_ref: 'https://clinical-kv.vault.azure.net/secrets/pg-client-cert',
      },
      {
        id: sshSecretId,
        name: 'vault-bastion-ssh',
        purpose: 'ssh_tunnel_credential',
        kek_id: '',
        storage_backend: 'hashicorp_vault',
        external_ref: 'secret/data/unbak/bastion#private_key',
        algorithm: 'EXTERNAL',
        version: 4,
        created_by: null,
        created_at: '2026-11-02T09:46:00Z',
        rotated_at: null,
        used_by: [],
      },
    ];
    const connWithAllSecrets: Connection = {
      ...PG_CONNECTION,
      ssh_tunnel_secret_id: sshSecretId,
    };

    render(
      <SectionHarness
        canManageKeys={false}
        items={[connWithAllSecrets]}
        keys={externalKeys}
        onUpdate={vi.fn()}
      />,
    );

    const secretRow = screen.getByText('Secret:').closest('div');
    expect(secretRow).toHaveTextContent('aws-billing-creds (v2)');
    expect(secretRow).toHaveTextContent('AWS Secrets Manager');

    const mtlsRow = screen.getByText('mTLS Secret:').closest('div');
    expect(mtlsRow).toHaveTextContent('azure-pg-client-cert (v2)');
    expect(mtlsRow).toHaveTextContent('Azure Key Vault');

    const sshRow = screen.getByText('SSH Tunnel Secret:').closest('div');
    expect(sshRow).toHaveTextContent('vault-bastion-ssh (v4)');
    expect(sshRow).toHaveTextContent('HashiCorp Vault');
  });
});
