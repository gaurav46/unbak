import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PipelineDeadLetterPolicySection,
  createDeadLetterPolicyDraft,
  serializeDeadLetterPolicy,
  validateDeadLetterPolicyDraft,
  type DeadLetterPolicyDraft,
} from './PipelineDeadLetterPolicySection';

const mockHasPermission = vi.fn<(permission: string) => boolean>();
const mockUseKeys = vi.fn<(...args: unknown[]) => unknown>();
const mockUseKeyMetadata = vi.fn<(...args: unknown[]) => unknown>();

vi.mock('../context/SessionContext', () => ({
  useSession: () => ({
    hasPermission: mockHasPermission,
  }),
}));

vi.mock('../api/hooks', () => ({
  useKeys: (...args: unknown[]) => mockUseKeys(...args),
  useKeyMetadata: (...args: unknown[]) => mockUseKeyMetadata(...args),
}));

function Harness({
  initialDraft = createDeadLetterPolicyDraft(null),
  onDraftChange,
}: {
  initialDraft?: DeadLetterPolicyDraft;
  onDraftChange?: (draft: DeadLetterPolicyDraft) => void;
}) {
  const [draft, setDraft] = useState<DeadLetterPolicyDraft>(initialDraft);
  const validation = validateDeadLetterPolicyDraft(draft);
  return (
    <PipelineDeadLetterPolicySection
      idPrefix="test"
      draft={draft}
      validation={validation}
      onChange={(patch) => {
        setDraft((prev) => {
          const next = { ...prev, ...patch };
          onDraftChange?.(next);
          return next;
        });
      }}
    />
  );
}

describe('validateDeadLetterPolicyDraft', () => {
  it('always validates fail_partition mode without requiring quarantine fields', () => {
    const draft = createDeadLetterPolicyDraft(null);
    const validation = validateDeadLetterPolicyDraft(draft);
    expect(validation.error).toBeNull();
  });

  it('requires both uri_prefix and encryption_key_id in quarantine_continue mode', () => {
    const draft: DeadLetterPolicyDraft = {
      ...createDeadLetterPolicyDraft(null),
      mode: 'quarantine_continue',
    };
    const validation = validateDeadLetterPolicyDraft(draft);
    expect(validation.uriPrefixError).toMatch(/required/i);
    expect(validation.encryptionKeyIdError).toMatch(/required/i);
    expect(validation.error).not.toBeNull();
  });

  it('accepts valid s3, gs, az, abfs, and abfss URI prefixes and rejects invalid URIs', () => {
    const validUris = [
      's3://prod-unbak-dlq/orders/',
      'gs://clinical-dlq-prod/unbak',
      'az://dlq-container/orders',
      'abfs://dlq-container@unbakstorage01.dfs.core.windows.net/orders',
      'abfss://dlq-container@unbakstorage01.blob.core.windows.net:443/orders/',
    ];
    for (const uri of validUris) {
      const v = validateDeadLetterPolicyDraft({
        ...createDeadLetterPolicyDraft(null),
        mode: 'quarantine_continue',
        uriPrefixInput: uri,
        encryptionKeyIdInput: 'kms-dlq-prod',
      });
      expect(v.uriPrefixError, uri).toBeNull();
      expect(v.error, uri).toBeNull();
    }

    const invalidUris = [
      'file:///tmp/dlq',
      'https://example.com/dlq',
      's3://bucket/path?foo=bar',
      's3://bucket/path#frag',
      's3://bucket/path\\evil',
      's3://bucket/../escape',
      's3://bucket/path with spaces',
      's3://bucket/path\u0007bell',
      's3://-invalid-bucket/prefix',
      's3://user@bucket/prefix',
      'az://user@container/prefix',
      'abfss://container@BAD_ACCOUNT.dfs.core.windows.net/prefix',
    ];
    for (const uri of invalidUris) {
      const v = validateDeadLetterPolicyDraft({
        ...createDeadLetterPolicyDraft(null),
        mode: 'quarantine_continue',
        uriPrefixInput: uri,
        encryptionKeyIdInput: 'kms-dlq-prod',
      });
      expect(v.uriPrefixError, uri).not.toBeNull();
    }
  });

  it('validates encryption_key_id, encryption_key_version, max_rejected_rows_per_partition, and allowed_columns', () => {
    const base: DeadLetterPolicyDraft = {
      ...createDeadLetterPolicyDraft(null),
      mode: 'quarantine_continue',
      uriPrefixInput: 's3://prod-unbak-dlq/orders/',
      encryptionKeyIdInput: 'kms-dlq-prod',
    };

    expect(
      validateDeadLetterPolicyDraft({ ...base, encryptionKeyIdInput: 'bad key/id' })
        .encryptionKeyIdError,
    ).toMatch(/safe ASCII/i);

    expect(
      validateDeadLetterPolicyDraft({ ...base, encryptionKeyVersionInput: '0' })
        .encryptionKeyVersionError,
    ).toMatch(/>= 1/i);

    expect(
      validateDeadLetterPolicyDraft({ ...base, maxRejectedRowsInput: '0' }).maxRejectedRowsError,
    ).toMatch(/1 and 1,000,000/i);

    expect(
      validateDeadLetterPolicyDraft({ ...base, maxRejectedRowsInput: '1000001' })
        .maxRejectedRowsError,
    ).toMatch(/1 and 1,000,000/i);

    expect(
      validateDeadLetterPolicyDraft({ ...base, allowedColumns: ['_unbak_run_id'] })
        .allowedColumnsError,
    ).toMatch(/_unbak_\*/i);

    expect(
      validateDeadLetterPolicyDraft({ ...base, allowedColumnInput: '_UNBAK_ROW' })
        .allowedColumnsError,
    ).toMatch(/_unbak_\*/i);

    expect(
      validateDeadLetterPolicyDraft({
        ...base,
        allowedColumns: Array.from({ length: 129 }, (_, i) => `col_${i}`),
      }).allowedColumnsError,
    ).toMatch(/128/);

    const valid = validateDeadLetterPolicyDraft({
      ...base,
      encryptionKeyVersionInput: '3',
      maxRejectedRowsInput: '',
      allowedColumns: ['order_id', 'ORDER_ID', 'customer_id'],
    });
    expect(valid.error).toBeNull();
    expect(
      serializeDeadLetterPolicy(
        {
          ...base,
          encryptionKeyVersionInput: '3',
          maxRejectedRowsInput: '',
          allowedColumns: ['order_id', 'ORDER_ID', 'customer_id'],
        },
        valid,
      ),
    ).toEqual({
      mode: 'quarantine_continue',
      uri_prefix: 's3://prod-unbak-dlq/orders/',
      encryption_key_id: 'kms-dlq-prod',
      encryption_key_version: 3,
      max_rejected_rows_per_partition: 500,
      allowed_columns: ['order_id', 'customer_id'],
    });
  });
});

