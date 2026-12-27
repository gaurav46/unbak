import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { getBearerToken } from './api/client';
import {
  MAX_LAZY_RETRIES,
  resetAllLazyLoaders,
  setLazyImportInterceptor,
} from './lib/lazyWithRetry';

let renderCrash = false;

vi.mock('./screens/PipelinesRunsScreen', () => ({
  PipelinesRunsScreen: () => {
    if (renderCrash) {
      throw new Error('Simulated Pipelines render crash');
    }
    return <div>Pipelines screen loaded</div>;
  },
}));

import { renderAppAs } from './test/renderApp';

describe('App screen-level ErrorBoundary and retryable lazy loaders', () => {
  beforeEach(() => {
    renderCrash = false;
    resetAllLazyLoaders();
    setLazyImportInterceptor(null);
  });

  afterEach(() => {
    renderCrash = false;
    setLazyImportInterceptor(null);
    resetAllLazyLoaders();
    window.history.replaceState(null, '', '/');
    vi.restoreAllMocks();
  });

  it('automatically retries transient rejected React.lazy imports before surfacing an error', async () => {
    let attempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'pipelines') {
        attempts += 1;
        if (attempts <= MAX_LAZY_RETRIES) {
          return Promise.reject(
            new TypeError(
              `Failed to fetch dynamically imported module: PipelinesRunsScreen-blip-${attempts}.js`,
            ),
          );
        }
      }
      return importer();
    });

    renderAppAs('casey.admin', 'pipelines');

    expect(await screen.findByText('Pipelines screen loaded')).toBeInTheDocument();
    expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(getBearerToken() !== null).toBe(true);
  });

  it('recovers from a rejected React.lazy import on Try again while preserving bearerToken', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let shouldFailChunk = true;
    let attempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'pipelines') {
        attempts += 1;
        if (shouldFailChunk) {
          return Promise.reject(
            new TypeError(
              'Failed to fetch dynamically imported module: PipelinesRunsScreen-abc123.js',
            ),
          );
        }
      }
      return importer();
    });

    renderAppAs('casey.admin', 'pipelines');
    const initialToken = getBearerToken();
    expect(initialToken).not.toBeNull();

    const alert = await screen.findByRole('alert');
    expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(alert).toHaveTextContent('Unable to display Pipelines & Runs.');
    expect(alert).toHaveTextContent(
      'This view could not be loaded after a brief network interruption. Your session is still active. Click Try again to reload this screen in place, or choose another screen from the navigation rail.',
    );
    expect(alert).toHaveTextContent(
      'Still not loading after a recent deployment? Reloading the console clears your active session and requires signing in again.',
    );
    expect(alert).not.toHaveTextContent('PipelinesRunsScreen-abc123.js');
    expect(screen.getByRole('button', { name: 'Reload & sign in again' })).toBeInTheDocument();
    expect(screen.getByText('casey.admin')).toBeInTheDocument();

    // Connectivity returns; clicking Try again creates a fresh React.lazy loader and keeps the token.
    shouldFailChunk = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByText('Pipelines screen loaded')).toBeInTheDocument();
    expect(attempts).toBe(MAX_LAZY_RETRIES + 2);
    expect(getBearerToken()).toBe(initialToken);
    expect(getBearerToken() !== null).toBe(true);
  });

  it('resets a failed screen loader when navigating away and recovers cleanly on return', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let shouldFailChunk = true;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'pipelines' && shouldFailChunk) {
        return Promise.reject(
          new TypeError(
            'Failed to fetch dynamically imported module: PipelinesRunsScreen-def456.js',
          ),
        );
      }
      return importer();
    });

    renderAppAs('casey.admin', 'connections');
    expect(await screen.findByText('Source Connections')).toBeInTheDocument();

    // Switching to Pipelines fails all automatic retries and shows the alert panel.
    await user.click(screen.getByRole('link', { name: /Pipelines/i }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Unable to display Pipelines & Runs.');
    expect(screen.getByText('casey.admin')).toBeInTheDocument();

    // Switching back to Connections clears the alert and resets the failed Pipelines loader.
    await user.click(screen.getByRole('link', { name: /Connections/i }));
    expect(await screen.findByText('Source Connections')).toBeInTheDocument();
    expect(screen.queryByText('Unable to display Pipelines & Runs.')).not.toBeInTheDocument();

    // Once connectivity recovers, returning to Pipelines fetches fresh without a page reload.
    shouldFailChunk = false;
    await user.click(screen.getByRole('link', { name: /Pipelines/i }));
    expect(await screen.findByText('Pipelines screen loaded')).toBeInTheDocument();
    expect(getBearerToken() !== null).toBe(true);
  });

  it('recovers when the workspace chunk fails to load and the operator clicks Try again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let shouldFailWorkspace = true;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'workspace' && shouldFailWorkspace) {
        return Promise.reject(
          new TypeError(
            'Failed to fetch dynamically imported module: AuthenticatedWorkspace-xyz.js',
          ),
        );
      }
      return importer();
    });

    renderAppAs('casey.admin', 'connections');
    const initialToken = getBearerToken();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Unable to load workspace.');
    expect(screen.getByRole('button', { name: 'Reload & sign in again' })).toBeInTheDocument();

    shouldFailWorkspace = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Source Connections')).toBeInTheDocument();
    expect(getBearerToken()).toBe(initialToken);
  });

  it('catches a screen render exception inside AppShell, preserves the session, and recovers on Try again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();
    renderCrash = true;

    renderAppAs('casey.admin', 'pipelines');

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Unable to display Pipelines & Runs.');
    expect(alert).toHaveTextContent('Your session is still active.');
    expect(screen.getByText('casey.admin')).toBeInTheDocument();

    renderCrash = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Pipelines screen loaded')).toBeInTheDocument();
  });

  it('recovers when the invite-activation lazy chunk fails and resets it on route cleanup', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let shouldFailChunk = true;
    let attempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'invite-activation') {
        attempts += 1;
        if (shouldFailChunk) {
          return Promise.reject(
            new TypeError(
              'Failed to fetch dynamically imported module: InviteActivationScreen-abc123.js',
            ),
          );
        }
      }
      return importer();
    });

    window.history.replaceState(null, '', '/invite/test-invite-token');
    render(<App />);

    const alert = await screen.findByRole('alert');
    expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(alert).toHaveTextContent('Unable to load account activation.');

    // Navigating away via popstate resets the failed loader via resetIfFailed().
    act(() => {
      window.history.replaceState(null, '', '/');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(await screen.findByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();

    // Returning to /invite/:token retries from a fresh loader; failing again can recover via Try again.
    act(() => {
      window.history.replaceState(null, '', '/invite/test-invite-token');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Unable to load account activation.',
    );

    shouldFailChunk = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(
      await screen.findByRole('heading', { name: /activate your unbak account/i }),
    ).toBeInTheDocument();
  });

  it('recovers when the password-reset lazy chunk fails and retries on Try again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let shouldFailChunk = true;
    let attempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'password-reset') {
        attempts += 1;
        if (shouldFailChunk) {
          return Promise.reject(
            new TypeError(
              'Failed to fetch dynamically imported module: PasswordResetScreen-def456.js',
            ),
          );
        }
      }
      return importer();
    });

    window.history.replaceState(null, '', '/reset-password/test-reset-token');
    render(<App />);

    const alert = await screen.findByRole('alert');
    expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(alert).toHaveTextContent('Unable to load password reset.');

    shouldFailChunk = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(
      await screen.findByRole('heading', { name: /reset your password/i }),
    ).toBeInTheDocument();
  });

  it('isolates UnsavedChangesDialog chunk failures in a recovery modal, preserves dirty edits, and supports Stay on page and Try again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let shouldFailChunk = true;
    let attempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'unsaved-changes-dialog') {
        attempts += 1;
        if (shouldFailChunk) {
          return Promise.reject(
            new TypeError(
              'Failed to fetch dynamically imported module: UnsavedChangesDialog-abc123.js',
            ),
          );
        }
      }
      return importer();
    });

    renderAppAs('alex.steward', 'policies');
    const initialToken = getBearerToken();
    expect(initialToken).not.toBeNull();

    // Make a local draft edit in Policy Editor so navigation triggers UnsavedChangesDialog.
    await screen.findByText('v3');
    const rowRulesSection = screen.getByRole('region', { name: /row rules/i });
    await user.type(
      within(rowRulesSection).getByLabelText(/row rule expression/i),
      "facility_code = 'DRAFT01'",
    );
    await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));
    expect(screen.getByTestId('unsaved-changes-badge')).toHaveTextContent(/unsaved changes/i);

    // Triggering navigation fails all automatic retries and opens the local recovery modal.
    await user.click(screen.getByRole('link', { name: /approvals/i }));

    const recoveryDialog = await screen.findByRole('dialog', {
      name: /unable to open confirmation dialog/i,
    });
    const alert = within(recoveryDialog).getByRole('alert');
    expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(alert).toHaveTextContent(
      'This dialog could not be loaded after a brief network interruption. Your unsaved edits in Policy Editor are still intact.',
    );
    expect(alert).not.toHaveTextContent('UnsavedChangesDialog-abc123.js');
    expect(screen.queryByText('Unable to load workspace.')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /reload & sign in again/i }),
    ).not.toBeInTheDocument();

    // Policy Editor and the dirty draft remain mounted behind the modal.
    expect(screen.getByText(/exclude when facility_code = 'DRAFT01'/i)).toBeInTheDocument();
    expect(screen.getByTestId('unsaved-changes-badge')).toBeInTheDocument();
    expect(getBearerToken()).toBe(initialToken);

    // Stay on page closes the recovery dialog, clears pendingNav, and resets the failed loader.
    await user.click(within(recoveryDialog).getByRole('button', { name: 'Stay on page' }));
    expect(
      screen.queryByRole('dialog', { name: /unable to open confirmation dialog/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByText(/exclude when facility_code = 'DRAFT01'/i)).toBeInTheDocument();
    expect(screen.getByTestId('unsaved-changes-badge')).toBeInTheDocument();

    // Triggering navigation again retries fresh; once connectivity returns, Try again opens UnsavedChangesDialog.
    await user.click(screen.getByRole('link', { name: /approvals/i }));
    const retryDialog = await screen.findByRole('dialog', {
      name: /unable to open confirmation dialog/i,
    });
    expect(attempts).toBe((MAX_LAZY_RETRIES + 1) * 2);

    shouldFailChunk = false;
    await user.click(within(retryDialog).getByRole('button', { name: 'Try again' }));

    expect(
      await screen.findByRole('dialog', { name: /unsaved policy changes/i }),
    ).toBeInTheDocument();
    expect(screen.getByText(/exclude when facility_code = 'DRAFT01'/i)).toBeInTheDocument();
    expect(getBearerToken()).toBe(initialToken);
    expect(getBearerToken() !== null).toBe(true);
  });

  it('isolates ChangePasswordDialog chunk failures in a recovery modal, restores menu focus on dismiss, and retries cleanly', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let shouldFailChunk = true;
    let attempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'change-password-dialog') {
        attempts += 1;
        if (shouldFailChunk) {
          return Promise.reject(
            new TypeError(
              'Failed to fetch dynamically imported module: ChangePasswordDialog-xyz789.js',
            ),
          );
        }
      }
      return importer();
    });

    renderAppAs('casey.admin', 'connections');
    const initialToken = getBearerToken();
    expect(initialToken).not.toBeNull();
    expect(await screen.findByText('Source Connections')).toBeInTheDocument();

    const desktopMenuButton = screen.getByRole('button', {
      name: /casey\.admin account menu/i,
    });
    await user.click(desktopMenuButton);
    await user.click(screen.getByRole('menuitem', { name: /change password/i }));

    const recoveryDialog = await screen.findByRole('dialog', {
      name: /unable to open change password/i,
    });
    const alert = within(recoveryDialog).getByRole('alert');
    expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(alert).toHaveTextContent(
      'This dialog could not be loaded after a brief network interruption. Your current screen and session are still intact.',
    );
    expect(alert).not.toHaveTextContent('ChangePasswordDialog-xyz789.js');
    expect(screen.queryByText('Unable to load workspace.')).not.toBeInTheDocument();
    expect(screen.getByText('Source Connections')).toBeInTheDocument();
    expect(getBearerToken()).toBe(initialToken);

    // Close dismisses the recovery modal, resets the failed loader, and restores focus to the header menu button.
    await user.click(within(recoveryDialog).getByRole('button', { name: 'Close' }));
    expect(
      screen.queryByRole('dialog', { name: /unable to open change password/i }),
    ).not.toBeInTheDocument();
    expect(desktopMenuButton).toHaveFocus();
    expect(screen.getByText('Source Connections')).toBeInTheDocument();

    // Reopening starts a fresh load attempt; Escape dismissal also restores focus to the menu button.
    await user.click(desktopMenuButton);
    await user.click(screen.getByRole('menuitem', { name: /change password/i }));
    await screen.findByRole('dialog', { name: /unable to open change password/i });
    expect(attempts).toBe((MAX_LAZY_RETRIES + 1) * 2);

    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', { name: /unable to open change password/i }),
    ).not.toBeInTheDocument();
    expect(desktopMenuButton).toHaveFocus();

    // Once connectivity returns, Try again loads and opens ChangePasswordDialog in place.
    await user.click(desktopMenuButton);
    await user.click(screen.getByRole('menuitem', { name: /change password/i }));
    const retryDialog = await screen.findByRole('dialog', {
      name: /unable to open change password/i,
    });

    shouldFailChunk = false;
    await user.click(within(retryDialog).getByRole('button', { name: 'Try again' }));

    expect(await screen.findByRole('dialog', { name: /change password/i })).toBeInTheDocument();
    expect(screen.getByText('Source Connections')).toBeInTheDocument();
    expect(getBearerToken()).toBe(initialToken);
    expect(getBearerToken() !== null).toBe(true);
  });

  it('automatically retries transient rejected LoginScreen lazy imports before surfacing an error', async () => {
    let attempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'login') {
        attempts += 1;
        if (attempts <= MAX_LAZY_RETRIES) {
          return Promise.reject(
            new TypeError(
              `Failed to fetch dynamically imported module: LoginScreen-blip-${attempts}.js`,
            ),
          );
        }
      }
      return importer();
    });

    render(<App />);

    expect(await screen.findByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();
    expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('recovers when the LoginScreen lazy chunk fails and resets it on route cleanup', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let shouldFailChunk = true;
    let attempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'login') {
        attempts += 1;
        if (shouldFailChunk) {
          return Promise.reject(
            new TypeError('Failed to fetch dynamically imported module: LoginScreen-abc123.js'),
          );
        }
      }
      return importer();
    });

    render(<App />);

    const alert = await screen.findByRole('alert');
    expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(alert).toHaveTextContent('Unable to load sign in.');

    // Navigating away via popstate resets the failed login loader via resetIfFailed().
    act(() => {
      window.history.replaceState(null, '', '/invite/test-invite-token');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(
      await screen.findByRole('heading', { name: /activate your unbak account/i }),
    ).toBeInTheDocument();

    // Returning to / retries from a fresh loader; failing again can recover via Try again.
    act(() => {
      window.history.replaceState(null, '', '/');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to load sign in.');

    shouldFailChunk = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();
  });

  it('automatically retries transient rejected ActiveSessionConflictDialog lazy imports', async () => {
    let attempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'active-session-conflict-dialog') {
        attempts += 1;
        if (attempts <= MAX_LAZY_RETRIES) {
          return Promise.reject(
            new TypeError(
              `Failed to fetch dynamically imported module: ActiveSessionConflictDialog-blip-${attempts}.js`,
            ),
          );
        }
      }
      return importer();
    });

    window.history.replaceState(null, '', '/invite/test-conflict-token');
    renderAppAs('casey.admin', 'connections');

    expect(
      await screen.findByRole('dialog', { name: /you are already signed in/i }),
    ).toBeInTheDocument();
    expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(getBearerToken() !== null).toBe(true);
  });

  it('isolates ActiveSessionConflictDialog chunk failures in a recovery modal, supports Stay signed in and Escape dismissal with URL restoration, and recovers on Try again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let shouldFailChunk = true;
    let attempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'active-session-conflict-dialog') {
        attempts += 1;
        if (shouldFailChunk) {
          return Promise.reject(
            new TypeError(
              'Failed to fetch dynamically imported module: ActiveSessionConflictDialog-def456.js',
            ),
          );
        }
      }
      return importer();
    });

    window.history.replaceState(null, '', '/invite/test-conflict-token');
    renderAppAs('casey.admin', 'connections');
    const initialToken = getBearerToken();
    expect(initialToken).not.toBeNull();

    const recoveryDialog = await screen.findByRole('dialog', {
      name: /unable to load session confirmation dialog/i,
    });
    const alert = within(recoveryDialog).getByRole('alert');
    expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(alert).toHaveTextContent(
      'This dialog could not be loaded after a brief network interruption. Your current session is still active.',
    );
    expect(alert).not.toHaveTextContent('ActiveSessionConflictDialog-def456.js');
    expect(
      screen.queryByRole('button', { name: /reload & sign in again/i }),
    ).not.toBeInTheDocument();
    expect(getBearerToken() !== null).toBe(true);

    // Stay signed in closes the recovery modal, restores the workspace URL, and resets the failed loader.
    const staySignedInButton = within(recoveryDialog).getByRole('button', {
      name: 'Stay signed in',
    });
    expect(staySignedInButton).toHaveFocus();
    await user.click(staySignedInButton);
    expect(
      screen.queryByRole('dialog', { name: /unable to load session confirmation dialog/i }),
    ).not.toBeInTheDocument();
    expect(window.location.pathname).toBe('/connections');
    expect(getBearerToken()).toBe(initialToken);
    expect(getBearerToken() !== null).toBe(true);

    // Re-entering a public auth route retries from a fresh loader; Escape also dismisses and restores the URL.
    act(() => {
      window.history.replaceState(null, '', '/invite/test-conflict-token');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    const escapeDialog = await screen.findByRole('dialog', {
      name: /unable to load session confirmation dialog/i,
    });
    expect(within(escapeDialog).getByRole('alert')).toHaveTextContent(
      'This dialog could not be loaded after a brief network interruption. Your current session is still active.',
    );
    expect(attempts).toBe((MAX_LAZY_RETRIES + 1) * 2);

    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', { name: /unable to load session confirmation dialog/i }),
    ).not.toBeInTheDocument();
    expect(window.location.pathname).toBe('/connections');
    expect(getBearerToken()).toBe(initialToken);
    expect(getBearerToken() !== null).toBe(true);

    // Re-entering a public auth route again can recover via Try again once connectivity returns.
    act(() => {
      window.history.replaceState(null, '', '/invite/test-conflict-token');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    const retryDialog = await screen.findByRole('dialog', {
      name: /unable to load session confirmation dialog/i,
    });
    expect(attempts).toBe((MAX_LAZY_RETRIES + 1) * 3);

    shouldFailChunk = false;
    await user.click(within(retryDialog).getByRole('button', { name: 'Try again' }));
    expect(
      await screen.findByRole('dialog', { name: /you are already signed in/i }),
    ).toBeInTheDocument();
    expect(getBearerToken()).toBe(initialToken);
    expect(getBearerToken() !== null).toBe(true);
  });

  it('keeps LoginScreen, DialogErrorBoundary, ActiveSessionConflictDialog, FormControls, and pqcChallenge out of static entry imports', () => {
    const appSource = readFileSync(resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    const authenticatedWorkspaceSource = readFileSync(
      resolve(process.cwd(), 'src/AuthenticatedWorkspace.tsx'),
      'utf8',
    );
    const errorBoundarySource = readFileSync(
      resolve(process.cwd(), 'src/components/ErrorBoundary.tsx'),
      'utf8',
    );
    const sessionContextSource = readFileSync(
      resolve(process.cwd(), 'src/context/SessionContext.tsx'),
      'utf8',
    );

    expect(appSource).not.toMatch(/^\s*import\b[^;]*from\s+['"]\.\/screens\/LoginScreen['"]/m);
    expect(appSource).not.toMatch(/['"]\.\/components\/DialogErrorBoundary['"]/);
    expect(appSource).not.toMatch(/['"]\.\/components\/ActiveSessionConflictDialog['"]/);
    expect(appSource).toMatch(/import\(['"]\.\/screens\/LoginScreen['"]\)/);

    expect(errorBoundarySource).not.toMatch(/['"]\.\/FormControls['"]/);

    expect(authenticatedWorkspaceSource).not.toMatch(
      /^\s*import\b[^;]*from\s+['"]\.\/components\/ActiveSessionConflictDialog['"]/m,
    );
    expect(authenticatedWorkspaceSource).toMatch(
      /import\(['"]\.\/components\/ActiveSessionConflictDialog['"]\)/,
    );

    expect(sessionContextSource).not.toMatch(
      /^\s*import\b[^;]*from\s+['"]\.\.\/lib\/pqcChallenge['"]/m,
    );
    expect(sessionContextSource).toMatch(/import\(['"]\.\.\/lib\/pqcChallenge['"]\)/);
  });
});
