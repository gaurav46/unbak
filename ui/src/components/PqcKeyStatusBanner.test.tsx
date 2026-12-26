import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { PqcKeySummary } from '../api/types';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import { PqcKeyStatusBanner } from './PqcKeyStatusBanner';

const SAMPLE_KEM_KEY: PqcKeySummary = {
  active: true,
  algorithm: 'ML-KEM-768',
  created_at: '2026-12-01T00:00:00Z',
  fingerprint_sha256: '0123456789abcdef0123456789abcdef',
  key_id: 'kem-2026-01',
  public_key_b64: 'AAAA',
  purpose: 'credential_kem',
  standard: 'FIPS 203',
};

describe('PqcKeyStatusBanner', () => {
  it('renders SecureContextBanner when Web Crypto is unavailable', () => {
    render(
      <LiveAnnouncerProvider>
        <PqcKeyStatusBanner
          ariaLabel="Activation security status"
          webCryptoAvailable={false}
          isError={false}
          error={null}
          isRetrying={false}
          onRetry={vi.fn()}
          readyLabel="Encrypted ready"
          loadingLabel="Preparing encrypted submission…"
        />
      </LiveAnnouncerProvider>,
    );

    const region = screen.getByRole('region', { name: 'Activation security status' });
    expect(region).toHaveClass('bg-amber-50');
    expect(within(region).getByRole('alert')).toHaveTextContent(/secure connection required/i);
  });

  it('renders neutral connecting state while the server key is loading', () => {
    render(
      <PqcKeyStatusBanner
        ariaLabel="Activation security status"
        webCryptoAvailable={true}
        isError={false}
        error={null}
        isRetrying={false}
        onRetry={vi.fn()}
        readyLabel="Encrypted ready"
        loadingLabel="Preparing encrypted submission…"
      />,
    );

    const region = screen.getByRole('region', { name: 'Activation security status' });
    expect(region).toHaveClass('bg-slate-50');
    expect(within(region).getByRole('status')).toHaveTextContent(/connecting to unbak-server…/i);
    expect(region).toHaveTextContent(/preparing encrypted submission…/i);
  });

  it('renders rose Server unreachable alert with Retry button and disables it while retrying', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();

    const { rerender } = render(
      <PqcKeyStatusBanner
        ariaLabel="Activation security status"
        webCryptoAvailable={true}
        isError={true}
        error={new Error('Cannot reach unbak-server to fetch the encryption key.')}
        isRetrying={false}
        onRetry={onRetry}
        readyLabel="Encrypted ready"
        loadingLabel="Preparing encrypted submission…"
      />,
    );

    const region = screen.getByRole('region', { name: 'Activation security status' });
    expect(region).toHaveClass('bg-rose-50');
    const alert = within(region).getByRole('alert');
    expect(alert).toHaveTextContent(/server unreachable/i);
    expect(
      within(alert).getByText('Cannot reach unbak-server to fetch the encryption key.'),
    ).toHaveClass('wrap-break-word');
    const retryBtn = within(region).getByRole('button', { name: /^retry$/i });
    expect(retryBtn).toBeEnabled();
    await user.click(retryBtn);
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(
      <PqcKeyStatusBanner
        ariaLabel="Activation security status"
        webCryptoAvailable={true}
        isError={true}
        error={new Error('Cannot reach unbak-server to fetch the encryption key.')}
        isRetrying={true}
        onRetry={onRetry}
        readyLabel="Encrypted ready"
        loadingLabel="Preparing encrypted submission…"
      />,
    );

    expect(within(region).getByRole('button', { name: /retrying…/i })).toBeDisabled();
  });

  it('omits Security details toggle by default when showSecurityDetails is not set', () => {
    render(
      <PqcKeyStatusBanner
        ariaLabel="Activation security status"
        webCryptoAvailable={true}
        isError={false}
        error={null}
        isRetrying={false}
        kemKey={SAMPLE_KEM_KEY}
        onRetry={vi.fn()}
        readyLabel="Password encrypted with ML-KEM-768 before leaving your browser."
        loadingLabel="Preparing encrypted account activation…"
      />,
    );

    const region = screen.getByRole('region', { name: 'Activation security status' });
    expect(region).toHaveClass('bg-emerald-50');
    expect(region).toHaveTextContent(
      /password encrypted with ML-KEM-768 before leaving your browser/i,
    );
    expect(
      within(region).queryByRole('button', { name: /security details/i }),
    ).not.toBeInTheDocument();
  });

  it('renders active emerald banner with focusable expandable Security details when enabled', async () => {
    const user = userEvent.setup();

    render(
      <PqcKeyStatusBanner
        ariaLabel="Activation security status"
        webCryptoAvailable={true}
        isError={false}
        error={null}
        isRetrying={false}
        kemKey={SAMPLE_KEM_KEY}
        onRetry={vi.fn()}
        readyLabel="Encrypted sign-in active"
        loadingLabel="Preparing encrypted sign-in…"
        showSecurityDetails
        detailsId="activation-security-details"
      />,
    );

    const region = screen.getByRole('region', { name: 'Activation security status' });
    expect(region).toHaveClass('bg-emerald-50');
    expect(region).toHaveTextContent(/encrypted sign-in active/i);
    expect(region).not.toHaveTextContent(/kem-2026-01/);

    const detailsToggle = within(region).getByRole('button', { name: /security details/i });
    expect(detailsToggle).toHaveClass('focus-ring-visible');
    expect(detailsToggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(detailsToggle);
    expect(detailsToggle).toHaveAttribute('aria-expanded', 'true');
    expect(detailsToggle).toHaveAttribute('aria-controls', 'activation-security-details');
    expect(region).toHaveTextContent(/ML-KEM-768 \+ ML-DSA-65/);
    expect(region).toHaveTextContent(/kem-2026-01/);
  });
});
