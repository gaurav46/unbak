import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { getApiSessionUser } from '../api/client';
import { SessionProvider, useSession } from './SessionContext';

function SessionConsumer() {
  const { user, setRole } = useSession();
  return (
    <div>
      <span data-testid="session-role">{user.role}</span>
      <span data-testid="session-username">{user.username}</span>
      <button type="button" onClick={() => setRole('Admin')}>
        Promote to Admin
      </button>
    </div>
  );
}

describe('SessionContext', () => {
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

  it('defaults to DataSteward and syncs role updates with the API client', async () => {
    const user = userEvent.setup();
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider>
          <SessionConsumer />
        </SessionProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId('session-role')).toHaveTextContent('DataSteward');
    expect(screen.getByTestId('session-username')).toHaveTextContent('alex.steward');
    expect(getApiSessionUser().role).toBe('DataSteward');

    await user.click(screen.getByRole('button', { name: /promote to admin/i }));

    expect(screen.getByTestId('session-role')).toHaveTextContent('Admin');
    expect(screen.getByTestId('session-username')).toHaveTextContent('casey.admin');
    expect(getApiSessionUser().role).toBe('Admin');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['approvals'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['auth'] });
  });
});
