import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeSwitcher } from '../components/ThemeSwitcher';
import {
  applyStoredTheme,
  readStoredPreference,
  resolveTheme,
  ThemeProvider,
  THEME_STORAGE_KEY,
  useTheme,
} from './ThemeContext';

type Listener = (event: MediaQueryListEvent) => void;

/** jsdom has no matchMedia: install one whose dark preference the test controls. */
function mockSystemTheme(initiallyDark: boolean) {
  let matches = initiallyDark;
  const listeners = new Set<Listener>();
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      get matches() {
        return matches;
      },
      media: query,
      addEventListener: (_: string, listener: Listener) => listeners.add(listener),
      removeEventListener: (_: string, listener: Listener) => listeners.delete(listener),
    })),
  );
  return {
    setDark(next: boolean) {
      matches = next;
      listeners.forEach((listener) => listener({ matches: next } as MediaQueryListEvent));
    },
  };
}

function ResolvedProbe() {
  const { resolvedTheme } = useTheme();
  return <output aria-label="resolved theme">{resolvedTheme}</output>;
}

function renderSwitcher() {
  return render(
    <ThemeProvider>
      <ThemeSwitcher />
      <ResolvedProbe />
    </ThemeProvider>,
  );
}

beforeEach(() => {
  window.localStorage.clear();
  delete document.documentElement.dataset.theme;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('theme preference', () => {
  it('defaults to light even when the system prefers dark', () => {
    mockSystemTheme(true);
    renderSwitcher();

    expect(screen.getByRole('button', { name: /light/i })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText('resolved theme')).toHaveTextContent('light');
    expect(document.documentElement.dataset.theme).toBe('light');
  });

  it('switches to dark and remembers the choice', async () => {
    mockSystemTheme(false);
    const user = userEvent.setup();
    renderSwitcher();

    await user.click(screen.getByRole('button', { name: /dark/i }));

    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(screen.getByRole('button', { name: /dark/i })).toHaveAttribute('aria-pressed', 'true');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
  });

  it('follows the operating system in system mode, including later changes', async () => {
    const system = mockSystemTheme(true);
    const user = userEvent.setup();
    renderSwitcher();

    await user.click(screen.getByRole('button', { name: /system/i }));
    expect(document.documentElement.dataset.theme).toBe('dark');

    await vi.waitFor(() => {
      system.setDark(false);
      expect(document.documentElement.dataset.theme).toBe('light');
    });
  });

  it('applies a stored preference before the first render', () => {
    mockSystemTheme(false);
    window.localStorage.setItem(THEME_STORAGE_KEY, 'dark');

    applyStoredTheme();

    expect(document.documentElement.dataset.theme).toBe('dark');
  });

  it('ignores an unknown stored value and works without matchMedia', () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, 'sepia');
    expect(readStoredPreference()).toBe('light');

    vi.stubGlobal('matchMedia', undefined);
    window.localStorage.setItem(THEME_STORAGE_KEY, 'system');
    applyStoredTheme();
    expect(document.documentElement.dataset.theme).toBe('light');
  });

  it('falls back to light when storage is unavailable', async () => {
    mockSystemTheme(false);
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    const user = userEvent.setup();
    renderSwitcher();

    expect(screen.getByLabelText('resolved theme')).toHaveTextContent('light');
    await user.click(screen.getByRole('button', { name: /dark/i }));
    expect(document.documentElement.dataset.theme).toBe('dark');
    vi.restoreAllMocks();
  });

  it('resolves each preference', () => {
    expect(resolveTheme('light', true)).toBe('light');
    expect(resolveTheme('dark', false)).toBe('dark');
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
  });

  it('requires a provider', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => render(<ResolvedProbe />)).toThrow(/inside ThemeProvider/);
    vi.restoreAllMocks();
  });
});
