import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Cloud } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';
import { EmptyState } from './EmptyState';

describe('EmptyState', () => {
  it('renders icon, heading, description, and primary action button', async () => {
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

  it('supports outlined buttons, disabled state, custom heading level, and link actions', () => {
    const { rerender } = render(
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
    const button = screen.getByRole('button', { name: 'Register Target Sink' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', 'Requires Operator or Admin role');

    rerender(
      <EmptyState
        icon={Cloud}
        title="Explore docs"
        description="Learn how to configure unbak."
        action={{ label: 'Open Guide', href: '/docs' }}
      />,
    );
    const link = screen.getByRole('link', { name: 'Open Guide' });
    expect(link).toHaveAttribute('href', '/docs');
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
});
