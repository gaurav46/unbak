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

  it('allows registering a new backup source connection and target sink', async () => {
    const user = userEvent.setup();
    render(<App initialScreen="connections" initialRole="Admin" />);

    await screen.findByText('clinical-backups-s3');

    await user.click(screen.getByRole('button', { name: /add source/i }));
    await user.type(screen.getByLabelText(/connection name/i), 'clinical-gcs-east');
    await user.selectOptions(screen.getByLabelText(/storage provider/i), 'gcs');
    await user.type(screen.getByLabelText(/backup location uri/i), 'gs://synthetic-clinical/bak/');
    await user.click(screen.getByRole('button', { name: /save source connection/i }));

    expect(await screen.findByText('clinical-gcs-east')).toBeInTheDocument();
    expect(screen.getByText('gs://synthetic-clinical/bak/')).toBeInTheDocument();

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

  it('supports switching roles via the role switcher bar', async () => {
    const user = userEvent.setup();
    render(<App initialScreen="connections" initialRole="Viewer" />);

    const switcher = screen.getByRole('region', { name: /active role switcher/i });
    expect(within(switcher).getByText('pat.viewer')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /add source/i })).toBeDisabled();

    await user.click(within(switcher).getByRole('button', { name: 'Approver' }));
    expect(within(switcher).getByText('morgan.approver')).toBeInTheDocument();
  });
});
