import { createRef } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Database } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';
import { EmptyState } from './EmptyState';
import { ActionButton } from './FormControls';

describe('EmptyState', () => {
  it('renders title, description, decorative icon, and custom ActionButton JSX with default card surface', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();

    render(
      <EmptyState
        icon={<Database className="h-5 w-5" />}
        title="No source connections yet"
        description="Register a backup bucket or database source to discover snapshots."
        action={<ActionButton onClick={onAction}>Add Source</ActionButton>}
        testId="sources-empty"
      />,
    );

    const container = screen.getByTestId('sources-empty');
    expect(container).toBeInTheDocument();
    expect(container).toHaveClass('border', 'border-slate-200', 'bg-white');
    expect(
      screen.getByRole('heading', { level: 3, name: 'No source connections yet' }),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Register a backup bucket or database source to discover snapshots.'),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Add Source' }));
    expect(onAction).toHaveBeenCalledTimes(1);
  });

  it('omits outer card border and background when surface="plain" for flush nested panels', () => {
    render(
      <EmptyState
        surface="plain"
        title="No snapshots discovered yet"
        description="Run a scan on a source connection to populate snapshots."
        testId="nested-empty"
      />,
    );

    const container = screen.getByTestId('nested-empty');
    expect(container).not.toHaveClass('border');
    expect(container).not.toHaveClass('bg-white');
  });

  it('supports structured EmptyStateAction buttons (primary, outlined, disabled) and links', async () => {
    const user = userEvent.setup();
    const onPrimary = vi.fn();
    const onOutlined = vi.fn();

    const { rerender } = render(
      <EmptyState
        title="No pipelines yet"
        action={{
          label: 'Open Policy Editor',
          onClick: onPrimary,
          title: 'Navigate to policies',
        }}
      />,
    );

    const primaryBtn = screen.getByRole('button', { name: 'Open Policy Editor' });
    expect(primaryBtn).toHaveAttribute('title', 'Navigate to policies');
    expect(primaryBtn).toHaveClass('bg-indigo-600');
    await user.click(primaryBtn);
    expect(onPrimary).toHaveBeenCalledTimes(1);

    rerender(
      <EmptyState
        title="No snapshot selected"
        action={{
          label: 'Go to Connections & Snapshots',
          onClick: onOutlined,
          variant: 'outlined',
        }}
      />,
    );

    const outlinedBtn = screen.getByRole('button', { name: 'Go to Connections & Snapshots' });
    expect(outlinedBtn).toHaveClass('border-outline');
    await user.click(outlinedBtn);
    expect(onOutlined).toHaveBeenCalledTimes(1);

    rerender(
      <EmptyState
        title="Read-only"
        action={{
          label: 'Open Docs',
          href: '#docs',
        }}
      />,
    );

    const link = screen.getByRole('link', { name: 'Open Docs' });
    expect(link).toHaveAttribute('href', '#docs');

    rerender(
      <EmptyState
        title="Disabled link"
        action={{
          label: 'Open Docs',
          href: '#docs',
          disabled: true,
        }}
      />,
    );

    expect(screen.queryByRole('link', { name: 'Open Docs' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open Docs' })).toBeDisabled();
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