describe('PipelineDeadLetterPolicySection', () => {
  beforeEach(() => {
    mockHasPermission.mockReset();
    mockUseKeys.mockReset();
    mockUseKeyMetadata.mockReset();
    mockHasPermission.mockImplementation((perm) => perm === 'keys:read');
    mockUseKeys.mockReturnValue({
      data: [
        {
          id: 'key-1',
          name: 'kms-dlq-prod',
          kek_id: 'dlq-kek',
          version: 3,
          purpose: 'tokenization',
        },
        {
          id: 'key-2',
          name: 'kms-dlq-staging',
          kek_id: 'dlq-kek-staging',
          version: 1,
          purpose: 'tokenization',
        },
      ],
      isLoading: false,
      error: null,
    });
    mockUseKeyMetadata.mockReturnValue({
      data: { active_kek_id: 'server-kek-v1', external_backends: [] },
      isLoading: false,
      error: null,
    });
  });

  it('defaults to Fail partition and discloses quarantine fields when switched to Quarantine & continue', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    expect(screen.getByRole('button', { name: 'Fail partition' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.queryByLabelText(/object-store uri prefix/i)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Quarantine & continue' }));

    expect(screen.getByRole('button', { name: 'Quarantine & continue' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByLabelText(/object-store uri prefix/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/^encryption key$/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/key version/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/max rejected rows per partition/i)).toHaveValue(500);
    expect(screen.getByLabelText(/allowed columns/i)).toBeInTheDocument();

    // Key selector shows active KEK ID and deduplicated non-empty key.kek_id values (never SecretRef.name)
    const keySelect = screen.getByLabelText(/^encryption key$/i);
    expect(keySelect.tagName).toBe('SELECT');
    expect(screen.getByRole('option', { name: 'server-kek-v1 (active KEK)' })).toHaveValue(
      'server-kek-v1',
    );
    expect(screen.getByRole('option', { name: 'dlq-kek' })).toHaveValue('dlq-kek');
    expect(screen.getByRole('option', { name: 'dlq-kek-staging' })).toHaveValue('dlq-kek-staging');
    expect(screen.queryByRole('option', { name: /kms-dlq-prod/i })).not.toBeInTheDocument();
  });

  it('handles keyMetadataQuery.error for keys:manage-only users by falling back to manual input with error hint', async () => {
    mockHasPermission.mockImplementation((perm) => perm === 'keys:manage');
    mockUseKeys.mockReturnValue({ data: undefined, isLoading: false, error: null });
    mockUseKeyMetadata.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error('metadata unavailable'),
    });

    const user = userEvent.setup();
    render(<Harness />);

    await user.click(screen.getByRole('button', { name: 'Quarantine & continue' }));

    const keyInput = screen.getByLabelText(/^encryption key$/i);
    expect(keyInput.tagName).toBe('INPUT');
    expect(
      screen.getByText(/could not load active kek metadata; enter a key id directly/i),
    ).toBeInTheDocument();
  });

  it('keeps a valid active_kek_id selectable when only keysQuery fails', async () => {
    mockUseKeys.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error('key list unavailable'),
    });
    mockUseKeyMetadata.mockReturnValue({
      data: { active_kek_id: 'server-kek-v1', external_backends: [] },
      isLoading: false,
      error: null,
    });

    const user = userEvent.setup();
    render(<Harness />);

    await user.click(screen.getByRole('button', { name: 'Quarantine & continue' }));

    const keySelect = screen.getByLabelText(/^encryption key$/i);
    expect(keySelect.tagName).toBe('SELECT');
    expect(screen.getByRole('option', { name: 'server-kek-v1 (active KEK)' })).toHaveValue(
      'server-kek-v1',
    );
    expect(
      screen.getByText(/showing active kek; full key list could not be loaded/i),
    ).toBeInTheDocument();

    // Switching to manual input still offers "Choose from list" since active_kek_id is available
    await user.selectOptions(keySelect, '__custom_key_id__');
    expect(screen.getByLabelText(/^encryption key$/i).tagName).toBe('INPUT');
    await user.click(screen.getByRole('button', { name: /choose from list/i }));
    expect(screen.getByLabelText(/^encryption key$/i).tagName).toBe('SELECT');
  });

  it('falls back to a validated text input when the user lacks keys:read permission', async () => {
    mockHasPermission.mockReturnValue(false);
    mockUseKeys.mockReturnValue({ data: undefined, isLoading: false, error: null });
    mockUseKeyMetadata.mockReturnValue({ data: undefined, isLoading: false, error: null });

    const user = userEvent.setup();
    render(<Harness />);

    await user.click(screen.getByRole('button', { name: 'Quarantine & continue' }));

    const keyInput = screen.getByLabelText(/^encryption key$/i);
    expect(keyInput.tagName).toBe('INPUT');
    await user.type(keyInput, 'approved-dlq-key');
    expect(keyInput).toHaveValue('approved-dlq-key');
    expect(screen.queryByText(/encryption key is required/i)).not.toBeInTheDocument();
  });

  it('supports adding and removing allowed column chips and flags reserved _unbak_* columns inline', async () => {
    const user = userEvent.setup();
    render(
      <Harness
        initialDraft={{
          ...createDeadLetterPolicyDraft(null),
          mode: 'quarantine_continue',
          uriPrefixInput: 's3://prod-unbak-dlq/orders/',
          encryptionKeyIdInput: 'kms-dlq-prod',
        }}
      />,
    );

    const colInput = screen.getByLabelText(/allowed columns/i);
    await user.type(colInput, 'order_id{Enter}');
    expect(screen.getByRole('button', { name: 'Remove order_id' })).toBeInTheDocument();

    await user.type(colInput, '_unbak_meta{Enter}');
    expect(screen.getByText(/reserved _unbak_\* metadata columns/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove _unbak_meta' })).not.toBeInTheDocument();

    await user.clear(colInput);
    await user.click(screen.getByRole('button', { name: 'Remove order_id' }));
    expect(screen.queryByRole('button', { name: 'Remove order_id' })).not.toBeInTheDocument();
  });
});
