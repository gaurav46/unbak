import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { LiveAnnouncerProvider, useLiveAnnounce } from './LiveAnnouncerContext';

function AnnouncerHarness() {
  const announce = useLiveAnnounce();
  return (
    <div>
      <button type="button" onClick={() => announce('Showing 1 of 5 columns')}>
        Announce count
      </button>
      <button type="button" onClick={() => announce('Showing 0 of 5 columns')}>
        Announce zero
      </button>
      <button type="button" onClick={() => announce('   ')}>
        Clear
      </button>
    </div>
  );
}

describe('LiveAnnouncerContext', () => {
  it('mounts a persistent visually hidden polite status region and announces messages', async () => {
    const user = userEvent.setup();
    render(
      <LiveAnnouncerProvider>
        <AnnouncerHarness />
      </LiveAnnouncerProvider>,
    );

    const region = screen.getByTestId('live-announcer');
    expect(region).toHaveAttribute('role', 'status');
    expect(region).toHaveAttribute('aria-live', 'polite');
    expect(region).toHaveAttribute('aria-atomic', 'true');
    expect(region).toHaveClass('sr-only');
    expect(region).toHaveTextContent('');

    await user.click(screen.getByRole('button', { name: 'Announce count' }));
    expect(region).toHaveTextContent('Showing 1 of 5 columns');

    // Repeated identical announcements mutate textContent so assistive tech re-announces them.
    await user.click(screen.getByRole('button', { name: 'Announce zero' }));
    const firstZero = region.textContent;
    expect(firstZero).toBe('Showing 0 of 5 columns');

    await user.click(screen.getByRole('button', { name: 'Announce zero' }));
    const secondZero = region.textContent;
    expect(secondZero).not.toBe(firstZero);
    expect(secondZero?.trim()).toBe('Showing 0 of 5 columns');

    await user.click(screen.getByRole('button', { name: 'Announce zero' }));
    expect(region.textContent).toBe('Showing 0 of 5 columns');

    await user.click(screen.getByRole('button', { name: 'Clear' }));
    expect(region.textContent).toBe('');
  });

  it('provides a safe no-op fallback when useLiveAnnounce is called outside the provider', async () => {
    const user = userEvent.setup();
    render(<AnnouncerHarness />);
    await expect(
      user.click(screen.getByRole('button', { name: 'Announce count' })),
    ).resolves.toBeUndefined();
    expect(screen.queryByTestId('live-announcer')).not.toBeInTheDocument();
  });
});
