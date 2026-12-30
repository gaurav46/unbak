import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import { CopyButton } from './CopyButton';

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
const originalExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');

afterEach(() => {
  vi.useRealTimers();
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
});

describe('CopyButton', () => {
  it('exposes item-specific aria-label, writes to clipboard, and announces success politely', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    const onSuccess = vi.fn();
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    render(
      <LiveAnnouncerProvider>
        <CopyButton value="unbak_app_12345" itemLabel="Client ID" onSuccess={onSuccess} />
      </LiveAnnouncerProvider>,
    );

    const button = screen.getByRole('button', { name: 'Copy Client ID' });
    expect(button).toHaveTextContent('Copy');

    await user.click(button);

    await waitFor(() => {
      expect(button).toHaveAccessibleName('Copied Client ID');
    });
    expect(button).toHaveTextContent('Copied');
    expect(writeText).toHaveBeenCalledWith('unbak_app_12345');
    expect(onSuccess).toHaveBeenCalledWith('unbak_app_12345');
    expect(screen.getByTestId('live-announcer')).toHaveTextContent('Copied Client ID');
  });

  it('falls back to document.execCommand when Clipboard API rejects', async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockRejectedValue(new Error('Not HTTPS')) },
      configurable: true,
    });
    const execCommand = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, 'execCommand', {
      value: execCommand,
      configurable: true,
    });

    render(
      <LiveAnnouncerProvider>
        <CopyButton value="secret-token-value" itemLabel="Client Secret" variant="primary" />
      </LiveAnnouncerProvider>,
    );

    const button = screen.getByRole('button', { name: 'Copy Client Secret' });
    await user.click(button);

    await waitFor(() => {
      expect(button).toHaveAccessibleName('Copied Client Secret');
    });
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(screen.getByTestId('live-announcer')).toHaveTextContent('Copied Client Secret');
  });

  it('announces failure politely by default and via role="alert" when showErrorAlert is enabled', async () => {
    const user = userEvent.setup();
    const onError = vi.fn();
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockRejectedValue(new Error('Denied')) },
      configurable: true,
    });
    Object.defineProperty(document, 'execCommand', {
      value: vi.fn().mockReturnValue(false),
      configurable: true,
    });

    const { rerender } = render(
      <LiveAnnouncerProvider>
        <CopyButton
          value="curl -X POST https://example.com"
          itemLabel="curl command"
          onError={onError}
        />
      </LiveAnnouncerProvider>,
    );

    const button = screen.getByRole('button', { name: 'Copy curl command' });
    await user.click(button);

    await waitFor(() => {
      expect(button).toHaveAccessibleName('Failed to copy curl command');
    });
    expect(button).toHaveTextContent('Copy failed');
    expect(onError).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('live-announcer')).toHaveTextContent('Failed to copy curl command');

    rerender(
      <LiveAnnouncerProvider>
        <CopyButton
          value="curl -X POST https://example.com"
          itemLabel="curl command"
          showErrorAlert
          errorMessage="Clipboard blocked. Copy the curl command manually."
        />
      </LiveAnnouncerProvider>,
    );

    await user.click(screen.getByRole('button', { name: /curl command/i }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Clipboard blocked. Copy the curl command manually.');
  });

  it('resets copied label and aria-label back to idle after resetMs', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    render(
      <LiveAnnouncerProvider>
        <CopyButton value="abc" itemLabel="SCIM Base URL" label="Copy URL" resetMs={500} />
      </LiveAnnouncerProvider>,
    );

    const button = screen.getByRole('button', { name: 'Copy SCIM Base URL' });
    expect(button).toHaveTextContent('Copy URL');

    await act(async () => {
      button.click();
      await Promise.resolve();
    });
    expect(button).toHaveAccessibleName('Copied SCIM Base URL');

    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(button).toHaveAccessibleName('Copy SCIM Base URL');
    expect(button).toHaveTextContent('Copy URL');
  });
});
