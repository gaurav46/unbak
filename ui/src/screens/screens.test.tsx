import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setRunPollIntervalMs } from '../api/hooks';
import { WIDE_TABLE_COLUMN_COUNT } from '../mocks/data';
import { renderAppAs } from '../test/renderApp';

describe('Catalog Explorer', () => {
  it('virtualizes a 1,040-column table and filters it', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('button', { name: /WideClinicalRegistry/ }));
    const total = WIDE_TABLE_COLUMN_COUNT.toLocaleString('en-US');
    expect(
      await screen.findByText(new RegExp(`showing ${total} of ${total} columns`, 'i')),
    ).toBeInTheDocument();
    const grid = screen.getByTestId('virtualized-column-grid');
    expect(within(grid).getAllByRole('row').length).toBeLessThan(80);

    await user.click(screen.getByLabelText(/unsupported types only/i));
    expect(await screen.findByText(/showing 4 of/i)).toBeInTheDocument();
  });
});

describe('Classification Queue', () => {
  it('shows masked samples to a steward, never unmasked, and records reviews', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'classifications');

    const card = await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });
    expect(within(card).getByText('***-**-4821')).toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: /unmask/i })).not.toBeInTheDocument();

    await user.click(within(card).getByRole('checkbox', { name: /select dbo\.Patients\.ssn/i }));
    await user.click(screen.getByRole('button', { name: /accept selected \(1\)/i }));
    expect(await within(card).findByText('accepted')).toBeInTheDocument();

    const zip = screen.getByRole('article', { name: /dbo\.Patients\.zip_code/i });
    await user.selectOptions(within(zip).getByLabelText(/override label/i), 'pii');
    await user.click(
      within(zip).getByRole('button', { name: /^override dbo\.Patients\.zip_code$/i }),
    );
    expect(await within(zip).findByText('overridden')).toBeInTheDocument();
  });

  it('lets an approver unmask with an audited reason', async () => {
    const user = userEvent.setup();
    renderAppAs('morgan.approver', 'classifications');

    const card = await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });
    await user.click(within(card).getByRole('button', { name: /unmask \(audited\)/i }));
    await user.type(within(card).getByLabelText(/audit justification/i), 'Verify detector hit');
    await user.click(within(card).getByRole('button', { name: /confirm audited unmask/i }));

    expect(await within(card).findByText('900-12-4821')).toBeInTheDocument();
    expect(within(card).getByText(/unmasked samples \(audit entry/i)).toBeInTheDocument();

    await user.click(within(card).getByRole('button', { name: /re-mask samples/i }));
    expect(within(card).queryByText('900-12-4821')).not.toBeInTheDocument();
  });

  it('shows no sample values to a viewer', async () => {
    renderAppAs('pat.viewer', 'classifications');
    const card = await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });
    expect(within(card).getByText(/samples are not shown for your role/i)).toBeInTheDocument();
    expect(within(card).queryByText('***-**-4821')).not.toBeInTheDocument();
  });
});

describe('Policy Editor', () => {
  it('saves a new draft version, shows server validation errors, and submits it', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await user.click(await screen.findByRole('button', { name: /Lower-Env Clinical De-ID/ }));
    expect(await screen.findByText('v3')).toBeInTheDocument();
    // Wait for the policy's catalog so every column is listed.
    const allow = await screen.findByRole('checkbox', { name: /allow column first_name/i });
    await user.click(allow);
    await user.click(screen.getByRole('button', { name: /save as v4 \(draft\)/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /lower-env policy requires every selected column to be classified/i,
    );

    await user.selectOptions(screen.getByLabelText(/classification for first_name/i), 'phi.direct');
    const firstNameAction = screen.getByLabelText(/action for first_name/i);
    expect(within(firstNameAction).getByRole('option', { name: /^keep\b/ })).toBeDisabled();
    await expect(
      within(screen.getByRole('main')).findByText(/blocked in lower-env: `keep` is not allowed/i),
    ).resolves.toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText(/action for first_name/i), 'redact');
    await user.click(screen.getByRole('button', { name: /save as v4 \(draft\)/i }));
    const main = screen.getByRole('main');
    expect(await within(main).findByText(/saved as draft v4/i)).toHaveAttribute('role', 'status');

    await user.click(await screen.findByRole('button', { name: /submit v4 for approval/i }));
    const submitDialog = await screen.findByRole('dialog', {
      name: /review changes before submitting v4/i,
    });
    await user.click(within(submitDialog).getByRole('button', { name: /confirm & submit v4/i }));
    expect(await within(main).findByText(/v4 submitted for approval/i)).toHaveAttribute(
      'role',
      'status',
    );
  });

  it('is read-only for a viewer', async () => {
    renderAppAs('pat.viewer', 'policies');
    expect(
      await screen.findByText(/editing requires the data steward or admin role/i),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /new policy/i })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });
});

