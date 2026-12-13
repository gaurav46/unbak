import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { App } from './App';
import { setBearerToken } from './api/client';
import { MOCK_PASSWORD } from './mocks/data';
import { renderAppAs } from './test/renderApp';

/** The connection list (the name also appears as a heading in the snapshot section). */
const findConnection = async (name: string) =>
  within(await screen.findByRole('region', { name: /source connections/i })).findByText(name);

describe('sign-in', () => {
  it('signs in against POST /api/auth/login and signs out again', async () => {
    const user = userEvent.setup();
    render(<App />);

    expect(screen.getByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();
    expect(document.title).toBe('Sign in - unbak');

    await user.type(screen.getByLabelText(/username/i), 'alex.steward');
    await user.type(screen.getByLabelText(/password/i), 'wrong-password');
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/invalid username or password/i);

    await user.clear(screen.getByLabelText(/password/i));
    await user.type(screen.getByLabelText(/password/i), MOCK_PASSWORD);
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    const userPanel = await screen.findByRole('region', { name: /signed-in user/i });
    expect(within(userPanel).getByText('alex.steward')).toBeInTheDocument();
    expect(within(userPanel).getByText('Data Steward')).toBeInTheDocument();
    expect(await findConnection('clinical-backups-s3')).toBeInTheDocument();

    await user.click(within(userPanel).getByRole('button', { name: /sign out/i }));
    expect(screen.getByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();
    expect(document.title).toBe('Sign in - unbak');
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(/signed out/i);
  });

  it('returns to the login screen when the server rejects the token and resets activeScreen on re-sign-in', async () => {
    renderAppAs('alex.steward');
    // Simulate an expired or revoked token while navigating to a non-default screen.
    setBearerToken('revoked-token');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /pipelines & runs/i }));

    expect(await screen.findByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();
    expect(within(screen.getByRole('main')).getByRole('status')).toHaveTextContent(
      /session expired or was revoked/i,
    );

    // Re-signing in as the same user resets activeScreen back to initialScreen.
    await user.type(screen.getByLabelText(/username/i), 'alex.steward');
    await user.type(screen.getByLabelText(/password/i), MOCK_PASSWORD);
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    expect(
      await screen.findByRole('heading', { name: 'Connections & Snapshots', level: 1 }),
    ).toBeInTheDocument();
    expect(document.title).toBe('Connections & Snapshots - unbak');
    expect(await findConnection('clinical-backups-s3')).toBeInTheDocument();
  });

  it('resets activeScreen and snapshotSelection when signing out from Users & Access and signing in as a non-admin', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin');

    // Select a non-default snapshot via Connections -> Catalog Explorer.
    await user.click(
      await screen.findByRole('button', {
        name: /inspect catalog of claims@2026-12-05T02:00:00Z/i,
      }),
    );
    expect(await screen.findByRole('heading', { name: 'public.claims' })).toBeInTheDocument();

    // Navigate to Users & Access as admin, then sign out.
    const nav = screen.getByRole('navigation', { name: /primary navigation/i });
    await user.click(within(nav).getByRole('button', { name: /users & access/i }));
    expect(
      await screen.findByRole('heading', { name: 'Users & Access', level: 1 }),
    ).toBeInTheDocument();

    const adminPanel = screen.getByRole('region', { name: /signed-in user/i });
    await user.click(within(adminPanel).getByRole('button', { name: /sign out/i }));
    expect(screen.getByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();

    // Sign in as a non-admin viewer and verify landing on Connections & Snapshots.
    await user.type(screen.getByLabelText(/username/i), 'pat.viewer');
    await user.type(screen.getByLabelText(/password/i), MOCK_PASSWORD);
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    expect(
      await screen.findByRole('heading', { name: 'Connections & Snapshots', level: 1 }),
    ).toBeInTheDocument();
    expect(document.title).toBe('Connections & Snapshots - unbak');
    expect(screen.queryByText(/administrator permissions required/i)).not.toBeInTheDocument();
    expect(await findConnection('clinical-backups-s3')).toBeInTheDocument();

    // Opening Catalog Explorer confirms snapshotSelection was cleared back to the default snapshot.
    const viewerNav = screen.getByRole('navigation', { name: /primary navigation/i });
    await user.click(within(viewerNav).getByRole('button', { name: /catalog explorer/i }));
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'public.claims' })).not.toBeInTheDocument();
  });
});

