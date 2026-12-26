import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../api/client';
import type { PqcKeySummary } from '../api/types';
import { PqcKeyStatusBanner } from './PqcKeyStatusBanner';

const SAMPLE_KEM_KEY: PqcKeySummary = {
  active: true,
  algorithm: 'ML-KEM-768',
  created_at: '2026-01-01T00:00:00Z',
  key_id: 'kem-2026-01',
  public_key_b64: 'AAAA',
  fingerprint_sha256: '0123456789abcdef0123456789abcdef',
  purpose: 'credential_kem',
  standard: 'FIPS-203',
};

describe('PqcKeyStatusBanner', () => {
  it('prioritizes missing Web Crypto over error, ready, and loading states', () => {
    render(
      <PqcKeyStatusBanner
        ariaLabel="Activation security status"
        webCryptoAvailable={false}
        isError
        error={new Error('offline')}
        isRetrying={false}
        onRetry={vi.fn()}
        kemKey={SAMPLE_KEM_KEY}
        readyLabel="Encrypted ready"
        loadingLabel="Preparing…"
      />,
    );

    const region = screen.getByRole('region', { name: 'Activation security status' });
    expect(region).toHaveClass('bg-amber-50');
    expect(within(region).getByRole('alert')).toHaveTextContent(/secure connection required/i);
    expect(within(region).queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
  });

  it('prioritizes server unreachable error over cached kemKey and invokes onRetry', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();

    render(
      <PqcKeyStatusBanner
        ariaLabel="Activation security status"
        webCryptoAvailable
        isError
        error={new ApiClientError(503, 'SERVER_UNREACHABLE', 'Service Unavailable')}
        isRetrying={false}
        onRetry={onRetry}
        kemKey={SAMPLE_KEM_KEY}
        readyLabel="Encrypted ready"
        loadingLabel="Preparing…"
      />,
    );

    const region = screen.getByRole('region', { name: 'Activation security status' });
    expect(region).toHaveClass('bg-rose-50');
    const alert = within(region).getByRole('alert');
    expect(alert).toHaveTextContent(/server unreachable/i);
    expect(
      within(alert).getByText('Cannot reach unbak-server to fetch the encryption key.'),
    ).toHaveClass('wrap-break-word');

    const retryButton = within(region).getByRole('button', { name: /^retry$/i });
    expect(retryButton).toBeEnabled();
    await user.click(retryButton);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('disables the Retry button and shows Retrying… while a retry is in flight', () => {
    render(
      <PqcKeyStatusBanner
        ariaLabel="Password reset security status"
        webCryptoAvailable
        isError
        error={new ApiClientError(503, 'SERVER_UNREACHABLE', 'Service Unavailable')}
        isRetrying
        onRetry={vi.fn()}
        readyLabel="Encrypted ready"
        loadingLabel="Preparing…"
      />,
    );

    const region = screen.getByRole('region', { name: 'Password reset security status' });
    const retryingButton = within(region).getByRole('button', { name: /retrying…/i });
    expect(retryingButton).toBeDisabled();
  });

  it('renders custom readyLabel and omits Security details by default', () => {
    render(
      <PqcKeyStatusBanner
        ariaLabel="Activation security status"
        webCryptoAvailable
        isError={false}
        error={null}
        isRetrying={false}
        onRetry={vi.fn()}
        kemKey={SAMPLE_KEM_KEY}
        readyLabel="Password encrypted with ML-KEM-768 before leaving your browser."
        loadingLabel="Preparing encrypted account activation…"
      />,
    );

    const region = screen.getByRole('region', { name: 'Activation security status' });
    expect(region).toHaveClass('bg-emerald-50');
    expect(region).toHaveTextContent(
      'Password encrypted with ML-KEM-768 before leaving your browser.',
    );
    expect(
      within(region).queryByRole('button', { name: /security details/i }),
    ).not.toBeInTheDocument();
  });

  it('toggles focusable expandable Security details when showSecurityDetails is enabled', async () => {
    const user = userEvent.setup();

    render(
      <PqcKeyStatusBanner
        ariaLabel="Sign-in security status"
        webCryptoAvailable
        isError={false}
        error={null}
        isRetrying={false}
        onRetry={vi.fn()}
        kemKey={SAMPLE_KEM_KEY}
        readyLabel="Encrypted sign-in active"
        loadingLabel="Preparing encrypted sign-in…"
        showSecurityDetails
        detailsId="login-security-details"
      />,
    );

    const region = screen.getByRole('region', { name: 'Sign-in security status' });
    const toggle = within(region).getByRole('button', { name: /security details/i });
    expect(toggle).toHaveClass('focus-ring-visible');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).not.toHaveAttribute('aria-controls');

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(toggle).toHaveAttribute('aria-controls', 'login-security-details');
    expect(region).toHaveTextContent(/ML-KEM-768 \+ ML-DSA-65/i);
    expect(region).toHaveTextContent(/kem-2026-01/);
  });

  it('renders a role="status" connecting spinner when no key or error is present', () => {
    render(
      <PqcKeyStatusBanner
        ariaLabel="Password reset security status"
        webCryptoAvailable
        isError={false}
        error={null}
        isRetrying={false}
        onRetry={vi.fn()}
        readyLabel="New password encrypted with ML-KEM-768 before transmission."
        loadingLabel="Preparing encrypted password reset…"
      />,
    );

    const region = screen.getByRole('region', { name: 'Password reset security status' });
    expect(region).toHaveClass('bg-slate-50');
    const status = within(region).getByRole('status');
    expect(status).toHaveTextContent(/connecting to unbak-server/i);
    expect(status).toHaveTextContent(/preparing encrypted password reset/i);
  });
});
