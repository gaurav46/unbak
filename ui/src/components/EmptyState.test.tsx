import { createRef } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Cloud, Database } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';
import { EmptyState } from './EmptyState';
import { ActionButton } from './FormControls';

describe('EmptyState', () => {
  it('renders title, description, decorative icon element, and custom ActionButton JSX with default card surface', async () => {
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

  it('renders icon component, heading, description, and structured primary action button', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();

    render(
      <EmptyState
        icon={Cloud}
        title="No source connections yet"
        description="Connect a SQL Server backup or PostgreSQL database."
        action={{ label: 'Register First Source', onClick }}
      />,
    );

    expect(
      screen.getByRole('heading', { level: 3, name: 'No source connections yet' }),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Connect a SQL Server backup or PostgreSQL database.'),
    ).toBeInTheDocument();

    const button = screen.getByRole('button', { name: 'Register First Source' });
    await user.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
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

  it('supports structured EmptyStateAction buttons (primary, outlined, disabled), headingLevel, and links', async () => {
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
        icon={Cloud}
        headingLevel="h2"
        title="No target sinks yet"
        description="Add a ClickHouse or Apache Iceberg destination."
        action={{
          label: 'Register Target Sink',
          variant: 'outlined',
          disabled: true,
          title: 'Requires Operator or Admin role',
        }}
      />,
    );

    expect(
      screen.getByRole('heading', { level: 2, name: 'No target sinks yet' }),
    ).toBeInTheDocument();
    const disabledOutlinedBtn = screen.getByRole('button', { name: 'Register Target Sink' });
    expect(disabledOutlinedBtn).toBeDisabled();
    expect(disabledOutlinedBtn).toHaveAttribute('title', 'Requires Operator or Admin role');

    rerender(
      <EmptyState
        title="No target sinks yet"
        action={{
          label: 'Register Target Sink',
          variant: 'outlined',
          disabled: true,
          disabledReason: 'Requires Operator or Admin role',
          onClick: onOutlined,
        }}
      />,
    );
    const softDisabledBtn = screen.getByRole('button', { name: 'Register Target Sink' });
    expect(softDisabledBtn).not.toBeDisabled();
    expect(softDisabledBtn).toHaveAttribute('aria-disabled', 'true');
    expect(softDisabledBtn).toHaveAccessibleDescription('Requires Operator or Admin role');
    await user.click(softDisabledBtn);
    expect(onOutlined).not.toHaveBeenCalled();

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

  it('omits action controls when action is not provided', () => {
    render(
      <EmptyState
        icon={Cloud}
        title="No snapshots discovered yet"
        description="Snapshots appear automatically after discovery."
        compact
      />,
    );

    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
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

  it('renders optional static role="note" guidance below description without using role="alert"', () => {
    render(
      <EmptyState
        title="No snapshots discovered yet"
        description="No snapshots have been discovered for this source yet."
        note="Requires Operator or Admin role to run discovery scans."
      />,
    );

    const note = screen.getByRole('note');
    expect(note).toHaveTextContent('Requires Operator or Admin role to run discovery scans.');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
