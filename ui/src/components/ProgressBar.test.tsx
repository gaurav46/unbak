import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ProgressBar, type ProgressBarTone } from './ProgressBar';

describe('ProgressBar', () => {
  it('renders role="progressbar" with bounded outline track and ARIA attributes', () => {
    render(<ProgressBar value={75} ariaLabel="Partitions completed" />);
    const bar = screen.getByRole('progressbar', { name: 'Partitions completed' });
    expect(bar).toHaveAttribute('aria-valuenow', '75');
    expect(bar).toHaveAttribute('aria-valuemin', '0');
    expect(bar).toHaveAttribute('aria-valuemax', '100');
    expect(bar).toHaveClass('border', 'border-outline', 'bg-surface-container');
    expect(bar.firstElementChild).toHaveStyle({ width: '75%' });
  });

  it('clamps out-of-range values to [0, max]', () => {
    const { rerender } = render(<ProgressBar value={-10} ariaLabel="Score" />);
    expect(screen.getByRole('progressbar', { name: 'Score' })).toHaveAttribute(
      'aria-valuenow',
      '0',
    );
    expect(screen.getByRole('progressbar', { name: 'Score' }).firstElementChild).toHaveStyle({
      width: '0%',
    });

    rerender(<ProgressBar value={140} max={100} ariaLabel="Score" />);
    expect(screen.getByRole('progressbar', { name: 'Score' })).toHaveAttribute(
      'aria-valuenow',
      '100',
    );
    expect(screen.getByRole('progressbar', { name: 'Score' }).firstElementChild).toHaveStyle({
      width: '100%',
    });
  });

  it('guards non-finite value and max inputs safely', () => {
    const { rerender } = render(<ProgressBar value={Number.NaN} ariaLabel="NaN progress" />);
    const bar = screen.getByRole('progressbar', { name: 'NaN progress' });
    expect(bar).toHaveAttribute('aria-valuenow', '0');
    expect(bar).toHaveAttribute('aria-valuemax', '100');
    expect(bar.firstElementChild).toHaveStyle({ width: '0%' });

    rerender(
      <ProgressBar value={Number.POSITIVE_INFINITY} max={Number.NaN} ariaLabel="NaN progress" />,
    );
    expect(bar).toHaveAttribute('aria-valuenow', '0');
    expect(bar).toHaveAttribute('aria-valuemax', '100');
    expect(bar.firstElementChild).toHaveStyle({ width: '0%' });
  });

  it.each<[ProgressBarTone, string]>([
    ['primary', 'bg-indigo-600'],
    ['success', 'bg-emerald-600'],
    ['warning', 'bg-amber-500'],
    ['error', 'bg-rose-600'],
  ])('applies the %s semantic fill class (%s)', (tone, expectedClass) => {
    render(<ProgressBar value={50} tone={tone} ariaLabel={`Tone ${tone}`} />);
    const bar = screen.getByRole('progressbar', { name: `Tone ${tone}` });
    expect(bar.firstElementChild).toHaveClass(expectedClass);
  });
});
