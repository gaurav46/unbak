import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { AppShell } from './AppShell';
import { SessionProvider } from '../context/SessionContext';
import { ThemeProvider } from '../context/ThemeContext';
import { issueMockSession } from '../mocks/handlers';

function renderShell() {
  const onSelectScreen = vi.fn();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const session = issueMockSession('alex.steward');
  render(
    <ThemeProvider>
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={session}>
          <AppShell activeScreen="connections" onSelectScreen={onSelectScreen}>
            <button type="button">First main control</button>
          </AppShell>
        </SessionProvider>
      </QueryClientProvider>
    </ThemeProvider>,
  );
  return { onSelectScreen };
}

describe('AppShell', () => {
  it('moves programmatic focus to main#main-content when activating the skip link via keyboard', async () => {
    const user = userEvent.setup();
    renderShell();

    const skipLink = screen.getByRole('link', { name: /skip to main content/i });
    const main = screen.getByRole('main');

    expect(main).toHaveAttribute('id', 'main-content');
    expect(main).toHaveAttribute('tabindex', '-1');
    expect(main).toHaveClass('focus:outline-none', 'focus-visible:outline-2');

    await user.tab();
    expect(document.activeElement).toBe(skipLink);

    await user.keyboard('{Enter}');
    expect(document.activeElement).toBe(main);

    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'First main control' }));
  });

  it('renders a single Primary navigation landmark and no complementary aside landmark', () => {
    renderShell();

    const navs = screen.getAllByRole('navigation');
    expect(navs).toHaveLength(1);
    expect(navs[0]).toHaveAccessibleName('Primary navigation');
    expect(screen.queryAllByRole('complementary')).toHaveLength(0);
  });
});
