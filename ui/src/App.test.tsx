import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { App } from './App';

describe('App navigation, accessibility, and Connections screen', () => {
  it('renders all 6 governance screens with accessible landmarks and keyboard navigation', async () => {
    const user = userEvent.setup();
    render(<App initialScreen="connections" initialRole="DataSteward" />);

    expect(screen.getByRole('link', { name: /skip to main content/i })).toBeInTheDocument();
    const nav = screen.getByRole('navigation', { name: /primary navigation/i });
    const navButtons = within(nav).getAllByRole('button');
    expect(navButtons).toHaveLength(6);

    // Screen 1: Connections & Snapshots
    expect(await screen.findByText('clinical-backups-s3')).toBeInTheDocument();
    expect(screen.getByText('clickhouse-lower-env')).toBeInTheDocument();
    expect(screen.getByText('snap-clin-diff-02')).toBeInTheDocument();

    // Screen 2: Catalog Explorer
    await user.click(within(nav).getByRole('button', { name: /catalog explorer/i }));
    expect(
      await screen.findByRole('heading', { name: 'dbo.WideClinicalRegistry' }),
    ).toBeInTheDocument();

    // Screen 3: Classification Queue
    await user.click(within(nav).getByRole('button', { name: /classification queue/i }));
    expect(await screen.findByText('dbo.Patients.ssn')).toBeInTheDocument();

    // Screen 4: Policy Editor
    await user.click(within(nav).getByRole('button', { name: /policy editor/i }));
    expect(await screen.findByText(/table allow-list \(deny-by-default\)/i)).toBeInTheDocument();

    // Screen 5: Approvals (Four-Eyes)
    await user.click(within(nav).getByRole('button', { name: /approvals/i }));
    expect(await screen.findByText(/four-eyes dual control/i)).toBeInTheDocument();

    // Screen 6: Pipelines & Runs
    await user.click(within(nav).getByRole('button', { name: /pipelines & runs/i }));
    expect(
      await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' }),
    ).toBeInTheDocument();
  });

  it('allows registering and cancelling backup source connection and target sink forms', async () => {
    const user = userEvent.setup();
    render(<App initialScreen="connections" initialRole="Admin" />);

    await screen.findByText('clinical-backups-s3');

    // Open and cancel source form
    await user.click(screen.getByRole('button', { name: /add source/i }));
    const connForm = screen.getByRole('form', { name: /register backup source connection/i });
    await user.click(within(connForm).getByRole('button', { name: /cancel/i }));
    expect(
      screen.queryByRole('form', { name: /register backup source connection/i }),
    ).not.toBeInTheDocument();

    // Re-open and submit source form with region & secret ref
    await user.click(screen.getByRole('button', { name: /add source/i }));
    await user.type(screen.getByLabelText(/connection name/i), 'clinical-gcs-east');
    await user.selectOptions(screen.getByLabelText(/storage provider/i), 'gcs');
    await user.type(screen.getByLabelText(/backup location uri/i), 'gs://synthetic-clinical/bak/');
    const regionInput = screen.getByLabelText(/region/i);
    await user.clear(regionInput);
    await user.type(regionInput, 'us-central1');
    await user.type(screen.getByLabelText(/encrypted secret ref/i), 'sec-gcs-ro-09');
    await user.click(screen.getByRole('button', { name: /save source connection/i }));

    expect(await screen.findByText('clinical-gcs-east')).toBeInTheDocument();
    expect(screen.getByText('gs://synthetic-clinical/bak/')).toBeInTheDocument();
    expect(screen.getByText('sec-gcs-ro-09')).toBeInTheDocument();

    // Open and cancel sink form
    await user.click(screen.getByRole('button', { name: /add sink/i }));
    const sinkForm = screen.getByRole('form', { name: /register target sink/i });
    await user.click(within(sinkForm).getByRole('button', { name: /cancel/i }));
    expect(screen.queryByRole('form', { name: /register target sink/i })).not.toBeInTheDocument();

    // Re-open and submit sink form
    await user.click(screen.getByRole('button', { name: /add sink/i }));
    await user.type(screen.getByLabelText(/sink name/i), 'iceberg-qa-lake');
    await user.selectOptions(screen.getByLabelText(/sink engine/i), 'iceberg');
    await user.type(
      screen.getByLabelText(/endpoint \/ warehouse url/i),
      's3://synthetic-qa/iceberg/',
    );
    await user.type(screen.getByLabelText(/default database \/ namespace/i), 'qa_clinical');
    await user.click(screen.getByRole('button', { name: /save sink/i }));

    expect(await screen.findByText('iceberg-qa-lake')).toBeInTheDocument();
  });

  it('navigates directly to Catalog Explorer when clicking Inspect Catalog on a snapshot', async () => {
    const user = userEvent.setup();
    render(<App initialScreen="connections" initialRole="DataSteward" />);

    await screen.findByText('snap-clin-diff-02');
    const inspectButtons = screen.getAllByRole('button', { name: /inspect catalog/i });
    // Second snapshot is snap-clin-diff-02
    await user.click(inspectButtons[1]!);

    const snapshotSelect = await screen.findByLabelText(/active snapshot/i);
    expect(snapshotSelect).toHaveValue('snap-clin-diff-02');
    expect(await screen.findByText(/2 tables discovered/i)).toBeInTheDocument();
  });

  it('supports switching roles via the role switcher bar', async () => {
    const user = userEvent.setup();
    render(<App initialScreen="connections" initialRole="Viewer" />);

    const switcher = screen.getByRole('region', { name: /active role switcher/i });
    expect(within(switcher).getByText('pat.viewer')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /add source/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /add sink/i })).toBeDisabled();

    await user.click(within(switcher).getByRole('button', { name: 'Approver' }));
    expect(within(switcher).getByText('morgan.approver')).toBeInTheDocument();
  });
});
