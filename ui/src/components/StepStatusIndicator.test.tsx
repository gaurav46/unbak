import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { STEP_STATUS_TEXT, StepStatusIndicator, type StepStatus } from './StepStatusIndicator';

const ALL_STATUSES: readonly StepStatus[] = [
  'complete',
  'incomplete',
  'current',
  'pass',
  'warning',
  'fatal',
  'running',
  'skipped',
];

describe('StepStatusIndicator', () => {
  it.each(ALL_STATUSES)('renders canonical sr-only status text for "%s"', (status) => {
    const { container } = render(<StepStatusIndicator status={status} />);

    const srText = screen.getByText(STEP_STATUS_TEXT[status]);
    expect(srText).toHaveClass('sr-only');

    const decorativeVisuals = container.querySelectorAll('[aria-hidden="true"]');
    if (status === 'incomplete') {
      expect(decorativeVisuals).toHaveLength(0);
    } else {
      expect(decorativeVisuals).toHaveLength(1);
    }
  });

  it('omits decorative visuals when showVisual is false and supports label/prefix/suffix', () => {
    const { container } = render(
      <button type="button">
        <span>Connections</span>
        <StepStatusIndicator status="complete" label="complete" prefix=", " showVisual={false} />
      </button>,
    );

    expect(container.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0);
    const button = screen.getByRole('button', { name: 'Connections, complete' });
    expect(button).toHaveAccessibleName('Connections, complete');
  });

  it('merges visualClassName onto the decorative visual and preserves trailing suffix', () => {
    const { container } = render(
      <div>
        <StepStatusIndicator status="pass" visualClassName="mt-0.5" suffix=" " />
        <span>TLS &amp; Credentials</span>
      </div>,
    );

    const icon = container.querySelector('svg[aria-hidden="true"]');
    expect(icon).toBeInTheDocument();
    expect(icon).toHaveClass('mt-0.5');
    expect(screen.getByText('Passed')).toHaveClass('sr-only');
  });

  it('renders static running visual without infinite animate-spin', () => {
    const { container } = render(<StepStatusIndicator status="running" />);

    const icon = container.querySelector('svg[aria-hidden="true"]');
    expect(icon).toBeInTheDocument();
    expect(icon).not.toHaveClass('animate-spin');
    expect(screen.getByText('Running')).toHaveClass('sr-only');
  });
});
