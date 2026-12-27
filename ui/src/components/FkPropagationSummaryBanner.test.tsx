import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { FkPropagationSummaryBanner } from './FkPropagationSummaryBanner';

describe('FkPropagationSummaryBanner', () => {
  it('renders nothing when there are no physical or virtual foreign keys', () => {
    const { container } = render(
      <FkPropagationSummaryBanner
        stats={{
          inheritedCount: 0,
          overriddenCount: 0,
          conflictCount: 0,
          totalFkCount: 0,
          virtualFkCount: 0,
        }}
        showInheritedFks={true}
        onChangeShowInheritedFks={vi.fn()}
      />,
    );

    expect(container).toBeEmptyDOMElement();
  });

  it('renders emerald active variant with checkbox when inheritedCount > 0', async () => {
    const user = userEvent.setup();
    const onChangeShowInheritedFks = vi.fn();
    const onOpenVirtualFks = vi.fn();

    render(
      <FkPropagationSummaryBanner
        stats={{
          inheritedCount: 3,
          overriddenCount: 1,
          conflictCount: 1,
          totalFkCount: 5,
          virtualFkCount: 2,
        }}
        scopeLabel="dbo.Orders"
        showInheritedFks={true}
        onChangeShowInheritedFks={onChangeShowInheritedFks}
        onOpenVirtualFks={onOpenVirtualFks}
      />,
    );

    const banner = screen.getByTestId('fk-propagation-summary-banner');
    expect(banner).toHaveAttribute('data-variant', 'active');
    expect(banner.className).toContain('border-emerald-200');
    expect(banner.className).toContain('bg-emerald-50/80');
    expect(banner).toHaveTextContent('Auto-propagation active (dbo.Orders):');
    expect(banner).toHaveTextContent(
      '3 foreign key columns inherit deterministic generators from parent PKs · 1 custom override',
    );
    expect(banner).toHaveTextContent('1 conflict');

    const checkbox = screen.getByRole('checkbox', { name: /show inherited fks \(3\)/i });
    expect(checkbox).toBeChecked();
    await user.click(checkbox);
    expect(onChangeShowInheritedFks).toHaveBeenCalledWith(false);

    const manageBtn = screen.getByRole('button', { name: /manage virtual fks \(2\)/i });
    await user.click(manageBtn);
    expect(onOpenVirtualFks).toHaveBeenCalledTimes(1);
  });

  it('renders rose conflict variant and hides inherited checkbox when inheritedCount === 0 and conflictCount > 0', () => {
    render(
      <FkPropagationSummaryBanner
        stats={{
          inheritedCount: 0,
          overriddenCount: 1,
          conflictCount: 2,
          totalFkCount: 3,
          virtualFkCount: 0,
        }}
        showInheritedFks={true}
        onChangeShowInheritedFks={vi.fn()}
      />,
    );

    const banner = screen.getByTestId('fk-propagation-summary-banner');
    expect(banner).toHaveAttribute('data-variant', 'conflict');
    expect(banner.className).toContain('border-rose-200');
    expect(banner.className).toContain('bg-rose-50/80');
    expect(banner.className).not.toContain('border-emerald-200');
    expect(banner).toHaveTextContent('FK propagation conflicts:');
    expect(banner).toHaveTextContent(
      'No foreign key columns currently inherit parent PK rules · 1 custom override',
    );
    expect(banner.textContent?.match(/2 conflicts/g)).toHaveLength(1);
    expect(banner).not.toHaveTextContent('Auto-propagation active');
    expect(screen.queryByRole('checkbox', { name: /show inherited fks/i })).toBeNull();
  });

  it('renders amber override variant and hides inherited checkbox when inheritedCount === 0 and overriddenCount > 0', () => {
    render(
      <FkPropagationSummaryBanner
        stats={{
          inheritedCount: 0,
          overriddenCount: 2,
          conflictCount: 0,
          totalFkCount: 2,
          virtualFkCount: 1,
        }}
        showInheritedFks={false}
        onChangeShowInheritedFks={vi.fn()}
        onOpenVirtualFks={vi.fn()}
      />,
    );

    const banner = screen.getByTestId('fk-propagation-summary-banner');
    expect(banner).toHaveAttribute('data-variant', 'overridden');
    expect(banner.className).toContain('border-amber-200');
    expect(banner.className).toContain('bg-amber-50/80');
    expect(banner.className).not.toContain('border-emerald-200');
    expect(banner).toHaveTextContent('Custom FK overrides active:');
    expect(banner).toHaveTextContent(
      'No foreign key columns currently inherit parent PK rules · 2 custom overrides configured',
    );
    expect(banner).not.toHaveTextContent('Auto-propagation active');
    expect(screen.queryByRole('checkbox', { name: /show inherited fks/i })).toBeNull();
  });

  it('renders neutral slate inactive variant and hides inherited checkbox when inheritedCount === 0 with no overrides or conflicts', () => {
    render(
      <FkPropagationSummaryBanner
        stats={{
          inheritedCount: 0,
          overriddenCount: 0,
          conflictCount: 0,
          totalFkCount: 4,
          virtualFkCount: 0,
        }}
        showInheritedFks={true}
        onChangeShowInheritedFks={vi.fn()}
      />,
    );

    const banner = screen.getByTestId('fk-propagation-summary-banner');
    expect(banner).toHaveAttribute('data-variant', 'inactive');
    expect(banner.className).toContain('border-slate-200');
    expect(banner.className).toContain('bg-slate-50/80');
    expect(banner.className).not.toContain('border-emerald-200');
    expect(banner).toHaveTextContent('Auto-propagation inactive:');
    expect(banner).toHaveTextContent(
      'No foreign key columns currently inherit parent PK rules (4 foreign keys detected)',
    );
    expect(banner).not.toHaveTextContent('Auto-propagation active');
    expect(screen.queryByRole('checkbox', { name: /show inherited fks/i })).toBeNull();
  });
});
