import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Database } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';
import type { Connection, SecretRef } from '../api/types';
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

function SectionHarness({
  canManageKeys,
  onUpdate,
}: {
  canManageKeys: boolean;
  onUpdate: (vars: unknown) => void;
}) {
  const keysById = new Map(SAMPLE_KEYS.map((k) => [k.id, k]));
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
    createMutation: { isPending: false, mutate: vi.fn(), mutateAsync: vi.fn() },
    updateMutation: {
      isPending: false,
      mutate: (vars, opts) => {
        onUpdate(vars);
        opts?.onSuccess?.(vars);
      },
      mutateAsync: vi.fn(),
    },
    testMutation: { isPending: false, mutate: vi.fn() },
    testByIdMutation: { isPending: false, mutate: vi.fn() },
  });

  return (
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
        items={[PG_CONNECTION]}
        isLoading={false}
        error={null}
        isFetching={false}
        onRetry={vi.fn()}
        canRegister={true}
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
});
