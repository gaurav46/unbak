import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import { SecureContextBanner, SSH_TUNNEL_COMMAND } from './SecureContextBanner';

describe('SecureContextBanner', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('scopes role="alert" to the warning summary and excludes the recovery list and Copy button', () => {
    render(
      <LiveAnnouncerProvider>
        <SecureContextBanner ariaLabel="Sign-in security status" />
      </LiveAnnouncerProvider>,
    );

    const region = screen.getByRole('region', { name: 'Sign-in security status' });
    const alert = within(region).getByRole('alert');

    expect(alert).toHaveTextContent(/secure connection required/i);
    expect(alert).toHaveTextContent(/browser encryption is unavailable on non-localhost http/i);
    expect(within(alert).queryByRole('list')).not.toBeInTheDocument();
    expect(within(alert).queryByRole('button', { name: /^copy$/i })).not.toBeInTheDocument();

    const list = within(region).getByRole('list');
    expect(list).toHaveTextContent(/open this console over https/i);
    expect(list).toHaveTextContent(/http:\/\/localhost:5173/i);
    expect(list).toHaveTextContent(SSH_TUNNEL_COMMAND);

    const copyButton = within(region).getByRole('button', { name: /^copy$/i });
    expect(copyButton).toBeEnabled();
    expect(copyButton).toHaveClass('min-h-6', 'min-w-6', 'border-outline');
  });

  it('renders the SSH command without truncate so it can wrap cleanly while staying select-all', () => {
    render(<SecureContextBanner />);

    const code = screen.getByText(SSH_TUNNEL_COMMAND);
    expect(code.tagName).toBe('CODE');
    expect(code).not.toHaveClass('truncate');
    expect(code).toHaveClass(
      'min-w-0',
      'flex-1',
      'select-all',
      'whitespace-normal',
      'break-words',
      '[overflow-wrap:anywhere]',
    );
  });

  it('announces copy success politely through LiveAnnouncerProvider', async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();

    render(
      <LiveAnnouncerProvider>
        <SecureContextBanner />
      </LiveAnnouncerProvider>,
    );

    await user.click(screen.getByRole('button', { name: /^copy$/i }));

    expect(writeText).toHaveBeenCalledWith(SSH_TUNNEL_COMMAND);
    expect(screen.getByRole('button', { name: /^copied!$/i })).toBeInTheDocument();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      'SSH tunnel command copied to clipboard.',
    );
  });

  it('announces copy failure politely through LiveAnnouncerProvider when clipboard access fails', async () => {
    const user = userEvent.setup();
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('Clipboard denied'));
    const originalExecCommandDescriptor = Object.getOwnPropertyDescriptor(document, 'execCommand');
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: vi.fn(() => false),
    });

    try {
      render(
        <LiveAnnouncerProvider>
          <SecureContextBanner />
        </LiveAnnouncerProvider>,
      );

      await user.click(screen.getByRole('button', { name: /^copy$/i }));

      expect(screen.getByRole('button', { name: /^failed$/i })).toBeInTheDocument();
      expect(screen.getByTestId('live-announcer')).toHaveTextContent(
        'Failed to copy SSH tunnel command to clipboard.',
      );
    } finally {
      if (originalExecCommandDescriptor) {
        Object.defineProperty(document, 'execCommand', originalExecCommandDescriptor);
      } else {
        delete (document as Partial<Document>).execCommand;
      }
    }
  });

  it('renders and handles Copy clicks without throwing outside LiveAnnouncerProvider', async () => {
    const user = userEvent.setup();
    vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();

    render(<SecureContextBanner />);

    await expect(
      user.click(screen.getByRole('button', { name: /^copy$/i })),
    ).resolves.toBeUndefined();
    expect(screen.getByRole('button', { name: /^copied!$/i })).toBeInTheDocument();
    expect(screen.queryByTestId('live-announcer')).not.toBeInTheDocument();
  });
});
