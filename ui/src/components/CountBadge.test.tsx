import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { CountBadge } from './CountBadge';

describe('CountBadge', () => {
  it('renders the visible count on the pill and appends the sr-only suffix without duplicating the count', () => {
    render(
      <a href="/catalog">
        Catalog
        <CountBadge
          count={3}
          srSuffix="unresolved schema changes"
          data-testid="catalog-drift-badge"
        />
      </a>,
    );

    const pill = screen.getByTestId('catalog-drift-badge');
    expect(pill).toHaveTextContent('3');
    expect(pill).not.toHaveAttribute('aria-hidden');

    const link = screen.getByRole('link', { name: /catalog 3 unresolved schema changes/i });
    expect(link).toHaveAccessibleName('Catalog 3 unresolved schema changes');
  });

  it('clamps counts above max to `${max}+`', () => {
    render(<CountBadge count={120} data-testid="overflow-badge" />);
    expect(screen.getByTestId('overflow-badge')).toHaveTextContent('99+');
  });

  it('omits the sr-only suffix when srSuffix is not provided', () => {
    render(
      <a href="/items">
        Items
        <CountBadge count={5} data-testid="items-badge" />
      </a>,
    );

    expect(screen.getByRole('link')).toHaveAccessibleName('Items 5');
  });
});
