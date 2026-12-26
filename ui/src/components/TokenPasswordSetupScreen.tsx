import type { ReactNode, SubmitEvent } from 'react';
import { AlertTriangle, ArrowLeft, Loader2, Shield } from 'lucide-react';
import type { PqcKeySummary } from '../api/types';
import {
  ActionButton,
  FormErrorSummary,
  FormField,
  OutlinedButton,
  TextInput,
} from './FormControls';
import { PqcKeyStatusBanner } from './PqcKeyStatusBanner';
import { ThemeSwitcher } from './ThemeSwitcher';
import type { TokenPasswordFieldErrors } from './useTokenPasswordSetup';

export interface TokenPasswordSetupScreenProps {
  title: string;
  subtitle: string;
  securityBannerAriaLabel: string;
  webCryptoAvailable: boolean;
  pqcKeysIsError: boolean;
  pqcKeysError: unknown;
  pqcKeysIsRetrying: boolean;
  onRetryPqcKeys: () => void;
  kemKey?: PqcKeySummary;
  pqcReadyLabel: string;
  pqcLoadingLabel: string;
  completionCard?: ReactNode;
  isLoading: boolean;
  loadingAriaLabel: string;
  loadingMessage: string;
  isInvalid: boolean;
  invalidAriaLabel: string;
  invalidHeading: string;
  invalidMessage: string;
  formAriaLabel: string;
  summaryCard: ReactNode;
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
  onBackToSignIn: () => void;
}

export function TokenPasswordSetupScreen({
  title,
  subtitle,
  securityBannerAriaLabel,
  webCryptoAvailable,
  pqcKeysIsError,
  pqcKeysError,
  pqcKeysIsRetrying,
  onRetryPqcKeys,
  kemKey,
  pqcReadyLabel,
  pqcLoadingLabel,
  completionCard,
  isLoading,
  loadingAriaLabel,
  loadingMessage,
  isInvalid,
  invalidAriaLabel,
  invalidHeading,
  invalidMessage,
  formAriaLabel,
  summaryCard,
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
  return (
    <main className="relative min-h-screen bg-surface flex items-center justify-center px-4 py-16">
      <div className="absolute right-4 top-4">
        <ThemeSwitcher />
      </div>
      <div className="w-full max-w-md space-y-4">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-primary-container text-on-primary-container">
            <Shield className="h-5 w-5" aria-hidden="true" />
          </div>
          <div>
            <h1 className="text-[22px] leading-7 font-medium text-slate-900">{title}</h1>
            <p className="text-xs text-slate-600">{subtitle}</p>
          </div>
        </div>

        {!completionCard && (
          <PqcKeyStatusBanner
            ariaLabel={securityBannerAriaLabel}
            webCryptoAvailable={webCryptoAvailable}
            isError={pqcKeysIsError}
            error={pqcKeysError}
            isRetrying={pqcKeysIsRetrying}
            onRetry={onRetryPqcKeys}
            kemKey={kemKey}
            readyLabel={pqcReadyLabel}
            loadingLabel={pqcLoadingLabel}
          />
        )}

        {completionCard ? (
          completionCard
        ) : isLoading ? (
          <section
            aria-label={loadingAriaLabel}
            className="rounded-xl border border-outline bg-white p-6 flex items-center gap-3 text-sm text-slate-700"
          >
            <Loader2 className="h-4 w-4 animate-spin text-indigo-600 shrink-0" aria-hidden="true" />
            <span>{loadingMessage}</span>
          </section>
        ) : isInvalid ? (
          <section
            aria-label={invalidAriaLabel}
            className="rounded-xl border border-rose-200 bg-white p-6 space-y-4"
          >
            <div className="flex items-start gap-2.5 text-rose-900">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-rose-700" aria-hidden="true" />
              <div className="space-y-1">
                <h2 className="text-sm font-semibold">{invalidHeading}</h2>
                <p className="text-xs text-slate-600 leading-relaxed">{invalidMessage}</p>
              </div>
            </div>
            <OutlinedButton
              type="button"
              onClick={onBackToSignIn}
              className="inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-xs font-semibold"
            >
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
                className="w-full rounded-full px-4 py-2 text-sm font-semibold"
              >
                {submitLabel}
              </ActionButton>
              <button
                type="button"
                onClick={onBackToSignIn}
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
