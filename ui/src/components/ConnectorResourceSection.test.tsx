import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Database } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';
import type { Connection, ConnectionTestResponse, SecretRef } from '../api/types';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import {
  ConnectionStructuredFields,
  connectionToForm,
  emptyConnectionForm,
  validateAndBuildConnectionPayload,
} from './ConnectorFormFields';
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
  isCreating = false,
  isUpdating = false,
  onUpdate,
  onTest = vi.fn(),
  onTestById = vi.fn(),
  onCaptureProbeControls,
}: {
  canManageKeys: boolean;
  canRegister?: boolean;
  items?: readonly Connection[];
  isCreating?: boolean;
  isUpdating?: boolean;
  onUpdate: (vars: unknown) => void;
  onTest?: (vars: unknown) => void;
  onTestById?: (id: string) => void;
  onCaptureProbeControls?: (controls: PendingProbeControls) => void;
}) {
  const keysById = new Map(SAMPLE_KEYS.map((k) => [k.id, k]));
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
        onCaptureProbeControls?.({
          finishSuccess: (result = SAMPLE_PROBE_RESULT) => {
            setIsTestingById(false);
            opts?.onSuccess?.(result);
            opts?.onSettled?.();
          },
        });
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
    expect(readOnlyRowTest).toBeDisabled();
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
    expect(sampleRowTest).toBeDisabled();
    expect(sampleRowTest).toHaveAccessibleDescription(
      'Synthetic sample connectors use local fixtures and cannot run live probes.',
    );

    await user.click(screen.getByRole('button', { name: 'Edit sample-clinical-pg' }));
    const sampleEditTest = screen.getByRole('button', { name: 'Test Connection' });
    expect(sampleEditTest).toBeDisabled();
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
});
