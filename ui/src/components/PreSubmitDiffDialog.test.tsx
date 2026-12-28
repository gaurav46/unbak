import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type { Policy, PolicyDefinition, PolicyExport, PolicyVersion } from '../api/types';
import { server } from '../mocks/server';
import { PreSubmitDiffDialog } from './PreSubmitDiffDialog';

const POLICY_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1';

function makePolicy(overrides: Partial<Policy> = {}): Policy {
  return {
    id: POLICY_ID,
    name: 'Clinical De-ID Policy',
    description: 'De-identification policy for clinical staging',
    environment: 'lower-env',
    target_mode: 'raw',
    connection_id: '11111111-1111-1111-1111-111111111101',
    sink_id: '22222222-2222-2222-2222-222222222201',
    latest_version: 4,
    latest_version_state: 'draft',
    latest_approved_version: 2,
    created_by: '33333333-3333-3333-3333-333333333301',
    created_at: '2026-11-10T09:00:00Z',
    archived_at: null,
    archived_by: null,
    ...overrides,
  };
}

function makeVersion(
  version: number,
  definition: PolicyDefinition,
  overrides: Partial<PolicyVersion> = {},
): PolicyVersion {
  return {
    id: `bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbb0${version}`,
    policy_id: POLICY_ID,
    version,
    state: 'draft',
    author_id: '33333333-3333-3333-3333-333333333301',
    author_username: 'alex.steward',
    author_display_name: 'Alex Steward',
    definition,
    definition_hash: `hash-v${version}`,
    created_at: '2026-11-12T09:00:00Z',
    submitted_at: null,
    finalized_at: null,
    ...overrides,
  };
}

const BASELINE_DEFINITION: PolicyDefinition = {
  tables: [
    {
      schema_name: 'dbo',
      table_name: 'Patients',
      entity_type: 'patient',
      entity_key_column: 'patient_id',
      columns: [
        {
          column: 'mrn',
          action: 'tokenize',
          classification: 'phi.direct',
          key_name: 'hipaa-token-key',
          entity_type: 'patient',
        },
      ],
      rows: [],
    },
  ],
};

const CANDIDATE_DEFINITION: PolicyDefinition = {
  tables: [
    {
      schema_name: 'dbo',
      table_name: 'Patients',
      entity_type: 'clinical_patient',
      entity_key_column: 'patient_id',
      columns: [
        {
          column: 'mrn',
          action: 'tokenize',
          classification: 'phi.direct',
          key_name: 'hipaa-token-key',
          entity_type: 'clinical_patient',
        },
        {
          column: 'dob',
          action: 'date_shift',
          classification: 'phi.direct',
          key_name: 'hipaa-date-key',
          entity_type: 'clinical_patient',
        },
      ],
      rows: [],
    },
  ],
};

function renderDialog(props: {
  policy: Policy;
  candidate: PolicyVersion;
  open?: boolean;
  submitting?: boolean;
  submitError?: string | null;
  hasApprover?: boolean;
  canManageUsers?: boolean;
  onOpenUsers?: () => void;
  onClose?: () => void;
  onConfirmSubmit?: () => void;
}) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 0 },
      mutations: { retry: false },
    },
  });

  const onClose = props.onClose ?? vi.fn();
  const onConfirmSubmit = props.onConfirmSubmit ?? vi.fn();

  return {
    queryClient,
    onClose,
    onConfirmSubmit,
    ...render(
      <QueryClientProvider client={queryClient}>
        <PreSubmitDiffDialog
          open={props.open ?? true}
          policy={props.policy}
          candidate={props.candidate}
          submitting={props.submitting ?? false}
          submitError={props.submitError ?? null}
          hasApprover={props.hasApprover}
          canManageUsers={props.canManageUsers}
          onOpenUsers={props.onOpenUsers}
          onClose={onClose}
          onConfirmSubmit={onConfirmSubmit}
        />
      </QueryClientProvider>,
    ),
  };
}

