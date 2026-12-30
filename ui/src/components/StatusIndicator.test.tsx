import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
  StatusIndicator,
  type StatusIndicatorTone,
  type StatusIndicatorVisual,
} from './StatusIndicator';

const ALL_TONES: readonly StatusIndicatorTone[] = ['live', 'active', 'warning', 'error', 'neutral'];
const ALL_VISUALS: readonly StatusIndicatorVisual[] = ['dot', 'clock', 'scan', 'running'];

describe('StatusIndicator', () => {
  it.each(ALL_TONES)(
    'renders a static decorative dot with no infinite animations for tone "%s"',
    (tone) => {
      const { container } = render(<StatusIndicator tone={tone} label={`Status ${tone}`} />);

      expect(screen.getByText(`Status ${tone}`)).toBeVisible();
      const decorative = container.querySelectorAll('[aria-hidden="true"]');
      expect(decorative).toHaveLength(1);
      expect(container.querySelector('.animate-ping')).toBeNull();
      expect(container.querySelector('.animate-pulse')).toBeNull();
      expect(container.querySelector('.animate-spin')).toBeNull();
      expect(container.querySelector('.status-entrance-pulse')).toBeNull();
    },
  );

  it.each(ALL_VISUALS)(
    'renders decorative visual variant "%s" with aria-hidden="true"',
    (visual) => {
      const { container } = render(<StatusIndicator tone="active" visual={visual} />);

      const decorative = container.querySelectorAll('[aria-hidden="true"]');
      expect(decorative).toHaveLength(1);
      if (visual === 'dot') {
        expect(decorative[0]?.tagName).toBe('SPAN');
      } else {
        expect(decorative[0]?.tagName).toBe('svg');
      }
    },
  );

  it('supports sr-only label visibility without adding aria-live regions', () => {
    const { container } = render(
      <StatusIndicator tone="live" label="Live updates active" labelVisibility="sr-only" />,
    );

    const srLabel = screen.getByText('Live updates active');
    expect(srLabel).toHaveClass('sr-only');
    expect(container.querySelector('[aria-live]')).toBeNull();
  });

  it('applies finite entrance pulse class only when entrancePulse is true', () => {
    const { container } = render(
      <StatusIndicator tone="active" visual="dot" entrancePulse label="Syncing" />,
    );

    const visual = container.querySelector('[aria-hidden="true"]');
    expect(visual).toHaveClass('status-entrance-pulse');
    expect(visual).not.toHaveClass('animate-ping');
    expect(visual).not.toHaveClass('animate-pulse');
  });
});
