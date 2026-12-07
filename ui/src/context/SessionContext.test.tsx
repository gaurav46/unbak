import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiCall, hasBearerToken, setBearerToken } from '../api/client';
import { MOCK_PASSWORD } from '../mocks/data';
import { SessionProvider, useCurrentUser, useSession } from './SessionContext';

function SessionConsumer() {
  const { user, hasAnyRole, login, logout, sessionEndedReason } = useSession();
  return (
    <div>
      <span data-testid="username">{user?.username ?? 'none'}</span>
      <span data-testid="can-approve">{String(hasAnyRole('approver'))}</span>
      <span data-testid="reason">{sessionEndedReason ?? ''}</span>
      <button type="button" onClick={() => void login('morgan.approver', MOCK_PASSWORD)}>
        Log in
      </button>
      <button type="button" onClick={logout}>
        Log out
      </button>
    </div>
  );
}

function renderWithProvider(queryClient = new QueryClient()) {
  return render(
    <QueryClientProvider client={queryClient}>
      <SessionProvider>
        <SessionConsumer />
      </SessionProvider>
    </QueryClientProvider>,
  );
}

describe('SessionContext', () => {
  afterEach(() => setBearerToken(null));

  it('throws a clear error when useSession is called outside SessionProvider', () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(() => render(<SessionConsumer />)).toThrow(
        'useSession must be used inside SessionProvider',
      );
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('throws when useCurrentUser is used before sign-in', () => {
    function NeedsUser() {
      useCurrentUser();
      return null;
    }
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(() =>
        render(
          <QueryClientProvider client={new QueryClient()}>
            <SessionProvider>
              <NeedsUser />
            </SessionProvider>
          </QueryClientProvider>,
        ),
      ).toThrow(/without a signed-in user/);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('logs in with the server, exposes its roles, and clears everything on logout', async () => {
    const user = userEvent.setup();
    const queryClient = new QueryClient();
    const clearSpy = vi.spyOn(queryClient, 'clear');
    renderWithProvider(queryClient);

    expect(screen.getByTestId('username')).toHaveTextContent('none');
    expect(hasBearerToken()).toBe(false);

    await user.click(screen.getByRole('button', { name: /log in/i }));
    expect(await screen.findByText('morgan.approver')).toBeInTheDocument();
    expect(screen.getByTestId('can-approve')).toHaveTextContent('true');
    expect(hasBearerToken()).toBe(true);

    await user.click(screen.getByRole('button', { name: /log out/i }));
    expect(screen.getByTestId('username')).toHaveTextContent('none');
    expect(hasBearerToken()).toBe(false);
    expect(clearSpy).toHaveBeenCalled();
  });

  it('ends the session with a reason when the server answers 401', async () => {
    const user = userEvent.setup();
    renderWithProvider();
    await user.click(screen.getByRole('button', { name: /log in/i }));
    await screen.findByText('morgan.approver');

    setBearerToken('revoked-token');
    await act(async () => {
      await apiCall('get', '/connections').catch(() => undefined);
    });

    expect(screen.getByTestId('username')).toHaveTextContent('none');
    expect(screen.getByTestId('reason')).toHaveTextContent(/expired or was revoked/i);
  });
});
