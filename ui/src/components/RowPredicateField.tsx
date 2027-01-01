import { useId, type FocusEventHandler, type KeyboardEventHandler, type Ref } from 'react';
import { ClearableTextInput } from './FormControls';
import { LiveStatusRegion, type LiveStatusTone } from './LiveStatusRegion';
import {
  useRowPredicateValidation,
  type RowPredicateValidationState,
  type UseRowPredicateValidationResult,
} from '../lib/useRowPredicateValidation';

export interface RowPredicateValidBannerConfig {
  tone: LiveStatusTone;
  message: string;
  bannerTestId?: string;
}

export interface RowPredicateBannerTestIds {
  valid?: string;
  invalid?: string;
  checking?: string;
  warning?: string;
}

export interface RowPredicateStatusBannerProps {
  status: RowPredicateValidationState;
  needsServerValidation: boolean;
  errorId: string;
  externalError?: string | null;
  validBanner?: RowPredicateValidBannerConfig;
  bannerTestIds?: RowPredicateBannerTestIds;
  compact?: boolean;
  className?: string;
}

export function RowPredicateStatusBanner({
  status,
  needsServerValidation,
  errorId,
  externalError = null,
  validBanner,
  bannerTestIds,
  compact = false,
  className,
}: RowPredicateStatusBannerProps) {
  const defaultValidMessage = needsServerValidation
    ? 'Valid predicate · Syntax, columns, and RLIKE pattern verified'
    : 'Valid predicate · Syntax and columns verified';

  const banner: {
    tone: LiveStatusTone;
    message: string | null;
    bannerTestId?: string;
    id?: string;
  } = externalError
    ? {
        tone: 'error',
        message: externalError,
        bannerTestId: bannerTestIds?.invalid,
        id: errorId,
      }
    : status.status === 'valid'
      ? {
          tone: validBanner?.tone ?? 'success',
          message: validBanner?.message ?? defaultValidMessage,
          bannerTestId: validBanner?.bannerTestId ?? bannerTestIds?.valid,
        }
      : status.status === 'invalid'
        ? {
            tone: 'error',
            message: status.message,
            bannerTestId: bannerTestIds?.invalid,
            id: errorId,
          }
        : status.status === 'checking'
          ? {
              tone: 'neutral',
              message: 'Validating RLIKE pattern…',
              bannerTestId: bannerTestIds?.checking,
            }
          : status.status === 'warning'
            ? {
                tone: 'warning',
                message: status.message,
                bannerTestId: bannerTestIds?.warning,
              }
            : {
                tone: 'info',
                message: null,
              };

  return (
    <LiveStatusRegion
      id={banner.id}
      tone={banner.tone}
      message={banner.message}
      variant={compact ? 'compact' : 'banner'}
      bannerTestId={banner.bannerTestId}
      className={
        className ??
        (compact
          ? 'rounded-md px-2.5 py-1.5 text-[11px] font-normal'
          : 'rounded-lg px-3 py-2 text-xs font-normal')
      }
    />
  );
}

export interface RowPredicateFieldProps {
  layout?: 'full' | 'compact';
  id?: string;
  errorId?: string;
  inputRef?: Ref<HTMLInputElement>;
  tableName: string;
  value: string | null | undefined;
  catalogColumnNames: readonly string[];
  editable: boolean;
  onChange: (next: string) => void;
  onClear?: () => void;
  onBlur?: FocusEventHandler<HTMLInputElement>;
  onKeyDown?: KeyboardEventHandler<HTMLInputElement>;
  placeholder?: string;
  ariaLabel?: string;
  ariaDescribedBy?: string;
  clearLabel?: string;
  showValidateButton?: boolean;
  externalError?: string | null;
  validation?: UseRowPredicateValidationResult;
  hideStatusBanner?: boolean;
  validBanner?: RowPredicateValidBannerConfig;
  statusBannerTestIds?: RowPredicateBannerTestIds;
  className?: string;
}

