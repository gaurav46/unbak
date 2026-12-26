import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CheckCircle2 } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from '../context/ThemeContext';
import {
  TokenPasswordSetupScreen,
  type TokenPasswordSetupScreenProps,
} from './TokenPasswordSetupScreen';

function renderScreen(overrides: Partial<TokenPasswordSetupScreenProps> = {}) {
  const props: TokenPasswordSetupScreenProps = {
    title: 'Activate your unbak account',
    subtitle: 'Set your password to join the governance console',
    securityBannerAriaLabel: 'Activation security status',
    webCryptoAvailable: true,
    isLoading: false,
    loadingAriaLabel: 'Validating invitation',
    loadingMessage: 'Verifying invitation link…',
    isInvalid: false,
    invalidAriaLabel: 'Invitation unavailable',
    invalidHeading: 'Invitation link is no longer valid',
    invalidMessage: 'This invitation may have expired.',
    formAriaLabel: 'Activate account',
    summaryCard: <div>Summary for Elena Rostova</div>,
    hasKemKey: true,
    pqcNoticeText: 'Password encrypted with ML-KEM-768 before leaving your browser.',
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
  it('renders the header, summary card, ML-KEM-768 notice, and password inputs with exact IDs', () => {
    renderScreen();

    expect(
      screen.getByRole('heading', { name: 'Activate your unbak account' }),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Set your password to join the governance console'),
    ).toBeInTheDocument();
    expect(screen.getByRole('form', { name: 'Activate account' })).toBeInTheDocument();
    expect(screen.getByText('Summary for Elena Rostova')).toBeInTheDocument();
    expect(
      screen.getByText('Password encrypted with ML-KEM-768 before leaving your browser.'),
    ).toBeInTheDocument();

    const passwordInput = screen.getByLabelText('New password');
    const confirmInput = screen.getByLabelText('Confirm password');
    expect(passwordInput).toHaveAttribute('id', 'invite-password');
    expect(confirmInput).toHaveAttribute('id', 'invite-confirm-password');
    expect(screen.getByRole('region', { name: 'Activation security status' })).toBeInTheDocument();
  });

  it('shows SecureContextBanner when WebCrypto is unavailable and hides ML-KEM-768 notice when key is missing', () => {
    renderScreen({
      webCryptoAvailable: false,
      hasKemKey: false,
      canSubmit: false,
    });

    expect(screen.getByRole('region', { name: 'Activation security status' })).toBeInTheDocument();
    expect(
      screen.queryByText('Password encrypted with ML-KEM-768 before leaving your browser.'),
    ).toBeNull();
    expect(screen.getByRole('button', { name: 'Activate account & sign in' })).toBeDisabled();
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

    expect(screen.getByRole('alert', { name: 'Invitation unavailable' })).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'Invitation link is no longer valid' }),
    ).toBeInTheDocument();
    expect(screen.getByText('This invitation may have expired.')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Return to sign in' }));
    expect(props.onBackToSignIn).toHaveBeenCalledTimes(1);
  });

  it('renders completionCard when provided instead of loading, error, or form states', () => {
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

  it('restores focus to the New password input and announces readiness when offline Retry recovers', async () => {
    const user = userEvent.setup();
    const onRetryPqcKeys = vi.fn();
    const { props, rerender } = renderScreen({
      hasKemKey: false,
      isOffline: true,
      offlineError: new Error('Cannot reach unbak-server to fetch the encryption key.'),
      onRetryPqcKeys,
      canSubmit: false,
    });

    const securityRegion = screen.getByRole('region', { name: 'Activation security status' });
    expect(within(securityRegion).getByRole('alert')).toHaveTextContent(/server unreachable/i);

    await user.click(within(securityRegion).getByRole('button', { name: /^retry$/i }));
    expect(onRetryPqcKeys).toHaveBeenCalledTimes(1);

    rerender(
      <ThemeProvider>
        <TokenPasswordSetupScreen
          {...props}
          hasKemKey={true}
          isOffline={false}
          offlineError={null}
          canSubmit={true}
        />
      </ThemeProvider>,
    );

    const status = within(securityRegion).getByRole('status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toHaveAttribute('aria-atomic', 'true');
    expect(status).toHaveTextContent(
      'Password encrypted with ML-KEM-768 before leaving your browser.',
    );
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByLabelText('New password')).toHaveFocus();
  });

  it('falls back focus to main when offline Retry recovers while the password form is not rendered', async () => {
    const user = userEvent.setup();
    const onRetryPqcKeys = vi.fn();
    const { props, rerender } = renderScreen({
      isInvalid: true,
      hasKemKey: false,
      isOffline: true,
      offlineError: new Error('Cannot reach unbak-server to fetch the encryption key.'),
      onRetryPqcKeys,
      canSubmit: false,
    });

    const main = screen.getByRole('main');
    expect(main).toHaveAttribute('tabindex', '-1');

    const securityRegion = screen.getByRole('region', { name: 'Activation security status' });
    await user.click(within(securityRegion).getByRole('button', { name: /^retry$/i }));
    expect(onRetryPqcKeys).toHaveBeenCalledTimes(1);

    rerender(
      <ThemeProvider>
        <TokenPasswordSetupScreen
          {...props}
          isInvalid={true}
          hasKemKey={true}
          isOffline={false}
          offlineError={null}
          canSubmit={false}
        />
      </ThemeProvider>,
    );

    expect(document.activeElement).not.toBe(document.body);
    expect(main).toHaveFocus();
  });

  it('renders the amber transient-error recovery card with Try again and preserves history on Return to sign in', async () => {
    const user = userEvent.setup();
    const onRetryValidation = vi.fn();
    const onBackToSignIn = vi.fn();

    const { rerender, props } = renderScreen({
      isTransientError: true,
      transientErrorAriaLabel: 'Invitation verification temporarily unavailable',
      transientErrorHeading: 'Unable to verify invitation link',
      transientErrorMessage:
        'We could not reach unbak-server to check your link. Your invitation may still be valid. Try again once the server is available.',
      isRetryingValidation: false,
      onRetryValidation,
      onBackToSignIn,
    });

    const alert = screen.getByRole('alert', {
      name: 'Invitation verification temporarily unavailable',
    });
    expect(alert).toHaveClass('border-amber-300');
    expect(
      screen.getByRole('heading', { name: 'Unable to verify invitation link' }),
    ).toBeInTheDocument();
    expect(screen.getByText(/your invitation may still be valid/i)).toBeInTheDocument();
    expect(screen.queryByText(/no longer valid/i)).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetryValidation).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'Return to sign in' }));
    expect(onBackToSignIn).toHaveBeenCalledWith({ preserveHistory: true });

    rerender(
      <ThemeProvider>
        <TokenPasswordSetupScreen {...props} isRetryingValidation={true} />
      </ThemeProvider>,
    );
    const retryingButton = screen.getByRole('button', { name: /retrying…/i });
    expect(retryingButton).not.toBeDisabled();
    expect(retryingButton).toHaveAttribute('aria-disabled', 'true');
    expect(retryingButton).toHaveAttribute('aria-busy', 'true');
  });

  it('preserves keyboard focus on Try again during pending retries and repeat failures, and focuses New password on recovery', async () => {
    const user = userEvent.setup();
    const onRetryValidation = vi.fn();

    const { rerender, props } = renderScreen({
      isTransientError: true,
      isRetryingValidation: false,
      onRetryValidation,
    });

    const tryAgainButton = screen.getByRole('button', { name: 'Try again' });
    tryAgainButton.focus();
    expect(tryAgainButton).toHaveFocus();

    await user.keyboard('{Enter}');
    expect(onRetryValidation).toHaveBeenCalledTimes(1);

    // Pending retry keeps focus on the soft-disabled button and blocks duplicate activations.
    rerender(
      <ThemeProvider>
        <TokenPasswordSetupScreen {...props} isTransientError={true} isRetryingValidation={true} />
      </ThemeProvider>,
    );
    const retryingButton = screen.getByRole('button', { name: 'Retrying…' });
    expect(retryingButton).toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);
    expect(retryingButton).not.toBeDisabled();
    expect(retryingButton).toHaveAttribute('aria-disabled', 'true');
    expect(retryingButton).toHaveAttribute('aria-busy', 'true');

    await user.keyboard('{Enter}');
    expect(onRetryValidation).toHaveBeenCalledTimes(1);

    // Repeat failure keeps focus on Try again so the user can retry again.
    rerender(
      <ThemeProvider>
        <TokenPasswordSetupScreen {...props} isTransientError={true} isRetryingValidation={false} />
      </ThemeProvider>,
    );
    const retryAfterFailure = screen.getByRole('button', { name: 'Try again' });
    expect(retryAfterFailure).toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);
    expect(retryAfterFailure).not.toHaveAttribute('aria-disabled');
    expect(retryAfterFailure).not.toHaveAttribute('aria-busy');

    // Successful recovery clears isTransientError and moves focus to the New password input.
    rerender(
      <ThemeProvider>
        <TokenPasswordSetupScreen
          {...props}
          isTransientError={false}
          isRetryingValidation={false}
        />
      </ThemeProvider>,
    );
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByLabelText('New password')).toHaveFocus();
  });

  it('falls back focus to main when transient error recovers while completionCard replaces the form', () => {
    const { rerender, props } = renderScreen({
      isTransientError: true,
      isRetryingValidation: true,
    });

    rerender(
      <ThemeProvider>
        <TokenPasswordSetupScreen
          {...props}
          isTransientError={false}
          isRetryingValidation={false}
          completionCard={
            <section aria-label="Password reset complete">
              <h2>Password updated</h2>
            </section>
          }
        />
      </ThemeProvider>,
    );

    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByRole('main')).toHaveFocus();
  });

  it('focuses the transient-error heading when transitioning from loading and the invalid heading when transitioning to invalid', () => {
    const { rerender, props } = renderScreen({ isLoading: true });

    rerender(
      <ThemeProvider>
        <TokenPasswordSetupScreen
          {...props}
          isLoading={false}
          isTransientError={true}
          transientErrorHeading="Unable to verify invitation link"
        />
      </ThemeProvider>,
    );
    expect(screen.getByRole('heading', { name: 'Unable to verify invitation link' })).toHaveFocus();

    rerender(
      <ThemeProvider>
        <TokenPasswordSetupScreen
          {...props}
          isLoading={false}
          isTransientError={false}
          isInvalid={true}
        />
      </ThemeProvider>,
    );
    expect(
      screen.getByRole('heading', { name: 'Invitation link is no longer valid' }),
    ).toHaveFocus();
  });
});
