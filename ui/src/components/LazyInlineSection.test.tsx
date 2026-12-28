import { lazy, useState } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ResettableLazyHandle } from '../lib/lazyWithRetry';
import { LazyInlineSection, type LazyInlineSectionProps } from './LazyInlineSection';

function createMockLoader(): ResettableLazyHandle & {
  reset: ReturnType<typeof vi.fn<() => void>>;
  resetIfFailed: ReturnType<typeof vi.fn<() => void>>;
} {
  return {
    reset: vi.fn<() => void>(),
    resetIfFailed: vi.fn<() => void>(),
  };
}

function LoadedContent() {
  return <div data-testid="loaded-section">Loaded section body</div>;
}

function ThrowingChild({ shouldThrow, error }: { shouldThrow: boolean; error: Error }) {
  if (shouldThrow) {
    throw error;
  }
  return <LoadedContent />;
}

function RecoveryHarness({
  loader,
  error,
  headingLevel,
}: {
  loader: ResettableLazyHandle;
  error: Error;
  headingLevel?: LazyInlineSectionProps['headingLevel'];
}) {
  const [shouldThrow, setShouldThrow] = useState(true);
  const trackedLoader: ResettableLazyHandle = {
    reset: () => {
      loader.reset();
      setShouldThrow(false);
    },
    resetIfFailed: () => {
      loader.resetIfFailed();
    },
  };

  return (
    <LazyInlineSection
      loader={trackedLoader}
      title="Unable to load Pipeline Sync Status."
      loadingLabel="Loading sync status…"
      headingLevel={headingLevel}
    >
      <ThrowingChild shouldThrow={shouldThrow} error={error} />
    </LazyInlineSection>
  );
}

describe('LazyInlineSection', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows a polite loading status while suspended and renders children once resolved', async () => {
    const loader = createMockLoader();
    let resolveChunk: ((mod: { default: typeof LoadedContent }) => void) | null = null;
    const DeferredContent = lazy(
      () =>
        new Promise<{ default: typeof LoadedContent }>((resolve) => {
          resolveChunk = resolve;
        }),
    );

    render(
      <LazyInlineSection
        loader={loader}
        title="Unable to load Pipeline Sync Status."
        loadingLabel="Loading sync status…"
      >
        <DeferredContent />
      </LazyInlineSection>,
    );

    const status = screen.getByRole('status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toHaveTextContent('Loading sync status…');
    expect(status.querySelector('[aria-hidden="true"]')).toBeInTheDocument();

    resolveChunk!({ default: LoadedContent });

    expect(await screen.findByTestId('loaded-section')).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('renders an inline h3 alert by default and recovers via loader.reset() on Try again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();
    const loader = createMockLoader();

    render(
      <RecoveryHarness
        loader={loader}
        error={new TypeError('Failed to fetch dynamically imported module: Panel.js')}
      />,
    );

    const alert = screen.getByRole('alert');
    const heading = within(alert).getByRole('heading', {
      level: 3,
      name: 'Unable to load Pipeline Sync Status.',
    });
    expect(heading).toBeInTheDocument();
    expect(alert).toHaveTextContent(
      'This section could not be loaded after a brief network interruption. Your current screen and unsaved changes are still intact.',
    );

    await user.click(within(alert).getByRole('button', { name: 'Try again' }));

    expect(loader.reset).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('loaded-section')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('respects a custom headingLevel="h4" and renders general error copy for non-chunk errors', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const loader = createMockLoader();

    render(
      <RecoveryHarness
        loader={loader}
        headingLevel="h4"
        error={new Error('Unexpected render failure')}
      />,
    );

    const alert = screen.getByRole('alert');
    expect(
      within(alert).getByRole('heading', {
        level: 4,
        name: 'Unable to load Pipeline Sync Status.',
      }),
    ).toBeInTheDocument();
    expect(alert).toHaveTextContent(
      'Something went wrong while displaying this section. Your current screen and unsaved changes are still intact.',
    );
  });

  it('calls loader.resetIfFailed() on unmount without calling loader.reset()', () => {
    const loader = createMockLoader();

    const { unmount } = render(
      <LazyInlineSection
        loader={loader}
        title="Unable to load Pipeline Sync Status."
        loadingLabel="Loading sync status…"
      >
        <LoadedContent />
      </LazyInlineSection>,
    );

    expect(loader.resetIfFailed).not.toHaveBeenCalled();

    unmount();

    expect(loader.resetIfFailed).toHaveBeenCalledTimes(1);
    expect(loader.reset).not.toHaveBeenCalled();
  });
});
