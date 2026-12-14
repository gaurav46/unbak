import { createRef } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Database } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';
import { EmptyState } from './EmptyState';

describe('EmptyState', () => {
  it('renders title, description, decorative icon, and optional CTA button', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();

    render(
      <EmptyState
        icon={<Database className="h-5 w-5" />}
        title="No source connections yet"
        description="Register a backup bucket or database source to discover snapshots."
        action={
          <button type="button" onClick={onAction}>
            Add Source
          </button>
        }
        testId="sources-empty"
      />,
    );

    expect(screen.getByTestId('sources-empty')).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { level: 3, name: 'No source connections yet' }),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Register a backup bucket or database source to discover snapshots.'),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Add Source' }));
    expect(onAction).toHaveBeenCalledTimes(1);
  });

  it('supports headingAs, headingRef, and headingTabIndex for programmatic focus handoff', () => {
    const headingRef = createRef<HTMLHeadingElement & HTMLParagraphElement>();

    render(
      <EmptyState
        headingAs="p"
        headingRef={headingRef}
        headingTabIndex={-1}
        compact
        title="Queue is clear"
      />,
    );

    expect(headingRef.current).toBe(screen.getByText('Queue is clear'));
    expect(headingRef.current).toHaveAttribute('tabindex', '-1');
    headingRef.current?.focus();
    expect(document.activeElement).toBe(headingRef.current);
  });
});
