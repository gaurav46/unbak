import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { API_BASE } from '../api/client';
import { POLICY_CLINICAL } from '../mocks/data';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

const CHILD_POLICY_ID = '00000000-0000-4000-8008-000000000099';

describe('Parent-child policy inheritance UI', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('clones a parent policy as a linked child, shows Rule source column, and detaches from parent', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'policies');

    // Wait for default parent policy to load
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    // Open Clone disclosure
    await user.click(screen.getByRole('button', { name: /^Clone$/i }));
    const cloneForm = await screen.findByRole('form', { name: /clone policy/i });

    const nameInput = within(cloneForm).getByLabelText(/new policy name/i);
    await user.clear(nameInput);
    await user.type(nameInput, 'Clinical QA Regional');

    const linkCheckbox = within(cloneForm).getByRole('checkbox', {
      name: /inherit rules from parent/i,
    });
    await user.click(linkCheckbox);
    expect(linkCheckbox).toBeChecked();

    await user.click(within(cloneForm).getByRole('button', { name: /create clone/i }));

    // Newly created linked child policy should become active
    await screen.findByRole('heading', { name: 'Clinical QA Regional' });

    // Sidebar should show nested child with Synced badge
    const childTreeBtn = await screen
      .findByTestId(`policy-tree-child-${CHILD_POLICY_ID}`)
      .catch(() => screen.getByRole('button', { name: /Clinical QA Regional/i }));
    expect(within(childTreeBtn).getByText('Synced')).toBeInTheDocument();

    // Banner should indicate inheritance from parent
    const banner = await screen.findByTestId('policy-inheritance-banner');
    expect(banner).toHaveTextContent(/Inherits from Lower-Env Clinical De-ID v2/i);

    // Overrides only toggle and Rule source column should be visible
    expect(screen.getByTestId('overrides-only-toggle')).toHaveTextContent('Overrides only (0)');
    expect(screen.getByRole('columnheader', { name: /rule source/i })).toBeInTheDocument();

    // Detach from parent should open inline confirmation before unlinking
    await user.click(screen.getByRole('button', { name: /detach from parent/i }));
    const detachRegion = await screen.findByRole('region', {
      name: /detach from parent confirmation/i,
    });
    expect(screen.getByTestId('policy-inheritance-banner')).toBeInTheDocument();
    await user.click(within(detachRegion).getByRole('button', { name: /confirm detach/i }));
    await waitFor(() => {
      expect(screen.queryByTestId('policy-inheritance-banner')).not.toBeInTheDocument();
    });
    expect(screen.queryByTestId('overrides-only-toggle')).not.toBeInTheDocument();
  });

  it('shows parent update banner, locked/overridden rule sources, overrides-only filter, and syncs with parent', async () => {
    const user = userEvent.setup();
    let synced = false;

    const childPolicyBase = {
      id: CHILD_POLICY_ID,
      name: 'Clinical QA Regional',
      description: 'Regional QA child policy',
      environment: 'lower-env' as const,
      target_mode: 'raw' as const,
      connection_id: '00000000-0000-4000-8002-000000000001',
      sink_id: '00000000-0000-4000-8004-000000000001',
      latest_version: 1,
      latest_version_state: 'draft' as const,
      latest_approved_version: null,
      parent_policy_id: POLICY_CLINICAL,
      parent_policy_name: 'Lower-Env Clinical De-ID',
      inherited_parent_version: 2,
      parent_latest_approved_version: 3,
      parent_update_available: true,
      created_by: '00000000-0000-4000-8001-000000000001',
      created_at: '2026-12-01T10:00:00Z',
      archived_at: null,
      archived_by: null,
    };

    const childDefinition = {
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Patients',
          columns: [
            { column: 'patient_id', action: 'keep', classification: null },
            { column: 'ssn', action: 'redact', classification: 'phi.direct' },
            { column: 'email', action: 'mask_email', classification: 'phi.direct' },
          ],
          rows: [],
        },
      ],
    };

    const parentPolicy = {
      id: POLICY_CLINICAL,
      name: 'Lower-Env Clinical De-ID',
      description: 'Tokenized, date-shifted clinical subset for test environments',
      environment: 'lower-env' as const,
      target_mode: 'raw' as const,
      connection_id: '00000000-0000-4000-8002-000000000001',
      sink_id: '00000000-0000-4000-8004-000000000001',
      latest_version: 3,
      latest_version_state: 'approved' as const,
      latest_approved_version: 3,
      parent_policy_id: null,
      parent_policy_name: null,
      inherited_parent_version: null,
      parent_latest_approved_version: null,
      parent_update_available: false,
      created_by: '00000000-0000-4000-8001-000000000002',
      created_at: '2026-11-10T09:00:00Z',
      archived_at: null,
      archived_by: null,
    };

    server.use(
      http.get(`${API_BASE}/policies`, () =>
        HttpResponse.json([
          parentPolicy,
          synced
            ? {
                ...childPolicyBase,
                latest_version: 2,
                inherited_parent_version: 3,
                parent_update_available: false,
              }
            : childPolicyBase,
        ]),
      ),
      http.get(`${API_BASE}/policies/${CHILD_POLICY_ID}/versions`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8009-000000000099',
            policy_id: CHILD_POLICY_ID,
            version: synced ? 2 : 1,
            state: 'draft',
            definition_hash: 'hash-child',
            author_id: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-01T10:00:00Z',
            submitted_at: null,
            finalized_at: null,
          },
        ]),
      ),
      http.get(`${API_BASE}/policies/${CHILD_POLICY_ID}/export`, ({ request }) => {
        const verParam = Number(new URL(request.url).searchParams.get('version') ?? '1');
        return HttpResponse.json({
          export_version: '1',
          exported_at: '2026-12-01T10:00:00Z',
          policy: synced
            ? {
                ...childPolicyBase,
                latest_version: 2,
                inherited_parent_version: 3,
                parent_update_available: false,
              }
            : childPolicyBase,
          version: {
            id: '00000000-0000-4000-8009-000000000099',
            policy_id: CHILD_POLICY_ID,
            version: verParam,
            state: 'draft',
            definition: childDefinition,
            definition_hash: 'hash-child',
            author_id: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-01T10:00:00Z',
            submitted_at: null,
            finalized_at: null,
          },
          approvals: [],
        });
      }),
      http.get(`${API_BASE}/policies/${CHILD_POLICY_ID}/inheritance`, () =>
        HttpResponse.json({
          policy_id: CHILD_POLICY_ID,
          parent_policy_id: POLICY_CLINICAL,
          parent_policy_name: 'Lower-Env Clinical De-ID',
          inherited_parent_version: synced ? 3 : 2,
          parent_latest_approved_version: 3,
          parent_update_available: !synced,
          pending_new_parent_rules: synced ? 0 : 2,
          pending_updated_parent_rules: 0,
          local_override_count: 1,
          parent_definition: childDefinition,
          column_origins: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              column: 'patient_id',
              origin: 'inherited',
              parent_rule: { column: 'patient_id', action: 'keep', classification: null },
              introduced_in_parent_version: null,
            },
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              column: 'ssn',
              origin: 'locked_by_parent',
              parent_rule: {
                column: 'ssn',
                action: 'redact',
                classification: 'phi.direct',
                locked_for_children: true,
              },
              introduced_in_parent_version: null,
            },
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              column: 'email',
              origin: 'overridden',
              parent_rule: { column: 'email', action: 'redact', classification: 'phi.direct' },
              introduced_in_parent_version: null,
            },
          ],
        }),
      ),
      http.post(`${API_BASE}/policies/${CHILD_POLICY_ID}/sync-parent`, () => {
        synced = true;
        return HttpResponse.json(
          {
            policy: {
              ...childPolicyBase,
              latest_version: 2,
              inherited_parent_version: 3,
              parent_update_available: false,
            },
            version: {
              id: '00000000-0000-4000-8009-000000000100',
              policy_id: CHILD_POLICY_ID,
              version: 2,
              state: 'draft',
              definition: childDefinition,
              definition_hash: 'hash-child-v2',
              author_id: '00000000-0000-4000-8001-000000000001',
              created_at: '2026-12-02T10:00:00Z',
              submitted_at: null,
              finalized_at: null,
            },
            from_parent_version: 2,
            to_parent_version: 3,
            added_parent_rules: 2,
            updated_parent_rules: 0,
            kept_overrides: 1,
            conflicts: [
              {
                kind: 'locked_by_parent',
                schema_name: 'dbo',
                table_name: 'Patients',
                column: 'ssn',
                message: 'Parent locked dbo.Patients.ssn as mandatory.',
              },
            ],
          },
          { status: 201 },
        );
      }),
    );

    renderAppAs('casey.admin', 'policies');

    // Sidebar should show nested child with Parent v3 available badge
    const childBtn = await screen.findByRole('button', { name: /Clinical QA Regional/i });
    expect(within(childBtn).getByText('Parent v3 available')).toBeInTheDocument();

    // Select the child policy
    await user.click(childBtn);
    await screen.findByRole('heading', { name: 'Clinical QA Regional' });

    // Amber sync banner should render with counts and Sync button
    const banner = await screen.findByTestId('policy-inheritance-banner');
    expect(banner).toHaveTextContent(/v2 → v3 available/i);
    expect(banner).toHaveTextContent(/2 new parent rules/i);
    expect(banner).toHaveTextContent(/1 local override kept/i);

    // Rule source badges should be visible
    expect(await screen.findByText('Locked by parent')).toBeInTheDocument();
    expect(screen.getByText('Overridden')).toBeInTheDocument();

    // Toggle Overrides only (1)
    const overridesBtn = screen.getByTestId('overrides-only-toggle');
    expect(overridesBtn).toHaveTextContent('Overrides only (1)');
    await user.click(overridesBtn);
    expect(overridesBtn).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByText('Locked by parent')).not.toBeInTheDocument();
    expect(screen.getByText('Overridden')).toBeInTheDocument();

    // Turn off Overrides only
    await user.click(overridesBtn);

    // Click Sync with parent v3
    await user.click(screen.getByRole('button', { name: /sync with parent v3/i }));
    const conflictsBox = await screen.findByTestId('policy-inheritance-sync-conflicts');
    expect(conflictsBox).toHaveTextContent(/dbo\.Patients\.ssn/i);

    // Alert node announces only the concise summary; conflict list and Dismiss stay outside role="alert".
    const alertNode = within(conflictsBox).getByRole('alert');
    expect(alertNode).toHaveTextContent(/parent sync adjusted 1 rule/i);
    expect(alertNode).not.toHaveTextContent(/dbo\.Patients\.ssn/i);
    expect(within(alertNode).queryByRole('button', { name: /^dismiss$/i })).not.toBeInTheDocument();

    // Dismissing with the keyboard unmounts the banner and moves focus off document.body.
    const dismissButton = within(conflictsBox).getByRole('button', { name: /^dismiss$/i });
    dismissButton.focus();
    expect(dismissButton).toHaveFocus();
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(screen.queryByTestId('policy-inheritance-sync-conflicts')).not.toBeInTheDocument();
    });
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByRole('heading', { name: 'Clinical QA Regional' })).toHaveFocus();
  });

  it('enforces parent locks on row selection, table exclusion, table mode, row overrides, and dirty detach', async () => {
    const user = userEvent.setup();
    let detachCalled = false;

    const childPolicyBase = {
      id: CHILD_POLICY_ID,
      name: 'Clinical QA Locked',
      description: 'Child policy with locked columns',
      environment: 'lower-env' as const,
      target_mode: 'raw' as const,
      connection_id: '00000000-0000-4000-8002-000000000001',
      sink_id: '00000000-0000-4000-8004-000000000001',
      latest_version: 1,
      latest_version_state: 'draft' as const,
      latest_approved_version: null,
      parent_policy_id: POLICY_CLINICAL,
      parent_policy_name: 'Lower-Env Clinical De-ID',
      inherited_parent_version: 2,
      parent_latest_approved_version: 2,
      parent_update_available: false,
      created_by: '00000000-0000-4000-8001-000000000001',
      created_at: '2026-12-01T10:00:00Z',
      archived_at: null,
      archived_by: null,
    };

    const childDefinition = {
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Patients',
          columns: [
            { column: 'patient_id', action: 'keep', classification: null },
            { column: 'ssn', action: 'redact', classification: 'phi.direct' },
            { column: 'email', action: 'mask_email', classification: 'phi.direct' },
          ],
          rows: [
            {
              when: "status = 'archived'",
              column_overrides: {
                ssn: 'keep',
                email: 'keep',
              },
            },
          ],
        },
      ],
    };

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([childPolicyBase])),
      http.get(`${API_BASE}/policies/${CHILD_POLICY_ID}/versions`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8009-000000000099',
            policy_id: CHILD_POLICY_ID,
            version: 1,
            state: 'draft',
            definition_hash: 'hash-child',
            author_id: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-01T10:00:00Z',
            submitted_at: null,
            finalized_at: null,
          },
        ]),
      ),
      http.get(`${API_BASE}/policies/${CHILD_POLICY_ID}/export`, () =>
        HttpResponse.json({
          export_version: '1',
          exported_at: '2026-12-01T10:00:00Z',
          policy: childPolicyBase,
          version: {
            id: '00000000-0000-4000-8009-000000000099',
            policy_id: CHILD_POLICY_ID,
            version: 1,
            state: 'draft',
            definition: childDefinition,
            definition_hash: 'hash-child',
            author_id: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-01T10:00:00Z',
            submitted_at: null,
            finalized_at: null,
          },
          approvals: [],
        }),
      ),
      http.get(`${API_BASE}/policies/${CHILD_POLICY_ID}/inheritance`, () =>
        HttpResponse.json({
          policy_id: CHILD_POLICY_ID,
          parent_policy_id: POLICY_CLINICAL,
          parent_policy_name: 'Lower-Env Clinical De-ID',
          inherited_parent_version: 2,
          parent_latest_approved_version: 2,
          parent_update_available: false,
          pending_new_parent_rules: 0,
          pending_updated_parent_rules: 0,
          local_override_count: 1,
          parent_definition: childDefinition,
          column_origins: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              column: 'patient_id',
              origin: 'inherited',
              parent_rule: { column: 'patient_id', action: 'keep', classification: null },
              introduced_in_parent_version: null,
            },
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              column: 'ssn',
              origin: 'locked_by_parent',
              parent_rule: {
                column: 'ssn',
                action: 'redact',
                classification: 'phi.direct',
                locked_for_children: true,
              },
              introduced_in_parent_version: null,
            },
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              column: 'email',
              origin: 'overridden',
              parent_rule: { column: 'email', action: 'redact', classification: 'phi.direct' },
              introduced_in_parent_version: null,
            },
          ],
        }),
      ),
      http.post(`${API_BASE}/policies/${CHILD_POLICY_ID}/detach`, () => {
        detachCalled = true;
        return HttpResponse.json({
          ...childPolicyBase,
          parent_policy_id: null,
          parent_policy_name: null,
          inherited_parent_version: null,
          parent_latest_approved_version: null,
          parent_update_available: false,
        });
      }),
    );

    renderAppAs('casey.admin', 'policies');
    await screen.findByRole('heading', { name: 'Clinical QA Locked' });
    await screen.findByText('Locked by parent');

    // Locked row selection checkbox is disabled with lock tooltip and accessible description
    const ssnSelectCheckbox = screen.getByRole('checkbox', { name: /^select column ssn$/i });
    expect(ssnSelectCheckbox).toBeDisabled();
    expect(ssnSelectCheckbox).toHaveAttribute('title', expect.stringMatching(/locked by parent/i));
    expect(ssnSelectCheckbox).toHaveAccessibleDescription(/locked by parent policy/i);

    // Table exclusion switch and table mode Select are disabled on locked table with accessible descriptions
    const tableIncludeSwitch = await screen.findByRole('switch', {
      name: /^include table dbo\.Patients$/i,
    });
    expect(tableIncludeSwitch).toHaveAttribute('aria-disabled', 'true');
    expect(tableIncludeSwitch).toHaveAccessibleDescription(/cannot exclude table dbo\.Patients/i);

    const tableModeSelect = screen.getByLabelText(/^table mode for dbo\.Patients$/i);
    expect(tableModeSelect).toBeDisabled();
    expect(tableModeSelect).toHaveAccessibleDescription(
      /cannot change table mode on dbo\.Patients/i,
    );
    expect(screen.getByTestId('table-mode-parent-lock-note')).toHaveTextContent(
      /cannot change table mode on dbo\.Patients/i,
    );

    // Existing row override targeting parent-locked column `ssn` is View-only (not Edit), while `email` stays Edit
    const lockedOverrideBtn = screen.getByRole('button', {
      name: /^view ssn override in row rule 1$/i,
    });
    expect(lockedOverrideBtn).toHaveAttribute(
      'title',
      expect.stringMatching(/row override on dbo\.Patients\.ssn is forbidden/i),
    );
    expect(screen.queryByRole('button', { name: /^edit ssn override in row rule 1$/i })).toBeNull();
    expect(
      screen.getByRole('button', { name: /^edit email override in row rule 1$/i }),
    ).toBeInTheDocument();

    // Row override column selector excludes parent-locked column `ssn`
    const rowRuleKind = screen.getByLabelText(/^row rule kind$/i);
    await user.selectOptions(rowRuleKind, 'when');
    const overrideColSelect = screen.getByLabelText(/^override column$/i);
    expect(within(overrideColSelect).queryByRole('option', { name: 'ssn' })).toBeNull();
    expect(within(overrideColSelect).getByRole('option', { name: 'email' })).toBeInTheDocument();

    // Edit an unlocked column to make the draft dirty, then verify Detach blocks dirty drafts
    const emailSelectCheckbox = screen.getByRole('checkbox', { name: /^select column email$/i });
    expect(emailSelectCheckbox).not.toBeDisabled();
    await user.click(emailSelectCheckbox);
    await user.click(screen.getByRole('button', { name: /^deny$/i }));

    // Locked column `ssn` must remain allowed
    expect(screen.getByRole('checkbox', { name: /^allow column ssn$/i })).toBeChecked();

    await user.click(screen.getByRole('button', { name: /detach from parent/i }));
    const detachRegion = await screen.findByRole('region', {
      name: /detach from parent confirmation/i,
    });
    expect(within(detachRegion).getByTestId('detach-dirty-warning')).toHaveTextContent(
      /save or discard your local draft before detaching/i,
    );
    expect(within(detachRegion).getByRole('button', { name: /confirm detach/i })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(detachCalled).toBe(false);
  });

  it('fails closed when policyInheritanceQuery errors and unlocks after Retry succeeds', async () => {
    const user = userEvent.setup();
    let shouldFail = true;

    const childPolicyBase = {
      id: CHILD_POLICY_ID,
      name: 'Clinical QA FailClosed',
      description: 'Child policy testing fail-closed inheritance',
      environment: 'lower-env' as const,
      target_mode: 'raw' as const,
      connection_id: '00000000-0000-4000-8002-000000000001',
      sink_id: '00000000-0000-4000-8004-000000000001',
      latest_version: 1,
      latest_version_state: 'draft' as const,
      latest_approved_version: null,
      parent_policy_id: POLICY_CLINICAL,
      parent_policy_name: 'Lower-Env Clinical De-ID',
      inherited_parent_version: 2,
      parent_latest_approved_version: 2,
      parent_update_available: false,
      created_by: '00000000-0000-4000-8001-000000000001',
      created_at: '2026-12-01T10:00:00Z',
      archived_at: null,
      archived_by: null,
    };

    const childDefinition = {
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Patients',
          columns: [
            { column: 'patient_id', action: 'keep', classification: null },
            { column: 'ssn', action: 'redact', classification: 'phi.direct' },
          ],
          rows: [],
        },
      ],
    };

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([childPolicyBase])),
      http.get(`${API_BASE}/policies/${CHILD_POLICY_ID}/versions`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8009-000000000099',
            policy_id: CHILD_POLICY_ID,
            version: 1,
            state: 'draft',
            definition_hash: 'hash-child',
            author_id: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-01T10:00:00Z',
            submitted_at: null,
            finalized_at: null,
          },
        ]),
      ),
      http.get(`${API_BASE}/policies/${CHILD_POLICY_ID}/export`, () =>
        HttpResponse.json({
          export_version: '1',
          exported_at: '2026-12-01T10:00:00Z',
          policy: childPolicyBase,
          version: {
            id: '00000000-0000-4000-8009-000000000099',
            policy_id: CHILD_POLICY_ID,
            version: 1,
            state: 'draft',
            definition: childDefinition,
            definition_hash: 'hash-child',
            author_id: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-01T10:00:00Z',
            submitted_at: null,
            finalized_at: null,
          },
          approvals: [],
        }),
      ),
      http.get(`${API_BASE}/policies/${CHILD_POLICY_ID}/inheritance`, () => {
        if (shouldFail) {
          return HttpResponse.json(
            { error: { code: 'internal_error', message: 'Inheritance endpoint unavailable' } },
            { status: 500 },
          );
        }
        return HttpResponse.json({
          policy_id: CHILD_POLICY_ID,
          parent_policy_id: POLICY_CLINICAL,
          parent_policy_name: 'Lower-Env Clinical De-ID',
          inherited_parent_version: 2,
          parent_latest_approved_version: 2,
          parent_update_available: false,
          pending_new_parent_rules: 0,
          pending_updated_parent_rules: 0,
          local_override_count: 0,
          parent_definition: childDefinition,
          column_origins: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              column: 'patient_id',
              origin: 'inherited',
              parent_rule: { column: 'patient_id', action: 'keep', classification: null },
              introduced_in_parent_version: null,
            },
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              column: 'ssn',
              origin: 'locked_by_parent',
              parent_rule: {
                column: 'ssn',
                action: 'redact',
                classification: 'phi.direct',
                locked_for_children: true,
              },
              introduced_in_parent_version: null,
            },
          ],
        });
      }),
    );

    renderAppAs('casey.admin', 'policies');
    await screen.findByRole('heading', { name: 'Clinical QA FailClosed' });

    // Error banner renders with Retry button and editing is locked (fail-closed)
    await waitFor(() => {
      const el = screen.getByTestId('policy-inheritance-banner');
      expect(within(el).getByRole('alert')).toHaveTextContent(
        /failed to load parent inheritance rules/i,
      );
    });
    const banner = screen.getByTestId('policy-inheritance-banner');
    expect(banner).toHaveTextContent(/failed to load parent inheritance rules/i);
    expect(banner).toHaveTextContent(/inheritance endpoint unavailable/i);

    // Read-only column inspection stays available, while editing controls stay disabled
    expect(screen.getByRole('checkbox', { name: /^allow column patient_id$/i })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: /^allow column ssn$/i })).toBeDisabled();
    expect(screen.getByLabelText(/^table mode for dbo\.Patients$/i)).toBeDisabled();

    // Retry recovers and unlocks non-locked columns while keeping parent-locked column locked
    shouldFail = false;
    await user.click(within(banner).getByRole('button', { name: /^retry$/i }));
    await waitFor(() => {
      expect(screen.getByTestId('policy-inheritance-banner')).toHaveTextContent(/synced/i);
    });
    expect(screen.getByRole('checkbox', { name: /^allow column patient_id$/i })).not.toBeDisabled();
    expect(screen.getByRole('checkbox', { name: /^allow column ssn$/i })).toBeDisabled();
  });
});
