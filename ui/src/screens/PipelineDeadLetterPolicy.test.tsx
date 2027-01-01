import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setRunPollIntervalMs } from '../api/hooks';
import { PIPELINE_CLAIMS, PIPELINE_CLINICAL } from '../mocks/data';
import { renderAppAs } from '../test/renderApp';

function getPipelineCardByName(name: string): HTMLElement {
  const heading = screen.getByRole('heading', { name });
  const card = heading.closest<HTMLElement>('[role="listitem"]');
  if (!card) {
    throw new Error(`Could not find pipeline listitem for "${name}"`);
  }
  return card;
}

describe('Pipeline dead-letter policy controls and run recovery link', () => {
  beforeEach(() => setRunPollIntervalMs(20));
  afterEach(() => setRunPollIntervalMs(2000));

  it('creates a pipeline with Quarantine & continue dead_letter_policy and persists it', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await user.click(screen.getByRole('button', { name: /new pipeline/i }));

    const form = await screen.findByRole('form', { name: /create pipeline/i });
    await user.type(within(form).getByLabelText(/pipeline name/i), 'orders-dlq-pipeline');

    const dlqSection = within(form).getByTestId('create-pipeline-dead-letter-policy');
    await user.click(within(dlqSection).getByRole('button', { name: 'Quarantine & continue' }));

    await user.type(
      within(dlqSection).getByLabelText(/object-store uri prefix/i),
      's3://prod-unbak-dlq/orders/',
    );
    const keyControl = await within(dlqSection).findByLabelText(/^encryption key$/i);
    if (keyControl.tagName === 'SELECT') {
      const options = within(keyControl).getAllByRole<HTMLOptionElement>('option');
      const selectable = options.find((opt) => opt.value && opt.value !== '__custom_key_id__');
      expect(selectable).toBeDefined();
      await user.selectOptions(keyControl, selectable!.value);
    } else {
      await user.type(keyControl, 'kms-dlq-prod');
    }

    await user.type(within(dlqSection).getByLabelText(/key version/i), '3');
    const maxRejected = within(dlqSection).getByLabelText(/max rejected rows per partition/i);
    await user.clear(maxRejected);
    await user.type(maxRejected, '750');
    await user.type(within(dlqSection).getByLabelText(/allowed columns/i), 'order_id{Enter}');

    await user.click(within(form).getByRole('button', { name: /^create pipeline$/i }));

    await screen.findByRole('heading', { name: 'orders-dlq-pipeline' });

    // Re-open Edit on the newly created pipeline to verify dead_letter_policy persisted.
    const card = getPipelineCardByName('orders-dlq-pipeline');
    await user.click(within(card).getByRole('button', { name: 'Edit orders-dlq-pipeline' }));

    const editForm = await screen.findByRole('form', {
      name: /edit pipeline orders-dlq-pipeline/i,
    });
    expect(within(editForm).getByRole('button', { name: 'Quarantine & continue' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(editForm).getByLabelText(/object-store uri prefix/i)).toHaveValue(
      's3://prod-unbak-dlq/orders/',
    );
    expect(within(editForm).getByLabelText(/key version/i)).toHaveValue(3);
    expect(within(editForm).getByLabelText(/max rejected rows per partition/i)).toHaveValue(750);
    expect(within(editForm).getByRole('button', { name: 'Remove order_id' })).toBeInTheDocument();
  });

  it('loads saved dead_letter_policy in EditPipelineForm, triggers dirty guard, saves updates, and pre-fills ClonePipelineModal', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    const card = getPipelineCardByName('clinical-lowerenv-to-clickhouse');

    // Open EditPipelineForm and verify seeded quarantine settings are loaded
    await user.click(
      within(card).getByRole('button', { name: 'Edit clinical-lowerenv-to-clickhouse' }),
    );
    const editForm = await screen.findByRole('form', {
      name: /edit pipeline clinical-lowerenv-to-clickhouse/i,
    });
    const dlqSection = within(editForm).getByTestId(
      `edit-pipeline-dead-letter-policy-${PIPELINE_CLINICAL}`,
    );
    expect(
      within(dlqSection).getByRole('button', { name: 'Quarantine & continue' }),
    ).toHaveAttribute('aria-pressed', 'true');
    const uriInput = within(dlqSection).getByLabelText(/object-store uri prefix/i);
    expect(uriInput).toHaveValue('s3://clinical-dlq-prod/unbak');

    await user.clear(uriInput);
    await user.type(uriInput, 'gs://clinical-dlq-prod/quarantine/');

    // Attempting to navigate away triggers the Unsaved pipeline changes dirty guard
    await user.click(screen.getByRole('link', { name: /connections/i }));
    const dirtyDialog = await screen.findByRole('dialog', { name: /unsaved pipeline changes/i });
    await user.click(within(dirtyDialog).getByRole('button', { name: /stay/i }));

    // Save Changes persists the updated dead_letter_policy
    await user.click(within(editForm).getByRole('button', { name: /save changes/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole('form', { name: /edit pipeline clinical-lowerenv-to-clickhouse/i }),
      ).not.toBeInTheDocument();
    });

    // Clone the updated pipeline and verify dead_letter_policy is pre-filled and submitted
    const updatedCard = getPipelineCardByName('clinical-lowerenv-to-clickhouse');
    await user.click(
      within(updatedCard).getByRole('button', { name: 'Clone clinical-lowerenv-to-clickhouse' }),
    );
    const cloneDlq = await screen.findByTestId('clone-pipeline-dead-letter-policy');
    const cloneDialog = cloneDlq.closest<HTMLElement>('[role="dialog"]')!;
    expect(within(cloneDlq).getByRole('button', { name: 'Quarantine & continue' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(cloneDlq).getByLabelText(/object-store uri prefix/i)).toHaveValue(
      'gs://clinical-dlq-prod/quarantine/',
    );

    const cloneNameInput = within(cloneDialog).getByLabelText(/new pipeline name/i);
    await user.clear(cloneNameInput);
    await user.type(cloneNameInput, 'clinical-dlq-clone');
    await user.click(within(cloneDialog).getByRole('button', { name: /^clone pipeline$/i }));

    await screen.findByRole('heading', { name: 'clinical-dlq-clone' });
    const clonedCard = getPipelineCardByName('clinical-dlq-clone');
    await user.click(within(clonedCard).getByRole('button', { name: 'Edit clinical-dlq-clone' }));
    const clonedEditForm = await screen.findByRole('form', {
      name: /edit pipeline clinical-dlq-clone/i,
    });
    expect(
      within(clonedEditForm).getByRole('button', { name: 'Quarantine & continue' }),
    ).toHaveAttribute('aria-pressed', 'true');
    expect(within(clonedEditForm).getByLabelText(/object-store uri prefix/i)).toHaveValue(
      'gs://clinical-dlq-prod/quarantine/',
    );
  });

  it('opens EditPipelineForm focused on Dead-Letter Quarantine from RunDetail Rejected Records empty state, and hides action for read-only users', async () => {
    const user = userEvent.setup();
    const { unmount } = renderAppAs('casey.admin', 'pipelines');

    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });
    const claimsCard = getPipelineCardByName('claims-to-iceberg-lake');

    // Start a run on claims-to-iceberg-lake (fail_partition mode) so RunDetail opens
    await user.click(
      within(claimsCard).getByRole('button', { name: 'Start run claims-to-iceberg-lake' }),
    );

    const runDetailContainer = await screen.findByTestId('run-detail-container');
    const rejectedTab = await within(runDetailContainer).findByRole('tab', {
      name: /rejected records/i,
    });
    await user.click(rejectedTab);

    // Plain-language empty state with zero raw fail_partition text
    expect(
      await within(runDetailContainer).findByText(
        /Dead-letter quarantine is off for this run\. Rows that fail validation stop the partition instead of being quarantined\./i,
      ),
    ).toBeInTheDocument();
    expect(within(runDetailContainer).queryByText(/fail_partition/i)).not.toBeInTheDocument();

    const configureBtn = within(runDetailContainer).getByRole('button', {
      name: /configure dead-letter policy/i,
    });
    await user.click(configureBtn);

    const dlqSection = await screen.findByTestId(
      `edit-pipeline-dead-letter-policy-${PIPELINE_CLAIMS}`,
    );
    await waitFor(() => {
      expect(dlqSection).toHaveFocus();
    });

    unmount();

    // Read-only user (pat.viewer) must not see Configure dead-letter policy button
    renderAppAs('pat.viewer', 'pipelines');
    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });
    const viewerClaimsRows = await screen.findAllByText('claims-to-iceberg-lake');
    const viewerClaimsRunRow = viewerClaimsRows
      .map((el) => el.closest('tr'))
      .find((tr): tr is HTMLTableRowElement => tr !== null);
    expect(viewerClaimsRunRow).toBeDefined();
    await user.click(within(viewerClaimsRunRow!).getAllByRole('button')[0]!);

    const viewerRunDetail = await screen.findByTestId('run-detail-container');
    const viewerRejectedTab = await within(viewerRunDetail).findByRole('tab', {
      name: /rejected records/i,
    });
    await user.click(viewerRejectedTab);
    expect(
      await within(viewerRunDetail).findByText(
        /Dead-letter quarantine is off for this run\. Rows that fail validation stop the partition instead of being quarantined\./i,
      ),
    ).toBeInTheDocument();
    expect(within(viewerRunDetail).queryByText(/fail_partition/i)).not.toBeInTheDocument();
    expect(
      within(viewerRunDetail).queryByRole('button', { name: /configure dead-letter policy/i }),
    ).not.toBeInTheDocument();
  });

  it('configures dead_letter_policy on GuidedPipelineSetupWizard Step 5 and submits it', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'pipelines');

    const guidedBtn = await screen.findByRole('button', { name: /guided setup/i });
    await user.click(guidedBtn);

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');

    // Step 1: pick existing source
    await user.click(await within(wizard).findByRole('radio', { name: /clinical-backups-s3/i }));
    await user.click(within(wizard).getByRole('button', { name: /continue to target sink/i }));

    // Step 2: pick existing sink
    await user.click(await within(wizard).findByRole('radio', { name: /clickhouse-lower-env/i }));
    await user.click(within(wizard).getByRole('button', { name: /continue to tables & policy/i }));

    // Step 3: pick existing approved policy (jumps straight to Step 5)
    await user.click(
      await within(wizard).findByRole('radio', { name: /lower-env clinical de-id/i }),
    );
    const toScheduleBtn = within(wizard).getByRole('button', { name: /continue to schedule/i });
    await waitFor(() => expect(toScheduleBtn).toBeEnabled());
    await user.click(toScheduleBtn);

    // Step 5: configure dead-letter quarantine policy and create pipeline
    const step5 = await within(wizard).findByTestId('wizard-step-5');
    const nameInput = within(step5).getByLabelText(/pipeline name/i);
    await user.clear(nameInput);
    await user.type(nameInput, 'wizard-dlq-pipeline');

    const dlqSection = within(step5).getByTestId('wizard-pipeline-dead-letter-policy');
    await user.click(within(dlqSection).getByRole('button', { name: 'Quarantine & continue' }));
    await user.type(
      within(dlqSection).getByLabelText(/object-store uri prefix/i),
      'az://prod-dlq/wizard/',
    );
    const keyControl = await within(dlqSection).findByLabelText(/^encryption key$/i);
    if (keyControl.tagName === 'SELECT') {
      const options = within(keyControl).getAllByRole<HTMLOptionElement>('option');
      const selectable = options.find((opt) => opt.value && opt.value !== '__custom_key_id__');
      expect(selectable).toBeDefined();
      await user.selectOptions(keyControl, selectable!.value);
    } else {
      await user.type(keyControl, 'kms-wizard-dlq');
    }

    await user.click(within(wizard).getByRole('button', { name: /^create pipeline$/i }));

    await screen.findByRole('heading', { name: 'wizard-dlq-pipeline' });
    const createdCard = getPipelineCardByName('wizard-dlq-pipeline');
    await user.click(within(createdCard).getByRole('button', { name: 'Edit wizard-dlq-pipeline' }));
    const editForm = await screen.findByRole('form', {
      name: /edit pipeline wizard-dlq-pipeline/i,
    });
    expect(within(editForm).getByRole('button', { name: 'Quarantine & continue' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(editForm).getByLabelText(/object-store uri prefix/i)).toHaveValue(
      'az://prod-dlq/wizard/',
    );
  });
});
