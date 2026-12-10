import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from './AppShell';
import { SessionProvider } from '../context/SessionContext';
import { ThemeProvider } from '../context/ThemeContext';
import { issueMockSession } from '../mocks/handlers';
import { renderAppAs } from '../test/renderApp';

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

describe('AppShell sticky header offset', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.documentElement.style.removeProperty('--app-header-offset');
  });

  it('tracks sticky header height via ResizeObserver and resets on unmount', () => {
    let observedHeight = 73;
    let resizeCallback: ResizeObserverCallback | null = null;
    const disconnect = vi.fn();

    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect = disconnect;
    }

    vi.stubGlobal('ResizeObserver', MockResizeObserver);

    const originalGetComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element) => {
      const style = originalGetComputedStyle(el);
      if (el.tagName === 'HEADER') {
        return { ...style, position: 'sticky' };
      }
      return style;
    });

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.tagName === 'HEADER') {
        return {
          x: 0,
          y: 0,
          width: 1280,
          height: observedHeight,
          top: 0,
          right: 1280,
          bottom: observedHeight,
          left: 0,
          toJSON: () => ({}),
        };
      }
      return {
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        toJSON: () => ({}),
      };
    });

    const { unmount } = renderAppAs('casey.admin', 'connections');

    expect(document.documentElement.style.getPropertyValue('--app-header-offset')).toBe('73px');

    observedHeight = 114.2;
    act(() => {
      resizeCallback?.([], {} as ResizeObserver);
    });

    expect(document.documentElement.style.getPropertyValue('--app-header-offset')).toBe('115px');

    unmount();

    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(document.documentElement.style.getPropertyValue('--app-header-offset')).toBe('');
  });

  it('sets --app-header-offset to 0px when header position is not sticky', () => {
    const originalGetComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element) => {
      const style = originalGetComputedStyle(el);
      if (el.tagName === 'HEADER') {
        return { ...style, position: 'static' };
      }
      return style;
    });

    const { unmount } = renderAppAs('casey.admin', 'connections');

    expect(document.documentElement.style.getPropertyValue('--app-header-offset')).toBe('0px');

    unmount();

    expect(document.documentElement.style.getPropertyValue('--app-header-offset')).toBe('');
  });
});
