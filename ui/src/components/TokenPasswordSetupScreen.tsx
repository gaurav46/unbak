import { useEffect, useRef, type ReactNode, type SubmitEvent } from 'react';
import {
  ArrowLeft,
  KeyRound,
  LoaderCircle,
  RefreshCw,
  Shield,
  TriangleExclamationPoint,
} from 'lucide-react';
import type { PqcKeySummary } from '../api/types';
import {
  ActionButton,
  FormErrorSummary,
  FormField,
  OutlinedButton,
  TextInput,
  Heading,
} from './FormControls';
import { LoadingStatus } from './LiveStatusRegion';
import { PqcKeyStatusBanner } from './PqcKeyStatusBanner';
import { ThemeSwitcher } from './ThemeSwitcher';
import type { TokenPasswordFieldErrors } from './useTokenPasswordSetup';

export interface BackToSignInOptions {
  preserveHistory?: boolean;
}

export interface SsoRequiredNotice {
  ariaLabel: string;
  heading: string;
  message: string;
  buttonLabel: string;
  onSsoSignIn: () => void;
}

export interface TokenPasswordSetupScreenProps {
  title: string;
  subtitle: string;
  securityBannerAriaLabel: string;
  webCryptoAvailable: boolean;
  completionCard?: ReactNode;
  ssoRequiredNotice?: SsoRequiredNotice;
  hideSecurityBanner?: boolean;
  isLoading: boolean;
  loadingAriaLabel: string;
  loadingMessage: string;
  isTransientError?: boolean;
  transientErrorAriaLabel?: string;
  transientErrorHeading?: string;
  transientErrorMessage?: string;
  isRetryingValidation?: boolean;
  onRetryValidation?: () => void;
  isInvalid: boolean;
  invalidAriaLabel: string;
  invalidHeading: string;
  invalidMessage: string;
  formAriaLabel: string;
  summaryCard: ReactNode;
  hasKemKey: boolean;
  kemKey?: PqcKeySummary;
  isOffline?: boolean;
  isRetrying?: boolean;
  offlineError?: unknown;
  onRetryPqcKeys?: () => void;
  pqcNoticeText: string;
  pqcLoadingText?: string;
  pqcDetailsId?: string;
  passwordFieldId: string;
  confirmPasswordFieldId: string;
  password: string;
  confirmPassword: string;
  fieldErrors: TokenPasswordFieldErrors;
  submitError: string | null;
  pending: boolean;
  canSubmit: boolean;
  pendingLabel: string;
  submitLabel: string;
  submitIcon: ReactNode;
  onPasswordChange: (value: string) => void;
  onConfirmPasswordChange: (value: string) => void;
  onSubmit: (event: SubmitEvent<HTMLFormElement>) => Promise<void> | void;
  onBackToSignIn: (options?: BackToSignInOptions) => void;
}

