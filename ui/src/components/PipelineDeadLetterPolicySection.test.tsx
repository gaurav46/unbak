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

    // Key selector shows active KEK and deduplicated key KEK IDs (never SecretRef.name)
    const keySelect = screen.getByLabelText(/^encryption key$/i);
    expect(keySelect.tagName).toBe('SELECT');
    expect(screen.getByRole('option', { name: 'server-kek-v1 (active KEK)' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'dlq-kek (KEK)' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'dlq-kek-staging (KEK)' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /kms-dlq-prod/i })).not.toBeInTheDocument();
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

  it('enforces 24x24px chip remove targets and restores focus to next chip, previous chip, and input on removal', async () => {
    const user = userEvent.setup();
    render(
      <main id="main-content" tabIndex={-1}>
        <Harness
          initialDraft={{
            ...createDeadLetterPolicyDraft(null),
            mode: 'quarantine_continue',
            uriPrefixInput: 's3://prod-unbak-dlq/orders/',
            encryptionKeyIdInput: 'dlq-kek',
            allowedColumns: ['alpha', 'beta', 'gamma'],
          }}
        />
      </main>,
    );

    const removeAlpha = screen.getByRole('button', { name: 'Remove alpha' });
    expect(removeAlpha).toHaveClass('min-h-6', 'min-w-6', 'focus-ring-visible');
    expect(removeAlpha.parentElement).toHaveClass('py-0', 'pl-2', 'pr-0.5');

    // Removing the first chip moves focus to the next chip ('beta')
    removeAlpha.focus();
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('button', { name: 'Remove alpha' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove beta' })).toHaveFocus();

    // Removing the last chip ('gamma') moves focus to the previous chip ('beta')
    const removeGamma = screen.getByRole('button', { name: 'Remove gamma' });
    removeGamma.focus();
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('button', { name: 'Remove gamma' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove beta' })).toHaveFocus();

    // Removing the sole remaining chip moves focus to the allowed-columns input (never #main-content)
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('button', { name: 'Remove beta' })).not.toBeInTheDocument();
    expect(screen.getByLabelText(/allowed columns/i)).toHaveFocus();
  });

  it('restores focus when switching between encryption key select and manual input', async () => {
    const user = userEvent.setup();
    render(
      <Harness
        initialDraft={{
          ...createDeadLetterPolicyDraft(null),
          mode: 'quarantine_continue',
          uriPrefixInput: 's3://prod-unbak-dlq/orders/',
          encryptionKeyIdInput: 'dlq-kek',
        }}
      />,
    );

    // Switching from Select to manual input via sentinel focuses the TextInput
    const keySelect = screen.getByLabelText(/^encryption key$/i);
    expect(keySelect.tagName).toBe('SELECT');
    await user.selectOptions(keySelect, '__custom_key_id__');

    const manualInput = screen.getByLabelText(/^encryption key$/i);
    expect(manualInput.tagName).toBe('INPUT');
    expect(manualInput).toHaveFocus();

    // Clicking "Choose from list" with a key in options mounts Select and focuses it
    await user.click(screen.getByRole('button', { name: 'Choose from list' }));
    const restoredSelect = screen.getByLabelText(/^encryption key$/i);
    expect(restoredSelect.tagName).toBe('SELECT');
    expect(restoredSelect).toHaveFocus();

    // Custom unlisted key switches back to Select with synthetic "(unlisted)" option and focuses Select
    await user.selectOptions(restoredSelect, '__custom_key_id__');
    const customInput = screen.getByLabelText(/^encryption key$/i);
    await user.clear(customInput);
    await user.type(customInput, 'unlisted-custom-kek');
    await user.click(screen.getByRole('button', { name: 'Choose from list' }));
    const selectWithUnlisted = screen.getByLabelText(/^encryption key$/i);
    expect(selectWithUnlisted.tagName).toBe('SELECT');
    expect(selectWithUnlisted).toHaveValue('unlisted-custom-kek');
    expect(
      screen.getByRole('option', { name: 'unlisted-custom-kek (unlisted)' }),
    ).toBeInTheDocument();
    expect(selectWithUnlisted).toHaveFocus();
  });

  it('renders unlisted key ID in dropdown by default, preserves value across mode toggles, and removes synthetic option when picking a listed KEK', async () => {
    const user = userEvent.setup();
    const onDraftChange = vi.fn<(draft: DeadLetterPolicyDraft) => void>();
    render(
      <Harness
        initialDraft={{
          ...createDeadLetterPolicyDraft(null),
          mode: 'quarantine_continue',
          uriPrefixInput: 's3://prod-unbak-dlq/orders/',
          encryptionKeyIdInput: 'rotated-kek-2025',
        }}
        onDraftChange={onDraftChange}
      />,
    );

    // Dropdown renders by default with the unlisted key pre-selected
    const keySelect = screen.getByLabelText(/^encryption key$/i);
    expect(keySelect.tagName).toBe('SELECT');
    expect(keySelect).toHaveValue('rotated-kek-2025');
    expect(screen.getByRole('option', { name: 'rotated-kek-2025 (unlisted)' })).toBeInTheDocument();

    // Switching to manual input preserves the draft value without firing onChange
    await user.selectOptions(keySelect, '__custom_key_id__');
    const manualInput = screen.getByLabelText(/^encryption key$/i);
    expect(manualInput.tagName).toBe('INPUT');
    expect(manualInput).toHaveValue('rotated-kek-2025');
    expect(onDraftChange).not.toHaveBeenCalled();

    // Clicking "Choose from list" returns to dropdown with the unlisted value preserved
    await user.click(screen.getByRole('button', { name: 'Choose from list' }));
    const restoredSelect = screen.getByLabelText(/^encryption key$/i);
    expect(restoredSelect.tagName).toBe('SELECT');
    expect(restoredSelect).toHaveValue('rotated-kek-2025');
    expect(screen.getByRole('option', { name: 'rotated-kek-2025 (unlisted)' })).toBeInTheDocument();
    expect(onDraftChange).not.toHaveBeenCalled();

    // Selecting a listed KEK updates the draft and removes the synthetic "(unlisted)" option
    await user.selectOptions(restoredSelect, 'server-kek-v1');
    expect(restoredSelect).toHaveValue('server-kek-v1');
    expect(
      screen.queryByRole('option', { name: 'rotated-kek-2025 (unlisted)' }),
    ).not.toBeInTheDocument();
    expect(onDraftChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ encryptionKeyIdInput: 'server-kek-v1' }),
    );
  });

  it('shows inline Retry button on key-list error, refetches queries, displays busy state, and restores dropdown on recovery', async () => {
    const user = userEvent.setup();
    const refetchKeys = vi.fn();
    const refetchMetadata = vi.fn();

    mockUseKeys.mockReturnValue({
      data: undefined,
      isLoading: false,
      isFetching: false,
      error: new Error('network error'),
      refetch: refetchKeys,
    });
    mockUseKeyMetadata.mockReturnValue({
      data: undefined,
      isLoading: false,
      isFetching: false,
      error: new Error('metadata error'),
      refetch: refetchMetadata,
    });

    const { rerender } = render(
      <Harness
        initialDraft={{
          ...createDeadLetterPolicyDraft(null),
          mode: 'quarantine_continue',
          uriPrefixInput: 's3://prod-unbak-dlq/orders/',
          encryptionKeyIdInput: '',
        }}
      />,
    );

    expect(screen.getByLabelText(/^encryption key$/i).tagName).toBe('INPUT');
    expect(
      screen.getByText(/could not load key list; enter a key id directly\./i),
    ).toBeInTheDocument();

    const retryButton = screen.getByRole('button', { name: 'Retry' });
    expect(retryButton).toHaveAttribute('data-testid', 'test-dlq-keys-retry');

    await user.click(retryButton);
    expect(refetchKeys).toHaveBeenCalledTimes(1);
    expect(refetchMetadata).toHaveBeenCalledTimes(1);

    // Busy/fetching state renders Retrying… with aria-busy and aria-disabled and blocks duplicate clicks
    mockUseKeys.mockReturnValue({
      data: undefined,
      isLoading: false,
      isFetching: true,
      error: new Error('network error'),
      refetch: refetchKeys,
    });
    mockUseKeyMetadata.mockReturnValue({
      data: undefined,
      isLoading: false,
      isFetching: false,
      error: new Error('metadata error'),
      refetch: refetchMetadata,
    });

    rerender(
      <Harness
        initialDraft={{
          ...createDeadLetterPolicyDraft(null),
          mode: 'quarantine_continue',
          uriPrefixInput: 's3://prod-unbak-dlq/orders/',
          encryptionKeyIdInput: '',
        }}
      />,
    );

    const retryingButton = screen.getByRole('button', { name: /retrying/i });
    expect(retryingButton).toHaveAttribute('aria-busy', 'true');
    expect(retryingButton).toHaveAttribute('aria-disabled', 'true');
    await user.click(retryingButton);
    expect(refetchKeys).toHaveBeenCalledTimes(1);
    expect(refetchMetadata).toHaveBeenCalledTimes(1);

    // Recovery restores the dropdown and removes the Retry button
    mockUseKeys.mockReturnValue({
      data: [
        {
          id: 'key-1',
          name: 'kms-dlq-prod',
          kek_id: 'dlq-kek',
          version: 3,
          purpose: 'tokenization',
        },
      ],
      isLoading: false,
      isFetching: false,
      error: null,
      refetch: refetchKeys,
    });
    mockUseKeyMetadata.mockReturnValue({
      data: { active_kek_id: 'server-kek-v1', external_backends: [] },
      isLoading: false,
      isFetching: false,
      error: null,
      refetch: refetchMetadata,
    });

    rerender(
      <Harness
        initialDraft={{
          ...createDeadLetterPolicyDraft(null),
          mode: 'quarantine_continue',
          uriPrefixInput: 's3://prod-unbak-dlq/orders/',
          encryptionKeyIdInput: '',
        }}
      />,
    );

    expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
    const recoveredSelect = screen.getByLabelText(/^encryption key$/i);
    expect(recoveredSelect.tagName).toBe('SELECT');
    expect(screen.getByRole('option', { name: 'server-kek-v1 (active KEK)' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'dlq-kek (KEK)' })).toBeInTheDocument();
  });

  it('only refetches keyMetadataQuery on Retry when the user has keys:manage without keys:read', async () => {
    const user = userEvent.setup();
    const refetchKeys = vi.fn();
    const refetchMetadata = vi.fn();

    mockHasPermission.mockImplementation((perm) => perm === 'keys:manage');
    mockUseKeys.mockReturnValue({
      data: undefined,
      isLoading: false,
      isFetching: false,
      error: null,
      refetch: refetchKeys,
    });
    mockUseKeyMetadata.mockReturnValue({
      data: undefined,
      isLoading: false,
      isFetching: false,
      error: new Error('metadata error'),
      refetch: refetchMetadata,
    });

    render(
      <Harness
        initialDraft={{
          ...createDeadLetterPolicyDraft(null),
          mode: 'quarantine_continue',
          uriPrefixInput: 's3://prod-unbak-dlq/orders/',
          encryptionKeyIdInput: '',
        }}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(refetchKeys).not.toHaveBeenCalled();
    expect(refetchMetadata).toHaveBeenCalledTimes(1);
  });

  it('does not render Retry button when the user lacks key metadata permissions', () => {
    mockHasPermission.mockReturnValue(false);
    mockUseKeys.mockReturnValue({
      data: undefined,
      isLoading: false,
      isFetching: false,
      error: new Error('forbidden'),
      refetch: vi.fn(),
    });
    mockUseKeyMetadata.mockReturnValue({
      data: undefined,
      isLoading: false,
      isFetching: false,
      error: new Error('forbidden'),
      refetch: vi.fn(),
    });

    render(
      <Harness
        initialDraft={{
          ...createDeadLetterPolicyDraft(null),
          mode: 'quarantine_continue',
          uriPrefixInput: 's3://prod-unbak-dlq/orders/',
          encryptionKeyIdInput: '',
        }}
      />,
    );

    expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
  });

  it('scopes encryptionKeyHintId to a persistent polite live region outside Retry and Choose from list, with min-h-6 target size', async () => {
    const user = userEvent.setup();
    mockUseKeys.mockReturnValue({
      data: [
        {
          id: 'key-1',
          name: 'kms-dlq-prod',
          kek_id: 'dlq-kek',
          version: 3,
          purpose: 'tokenization',
        },
      ],
      isLoading: false,
      isFetching: false,
      error: new Error('partial metadata error'),
      refetch: vi.fn(),
    });
    mockUseKeyMetadata.mockReturnValue({
      data: { active_kek_id: 'server-kek-v1', external_backends: [] },
      isLoading: false,
      isFetching: false,
      error: null,
      refetch: vi.fn(),
    });

    render(
      <Harness
        initialDraft={{
          ...createDeadLetterPolicyDraft(null),
          mode: 'quarantine_continue',
          uriPrefixInput: 's3://prod-unbak-dlq/orders/',
          encryptionKeyIdInput: 'dlq-kek',
        }}
      />,
    );

    // Switch to manual entry so both Retry and Choose from list buttons are rendered
    const keySelect = screen.getByLabelText(/^encryption key$/i);
    await user.selectOptions(keySelect, '__custom_key_id__');

    const keyInput = screen.getByLabelText(/^encryption key$/i);
    const describedByIds = (keyInput.getAttribute('aria-describedby') ?? '').split(/\s+/);
    const hintNode = describedByIds
      .map((id) => document.getElementById(id))
      .find((el) => el?.getAttribute('role') === 'status');

    expect(hintNode).toBeTruthy();
    expect(hintNode).toHaveAttribute('aria-live', 'polite');
    expect(hintNode).toHaveAttribute('aria-atomic', 'true');
    expect(hintNode).toHaveTextContent(
      'Some key metadata could not be loaded; verify or enter a KEK ID directly.',
    );

    const retryButton = screen.getByRole('button', { name: 'Retry' });
    const chooseFromListButton = screen.getByRole('button', { name: 'Choose from list' });
    expect(hintNode).not.toContainElement(retryButton);
    expect(hintNode).not.toContainElement(chooseFromListButton);
    expect(chooseFromListButton).toHaveClass('min-h-6');
  });

  it('renders high-contrast focus-within outlines on the allowed-columns wrapper in valid and error states', async () => {
    const user = userEvent.setup();
    render(
      <Harness
        initialDraft={{
          ...createDeadLetterPolicyDraft(null),
          mode: 'quarantine_continue',
          uriPrefixInput: 's3://prod-unbak-dlq/orders/',
          encryptionKeyIdInput: 'dlq-kek',
        }}
      />,
    );

    const colInput = screen.getByLabelText(/allowed columns/i);
    const wrapper = colInput.parentElement;
    expect(wrapper).not.toBeNull();
    expect(wrapper).toHaveClass(
      'focus-within:outline-2',
      'focus-within:outline-offset-2',
      'focus-within:outline-indigo-600',
    );
    expect(wrapper?.className).not.toContain('ring-indigo-600/20');
    expect(wrapper?.className).not.toContain('ring-rose-600/20');

    // Trigger inline validation error with a reserved _unbak_* column name
    await user.type(colInput, '_unbak_meta');
    expect(wrapper).toHaveClass(
      'border-rose-600',
      'focus-within:outline-2',
      'focus-within:outline-offset-2',
      'focus-within:outline-rose-600',
    );
    expect(wrapper?.className).not.toContain('ring-rose-600/20');
  });
});
