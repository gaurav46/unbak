import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { getBearerToken, hasBearerToken } from './api/client';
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
    expect(hasBearerToken()).toBe(true);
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
    expect(hasBearerToken()).toBe(true);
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
    expect(hasBearerToken()).toBe(true);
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
    expect(hasBearerToken()).toBe(true);
  });

  it('recovers when the ActiveSessionConflictDialog lazy chunk fails and resets when publicRoute clears', async () => {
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

    const alert = await screen.findByRole('alert');
    expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(alert).toHaveTextContent('Unable to load session confirmation dialog.');
    expect(hasBearerToken()).toBe(true);

    // Clearing publicRoute via popstate resets the failed conflict-dialog loader via resetIfFailed().
    act(() => {
      window.history.replaceState(null, '', '/connections');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(
      screen.queryByText('Unable to load session confirmation dialog.'),
    ).not.toBeInTheDocument();

    // Re-entering a public auth route retries from a fresh loader; failing again can recover via Try again.
    act(() => {
      window.history.replaceState(null, '', '/invite/test-conflict-token');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Unable to load session confirmation dialog.',
    );

    shouldFailChunk = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(
      await screen.findByRole('dialog', { name: /you are already signed in/i }),
    ).toBeInTheDocument();
    expect(getBearerToken()).toBe(initialToken);
    expect(hasBearerToken()).toBe(true);
  });

  it('keeps LoginScreen, ActiveSessionConflictDialog, and pqcChallenge out of static entry imports', () => {
    const appSource = readFileSync(resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    const sessionContextSource = readFileSync(
      resolve(process.cwd(), 'src/context/SessionContext.tsx'),
      'utf8',
    );

    expect(appSource).not.toMatch(/^\s*import\b[^;]*from\s+['"]\.\/screens\/LoginScreen['"]/m);
    expect(appSource).not.toMatch(
      /^\s*import\b[^;]*from\s+['"]\.\/components\/ActiveSessionConflictDialog['"]/m,
    );
    expect(appSource).toMatch(/import\(['"]\.\/screens\/LoginScreen['"]\)/);
    expect(appSource).toMatch(/import\(['"]\.\/components\/ActiveSessionConflictDialog['"]\)/);

    expect(sessionContextSource).not.toMatch(
      /^\s*import\b[^;]*from\s+['"]\.\.\/lib\/pqcChallenge['"]/m,
    );
    expect(sessionContextSource).toMatch(/import\(['"]\.\.\/lib\/pqcChallenge['"]\)/);
  });
});