describe('Approvals', () => {
  it('blocks self-approval and records a peer approval', async () => {
    const user = userEvent.setup();
    renderAppAs('morgan.approver', 'approvals');

    const selfAuthored = await screen.findByRole('article', {
      name: /approval review for Claims Sandbox Subset version 2/i,
    });
    // Wait for lazy export loading status to settle; guard status coexists with persistent empty LoadingStatus.
    await within(selfAuthored).findByRole('table');
    expect(
      within(selfAuthored)
        .getAllByRole('status')
        .some((el) => /four-eyes: you authored/i.test(el.textContent ?? '')),
    ).toBe(true);
    expect(within(selfAuthored).getByRole('button', { name: /approve policy v2/i })).toBeDisabled();

    const peer = screen.getByRole('article', {
      name: /approval review for Lower-Env Clinical De-ID version 3/i,
    });
    await within(peer).findByRole('table');
    expect(
      within(peer)
        .getAllByRole('status')
        .some((el) => /four-eyes eligible/i.test(el.textContent ?? '')),
    ).toBe(true);
    expect(within(peer).getAllByText('Added').length).toBeGreaterThan(0);
    expect(within(peer).getByText('Removed')).toBeInTheDocument();
    expect(within(peer).getByText('Changed')).toBeInTheDocument();

    await user.type(within(peer).getByLabelText(/review comment/i), 'Verified tokenization.');
    await user.click(within(peer).getByRole('button', { name: /approve policy v3/i }));
    await user.click(within(peer).getByRole('button', { name: /confirm approve v3/i }));

    expect(await within(peer).findByText('Approved')).toBeInTheDocument();
    expect(within(peer).getByText(/verified tokenization/i)).toBeInTheDocument();
  });

  it('disables decisions for non-approvers', async () => {
    renderAppAs('alex.steward', 'approvals');
    const peer = await screen.findByRole('article', {
      name: /approval review for Lower-Env Clinical De-ID version 3/i,
    });
    // Wait for lazy export loading status to settle; guard status coexists with persistent empty LoadingStatus.
    await within(peer).findByRole('table');
    expect(
      within(peer)
        .getAllByRole('status')
        .some((el) => /requires the approver role/i.test(el.textContent ?? '')),
    ).toBe(true);
    expect(within(peer).getByRole('button', { name: /approve policy v3/i })).toBeDisabled();
  });
});

describe('Pipelines & Runs', () => {
  beforeEach(() => setRunPollIntervalMs(20));
  afterEach(() => setRunPollIntervalMs(2000));

  it('dry-runs, starts a run, follows it to commit and shows the compliance report', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await user.click(
      await screen.findByRole('button', {
        name: /dry run \(plan\) clinical-lowerenv-to-clickhouse/i,
      }),
    );
    const plan = await screen.findByRole('region', { name: /dry-run execution plan/i });
    expect(within(plan).getByText('Selective')).toBeInTheDocument();

    await user.click(
      screen.getByRole('button', { name: /start run clinical-lowerenv-to-clickhouse/i }),
    );
    await waitFor(
      () =>
        expect(
          within(screen.getByRole('article', { name: /^Run / })).getByText('Committed'),
        ).toBeInTheDocument(),
      {
        timeout: 5000,
      },
    );
    expect(await screen.findByText(/canary leak scan/i)).toHaveTextContent(/passed/i);
    expect(await screen.findByText(/column lineage/i)).toBeInTheDocument();
    await act(async () => {});
  });

  it('refuses to start runs for a steward', async () => {
    renderAppAs('alex.steward', 'pipelines');
    expect(
      await screen.findByRole('button', { name: /start run clinical-lowerenv-to-clickhouse/i }),
    ).toHaveAttribute('aria-disabled', 'true');
  });
});
