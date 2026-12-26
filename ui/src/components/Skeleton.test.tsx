import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { getScreenMeta, type ScreenId } from '../lib/screenMeta';
import {
  SkeletonBlock,
  SkeletonCardGrid,
  SkeletonListRows,
  SkeletonScreenShell,
  SkeletonTableRows,
} from './Skeleton';

const ALL_SCREEN_IDS: readonly ScreenId[] = [
  'connections',
  'catalog',
  'classifications',
  'policies',
  'presets',
  'approvals',
  'pipelines',
  'keys',
  'users',
  'alerts',
  'security',
  'system',
  'account',
];

describe('Skeleton primitives', () => {
  it('renders SkeletonBlock with aria-hidden and motion-safe pulse animation', () => {
    const { container } = render(<SkeletonBlock className="h-5 w-40" />);
    const block = container.firstElementChild;
    expect(block).toHaveAttribute('aria-hidden', 'true');
    expect(block).toHaveClass(
      'motion-safe:animate-pulse',
      'bg-surface-container-high',
      'h-5',
      'w-40',
    );
  });

  it('renders SkeletonCardGrid with role="status", sr-only label, and hidden decorative cards', () => {
    render(<SkeletonCardGrid count={4} label="Loading pipelines…" testId="cards-skeleton" />);

    const status = screen.getByRole('status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toHaveAttribute('aria-atomic', 'true');
    expect(status).toHaveClass('sr-only');
    expect(status).toHaveTextContent('Loading pipelines…');

    const decorative = screen.getByTestId('cards-skeleton');
    expect(decorative).toHaveAttribute('aria-hidden', 'true');
    expect(decorative.querySelectorAll('.min-h-\\[188px\\]')).toHaveLength(4);
    expect(decorative.querySelectorAll('.motion-safe\\:animate-pulse').length).toBeGreaterThan(0);
  });

  it('renders SkeletonTableRows with configurable rows, optional header, and accessible status', () => {
    render(
      <SkeletonTableRows
        rows={6}
        columns={5}
        showHeader
        framed
        label="Loading transform presets…"
        testId="table-skeleton"
      />,
    );

    const status = screen.getByRole('status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toHaveClass('sr-only');
    expect(status).toHaveTextContent('Loading transform presets…');

    const decorative = screen.getByTestId('table-skeleton');
    expect(decorative).toHaveAttribute('aria-hidden', 'true');
    expect(decorative.querySelectorAll('.min-h-\\[52px\\]')).toHaveLength(6);
  });

  it('renders SkeletonListRows in both standard and compact densities', () => {
    const { rerender } = render(
      <SkeletonListRows rows={3} label="Loading alert channels…" testId="list-skeleton" />,
    );

    let status = screen.getByRole('status');
    expect(status).toHaveTextContent('Loading alert channels…');
    expect(screen.getByTestId('list-skeleton').querySelectorAll('.min-h-\\[72px\\]')).toHaveLength(
      3,
    );

    rerender(
      <SkeletonListRows rows={5} compact label="Loading catalog tree…" testId="list-skeleton" />,
    );
    status = screen.getByRole('status');
    expect(status).toHaveTextContent('Loading catalog tree…');
    expect(screen.getByTestId('list-skeleton').querySelectorAll('.min-h-\\[40px\\]')).toHaveLength(
      5,
    );
  });

  it.each(ALL_SCREEN_IDS)(
    'renders SkeletonScreenShell for "%s" with reserved height and screen-specific status label',
    (screenId) => {
      render(<SkeletonScreenShell screen={screenId} />);

      const shell = screen.getByTestId('screen-loading-skeleton');
      expect(shell).toHaveClass('min-h-[65vh]');
      expect(shell.querySelectorAll('.motion-safe\\:animate-pulse').length).toBeGreaterThan(0);

      const status = screen.getByRole('status');
      expect(status).toHaveAttribute('aria-live', 'polite');
      expect(status).toHaveClass('sr-only');
      expect(status).toHaveTextContent(`Loading ${getScreenMeta(screenId).label}…`);

      // Never nests a second role="status" inside the screen shell.
      expect(screen.getAllByRole('status')).toHaveLength(1);
    },
  );

  it('renders default SkeletonScreenShell when no screen is specified', () => {
    render(<SkeletonScreenShell />);

    expect(screen.getByTestId('screen-loading-skeleton')).toHaveClass('min-h-[65vh]');
    expect(screen.getByRole('status')).toHaveTextContent('Loading screen…');
  });
});