export function RowPredicateField({
  layout = 'full',
  id,
  errorId,
  inputRef,
  tableName,
  value,
  catalogColumnNames,
  editable,
  onChange,
  onClear,
  onBlur,
  onKeyDown,
  placeholder = "e.g. status = 'active' AND region_code = 'US'",
  ariaLabel,
  ariaDescribedBy,
  clearLabel = 'Clear predicate',
  showValidateButton,
  externalError = null,
  validation: externalValidation,
  hideStatusBanner = false,
  validBanner,
  statusBannerTestIds,
  className = '',
}: RowPredicateFieldProps) {
  const autoInputId = useId();
  const autoErrorId = useId();
  const effectiveInputId = id ?? autoInputId;
  const effectiveErrorId = errorId ?? autoErrorId;

  const internalValidation = useRowPredicateValidation({
    value: externalValidation ? '' : value,
    tableName,
    catalogColumnNames: externalValidation ? [] : catalogColumnNames,
    editable,
  });
  const activeValidation = externalValidation ?? internalValidation;

  const currentValue = value ?? '';
  const trimmed = activeValidation.trimmed;
  const isInvalid = Boolean(externalError) || activeValidation.status.status === 'invalid';
  const isCompact = layout === 'compact';
  const renderValidateButton = showValidateButton ?? !isCompact;

  const describedBy =
    [ariaDescribedBy, isInvalid ? effectiveErrorId : undefined].filter(Boolean).join(' ') ||
    undefined;

  const handleClear = () => {
    activeValidation.resetServerValidation();
    if (onClear) {
      onClear();
    } else {
      onChange('');
    }
  };

  const handleValidate = () => {
    if (!editable) {
      return;
    }
    void activeValidation.validateNow();
  };

  return (
    <div className={hideStatusBanner ? className : `space-y-1.5 ${className}`.trim()}>
      <div
        className={isCompact ? 'flex items-stretch gap-1.5' : 'flex flex-wrap items-center gap-2'}
      >
        <div
          className={
            isCompact ? 'flex flex-1 min-w-0 items-stretch' : 'flex flex-1 min-w-60 items-stretch'
          }
        >
          <span
            aria-hidden="true"
            className={`flex items-center select-none border border-r-0 bg-slate-100 font-mono text-[11px] font-semibold text-slate-600 ${
              isCompact ? 'rounded-l-md px-2 py-1' : 'rounded-l-lg px-2.5 py-1.5'
            } ${isInvalid ? 'border-rose-600' : 'border-outline'}`}
          >
            WHERE
          </span>
          <ClearableTextInput
            ref={inputRef}
            id={effectiveInputId}
            type="text"
            aria-label={ariaLabel}
            value={currentValue}
            disabled={!editable}
            invalid={isInvalid}
            aria-describedby={describedBy}
            placeholder={placeholder}
            showClear={trimmed.length > 0}
            clearButtonContent="Clear"
            clearLabel={clearLabel}
            onClear={handleClear}
            onBlur={onBlur}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => {
              onKeyDown?.(e);
              if (!e.defaultPrevented && editable && e.key === 'Enter' && renderValidateButton) {
                e.preventDefault();
                handleValidate();
              }
            }}
            containerClassName="flex-1 min-w-0"
            className={
              isCompact
                ? 'self-stretch rounded-r-md px-2 py-1 font-mono text-xs'
                : 'self-stretch rounded-r-lg px-2.5 py-1.5 font-mono text-xs'
            }
          />
        </div>

        {renderValidateButton && (
          <button
            type="button"
            onClick={handleValidate}
            disabled={!editable || !trimmed}
            className={
              isCompact
                ? 'shrink-0 rounded-md border border-outline bg-white px-2.5 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-50 disabled:cursor-not-allowed disabled:opacity-50'
                : 'shrink-0 rounded-lg border border-outline bg-white px-3 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-50 disabled:cursor-not-allowed disabled:opacity-50'
            }
          >
            Validate
          </button>
        )}
      </div>

      {!hideStatusBanner && (
        <RowPredicateStatusBanner
          status={activeValidation.status}
          needsServerValidation={activeValidation.needsServerValidation}
          errorId={effectiveErrorId}
          externalError={externalError}
          validBanner={validBanner}
          bannerTestIds={statusBannerTestIds}
          compact={isCompact}
        />
      )}
    </div>
  );
}