describe('PreSubmitDiffDialog', () => {
  it('compares against policy.latest_approved_version when present without querying versions list', async () => {
    const policy = makePolicy({ latest_version: 4, latest_approved_version: 2 });
    const candidate = makeVersion(4, CANDIDATE_DEFINITION);
    const baseline = makeVersion(2, BASELINE_DEFINITION, { state: 'approved' });
    const exportRequests: string[] = [];
    const versionsListRequests: string[] = [];

    server.use(
      http.get(`${API_BASE}/policies/${POLICY_ID}/versions`, ({ request }) => {
        versionsListRequests.push(request.url);
        return HttpResponse.json([]);
      }),
      http.get(`${API_BASE}/policies/${POLICY_ID}/export`, ({ request }) => {
        const versionParam = new URL(request.url).searchParams.get('version') ?? '';
        exportRequests.push(versionParam);
        const body: PolicyExport = {
          export_version: '1',
          policy,
          version: baseline,
          approvals: [],
        };
        return HttpResponse.json(body);
      }),
    );

    renderDialog({ policy, candidate });

    const dialog = await screen.findByRole('dialog', {
      name: /review changes before submitting v4/i,
    });
    expect(
      within(dialog).getByText(/comparing v4 against v2 \(last approved\)/i),
    ).toBeInTheDocument();

    const table = await within(dialog).findByTestId('pre-submit-diff-table');
    expect(within(table).getByText('column dob')).toBeInTheDocument();
    expect(within(dialog).getByText('3 changes')).toBeInTheDocument();
    expect(exportRequests).toEqual(['2']);
    expect(versionsListRequests).toEqual([]);
  });

  it('falls back to candidate.version - 1 when latest_approved_version is null', async () => {
    const policy = makePolicy({ latest_version: 3, latest_approved_version: null });
    const candidate = makeVersion(3, CANDIDATE_DEFINITION);
    const prior = makeVersion(2, BASELINE_DEFINITION, { state: 'rejected' });
    const exportRequests: string[] = [];
    const versionsListRequests: string[] = [];

    server.use(
      http.get(`${API_BASE}/policies/${POLICY_ID}/versions`, ({ request }) => {
        versionsListRequests.push(request.url);
        return HttpResponse.json([]);
      }),
      http.get(`${API_BASE}/policies/${POLICY_ID}/export`, ({ request }) => {
        const versionParam = new URL(request.url).searchParams.get('version') ?? '';
        exportRequests.push(versionParam);
        const body: PolicyExport = {
          export_version: '1',
          policy,
          version: prior,
          approvals: [],
        };
        return HttpResponse.json(body);
      }),
    );

    renderDialog({ policy, candidate });

    const dialog = await screen.findByRole('dialog', {
      name: /review changes before submitting v3/i,
    });
    expect(
      within(dialog).getByText(/comparing v3 against v2 \(prior version\)/i),
    ).toBeInTheDocument();

    const table = await within(dialog).findByTestId('pre-submit-diff-table');
    expect(within(table).getByText('column dob')).toBeInTheDocument();
    expect(exportRequests).toEqual(['2']);
    expect(versionsListRequests).toEqual([]);
  });

  it('falls back to candidate.version - 1 when latest_approved_version is undefined without querying versions list', async () => {
    const policy = makePolicy({ latest_version: 3, latest_approved_version: undefined });
    const candidate = makeVersion(3, CANDIDATE_DEFINITION);
    const prior = makeVersion(2, BASELINE_DEFINITION, { state: 'draft' });
    const exportRequests: string[] = [];
    const versionsListRequests: string[] = [];

    server.use(
      http.get(`${API_BASE}/policies/${POLICY_ID}/versions`, ({ request }) => {
        versionsListRequests.push(request.url);
        return HttpResponse.json([]);
      }),
      http.get(`${API_BASE}/policies/${POLICY_ID}/export`, ({ request }) => {
        const versionParam = new URL(request.url).searchParams.get('version') ?? '';
        exportRequests.push(versionParam);
        const body: PolicyExport = {
          export_version: '1',
          policy,
          version: prior,
          approvals: [],
        };
        return HttpResponse.json(body);
      }),
    );

    renderDialog({ policy, candidate });

    const dialog = await screen.findByRole('dialog', {
      name: /review changes before submitting v3/i,
    });
    expect(
      within(dialog).getByText(/comparing v3 against v2 \(prior version\)/i),
    ).toBeInTheDocument();

    await within(dialog).findByTestId('pre-submit-diff-table');
    expect(exportRequests).toEqual(['2']);
    expect(versionsListRequests).toEqual([]);
  });

  it('compares an initial v1 draft against an empty policy without fetching a baseline', async () => {
    const policy = makePolicy({ latest_version: 1, latest_approved_version: null });
    const candidate = makeVersion(1, BASELINE_DEFINITION);
    const exportRequests: string[] = [];
    const versionsListRequests: string[] = [];

    server.use(
      http.get(`${API_BASE}/policies/${POLICY_ID}/versions`, ({ request }) => {
        versionsListRequests.push(request.url);
        return HttpResponse.json([]);
      }),
      http.get(`${API_BASE}/policies/${POLICY_ID}/export`, ({ request }) => {
        exportRequests.push(request.url);
        return HttpResponse.json({}, { status: 500 });
      }),
    );

    renderDialog({ policy, candidate });

    const dialog = await screen.findByRole('dialog', {
      name: /review changes before submitting v1/i,
    });
    expect(
      within(dialog).getByText(/initial version — comparing v1 against an empty policy/i),
    ).toBeInTheDocument();

    const table = await within(dialog).findByTestId('pre-submit-diff-table');
    expect(within(table).getByText('column mrn')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /confirm & submit v1/i })).toBeEnabled();
    expect(within(dialog).queryByTestId('pre-submit-footer-status')).not.toBeInTheDocument();
    expect(exportRequests).toEqual([]);
    expect(versionsListRequests).toEqual([]);
  });

  it('shows QueryErrorBanner when baseline export fails, retains focus while retrying, and restores focus inside the dialog on recovery', async () => {
    const user = userEvent.setup();
    const policy = makePolicy({ latest_version: 4, latest_approved_version: 2 });
    const candidate = makeVersion(4, CANDIDATE_DEFINITION);
    const baseline = makeVersion(2, BASELINE_DEFINITION, { state: 'approved' });
    let attempts = 0;
    let resolveRetry!: () => void;
    const retryGate = new Promise<void>((resolve) => {
      resolveRetry = resolve;
    });

    server.use(
      http.get(`${API_BASE}/policies/${POLICY_ID}/export`, async () => {
        attempts += 1;
        if (attempts === 1) {
          return HttpResponse.json(
            { error: 'upstream_timeout', message: 'Baseline export timed out' },
            { status: 500 },
          );
        }
        await retryGate;
        const body: PolicyExport = {
          export_version: '1',
          policy,
          version: baseline,
          approvals: [],
        };
        return HttpResponse.json(body);
      }),
    );

    renderDialog({ policy, candidate });

    const dialog = await screen.findByRole('dialog', {
      name: /review changes before submitting v4/i,
    });
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent(/unable to load baseline version for diff preview\./i);
    expect(attempts).toBe(1);

    const submitButton = within(dialog).getByRole('button', { name: /confirm & submit v4/i });
    expect(submitButton).not.toBeDisabled();
    expect(submitButton).toHaveAttribute('aria-disabled', 'true');
    expect(submitButton).toHaveAttribute(
      'title',
      'Retry loading the baseline diff before submitting.',
    );
    const errorReasonId = submitButton.getAttribute('aria-describedby');
    expect(errorReasonId).toBeTruthy();
    expect(document.getElementById(errorReasonId!)).toHaveTextContent(
      'Retry loading the baseline diff before submitting.',
    );

    const footerStatus = within(dialog).getByTestId('pre-submit-footer-status');
    expect(footerStatus).toHaveAttribute('role', 'status');
    expect(footerStatus).toHaveAttribute('aria-live', 'polite');
    expect(footerStatus).toHaveAttribute('aria-atomic', 'true');
    expect(footerStatus).toHaveTextContent(/retry loading the baseline diff before submitting\./i);

    const retryButton = within(alert).getByRole('button', { name: /retry/i });
    retryButton.focus();
    expect(document.activeElement).toBe(retryButton);

    await user.keyboard('{Enter}');
    expect(attempts).toBe(2);

    // When PreSubmitDiffDialog unmounts QueryErrorBanner for the loading state, focus restores
    // inside the dialog (Cancel) instead of dropping to document.body.
    expect(document.activeElement).not.toBe(document.body);
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(within(dialog).getByRole('button', { name: /^cancel$/i })).toHaveFocus();
    expect(submitButton).not.toBeDisabled();
    expect(submitButton).toHaveAttribute('aria-disabled', 'true');
    expect(submitButton).toHaveAttribute(
      'title',
      'Wait for the baseline diff to finish loading before submitting.',
    );
    const retryLoadingReasonId = submitButton.getAttribute('aria-describedby');
    expect(retryLoadingReasonId).toBeTruthy();
    expect(document.getElementById(retryLoadingReasonId!)).toHaveTextContent(
      'Wait for the baseline diff to finish loading before submitting.',
    );
    expect(within(dialog).getByTestId('pre-submit-footer-status')).toBe(footerStatus);
    expect(footerStatus).toHaveTextContent(
      /wait for the baseline diff to finish loading before submitting\./i,
    );

    resolveRetry();

    const table = await within(dialog).findByTestId('pre-submit-diff-table');
    expect(within(table).getByText('column dob')).toBeInTheDocument();
    expect(attempts).toBe(2);
    expect(submitButton).toBeEnabled();
    expect(submitButton).not.toHaveAttribute('aria-describedby');
    expect(submitButton).not.toHaveAttribute('title');
    expect(within(dialog).getByTestId('pre-submit-footer-status')).toBe(footerStatus);
    expect(footerStatus).toHaveTextContent(/baseline v2 diff verified/i);
    expect(document.activeElement).not.toBe(document.body);
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it('disables Confirm & Submit and shows a waiting status in the footer while baseline export is loading', async () => {
    const policy = makePolicy({ latest_version: 4, latest_approved_version: 2 });
    const candidate = makeVersion(4, CANDIDATE_DEFINITION);
    const baseline = makeVersion(2, BASELINE_DEFINITION, { state: 'approved' });
    let resolveBaseline!: () => void;
    const baselineGate = new Promise<void>((resolve) => {
      resolveBaseline = resolve;
    });

    server.use(
      http.get(`${API_BASE}/policies/${POLICY_ID}/export`, async () => {
        await baselineGate;
        return HttpResponse.json({
          export_version: '1',
          policy,
          version: baseline,
          approvals: [],
        } satisfies PolicyExport);
      }),
    );

    const { onConfirmSubmit } = renderDialog({ policy, candidate });

    const dialog = await screen.findByRole('dialog', {
      name: /review changes before submitting v4/i,
    });
    const submitButton = within(dialog).getByRole('button', { name: /confirm & submit v4/i });
    expect(submitButton).not.toBeDisabled();
    expect(submitButton).toHaveAttribute('aria-disabled', 'true');
    expect(submitButton).toHaveAttribute(
      'title',
      'Wait for the baseline diff to finish loading before submitting.',
    );
    const loadingReasonId = submitButton.getAttribute('aria-describedby');
    expect(loadingReasonId).toBeTruthy();
    expect(document.getElementById(loadingReasonId!)).toHaveTextContent(
      'Wait for the baseline diff to finish loading before submitting.',
    );

    const footerStatus = within(dialog).getByTestId('pre-submit-footer-status');
    expect(footerStatus).toHaveAttribute('role', 'status');
    expect(footerStatus).toHaveAttribute('aria-live', 'polite');
    expect(footerStatus).toHaveAttribute('aria-atomic', 'true');
    expect(footerStatus).toHaveTextContent(
      /wait for the baseline diff to finish loading before submitting\./i,
    );
    expect(onConfirmSubmit).not.toHaveBeenCalled();

    resolveBaseline();

    await within(dialog).findByTestId('pre-submit-diff-table');
    expect(submitButton).toBeEnabled();
    expect(submitButton).not.toHaveAttribute('aria-describedby');
    expect(submitButton).not.toHaveAttribute('title');
    expect(within(dialog).getByTestId('pre-submit-footer-status')).toBe(footerStatus);
    expect(footerStatus).toHaveTextContent(/baseline v2 diff verified/i);
  });

  it('keeps cached diff visible while disabling submission during a background baseline refetch', async () => {
    const policy = makePolicy({ latest_version: 3, latest_approved_version: null });
    const candidate = makeVersion(3, CANDIDATE_DEFINITION);
    const prior = makeVersion(2, BASELINE_DEFINITION, { state: 'draft' });
    let attempts = 0;
    let resolveRefetch!: () => void;
    const refetchGate = new Promise<void>((resolve) => {
      resolveRefetch = resolve;
    });

    server.use(
      http.get(`${API_BASE}/policies/${POLICY_ID}/export`, async () => {
        attempts += 1;
        if (attempts > 1) {
          await refetchGate;
        }
        return HttpResponse.json({
          export_version: '1',
          policy,
          version: prior,
          approvals: [],
        } satisfies PolicyExport);
      }),
    );

    const { queryClient } = renderDialog({ policy, candidate });

    const dialog = await screen.findByRole('dialog', {
      name: /review changes before submitting v3/i,
    });
    const table = await within(dialog).findByTestId('pre-submit-diff-table');
    expect(within(dialog).getByText('3 changes')).toBeInTheDocument();
    expect(within(table).getByText('column dob')).toBeInTheDocument();

    const submitButton = within(dialog).getByRole('button', { name: /confirm & submit v3/i });
    expect(submitButton).toBeEnabled();
    expect(within(dialog).getByTestId('pre-submit-footer-status')).toHaveTextContent(
      /baseline v2 diff verified/i,
    );

    void queryClient.invalidateQueries({
      queryKey: ['policies', POLICY_ID, 'versions', 2],
    });

    await waitFor(() => {
      expect(within(dialog).getByTestId('pre-submit-footer-status')).toHaveTextContent(
        /wait for the baseline diff to finish loading before submitting\./i,
      );
    });
    expect(submitButton).not.toBeDisabled();
    expect(submitButton).toHaveAttribute('aria-disabled', 'true');
    expect(within(dialog).getByText('3 changes')).toBeInTheDocument();
    expect(within(dialog).getByTestId('pre-submit-diff-table')).toBeInTheDocument();
    expect(within(dialog).getByText('column dob')).toBeInTheDocument();
    expect(within(dialog).queryByText(/0 changes/i)).not.toBeInTheDocument();
    expect(
      within(dialog).queryByText(/loading baseline version for comparison/i),
    ).not.toBeInTheDocument();
    expect(attempts).toBe(2);

    resolveRefetch();

    await within(dialog).findByText(/baseline v2 diff verified/i);
    expect(within(dialog).getByTestId('pre-submit-footer-status')).toHaveTextContent(
      /baseline v2 diff verified/i,
    );
    expect(submitButton).toBeEnabled();
    expect(within(dialog).getByText('3 changes')).toBeInTheDocument();
    expect(within(dialog).getByText('column dob')).toBeInTheDocument();
  });

  it('clears cached diff and shows QueryErrorBanner when a background baseline refetch fails', async () => {
    const user = userEvent.setup();
    const policy = makePolicy({ latest_version: 3, latest_approved_version: null });
    const candidate = makeVersion(3, CANDIDATE_DEFINITION);
    const prior = makeVersion(2, BASELINE_DEFINITION, { state: 'draft' });
    let attempts = 0;

    server.use(
      http.get(`${API_BASE}/policies/${POLICY_ID}/export`, () => {
        attempts += 1;
        if (attempts === 2) {
          return HttpResponse.json(
            { error: 'upstream_timeout', message: 'Background baseline refresh failed' },
            { status: 500 },
          );
        }
        return HttpResponse.json({
          export_version: '1',
          policy,
          version: prior,
          approvals: [],
        } satisfies PolicyExport);
      }),
    );

    const { queryClient } = renderDialog({ policy, candidate });

    const dialog = await screen.findByRole('dialog', {
      name: /review changes before submitting v3/i,
    });
    await within(dialog).findByTestId('pre-submit-diff-table');
    expect(within(dialog).getByText('3 changes')).toBeInTheDocument();

    await queryClient.invalidateQueries({
      queryKey: ['policies', POLICY_ID, 'versions', 2],
    });

    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent(/unable to load baseline version for diff preview\./i);
    expect(within(dialog).queryByTestId('pre-submit-diff-table')).not.toBeInTheDocument();
    const submitButton = within(dialog).getByRole('button', { name: /confirm & submit v3/i });
    expect(submitButton).not.toBeDisabled();
    expect(submitButton).toHaveAttribute('aria-disabled', 'true');
    expect(within(dialog).getByTestId('pre-submit-footer-status')).toHaveTextContent(
      /retry loading the baseline diff before submitting\./i,
    );

    await user.click(within(alert).getByRole('button', { name: /retry/i }));

    const recoveredTable = await within(dialog).findByTestId('pre-submit-diff-table');
    expect(within(recoveredTable).getByText('column dob')).toBeInTheDocument();
    expect(within(dialog).getByText('3 changes')).toBeInTheDocument();
    expect(submitButton).toBeEnabled();
    expect(attempts).toBe(3);
  });

  it('shows zero-Approver callout with Open Users & Access for admins and hides it when hasApprover is true', async () => {
    const user = userEvent.setup();
    const policy = makePolicy({ latest_version: 1, latest_approved_version: null });
    const candidate = makeVersion(1, BASELINE_DEFINITION);
    const onClose = vi.fn();
    const onOpenUsers = vi.fn();

    const { unmount } = renderDialog({
      policy,
      candidate,
      hasApprover: false,
      canManageUsers: true,
      onClose,
      onOpenUsers,
    });

    const dialog = await screen.findByRole('dialog', {
      name: /review changes before submitting v1/i,
    });
    const callout = within(dialog).getByTestId('pre-submit-no-approver-callout');
    expect(callout).toHaveTextContent(/no active approver account exists/i);
    await user.click(within(callout).getByRole('button', { name: /open users & access/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpenUsers).toHaveBeenCalledTimes(1);
    unmount();

    // Non-admin sees plain admin escalation note without an Open Users & Access button.
    const nonAdminView = renderDialog({
      policy,
      candidate,
      hasApprover: false,
      canManageUsers: false,
      onOpenUsers,
    });
    const nonAdminCallout = await screen.findByTestId('pre-submit-no-approver-callout');
    expect(nonAdminCallout).toHaveTextContent(/ask an admin to provision an approver account/i);
    expect(
      within(nonAdminCallout).queryByRole('button', { name: /open users & access/i }),
    ).not.toBeInTheDocument();
    nonAdminView.unmount();

    // Hidden when an active Approver exists.
    renderDialog({
      policy,
      candidate,
      hasApprover: true,
      canManageUsers: true,
      onOpenUsers,
    });
    await screen.findByRole('dialog', { name: /review changes before submitting v1/i });
    expect(screen.queryByTestId('pre-submit-no-approver-callout')).not.toBeInTheDocument();
  });

  it('displays structured per-path diff entries when only nested json_mask path rule params or keys change', async () => {
    const policy = makePolicy({ latest_version: 2, latest_approved_version: 1 });
    const v1Def: PolicyDefinition = {
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'ClinicalNotes',
          columns: [
            {
              column: 'payload',
              action: 'json_mask',
              classification: 'phi.direct',
              transform_params: {
                path_rules: [
                  {
                    path: '$.patient.ssn',
                    action: 'redact',
                    transform_params: { mask_char: '*', keep_last: 2 },
                  },
                  {
                    path: '$.patient.id',
                    action: 'tokenize',
                    key_name: 'legacy-key',
                    transform_params: { format_preserving: false },
                  },
                ],
                on_parse_error: 'null',
              },
            },
          ],
          rows: [],
        },
      ],
    };
    const v2Def: PolicyDefinition = {
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'ClinicalNotes',
          columns: [
            {
              column: 'payload',
              action: 'json_mask',
              classification: 'phi.direct',
              transform_params: {
                path_rules: [
                  {
                    path: '$.patient.ssn',
                    action: 'redact',
                    transform_params: { mask_char: '*', keep_last: 4 },
                  },
                  {
                    path: '$.patient.id',
                    action: 'tokenize',
                    key_name: 'patient-token-key',
                    transform_params: { format_preserving: true },
                  },
                ],
                on_parse_error: 'null',
              },
            },
          ],
          rows: [],
        },
      ],
    };
    const baseline = makeVersion(1, v1Def, { state: 'approved' });
    const candidate = makeVersion(2, v2Def);

    server.use(
      http.get(`${API_BASE}/policies/${POLICY_ID}/export`, () =>
        HttpResponse.json({
          export_version: '1',
          policy,
          version: baseline,
          approvals: [],
        } satisfies PolicyExport),
      ),
    );

    renderDialog({ policy, candidate });

    const dialog = await screen.findByRole('dialog', {
      name: /review changes before submitting v2/i,
    });
    const table = await within(dialog).findByTestId('pre-submit-diff-table');
    expect(within(dialog).getByText('2 changes')).toBeInTheDocument();
    expect(within(table).getByText('column payload · path $.patient.ssn')).toBeInTheDocument();
    expect(within(table).getByText('redact(mask_char=*, keep_last=2)')).toBeInTheDocument();
    expect(within(table).getByText('redact(mask_char=*, keep_last=4)')).toBeInTheDocument();
    expect(within(table).getByText('column payload · path $.patient.id')).toBeInTheDocument();
    expect(within(table).getByText('tokenize(key=legacy-key, fpe=false)')).toBeInTheDocument();
    expect(
      within(table).getByText('tokenize(key=patient-token-key, fpe=true)'),
    ).toBeInTheDocument();
  });

  it('preserves keyboard focus on Confirm & Submit with aria-disabled and blocks duplicate activations while submitting', async () => {
    const user = userEvent.setup();
    const policy = makePolicy({ latest_version: 1, latest_approved_version: null });
    const candidate = makeVersion(1, CANDIDATE_DEFINITION);
    const onConfirmSubmit = vi.fn();
    const onClose = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: 0 },
        mutations: { retry: false },
      },
    });

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <PreSubmitDiffDialog
          open
          policy={policy}
          candidate={candidate}
          submitting={false}
          submitError={null}
          onClose={onClose}
          onConfirmSubmit={onConfirmSubmit}
        />
      </QueryClientProvider>,
    );

    const dialog = await screen.findByRole('dialog', {
      name: /review changes before submitting v1/i,
    });
    const submitBtn = within(dialog).getByRole('button', { name: /confirm & submit v1/i });
    submitBtn.focus();
    expect(submitBtn).toHaveFocus();

    await user.keyboard('{Enter}');
    expect(onConfirmSubmit).toHaveBeenCalledTimes(1);

    rerender(
      <QueryClientProvider client={queryClient}>
        <PreSubmitDiffDialog
          open
          policy={policy}
          candidate={candidate}
          submitting
          submitError={null}
          onClose={onClose}
          onConfirmSubmit={onConfirmSubmit}
        />
      </QueryClientProvider>,
    );

    const pendingBtn = within(dialog).getByRole('button', { name: /submitting…/i });
    expect(pendingBtn).toHaveFocus();
    expect(pendingBtn).not.toBeDisabled();
    expect(pendingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(pendingBtn).toHaveAttribute('aria-busy', 'true');
    expect(within(dialog).getByRole('button', { name: /^cancel$/i })).toBeDisabled();

    await user.click(pendingBtn);
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(onConfirmSubmit).toHaveBeenCalledTimes(1);
    expect(pendingBtn).toHaveFocus();
  });

  it('mounts a persistent assertive error container and renders submitError via FormErrorSummary with an icon and no nested alert role', async () => {
    const policy = makePolicy({ latest_version: 1, latest_approved_version: null });
    const candidate = makeVersion(1, CANDIDATE_DEFINITION);
    const onClose = vi.fn();
    const onConfirmSubmit = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: 0 },
        mutations: { retry: false },
      },
    });

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <PreSubmitDiffDialog
          open
          policy={policy}
          candidate={candidate}
          submitting={false}
          submitError={null}
          onClose={onClose}
          onConfirmSubmit={onConfirmSubmit}
        />
      </QueryClientProvider>,
    );

    const dialog = await screen.findByRole('dialog', {
      name: /review changes before submitting v1/i,
    });
    const errorRegion = within(dialog).getByTestId('pre-submit-error-region');
    expect(errorRegion).toHaveAttribute('aria-live', 'assertive');
    expect(errorRegion).toHaveAttribute('aria-atomic', 'true');
    expect(errorRegion).not.toHaveAttribute('role', 'alert');
    expect(errorRegion).toBeEmptyDOMElement();
    expect(errorRegion).toHaveClass('sr-only');

    rerender(
      <QueryClientProvider client={queryClient}>
        <PreSubmitDiffDialog
          open
          policy={policy}
          candidate={candidate}
          submitting={false}
          submitError="Version v1 cannot be submitted because a conflicting approval is already open."
          onClose={onClose}
          onConfirmSubmit={onConfirmSubmit}
        />
      </QueryClientProvider>,
    );

    expect(within(dialog).getByTestId('pre-submit-error-region')).toBe(errorRegion);
    expect(errorRegion).toHaveAttribute('role', 'alert');
    expect(errorRegion).not.toHaveClass('sr-only');
    expect(errorRegion).toHaveTextContent(
      'Version v1 cannot be submitted because a conflicting approval is already open.',
    );
    expect(within(errorRegion).queryByRole('alert')).not.toBeInTheDocument();
    const icon = errorRegion.querySelector('svg');
    expect(icon).not.toBeNull();
    expect(icon).toHaveAttribute('aria-hidden', 'true');
  });
});
