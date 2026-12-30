import { type ReactNode } from 'react';
import { TriangleExclamationPoint } from 'lucide-react';
import {
  MAX_LINK_GROUP_LEN,
  validateLinkGroupName,
  type ContinuousLinkGroupMismatchField,
} from '../lib/transformParams';
import { ClearableTextInput, FormField } from './FormControls';
import { LiveStatusRegion } from './LiveStatusRegion';

interface LinkGroupInputHandlers {
  onCommit: (nextLinkGroup: string | undefined) => void;
  onInvalid: (rawValue: string) => void;
}

export function applyLinkGroupInputChange(
  raw: string,
  { onCommit, onInvalid }: LinkGroupInputHandlers,
): void {
  const trimmed = raw.trim();
  if (!trimmed) {
    onCommit(undefined);
    return;
  }
  if (validateLinkGroupName(trimmed) === null) {
    onCommit(trimmed);
  } else {
    onInvalid(raw);
  }
}

export interface LinkGroupSiblingInfo {
  column: string;
  mismatchedFields?: readonly ContinuousLinkGroupMismatchField[];
}

export interface LinkGroupFieldProps {
  id: string;
  datalistId: string;
  action: 'fake' | 'continuous';
  value: string;
  activeLinkGroup?: string | null;
  existingLinkGroups: readonly string[];
  error?: string | null;
  disabled?: boolean;
  siblings?: readonly LinkGroupSiblingInfo[];
  tableLabel?: string;
  onChange: (rawValue: string) => void;
  onClear: () => void;
}

export function LinkGroupField({
  id,
  datalistId,
  action,
  value,
  activeLinkGroup = null,
  existingLinkGroups,
  error = null,
  disabled = false,
  siblings = [],
  tableLabel,
  onChange,
  onClear,
}: LinkGroupFieldProps) {
  const isContinuous = action === 'continuous';
  const showSiblings = !error && Boolean(activeLinkGroup) && siblings.length > 0;
  const mismatchWarningId = `${id}-mismatch-warning`;

  const uniqueMismatchedFields = isContinuous
    ? Array.from(
        new Set(
          siblings.flatMap((sibling) =>
            sibling.mismatchedFields ? [...sibling.mismatchedFields] : [],
          ),
        ),
      )
    : [];

  const mismatchedSiblingsCount = isContinuous
    ? siblings.filter((sibling) => (sibling.mismatchedFields?.length ?? 0) > 0).length
    : 0;

  const mismatchWarningMessage =
    showSiblings && isContinuous && uniqueMismatchedFields.length > 0
      ? `Settings differ from linked continuous ${
          mismatchedSiblingsCount === 1 ? 'column' : 'columns'
        } (${uniqueMismatchedFields.join(', ')}). Align these settings across linked columns before saving the policy.`
      : null;

  const siblingStatusMessage = showSiblings
    ? isContinuous
      ? `Linked with ${siblings.length} other continuous ${
          siblings.length === 1 ? 'column' : 'columns'
        }${tableLabel ? ` in ${tableLabel}` : ''}.`
      : `Shares entity seed with ${siblings.length} other ${
          siblings.length === 1 ? 'column' : 'columns'
        }${tableLabel ? ` in ${tableLabel}` : ''}.`
    : null;

  const hint: ReactNode = error ? undefined : isContinuous ? (
    'Jointly fits covariance across linked numeric columns.'
  ) : !tableLabel ? (
    'Shares deterministic synthetic seed across columns in the same link group.'
  ) : activeLinkGroup ? (
    siblings.length === 0 ? (
      <>
        Assign <code className="font-mono font-medium text-slate-700">{activeLinkGroup}</code> to
        other fake columns in <span className="font-mono">{tableLabel}</span> to share an entity
        seed.
      </>
    ) : undefined
  ) : (
    'Optional. Columns with the same link group emit coherent synthetic identities per row.'
  );

  return (
    <div className="space-y-1.5">
      <FormField
        id={id}
        label="Link group"
        hint={hint}
        error={error}
        errorLive="polite"
        extraDescribedBy={mismatchWarningMessage ? mismatchWarningId : undefined}
        className="space-y-1"
      >
        {(controlProps) => (
          <ClearableTextInput
            {...controlProps}
            disabled={disabled}
            list={datalistId}
            value={value}
            maxLength={MAX_LINK_GROUP_LEN}
            placeholder={isContinuous ? 'e.g. comp_pair' : 'e.g. patient_identity'}
            clearLabel="Clear link group"
            clearButtonContent="Clear"
            containerClassName="mt-1"
            onChange={(e) => onChange(e.target.value)}
            onClear={onClear}
            className="rounded-md px-2.5 py-1.5 font-mono text-xs"
            clearButtonClassName="rounded-md"
          >
            <datalist id={datalistId}>
              {existingLinkGroups.map((group) => (
                <option key={group} value={group} />
              ))}
            </datalist>
          </ClearableTextInput>
        )}
      </FormField>

      {showSiblings && isContinuous && (
        <div className="space-y-1.5" data-testid="link-group-siblings">
          <div className="flex flex-wrap gap-1.5">
            {siblings.map((sibling) => {
              const mismatches = sibling.mismatchedFields ?? [];
              const hasMismatch = mismatches.length > 0;
              return hasMismatch ? (
                <span
                  key={sibling.column}
                  className="inline-flex items-center gap-1 rounded-md border border-amber-300 bg-amber-50 px-2 py-1 text-[11px] font-medium text-amber-900"
                >
                  <TriangleExclamationPoint
                    className="h-3.5 w-3.5 shrink-0 text-amber-700"
                    aria-hidden="true"
                  />
                  <span className="font-mono">{sibling.column}</span>
                  <span className="font-normal text-amber-800">
                    (mismatched: {mismatches.join(', ')})
                  </span>
                </span>
              ) : (
                <span
                  key={sibling.column}
                  className="inline-flex items-center rounded-md border border-indigo-200 bg-indigo-50 px-2 py-1 font-mono text-[11px] font-medium text-indigo-900"
                >
                  {sibling.column}
                </span>
              );
            })}
          </div>
        </div>
      )}

      {showSiblings && !isContinuous && (
        <div className="space-y-1.5" data-testid="link-group-siblings">
          <p className="text-[11px] text-slate-600">
            Shares entity seed with {siblings.length} other{' '}
            {siblings.length === 1 ? 'column' : 'columns'}
            {tableLabel ? (
              <>
                {' '}
                in <span className="font-mono">{tableLabel}</span>
              </>
            ) : null}
          </p>
          <div className="flex flex-wrap gap-1.5">
            {siblings.map((sibling) => (
              <span
                key={sibling.column}
                className="rounded border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-[11px] text-slate-700"
              >
                {sibling.column}
              </span>
            ))}
          </div>
        </div>
      )}

      <LiveStatusRegion
        id={mismatchWarningId}
        message={mismatchWarningMessage}
        tone="warning"
        variant="inline"
        className="text-[11px] text-amber-800"
      />

      <LiveStatusRegion
        message={siblingStatusMessage}
        tone="info"
        variant="inline"
        className="sr-only"
      />
    </div>
  );
}