describe('navigation and Connections screen', () => {
  it('renders all seven screens against the server API', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward');

    expect(screen.getByRole('link', { name: /skip to main content/i })).toBeInTheDocument();
    expect(document.title).toBe('Connections & Snapshots - unbak');
    const nav = screen.getByRole('navigation', { name: /primary navigation/i });
    expect(within(nav).getAllByRole('button')).toHaveLength(7);

    expect(await findConnection('clinical-backups-s3')).toBeInTheDocument();
    expect(screen.getByText('clickhouse-lower-env')).toBeInTheDocument();
    expect(await screen.findByText('ClinicalDW_diff_20261204.bak')).toBeInTheDocument();

    await user.click(within(nav).getByRole('button', { name: /catalog explorer/i }));
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();
    expect(document.title).toBe('Catalog Explorer - unbak');
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(/catalog explorer/i);

    await user.click(within(nav).getByRole('button', { name: /classification queue/i }));
    expect(await screen.findByText('dbo.Patients.ssn')).toBeInTheDocument();
    expect(document.title).toBe('Classification Queue - unbak');
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(/classification queue/i);

    await user.click(within(nav).getByRole('button', { name: /policy editor/i }));
    expect(await screen.findByText(/table allow-list \(deny-by-default\)/i)).toBeInTheDocument();
    expect(document.title).toBe('Policy Editor - unbak');

    await user.click(within(nav).getByRole('button', { name: /approvals/i }));
    expect(await screen.findByText(/four-eyes dual control/i)).toBeInTheDocument();
    expect(document.title).toBe('Approvals (Four-Eyes) - unbak');

    await user.click(within(nav).getByRole('button', { name: /pipelines & runs/i }));
    expect(await screen.findByText('clinical-lowerenv-to-clickhouse')).toBeInTheDocument();
    expect(document.title).toBe('Pipelines & Runs - unbak');

    await user.click(within(nav).getByRole('button', { name: /users & access/i }));
    expect(await screen.findByRole('heading', { name: /users & access/i })).toBeInTheDocument();
    expect(document.title).toBe('Users & Access - unbak');
  });

  it('lets an operator register a source connection and a sink', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator');
    await findConnection('clinical-backups-s3');

    await user.click(screen.getByRole('button', { name: /add source/i }));
    await user.type(screen.getByLabelText(/connection name/i), 'clinical-gcs-east');
    await user.selectOptions(screen.getByLabelText(/source kind/i), 'mssql-bak');
    const config = screen.getByLabelText(/config \(json, no secrets\)/i);
    await user.clear(config);
    await user.click(config);
    await user.paste('{"uri": "gs://synthetic-clinical/bak/"}');
    await user.click(screen.getByRole('button', { name: /save source connection/i }));

    expect(await findConnection('clinical-gcs-east')).toBeInTheDocument();
    expect(screen.getByText('uri=gs://synthetic-clinical/bak/')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /add sink/i }));
    await user.type(screen.getByLabelText(/sink name/i), 'iceberg-qa-lake');
    await user.selectOptions(screen.getByLabelText(/sink engine/i), 'iceberg');
    await user.type(screen.getByLabelText(/object store url/i), 's3://synthetic-qa/iceberg/');
    await user.click(screen.getByRole('button', { name: /save sink/i }));

    expect(await screen.findByText('iceberg-qa-lake')).toBeInTheDocument();
  });

  it('rejects malformed connection config before calling the server', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator');
    await findConnection('clinical-backups-s3');

    await user.click(screen.getByRole('button', { name: /add source/i }));
    await user.type(screen.getByLabelText(/connection name/i), 'broken');
    const config = screen.getByLabelText(/config \(json, no secrets\)/i);
    await user.clear(config);
    await user.type(config, 'not json');
    await user.click(screen.getByRole('button', { name: /save source connection/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/not valid json/i);
  });

  it('disables registration for roles the server would refuse', async () => {
    renderAppAs('alex.steward');
    await findConnection('clinical-backups-s3');
    expect(screen.getByRole('button', { name: /add source/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /add sink/i })).toBeDisabled();
  });

  it('navigates to Catalog Explorer when inspecting a snapshot', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward');

    await user.click(
      await screen.findByRole('button', {
        name: /inspect catalog of claims@2026-12-05T02:00:00Z/i,
      }),
    );
    expect(await screen.findByRole('heading', { name: 'public.claims' })).toBeInTheDocument();
  });
});
