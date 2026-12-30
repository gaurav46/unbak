import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import { CopyButton } from './CopyButton';

describe('CopyButton', () => {
  const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const originalExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');

  afterEach(() => {
    if (originalClipboard) {
      Object.defineProperty(navigator, 'clipboard', originalClipboard);
    } else {
      Reflect.deleteProperty(navigator, 'clipboard');
    }
    if (originalExecCommand) {
      Object.defineProperty(document, 'execCommand', originalExecCommand);
    } else {
      Reflect.deleteProperty(document, 'execCommand');
    }
    vi.restoreAllMocks();
  });

  it('exposes item-specific accessible names and announces copy success via LiveAnnouncerProvider', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    render(
      <LiveAnnouncerProvider>
        <CopyButton value="unbak_app_123" itemLabel="Client ID" />
        <CopyButton value="unbak_sec_456" itemLabel="Client Secret" variant="primary" showIcon />
      </LiveAnnouncerProvider>,
    );

    const clientIdBtn = screen.getByRole('button', { name: 'Copy Client ID' });
    const secretBtn = screen.getByRole('button', { name: 'Copy Client Secret' });
    expect(clientIdBtn).toHaveTextContent('Copy');
    expect(secretBtn).toHaveTextContent('Copy');

    await user.click(clientIdBtn);
    expect(writeText).toHaveBeenCalledWith('unbak_app_123');
    expect(screen.getByRole('button', { name: 'Copied Client ID' })).toHaveTextContent('Copied');
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      'Copied Client ID to clipboard.',
    );

    await user.click(secretBtn);
    expect(writeText).toHaveBeenCalledWith('unbak_sec_456');
    expect(screen.getByRole('button', { name: 'Copied Client Secret' })).toHaveTextContent(
      'Copied',
    );
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      'Copied Client Secret to clipboard.',
    );
  });

  it('falls back to execCommand on non-HTTPS contexts and announces clipboard failures', async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    });
    const execCommand = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: execCommand,
    });

    const { rerender } = render(
      <LiveAnnouncerProvider>
        <CopyButton value="https://example.com/scim/v2" itemLabel="SCIM base URL" />
      </LiveAnnouncerProvider>,
    );

    await user.click(screen.getByRole('button', { name: 'Copy SCIM base URL' }));
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      'Copied SCIM base URL to clipboard.',
    );

    // When both Clipboard API and execCommand fail, errorRegion="alert" emits role="alert".
    execCommand.mockReturnValue(false);
    const onCopyError = vi.fn();
    rerender(
      <LiveAnnouncerProvider>
        <CopyButton
          key="token"
          value="scim_live_secret"
          itemLabel="SCIM bearer token"
          errorRegion="alert"
          onCopyError={onCopyError}
        />
      </LiveAnnouncerProvider>,
    );

    await user.click(screen.getByRole('button', { name: 'Copy SCIM bearer token' }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/failed to copy scim bearer token/i);
    });
    expect(
      screen.getByRole('button', { name: 'Failed to copy SCIM bearer token' }),
    ).toHaveTextContent('Failed');
    expect(onCopyError).toHaveBeenCalledWith(
      'Failed to copy SCIM bearer token. Copy it manually or try again.',
    );
  });
});
