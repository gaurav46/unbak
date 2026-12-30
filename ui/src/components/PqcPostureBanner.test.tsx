import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { PqcPublicKeysResponse } from '../api/types';
import { PqcPostureBanner } from './PqcPostureBanner';

const SAMPLE_PQC_KEYS: PqcPublicKeysResponse = {
  credential_kem: {
    key_id: 'kem-2026-01',
    purpose: 'credential_kem',
    algorithm: 'ML-KEM-768',
    standard: 'NIST FIPS 203',
    public_key_b64: 'AAAA',
    fingerprint_sha256: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    created_at: '2026-01-01T00:00:00Z',
    rotated_at: null,
    active: true,
  },
  audit_signing: {
    key_id: 'dsa-audit-2026-01',
    purpose: 'audit_signing',
    algorithm: 'ML-DSA-65',
    standard: 'NIST FIPS 204',
    public_key_b64: 'BBBB',
    fingerprint_sha256: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
    created_at: '2026-01-01T00:00:00Z',
    rotated_at: null,
    active: true,
  },
  token_signing: {
    key_id: 'dsa-token-2026-01',
    purpose: 'token_signing',
    algorithm: 'ML-DSA-65',
    standard: 'NIST FIPS 204',
    public_key_b64: 'CCCC',
    fingerprint_sha256: '1111111111111111111111111111111111111111111111111111111111111111',
    created_at: '2026-01-01T00:00:00Z',
    rotated_at: null,
    active: true,
  },
  retired_signing_keys: [],
};

describe('PqcPostureBanner', () => {
  it('renders the posture region with NIST label and KEM/DSA key IDs when keys are active', () => {
    render(
      <PqcPostureBanner
        keys={SAMPLE_PQC_KEYS}
        isLoading={false}
        error={null}
        isFetching={false}
        onRetry={vi.fn()}
      />,
    );

    const posture = screen.getByRole('region', { name: 'Post-quantum security posture' });
    expect(posture).toHaveTextContent('End-to-End NIST Post-Quantum Cryptography Active');
    expect(within(posture).getByText('KEM: kem-2026-01')).toBeInTheDocument();
    expect(within(posture).getByText('DSA: dsa-audit-2026-01')).toBeInTheDocument();
    expect(screen.queryByTestId('pqc-keys-error-banner')).not.toBeInTheDocument();
    expect(screen.queryByText(/loading post-quantum keys/i)).not.toBeInTheDocument();
  });

  it('renders LoadingStatus when loading and hides posture and error states', () => {
    render(
      <PqcPostureBanner
        keys={SAMPLE_PQC_KEYS}
        isLoading
        error={new Error('Stale error')}
        isFetching
        onRetry={vi.fn()}
      />,
    );

    const status = screen.getByRole('status');
    expect(status.tagName).toBe('P');
    expect(status).toHaveTextContent('Loading post-quantum keys…');
    expect(
      screen.queryByRole('region', { name: 'Post-quantum security posture' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId('pqc-keys-error-banner')).not.toBeInTheDocument();
  });

  it('renders the error banner with the default fallback when error has no readable message', () => {
    render(
      <PqcPostureBanner
        keys={SAMPLE_PQC_KEYS}
        isLoading={false}
        error={{}}
        isFetching={false}
        onRetry={vi.fn()}
      />,
    );

    const banner = screen.getByTestId('pqc-keys-error-banner');
    expect(banner).toHaveAttribute('role', 'alert');
    expect(banner).toHaveTextContent('Unable to load post-quantum keys.');
    expect(banner).toHaveTextContent(
      'The server did not respond. Active post-quantum key details are unavailable.',
    );
    expect(
      screen.queryByRole('region', { name: 'Post-quantum security posture' }),
    ).not.toBeInTheDocument();
  });

  it('renders a custom errorFallback when provided and prefers readable Error messages', () => {
    const customFallback =
      'The server did not respond. Active key details and client-side verification are unavailable.';

    const { rerender } = render(
      <PqcPostureBanner
        keys={undefined}
        isLoading={false}
        error={{}}
        isFetching={false}
        onRetry={vi.fn()}
        errorFallback={customFallback}
      />,
    );

    const banner = screen.getByTestId('pqc-keys-error-banner');
    expect(banner).toHaveTextContent(customFallback);

    rerender(
      <PqcPostureBanner
        keys={undefined}
        isLoading={false}
        error={new Error('PQC key store offline')}
        isFetching={false}
        onRetry={vi.fn()}
        errorFallback={customFallback}
      />,
    );

    expect(screen.getByTestId('pqc-keys-error-banner')).toHaveTextContent('PQC key store offline');
  });

  it('invokes onRetry from the Retry button and reflects isFetching retrying state', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();

    const { rerender } = render(
      <PqcPostureBanner
        keys={undefined}
        isLoading={false}
        error={new Error('Service unavailable')}
        isFetching={false}
        onRetry={onRetry}
      />,
    );

    const retryButton = screen.getByRole('button', { name: 'Retry' });
    await user.click(retryButton);
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(
      <PqcPostureBanner
        keys={undefined}
        isLoading={false}
        error={new Error('Service unavailable')}
        isFetching
        onRetry={onRetry}
      />,
    );

    const retryingButton = screen.getByRole('button', { name: 'Retrying…' });
    expect(retryingButton).toHaveAttribute('aria-disabled', 'true');
    expect(retryingButton).toHaveAttribute('aria-busy', 'true');
    await user.click(retryingButton);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('renders nothing when enabled is false across active, loading, and error states', () => {
    const { container, rerender } = render(
      <PqcPostureBanner
        keys={SAMPLE_PQC_KEYS}
        isLoading={false}
        error={null}
        isFetching={false}
        onRetry={vi.fn()}
        enabled={false}
      />,
    );
    expect(container).toBeEmptyDOMElement();

    rerender(
      <PqcPostureBanner
        keys={undefined}
        isLoading
        error={null}
        isFetching
        onRetry={vi.fn()}
        enabled={false}
      />,
    );
    expect(container).toBeEmptyDOMElement();

    rerender(
      <PqcPostureBanner
        keys={undefined}
        isLoading={false}
        error={new Error('Failed')}
        isFetching={false}
        onRetry={vi.fn()}
        enabled={false}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('renders only an empty sr-only role="status" container when keys are undefined and not loading or errored', () => {
    const { container } = render(
      <PqcPostureBanner
        keys={undefined}
        isLoading={false}
        error={null}
        isFetching={false}
        onRetry={vi.fn()}
      />,
    );

    const status = screen.getByRole('status');
    expect(status).toBeEmptyDOMElement();
    expect(status).toHaveClass('sr-only');
    expect(container.children).toHaveLength(1);
    expect(container.firstElementChild).toBe(status);
  });
});
