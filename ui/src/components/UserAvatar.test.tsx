import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { UserAvatar } from './UserAvatar';

describe('UserAvatar', () => {
  it('renders a decorative aria-hidden avatar icon with no text content', () => {
    const { container } = render(<UserAvatar />);
    const avatar = container.firstElementChild;

    expect(avatar).not.toBeNull();
    expect(avatar).toHaveAttribute('aria-hidden', 'true');
    expect(avatar).toHaveClass('h-8', 'w-8', 'rounded-full');
    expect(avatar).toHaveTextContent('');
    expect(avatar?.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });

  it('supports the compact sm size variant and custom className', () => {
    const { container } = render(<UserAvatar size="sm" className="shrink-0" />);
    const avatar = container.firstElementChild;

    expect(avatar).toHaveClass('h-7', 'w-7', 'shrink-0');
  });
});
