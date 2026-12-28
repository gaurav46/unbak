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

    const stages = ['Connections', 'Catalog', 'Classification', 'Policy', 'Approvals', 'Pipelines'];
    for (const label of stages) {
      expect(screen.getByText(new RegExp(`^${label}`))).toBeInTheDocument();
    }

    const activeStage = screen.getByText(/^Policy/);
    expect(activeStage).toHaveAttribute('aria-current', 'step');
    expect(activeStage).toHaveTextContent('Policy, incomplete');
    expect(activeStage).not.toHaveTextContent(/current/i);
    expect(screen.getByText('Connections')).not.toHaveAttribute('aria-current');
    expect(screen.getByText('Approvals')).not.toHaveAttribute('aria-current');
    expect(bar.querySelector('[data-stage-id="connections"]')).toHaveTextContent(
      'Connections, incomplete',
    );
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

    rerender(
      <StageHandoffBar
        activeStage="catalog"
        action={{
          label: 'Review Classifications',
          onClick,
          disabled: true,
          disabledReason: 'Discover a snapshot first.',
        }}
      />,
    );
    const softDisabledAction = screen.getByRole('button', { name: /review classifications/i });
    expect(softDisabledAction).not.toBeDisabled();
    expect(softDisabledAction).toHaveAttribute('aria-disabled', 'true');
    expect(softDisabledAction).toHaveAccessibleDescription('Discover a snapshot first.');
    await user.click(softDisabledAction);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('renders zero checkmarks on an empty workspace even on downstream stages', () => {
    render(<StageHandoffBar activeStage="pipelines" />);

    const bar = screen.getByTestId('stage-handoff-bar');
    expect(bar.querySelectorAll('svg.lucide-check')).toHaveLength(0);
    expect(bar.querySelectorAll('[data-stage-status="complete"]')).toHaveLength(0);
    expect(screen.getByTestId('stage-handoff-summary')).toHaveTextContent('0 of 6 complete');
    const activeStage = screen.getByText(/^Pipelines/);
    expect(activeStage).toHaveAttribute('aria-current', 'step');
    expect(activeStage).toHaveTextContent('Pipelines, incomplete');
  });

  it('renders checkmarks only for stages marked complete in workspace state', () => {
    render(
      <StageHandoffBar
        activeStage="policies"
        completedStages={{
          connections: true,
          catalog: true,
          classifications: false,
          policies: false,
          approvals: false,
          pipelines: false,
        }}
      />,
    );

    const bar = screen.getByTestId('stage-handoff-bar');
    expect(bar.querySelectorAll('svg.lucide-check')).toHaveLength(2);
    expect(bar.querySelector('[data-stage-id="connections"]')).toHaveAttribute(
      'data-stage-status',
      'complete',
    );
    expect(bar.querySelector('[data-stage-id="connections"]')).toHaveTextContent(
      'Connections, complete',
    );
    expect(bar.querySelector('[data-stage-id="catalog"]')).toHaveAttribute(
      'data-stage-status',
      'complete',
    );
    expect(bar.querySelector('[data-stage-id="catalog"]')).toHaveTextContent('Catalog, complete');
    expect(bar.querySelector('[data-stage-id="classifications"]')).toHaveAttribute(
      'data-stage-status',
      'incomplete',
    );
    expect(bar.querySelector('[data-stage-id="classifications"]')).toHaveTextContent(
      'Classification, incomplete',
    );
    expect(screen.getByTestId('stage-handoff-summary')).toHaveTextContent('2 of 6 complete');
  });

  it('renders non-active stages as clickable keyboard-accessible buttons when onSelectStage is provided', async () => {
    const user = userEvent.setup();
    const onSelectStage = vi.fn();

    render(
      <StageHandoffBar
        activeStage="pipelines"
        completedStages={{ connections: true, catalog: true }}
        onSelectStage={onSelectStage}
      />,
    );

    const connectionsBtn = screen.getByRole('button', { name: 'Connections, complete' });
    const catalogBtn = screen.getByRole('button', { name: 'Catalog, complete' });
    const policyBtn = screen.getByRole('button', { name: 'Policy, incomplete' });

    expect(connectionsBtn).toHaveAccessibleName('Connections, complete');
    expect(catalogBtn).toHaveAccessibleName('Catalog, complete');
    expect(policyBtn).toHaveAccessibleName('Policy, incomplete');

    await user.click(connectionsBtn);
    expect(onSelectStage).toHaveBeenCalledWith('connections');

    await user.click(catalogBtn);
    expect(onSelectStage).toHaveBeenCalledWith('catalog');

    policyBtn.focus();
    await user.keyboard('{Enter}');
    expect(onSelectStage).toHaveBeenCalledWith('policies');

    // Active stage remains a non-interactive step indicator.
    expect(screen.queryByRole('button', { name: /^Pipelines/ })).not.toBeInTheDocument();
    const activePipelines = screen.getByText(/^Pipelines/);
    expect(activePipelines).toHaveAttribute('aria-current', 'step');
    expect(activePipelines).toHaveTextContent('Pipelines, incomplete');
  });
});
