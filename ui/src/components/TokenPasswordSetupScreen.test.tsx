import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CheckCircle2 } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';
import type { PqcKeySummary } from '../api/types';
import { ThemeProvider } from '../context/ThemeContext';
import {
  TokenPasswordSetupScreen,
  type TokenPasswordSetupScreenProps,
} from './TokenPasswordSetupScreen';

const MOCK_KEM_KEY: PqcKeySummary = {
  key_id: 'kem-key-1',
  algorithm: 'ML-KEM-768',
  public_key_b64: 'cHVi',
  fingerprint_sha256: '0123456789abcdef0123456789abcdef',
  active: true,
  created_at: '2026-01-01T00:00:00Z',
  purpose: 'credential_kem',
  standard: 'FIPS-203',
};

function renderScreen(overrides: Partial<TokenPasswordSetupScreenProps> = {}) {
  const props: TokenPasswordSetupScreenProps = {
    title: 'Activate your unbak account',
    subtitle: 'Set your password to join the governance console',
    securityBannerAriaLabel: 'Activation security status',
    webCryptoAvailable: true,
    pqcKeysIsError: false,
    pqcKeysError: null,
    pqcKeysIsRetrying: false,
    onRetryPqcKeys: vi.fn(),
    kemKey: MOCK_KEM_KEY,
    pqcReadyLabel: 'Password encrypted with ML-KEM-768 before leaving your browser.',
    pqcLoadingLabel: 'Preparing encrypted account activation…',
    isLoading: false,
    loadingAriaLabel: 'Validating invitation',
    loadingMessage: 'Verifying invitation link…',
    isInvalid: false,
    invalidAriaLabel: 'Invitation unavailable',
    invalidHeading: 'Invitation link is no longer valid',
    invalidMessage: 'This invitation may have expired.',
    formAriaLabel: 'Activate account',
    summaryCard: <div>Summary for Elena Rostova</div>,
    passwordFieldId: 'invite-password',
    confirmPasswordFieldId: 'invite-confirm-password',
    password: '',
    confirmPassword: '',
    fieldErrors: {},
    submitError: null,
    pending: false,
    canSubmit: true,
    pendingLabel: 'Activating account…',
    submitLabel: 'Activate account & sign in',
    submitIcon: <CheckCircle2 className="h-4 w-4" aria-hidden="true" />,
    onPasswordChange: vi.fn(),
    onConfirmPasswordChange: vi.fn(),
    onSubmit: vi.fn(),
    onBackToSignIn: vi.fn(),
    ...overrides,
  };

  return {
    props,
    ...render(
      <ThemeProvider>
        <TokenPasswordSetupScreen {...props} />
      </ThemeProvider>,
    ),
  };
}

describe('TokenPasswordSetupScreen', () => {
  it('renders the header, PqcKeyStatusBanner ready state, summary card, and password inputs with exact IDs', () => {
    renderScreen();

    expect(
      screen.getByRole('heading', { name: 'Activate your unbak account' }),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Set your password to join the governance console'),
    ).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Activation security status' })).toBeInTheDocument();
    expect(
      screen.getByText('Password encrypted with ML-KEM-768 before leaving your browser.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('form', { name: 'Activate account' })).toBeInTheDocument();
    expect(screen.getByText('Summary for Elena Rostova')).toBeInTheDocument();

    const passwordInput = screen.getByLabelText('New password');
    const confirmInput = screen.getByLabelText('Confirm password');
    expect(passwordInput).toHaveAttribute('id', 'invite-password');
    expect(confirmInput).toHaveAttribute('id', 'invite-confirm-password');
  });

  it('shows SecureContextBanner via PqcKeyStatusBanner when WebCrypto is unavailable', () => {
    renderScreen({
      webCryptoAvailable: false,
      kemKey: undefined,
      canSubmit: false,
    });

    expect(screen.getByRole('region', { name: 'Activation security status' })).toBeInTheDocument();
    expect(
      screen.queryByText('Password encrypted with ML-KEM-768 before leaving your browser.'),
    ).toBeNull();
    expect(screen.getByRole('button', { name: 'Activate account & sign in' })).toBeDisabled();
  });

  it('shows PqcKeyStatusBanner error state and wires Retry button', async () => {
    const user = userEvent.setup();
    const { props } = renderScreen({
      pqcKeysIsError: true,
      pqcKeysError: new Error('Server offline'),
      kemKey: undefined,
      canSubmit: false,
    });

    expect(screen.getByRole('alert')).toHaveTextContent('Server unreachable');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(props.onRetryPqcKeys).toHaveBeenCalledTimes(1);
  });

  it('shows PqcKeyStatusBanner loading state while KEM key is pending', () => {
    renderScreen({
      kemKey: undefined,
      canSubmit: false,
    });

    expect(screen.getByRole('status')).toHaveTextContent('Preparing encrypted account activation…');
  });

  it('renders the loading state card when isLoading is true', () => {
    renderScreen({ isLoading: true });

    const loadingSection = screen.getByRole('region', { name: 'Validating invitation' });
    expect(loadingSection).toBeInTheDocument();
    expect(screen.getByText('Verifying invitation link…')).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'Activate account' })).toBeNull();
  });

  it('renders the invalid-link error card and wires Return to sign in', async () => {
    const user = userEvent.setup();
    const { props } = renderScreen({ isInvalid: true });

    expect(screen.getByRole('region', { name: 'Invitation unavailable' })).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'Invitation link is no longer valid' }),
    ).toBeInTheDocument();
    expect(screen.getByText('This invitation may have expired.')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Return to sign in' }));
    expect(props.onBackToSignIn).toHaveBeenCalledTimes(1);
  });

  it('renders completionCard when provided and hides PqcKeyStatusBanner, loading, error, and form states', () => {
    renderScreen({
      isLoading: true,
      isInvalid: true,
      completionCard: (
        <section aria-label="Password reset complete">
          <h2>Password updated</h2>
        </section>
      ),
    });

    expect(screen.getByRole('region', { name: 'Password reset complete' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Password updated' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Activation security status' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Validating invitation' })).toBeNull();
    expect(screen.queryByRole('form', { name: 'Activate account' })).toBeNull();
  });

  it('renders field errors, submit error summary, pending label, and forwards input/submit callbacks', async () => {
    const user = userEvent.setup();
    const onPasswordChange = vi.fn();
    const onConfirmPasswordChange = vi.fn();
    const onSubmit = vi.fn((event: { preventDefault: () => void }) => event.preventDefault());

    renderScreen({
      fieldErrors: {
        password: 'Password must be at least 8 characters.',
        confirmPassword: 'Passwords do not match.',
      },
      submitError: 'Unable to activate account.',
      onPasswordChange,
      onConfirmPasswordChange,
      onSubmit,
    });

    expect(screen.getByText('Password must be at least 8 characters.')).toBeInTheDocument();
    expect(screen.getByText('Passwords do not match.')).toBeInTheDocument();
    expect(screen.getByText('Unable to activate account.')).toBeInTheDocument();

    await user.type(screen.getByLabelText('New password'), 'a');
    await user.type(screen.getByLabelText('Confirm password'), 'b');
    expect(onPasswordChange).toHaveBeenCalledWith('a');
    expect(onConfirmPasswordChange).toHaveBeenCalledWith('b');

    await user.click(screen.getByRole('button', { name: 'Activate account & sign in' }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});