export function TokenPasswordSetupScreen({
  title,
  subtitle,
  securityBannerAriaLabel,
  webCryptoAvailable,
  completionCard,
  ssoRequiredNotice,
  hideSecurityBanner = false,
  isLoading,
  loadingAriaLabel,
  loadingMessage,
  isTransientError = false,
  transientErrorAriaLabel = 'Link verification temporarily unavailable',
  transientErrorHeading = 'Unable to verify link',
  transientErrorMessage = 'We could not reach unbak-server to check your link. Your link may still be valid. Try again once the server is available.',
  isRetryingValidation = false,
  onRetryValidation,
  isInvalid,
  invalidAriaLabel,
  invalidHeading,
  invalidMessage,
  formAriaLabel,
  summaryCard,
  hasKemKey,
  kemKey,
  isOffline = false,
  isRetrying = false,
  offlineError = null,
  onRetryPqcKeys,
  pqcNoticeText,
  pqcLoadingText = 'Preparing encrypted submission…',
  pqcDetailsId,
  passwordFieldId,
  confirmPasswordFieldId,
  password,
  confirmPassword,
  fieldErrors,
  submitError,
  pending,
  canSubmit,
  pendingLabel,
  submitLabel,
  submitIcon,
  onPasswordChange,
  onConfirmPasswordChange,
  onSubmit,
  onBackToSignIn,
}: TokenPasswordSetupScreenProps) {
  const mainRef = useRef<HTMLElement | null>(null);
  const newPasswordInputRef = useRef<HTMLInputElement | null>(null);
  const invalidHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const transientErrorHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const ssoNoticeHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const viewState = isLoading
    ? 'loading'
    : ssoRequiredNotice
      ? 'sso-required'
      : isTransientError
        ? 'transient'
        : isInvalid
          ? 'invalid'
          : 'ready';
  const prevViewStateRef = useRef(viewState);

  useEffect(() => {
    const prevState = prevViewStateRef.current;
    if (prevState !== viewState) {
      if (viewState === 'sso-required' && prevState === 'loading') {
        ssoNoticeHeadingRef.current?.focus();
      } else if (viewState === 'transient' && prevState === 'loading') {
        transientErrorHeadingRef.current?.focus();
      } else if (
        viewState === 'invalid' &&
        (prevState === 'loading' || prevState === 'transient')
      ) {
        invalidHeadingRef.current?.focus();
      } else if (viewState === 'ready' && prevState === 'transient') {
        if (newPasswordInputRef.current) {
          newPasswordInputRef.current.focus();
        } else {
          mainRef.current?.focus();
        }
      }
      prevViewStateRef.current = viewState;
    }
  }, [viewState]);

  const bannerKemKey: PqcKeySummary | undefined =
    kemKey ??
    (hasKemKey
      ? {
          active: true,
          algorithm: 'ML-KEM-768',
          created_at: '',
          key_id: 'credential-kem',
          public_key_b64: '',
          fingerprint_sha256: '',
          purpose: 'credential_kem',
          standard: 'FIPS-203',
        }
      : undefined);

  return (
    <main
      ref={mainRef}
      tabIndex={-1}
      className="focus-ring-visible relative min-h-screen bg-surface flex items-center justify-center px-4 py-16"
    >
      <div className="absolute right-4 top-4">
        <ThemeSwitcher />
      </div>
      <div className="w-full max-w-md space-y-4">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-primary-container text-on-primary-container">
            <Shield className="h-5 w-5" aria-hidden="true" />
          </div>
          <div>
            <Heading as="h1" level="page">
              {title}
            </Heading>
            <p className="text-xs text-slate-600">{subtitle}</p>
          </div>
        </div>

        {!hideSecurityBanner && (
          <PqcKeyStatusBanner
            ariaLabel={securityBannerAriaLabel}
            webCryptoAvailable={webCryptoAvailable}
            isError={isOffline}
            error={offlineError}
            isRetrying={isRetrying}
            onRetry={() => onRetryPqcKeys?.()}
            kemKey={bannerKemKey}
            readyLabel={pqcNoticeText}
            loadingLabel={pqcLoadingText}
            showSecurityDetails={Boolean(kemKey)}
            detailsId={pqcDetailsId}
            retryReturnFocusRef={newPasswordInputRef}
            retryFallbackRef={mainRef}
          />
        )}

        <section
          aria-label={!completionCard && isLoading ? loadingAriaLabel : undefined}
          className={
            !completionCard && isLoading
              ? 'rounded-xl border border-outline bg-white p-6'
              : 'sr-only'
          }
        >
          <LoadingStatus
            active={!completionCard && isLoading}
            className="flex items-center gap-3 text-sm text-slate-700"
          >
            <LoaderCircle
              className="h-4 w-4 animate-spin text-indigo-600 shrink-0"
              aria-hidden="true"
            />
            <span>{loadingMessage}</span>
          </LoadingStatus>
        </section>

        <section
          role="status"
          aria-live="polite"
          aria-atomic="true"
          aria-label={!completionCard && !isLoading ? ssoRequiredNotice?.ariaLabel : undefined}
          className="sr-only"
        >
          {!completionCard && !isLoading && ssoRequiredNotice ? (
            <>
              {ssoRequiredNotice.heading}. {ssoRequiredNotice.message}
            </>
          ) : null}
        </section>

        {completionCard ? (
          completionCard
        ) : isLoading ? null : ssoRequiredNotice ? (
          <section
            aria-label={ssoRequiredNotice.ariaLabel}
            className="rounded-xl border border-amber-200 bg-white p-6 space-y-5"
          >
            <div className="flex items-start gap-2.5 text-slate-900">
              <KeyRound className="mt-0.5 h-5 w-5 shrink-0 text-indigo-600" aria-hidden="true" />
              <div className="space-y-1">
                <Heading
                  level="card"
                  ref={ssoNoticeHeadingRef}
                  tabIndex={-1}
                  className="focus-ring-visible rounded-sm"
                >
                  {ssoRequiredNotice.heading}
                </Heading>
                <p className="text-xs text-slate-600 leading-relaxed">
                  {ssoRequiredNotice.message}
                </p>
              </div>
            </div>
            <div className="flex flex-col items-center gap-2.5 pt-1">
              <ActionButton
                type="button"
                tone="primary"
                onClick={ssoRequiredNotice.onSsoSignIn}
                icon={<KeyRound className="h-4 w-4" aria-hidden="true" />}
                size="lg"
                className="w-full"
              >
                {ssoRequiredNotice.buttonLabel}
              </ActionButton>
              <button
                type="button"
                onClick={() => onBackToSignIn()}
                className="focus-ring-visible inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 hover:text-slate-900"
              >
                <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Return to sign in</span>
              </button>
            </div>
          </section>
        ) : isTransientError ? (
          <section
            role="alert"
            aria-label={transientErrorAriaLabel}
            className="rounded-xl border border-amber-300 bg-white p-6 space-y-5"
          >
            <div className="flex items-start gap-2.5 text-slate-900">
              <TriangleExclamationPoint
                className="mt-0.5 h-5 w-5 shrink-0 text-amber-600"
                aria-hidden="true"
              />
              <div className="space-y-1">
                <Heading
                  level="card"
                  ref={transientErrorHeadingRef}
                  tabIndex={-1}
                  className="focus-ring-visible rounded-sm"
                >
                  {transientErrorHeading}
                </Heading>
                <p className="text-xs text-slate-600 leading-relaxed">{transientErrorMessage}</p>
              </div>
            </div>
            <div className="flex flex-col items-center gap-2.5 pt-1">
              <ActionButton
                type="button"
                tone="primary"
                pending={isRetryingValidation}
                preserveFocusWhenPending
                pendingLabel="Retrying…"
                onClick={() => onRetryValidation?.()}
                icon={<RefreshCw className="h-4 w-4" aria-hidden="true" />}
                size="lg"
                className="w-full"
              >
                Try again
              </ActionButton>
              <button
                type="button"
                onClick={() => onBackToSignIn({ preserveHistory: true })}
                className="focus-ring-visible inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 hover:text-slate-900"
              >
                <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Return to sign in</span>
              </button>
            </div>
          </section>
        ) : isInvalid ? (
          <section
            role="alert"
            aria-label={invalidAriaLabel}
            className="rounded-xl border border-rose-200 bg-white p-6 space-y-4"
          >
            <div className="flex items-start gap-2.5 text-rose-900">
              <TriangleExclamationPoint
                className="mt-0.5 h-5 w-5 shrink-0 text-rose-700"
                aria-hidden="true"
              />
              <div className="space-y-1">
                <Heading
                  level="card"
                  ref={invalidHeadingRef}
                  tabIndex={-1}
                  className="focus-ring-visible rounded-sm"
                >
                  {invalidHeading}
                </Heading>
                <p className="text-xs text-slate-600 leading-relaxed">{invalidMessage}</p>
              </div>
            </div>
            <OutlinedButton type="button" onClick={() => onBackToSignIn()}>
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Return to sign in</span>
            </OutlinedButton>
          </section>
        ) : (
          <form
            noValidate
            onSubmit={(e) => void onSubmit(e)}
            aria-label={formAriaLabel}
            className="rounded-xl border border-outline bg-white p-6 space-y-4"
          >
            {summaryCard}

            <FormField
              id={passwordFieldId}
              label="New password"
              hint="Minimum 8 characters."
              error={fieldErrors.password}
            >
              {(controlProps) => (
                <TextInput
                  {...controlProps}
                  ref={newPasswordInputRef}
                  type="password"
                  autoComplete="new-password"
                  required
                  value={password}
                  onChange={(e) => onPasswordChange(e.target.value)}
                  className="mt-1 w-full rounded-md px-3 py-2.5 text-sm"
                />
              )}
            </FormField>

            <FormField
              id={confirmPasswordFieldId}
              label="Confirm password"
              error={fieldErrors.confirmPassword}
            >
              {(controlProps) => (
                <TextInput
                  {...controlProps}
                  type="password"
                  autoComplete="new-password"
                  required
                  value={confirmPassword}
                  onChange={(e) => onConfirmPasswordChange(e.target.value)}
                  className="mt-1 w-full rounded-md px-3 py-2.5 text-sm"
                />
              )}
            </FormField>

            <FormErrorSummary error={submitError} />

            <div className="flex flex-col gap-2 pt-1">
              <ActionButton
                type="submit"
                tone="primary"
                pending={pending}
                pendingLabel={pendingLabel}
                disabled={!canSubmit}
                icon={submitIcon}
                size="lg"
                className="w-full"
              >
                {submitLabel}
              </ActionButton>
              <button
                type="button"
                onClick={() => onBackToSignIn()}
                className="focus-ring-visible self-center rounded-md px-2 py-1 text-xs font-medium text-slate-600 hover:text-slate-900"
              >
                Return to sign in
              </button>
            </div>
          </form>
        )}
      </div>
    </main>
  );
}
