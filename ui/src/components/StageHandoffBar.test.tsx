import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { StageHandoffBar } from './StageHandoffBar';

describe('StageHandoffBar', () => {
  it('renders all six governance stages and marks the active stage with aria-current="step"', () => {
    render(
      <StageHandoffBar
        activeStage="policies"
        action={{ label: 'Open in Approvals', onClick: vi.fn() }}
      />,
    );

    const bar = screen.getByTestId('stage-handoff-bar');
    expect(bar).toHaveAccessibleName('Governance workflow');

    const stagesRegion = screen.getByRole('region', { name: 'Governance workflow stages' });
    expect(stagesRegion).toHaveAttribute('tabindex', '0');

    const stages = ['Connections', 'Catalog', 'Classification', 'Policy', 'Approvals', 'Pipelines'];
    for (const label of stages) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }

    const activeStage = screen.getByText('Policy');
    expect(activeStage).toHaveAttribute('aria-current', 'step');
    expect(screen.getByText('Connections')).not.toHaveAttribute('aria-current');
    expect(screen.getByText('Approvals')).not.toHaveAttribute('aria-current');
  });

  it('invokes the contextual action callback on click and respects disabled state', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();

    const { rerender } = render(
      <StageHandoffBar
        activeStage="catalog"
        action={{ label: 'Review Classifications', onClick }}
      />,
    );

    const button = screen.getByRole('button', { name: /review classifications/i });
    await user.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);

    rerender(
      <StageHandoffBar
        activeStage="catalog"
        action={{ label: 'Review Classifications', onClick, disabled: true }}
      />,
    );
    expect(screen.getByRole('button', { name: /review classifications/i })).toBeDisabled();
  });
});
