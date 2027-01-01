import {
  Check,
  ChevronDown,
  CircleCheck,
  Copy,
  KeyRound,
  Monitor,
  Plus,
  Terminal,
  TriangleExclamationPoint,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type SubmitEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { errorMessage } from '../api/client';
import {
  useActiveSessions,
  useApiTokens,
  useCreateApiToken,
  useLogoutOtherSessions,
  usePermissions,
  useRevokeApiToken,
  useRevokeSession,
} from '../api/hooks';
import type {
  ActiveSessionSummary,
  ApiTokenStatus,
  ApiTokenSummary,
  CreateApiTokenResponse,
  Permission,
  PermissionInfo,
} from '../api/types';
import { DetailPopover } from '../components/DetailPopover';
import { EmptyState } from '../components/EmptyState';
import {
  ActionButton,
  Checkbox,
  CheckboxGroup,
  FieldError,
  FormErrorSummary,
  FormField,
  OutlinedButton,
  Select,
  SoftDisabledButton,
  TextInput,
  focusFirstCheckbox,
  Heading,
  mergeDescribedBy,
} from '../components/FormControls';
import { InlineConfirmAction } from '../components/InlineConfirmAction';
import {
  LiveStatusRegion,
  LoadingStatus,
  restoreFocusOrFallback,
} from '../components/LiveStatusRegion';
import { ModalDialog } from '../components/ModalDialog';
import { QueryErrorBanner } from '../components/QueryErrorBanner';
import { ScrollableRegion } from '../components/ScrollableRegion';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { formatRoleLabel, useCurrentUser, useSession } from '../context/SessionContext';
import { useCopyFeedback } from '../lib/useCopyFeedback';
import { useListRemovalFocus } from '../lib/useDismissFocusRestore';
import { useDismissiblePopover } from '../lib/useDismissiblePopover';
import { usePendingSet } from '../lib/usePendingSet';
import type { RegisterDirtyGuard } from '../lib/dirtyGuard';
import {
  escapePosixSingleQuoted,
  isViteDevProxyUrl,
  resolveDefaultServerUrl,
  validateServerUrl,
  validateWorkerPath,
  type ServerUrlValidation,
  type WorkerPathValidation,
  type WorkerSnippetOptions,
} from '../lib/workerCommand';
import { groupPermissions } from './user-management/shared';

const TTL_PRESETS = [
  { days: 7, label: '7 days' },
  { days: 30, label: '30 days' },
  { days: 90, label: '90 days' },
  { days: 180, label: '180 days' },
  { days: 365, label: '365 days' },
] as const;

const MAX_ACTIVE_TOKENS = 25;
const MS_PER_MINUTE = 60 * 1000;
const MS_PER_HOUR = 60 * MS_PER_MINUTE;
const MS_PER_DAY = 24 * MS_PER_HOUR;
const EXPIRING_SOON_DAYS = 14;

const WORKER_PRESET_PERMISSIONS: readonly Permission[] = ['worker:execute'];

const READ_ONLY_PRESET_PERMISSIONS: readonly Permission[] = [
  'catalog:read',
  'keys:read',
  'audit:read',
  'samples:view_masked',
  'pipelines:dry_run',
];

type ScopePreset = 'worker' | 'read_only' | 'all';

const POPOVER_VIEWPORT_MARGIN = 8;
const POPOVER_GAP = 6;

function setsEqual(a: readonly Permission[], b: readonly Permission[]): boolean {
  if (a.length !== b.length) return false;
  const setB = new Set(b);
  return a.every((item) => setB.has(item));
}

function formatUtcTimestamp(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return `${parsed
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d+Z$/, '')} UTC`;
}

export interface LastUsedInfo {
  label: string;
  exactUtc: string | null;
}

export function formatLastUsed(iso: string | null | undefined, nowMs = Date.now()): LastUsedInfo {
  if (!iso) {
    return { label: 'Never used', exactUtc: null };
  }
  const parsedMs = Date.parse(iso);
  if (Number.isNaN(parsedMs)) {
    return { label: iso, exactUtc: iso };
  }
  const exactUtc = formatUtcTimestamp(iso);
  const diffMs = Math.max(0, nowMs - parsedMs);
  if (diffMs < MS_PER_MINUTE) {
    return { label: 'Just now', exactUtc };
  }
  if (diffMs < MS_PER_HOUR) {
    const mins = Math.floor(diffMs / MS_PER_MINUTE);
    return { label: `${mins} ${mins === 1 ? 'minute' : 'minutes'} ago`, exactUtc };
  }
  if (diffMs < MS_PER_DAY) {
    const hours = Math.floor(diffMs / MS_PER_HOUR);
    return { label: `${hours} ${hours === 1 ? 'hour' : 'hours'} ago`, exactUtc };
  }
  const days = Math.floor(diffMs / MS_PER_DAY);
  return { label: `${days} ${days === 1 ? 'day' : 'days'} ago`, exactUtc };
}

function TokenScopesBadge({
  scopes,
  isInactive,
  tokenName,
  catalogByPermission,
}: {
  scopes: readonly Permission[] | null | undefined;
  isInactive: boolean;
  tokenName: string;
  catalogByPermission: ReadonlyMap<Permission, PermissionInfo>;
}) {
  const [open, setOpen] = useState(false);
  const popoverId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const scrollRegionRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);

  const close = useCallback(() => {
    setOpen(false);
  }, []);

  const closeAndRestoreFocus = useCallback(() => {
    setOpen(false);
    restoreFocusOrFallback(triggerRef);
  }, []);

  useDismissiblePopover({
    open,
    onDismiss: close,
    containerRef: popoverRef,
    triggerRef,
    focusContainRefs: [triggerRef, popoverRef],
    onOpenFocus: () => {
      (scrollRegionRef.current ?? popoverRef.current)?.focus();
    },
  });

  useLayoutEffect(() => {
    if (!open) return;
    const triggerEl = triggerRef.current;
    const popoverEl = popoverRef.current;
    if (!triggerEl || !popoverEl) return;

    const triggerRect = triggerEl.getBoundingClientRect();
    const popoverRect = popoverEl.getBoundingClientRect();
    const popoverWidth = popoverRect.width > 0 ? popoverRect.width : 300;
    const popoverHeight = popoverRect.height > 0 ? popoverRect.height : 140;

    const preferredLeft =
      triggerRect.right - popoverWidth >= POPOVER_VIEWPORT_MARGIN &&
      triggerRect.left + popoverWidth > window.innerWidth - POPOVER_VIEWPORT_MARGIN
        ? triggerRect.right - popoverWidth
        : triggerRect.left;
    const maxLeft = Math.max(
      POPOVER_VIEWPORT_MARGIN,
      window.innerWidth - popoverWidth - POPOVER_VIEWPORT_MARGIN,
    );
    const left = Math.min(Math.max(POPOVER_VIEWPORT_MARGIN, preferredLeft), maxLeft);

    const belowTop = triggerRect.bottom + POPOVER_GAP;
    const aboveTop = triggerRect.top - popoverHeight - POPOVER_GAP;
    const maxTop = Math.max(
      POPOVER_VIEWPORT_MARGIN,
      window.innerHeight - popoverHeight - POPOVER_VIEWPORT_MARGIN,
    );
    const top =
      belowTop + popoverHeight <= window.innerHeight - POPOVER_VIEWPORT_MARGIN
        ? belowTop
        : aboveTop >= POPOVER_VIEWPORT_MARGIN
          ? aboveTop
          : Math.min(belowTop, maxTop);

    popoverEl.style.left = `${left}px`;
    popoverEl.style.top = `${top}px`;
  }, [open, scopes]);

  useEffect(() => {
    if (!open) return;

    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      const focusTargets: HTMLElement[] = [];
      if (scrollRegionRef.current) focusTargets.push(scrollRegionRef.current);
      if (closeButtonRef.current) focusTargets.push(closeButtonRef.current);
      if (focusTargets.length === 0) {
        event.preventDefault();
        popoverRef.current?.focus();
        return;
      }
      const first = focusTargets[0]!;
      const last = focusTargets.at(-1)!;
      const active = document.activeElement;
      const activeIndex = active instanceof HTMLElement ? focusTargets.indexOf(active) : -1;

      if (event.shiftKey) {
        if (activeIndex <= 0) {
          event.preventDefault();
          last.focus();
        }
      } else if (activeIndex === -1 || activeIndex === focusTargets.length - 1) {
        event.preventDefault();
        first.focus();
      }
    };

    const initialScrollX = window.scrollX;
    const initialScrollY = window.scrollY;
    const handleScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && popoverRef.current?.contains(target)) {
        return;
      }
      if (
        (target === window || target === document) &&
        window.scrollX === initialScrollX &&
        window.scrollY === initialScrollY
      ) {
        return;
      }
      close();
    };

    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener('scroll', handleScroll, { capture: true, passive: true });
    window.addEventListener('resize', close, { passive: true });

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('resize', close);
    };
  }, [open, close]);

  if (!scopes) {
    return (
      <DetailPopover
        heading="Token permissions"
        content="Inherits all live effective permissions"
        ariaLabel={`Permission scope details for ${tokenName}`}
        triggerClassName={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium whitespace-nowrap cursor-pointer ${
          isInactive
            ? 'border-outline bg-surface-container-low text-on-surface-variant'
            : 'border-amber-600 bg-amber-100 text-amber-900 hover:bg-amber-200/70'
        }`}
      >
        All permissions
      </DetailPopover>
    );
  }
  if (scopes.length === 0) {
    return (
      <span className="inline-flex items-center rounded-full border border-outline-variant bg-surface-container-low px-2.5 py-0.5 font-mono text-xs text-on-surface-variant whitespace-nowrap">
        0 scopes
      </span>
    );
  }
  if (scopes.length === 1) {
    return (
      <span
        className={`inline-flex items-center rounded-full border border-outline-variant bg-surface-container-low px-2.5 py-0.5 font-mono text-xs whitespace-nowrap ${
          isInactive ? 'text-slate-500' : 'text-on-surface'
        }`}
      >
        {scopes[0]}
      </span>
    );
  }
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={`${scopes.length} scopes for ${tokenName}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? popoverId : undefined}
        aria-describedby={open ? popoverId : undefined}
        onClick={() => setOpen((prev) => !prev)}
        className={`inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-0.5 font-mono text-xs whitespace-nowrap transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-1 ${
          open
            ? 'border-primary bg-surface-container-high text-primary'
            : isInactive
              ? 'border-outline bg-surface-container-low text-slate-500 hover:text-on-surface'
              : 'border-outline bg-surface-container-low text-on-surface-variant hover:bg-surface-container hover:text-on-surface'
        }`}
      >
        <span>{scopes.length} scopes</span>
        <ChevronDown
          className={`h-3.5 w-3.5 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}
          aria-hidden="true"
        />
      </button>
      {open &&
        createPortal(
          <div
            ref={popoverRef}
            id={popoverId}
            tabIndex={-1}
            role="dialog"
            aria-label={`Granted scopes for ${tokenName}`}
            style={{
              position: 'fixed',
              top: POPOVER_VIEWPORT_MARGIN,
              left: POPOVER_VIEWPORT_MARGIN,
            }}
            className="z-50 w-80 max-w-[calc(100vw-16px)] rounded-xl border border-outline-variant bg-surface-container-high p-3 text-left shadow-lg focus-ring-visible"
          >
            <div className="border-b border-outline-variant pb-1.5 text-xs font-semibold text-on-surface-variant">
              Granted scopes ({scopes.length})
            </div>
            <ScrollableRegion
              ref={scrollRegionRef}
              axis="y"
              ariaLabel={`Granted scopes list for ${tokenName}`}
              className="mt-2 max-h-60 rounded px-1.5 py-1"
            >
              <ul className="space-y-2 text-xs">
                {scopes.map((scope) => {
                  const info = catalogByPermission.get(scope);
                  return (
                    <li key={scope} className="flex items-baseline justify-between gap-3">
                      {info ? (
                        <>
                          <span className="font-medium text-on-surface">{info.label}</span>
                          <code className="shrink-0 font-mono text-[11px] text-on-surface-variant">
                            {scope}
                          </code>
                        </>
                      ) : (
                        <code className="font-mono text-xs text-on-surface">{scope}</code>
                      )}
                    </li>
                  );
                })}
              </ul>
            </ScrollableRegion>
            <div className="mt-2 flex justify-end border-t border-outline-variant pt-2">
              <button
                ref={closeButtonRef}
                type="button"
                onClick={closeAndRestoreFocus}
                className="cursor-pointer rounded-lg px-2.5 py-1 text-xs font-medium text-on-surface-variant transition-colors hover:bg-surface-container hover:text-on-surface focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-1"
              >
                Close
              </button>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

function initials(name: string): string {
  return name
    .split(/[.\s_-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('');
}

function formatDate(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleDateString('en-US', {
    month: 'short',
    day: '2-digit',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

export interface ExpiryInfo {
  label: string;
  expiringSoon: boolean;
  expired: boolean;
}

export function getExpiryInfo(tok: ApiTokenSummary, nowMs = Date.now()): ExpiryInfo {
  const formatted = formatDate(tok.expires_at);
  if (tok.status === 'expired') {
    return { label: `${formatted} (Expired)`, expiringSoon: false, expired: true };
  }
  if (tok.status !== 'active') {
    return { label: formatted, expiringSoon: false, expired: false };
  }
  const expiresMs = Date.parse(tok.expires_at);
  if (Number.isNaN(expiresMs)) {
    return { label: formatted, expiringSoon: false, expired: false };
  }
  const remainingMs = expiresMs - nowMs;
  if (remainingMs <= 0) {
    return { label: `${formatted} (Expired)`, expiringSoon: false, expired: true };
  }
  if (remainingMs < MS_PER_DAY) {
    return { label: `${formatted} (<1d left)`, expiringSoon: true, expired: false };
  }
  const remainingDays = Math.floor(remainingMs / MS_PER_DAY);
  return {
    label: `${formatted} (${remainingDays}d left)`,
    expiringSoon: remainingDays <= EXPIRING_SOON_DAYS,
    expired: false,
  };
}

function formatUtcDateTime(date: Date): string {
  return `${date.toLocaleString('en-US', {
    month: 'short',
    day: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'UTC',
  })} UTC`;
}

function formatSessionSignedIn(
  iso: string,
  nowMs = Date.now(),
): { label: string; exactUtc: string } {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return { label: iso, exactUtc: iso };
  }
  const now = new Date(nowMs);
  const sameUtcDay =
    date.getUTCFullYear() === now.getUTCFullYear() &&
    date.getUTCMonth() === now.getUTCMonth() &&
    date.getUTCDate() === now.getUTCDate();
  const timePart = date.toLocaleTimeString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'UTC',
  });
  const exactUtc = formatUtcDateTime(date);
  if (sameUtcDay) {
    return { label: `Today, ${timePart} UTC`, exactUtc };
  }
  const monthDay = date.toLocaleDateString('en-US', {
    month: 'short',
    day: '2-digit',
    timeZone: 'UTC',
  });
  return { label: `${monthDay}, ${timePart} UTC`, exactUtc };
}

function formatSessionLastSeen(
  iso: string,
  nowMs = Date.now(),
): { label: string; exactUtc: string; isJustNow: boolean } {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return { label: iso, exactUtc: iso, isJustNow: false };
  }
  const exactUtc = formatUtcDateTime(date);
  const diffMs = Math.max(0, nowMs - date.getTime());
  if (diffMs < MS_PER_MINUTE) {
    return { label: 'Just now', exactUtc, isJustNow: true };
  }
  if (diffMs < MS_PER_HOUR) {
    const mins = Math.floor(diffMs / MS_PER_MINUTE);
    return { label: `${mins}m ago`, exactUtc, isJustNow: false };
  }
  if (diffMs < MS_PER_DAY) {
    const hours = Math.floor(diffMs / MS_PER_HOUR);
    return { label: `${hours}h ago`, exactUtc, isJustNow: false };
  }
  return { label: formatDate(iso), exactUtc, isJustNow: false };
}

function formatSessionExpiry(iso: string, nowMs = Date.now()): { label: string; exactUtc: string } {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return { label: iso, exactUtc: iso };
  }
  const exactUtc = formatUtcDateTime(date);
  const remainingMs = date.getTime() - nowMs;
  if (remainingMs <= 0) {
    return { label: 'Expired', exactUtc };
  }
  if (remainingMs < MS_PER_MINUTE) {
    return { label: 'In <1m', exactUtc };
  }
  const totalMinutes = Math.floor(remainingMs / MS_PER_MINUTE);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) {
    return { label: `In ${minutes}m`, exactUtc };
  }
  return { label: `In ${hours}h ${String(minutes).padStart(2, '0')}m`, exactUtc };
}

function TokenStatusBadge({ status }: { status: ApiTokenStatus }) {
  if (status === 'active') {
    return (
      <span className="inline-flex items-center rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-semibold text-emerald-900">
        Active
      </span>
    );
  }
  if (status === 'expired') {
    return (
      <span className="inline-flex items-center rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-semibold text-amber-900">
        Expired
      </span>
    );
  }
  return (
    <span className="inline-flex items-center rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-semibold text-slate-700">
      Revoked
    </span>
  );
}

interface ServerUrlFieldProps {
  className?: string;
  value: string;
  onChange: (value: string) => void;
  validation: ServerUrlValidation;
  showViteProxyWarning: boolean;
  copyError: string | null;
  hintText: string;
  proxyWarningSubject: 'workers' | 'requests';
  inputId: string;
  hintId: string;
  warningId: string;
  errorId: string;
}

function ServerUrlField({
  className,
  value,
  onChange,
  validation,
  showViteProxyWarning,
  copyError,
  hintText,
  proxyWarningSubject,
  inputId,
  hintId,
  warningId,
  errorId,
}: ServerUrlFieldProps) {
  const defaultClasses =
    className && /\bmin-w-/.test(className) ? 'max-w-full' : 'min-w-0 max-w-full';
  const rootClassName = className ? `${defaultClasses} ${className}` : defaultClasses;

  return (
    <div className={rootClassName}>
      <label
        htmlFor={inputId}
        className={`block text-xs font-medium mb-1 ${
          copyError ? 'text-amber-950' : 'text-emerald-900'
        }`}
      >
        Server URL
      </label>
      <TextInput
        id={inputId}
        type="url"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={!validation.ok}
        aria-describedby={
          validation.ok ? mergeDescribedBy(hintId, showViteProxyWarning && warningId) : errorId
        }
        className={`w-full rounded-lg px-3 py-1.5 text-xs font-mono ${
          validation.ok ? '' : 'border-rose-600'
        }`}
      />
      {validation.ok && (
        <>
          <p
            id={hintId}
            className={`mt-1 text-[11px] ${copyError ? 'text-amber-900' : 'text-emerald-800'}`}
          >
            {hintText}
          </p>
          {showViteProxyWarning && (
            <p
              id={warningId}
              data-testid="vite-proxy-warning"
              className="mt-1.5 flex items-start gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-[11px] font-medium text-amber-900"
            >
              <TriangleExclamationPoint
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-800"
                aria-hidden="true"
              />
              <span>
                Port 5173 routes through the Vite dev proxy. Point {proxyWarningSubject} directly at
                unbak-server (typically http://127.0.0.1:8080) unless proxy routing is intentional.
              </span>
            </p>
          )}
        </>
      )}
      <FieldError
        id={errorId}
        live="polite"
        error={validation.ok ? null : validation.error}
        className="mt-1 text-[11px] text-rose-800"
      />
    </div>
  );
}

interface CopyCurlButtonProps {
  copied: boolean;
  disabled: boolean;
  onClick: () => void;
}

function CopyCurlButton({ copied, disabled, onClick }: CopyCurlButtonProps) {
  return (
    <OutlinedButton onClick={onClick} disabled={disabled} className="whitespace-nowrap">
      {copied ? (
        <>
          <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
          Copied
        </>
      ) : (
        <>
          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
          Copy curl example
        </>
      )}
    </OutlinedButton>
  );
}

const PREVIEW_TOKEN_PLACEHOLDER = 'unbak_pqt_...';

/** @testOnly */
export {
  escapePosixSingleQuoted,
  isViteDevProxyUrl,
  resolveDefaultServerUrl,
  validateServerUrl,
  validateWorkerPath,
  type WorkerPathValidation,
  type WorkerSnippetOptions,
};

function defaultServerUrl(): string {
  return resolveDefaultServerUrl();
}

export function buildTokenFileSnippet(
  accessToken: string,
  serverUrl: string,
  options?: WorkerSnippetOptions,
): string {
  const normalizedUrl = serverUrl.replace(/\/+$/, '');
  const workerArgs = [
    'unbak-worker',
    '--server-url',
    escapePosixSingleQuoted(normalizedUrl),
    '--token-file',
    '~/.unbak-token',
  ];
  const kekFile = options?.kekFile?.trim();
  if (kekFile) {
    workerArgs.push('--kek-file', escapePosixSingleQuoted(kekFile));
  }
  const allowedBackupDir = options?.allowedBackupDir?.trim();
  if (allowedBackupDir) {
    workerArgs.push('--allowed-backup-dir', escapePosixSingleQuoted(allowedBackupDir));
  }
  return `printf '%s\\n' ${escapePosixSingleQuoted(accessToken)} > ~/.unbak-token && chmod 600 ~/.unbak-token && ${workerArgs.join(' ')}`;
}

export function buildCurlExampleSnippet(accessToken: string, serverUrl: string): string {
  const normalizedUrl = serverUrl.replace(/\/+$/, '');
  return `curl -fsS -H 'Authorization: Bearer ${accessToken}' '${normalizedUrl}/api/auth/me'`;
}

interface AccountScreenProps {
  onRegisterDirtyGuard?: RegisterDirtyGuard;
}

export function AccountScreen({ onRegisterDirtyGuard }: AccountScreenProps = {}) {
  const user = useCurrentUser();
  const { hasPermission } = useSession();
  const canExecuteWorker = hasPermission('worker:execute');
  const announce = useLiveAnnounce();
  const tokensQuery = useApiTokens();
  const permissionsQuery = usePermissions();
  const createToken = useCreateApiToken();
  const revokeToken = useRevokeApiToken();
  const sessionsQuery = useActiveSessions();
  const revokeSession = useRevokeSession();
  const logoutOtherSessions = useLogoutOtherSessions();

  const [createOpen, setCreateOpen] = useState(false);
  const [tokenName, setTokenName] = useState('');
  const [tokenNameError, setTokenNameError] = useState<string | null>(null);
  const [expiresInDays, setExpiresInDays] = useState<(typeof TTL_PRESETS)[number]['days']>(90);
  const [selectedScopes, setSelectedScopes] = useState<Permission[]>([]);
  const [lastSelectedPreset, setLastSelectedPreset] = useState<ScopePreset | null>(null);
  const [scopesError, setScopesError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [revealedToken, setRevealedToken] = useState<CreateApiTokenResponse | null>(null);
  const [serverUrl, setServerUrl] = useState<string>(defaultServerUrl);
  const [kekFile, setKekFile] = useState('');
  const [allowedBackupDir, setAllowedBackupDir] = useState('');
  const {
    copiedKey: copiedMode,
    copy: copyValue,
    reset: resetCopyFeedback,
  } = useCopyFeedback<'token' | 'worker' | 'curl'>({ resetMs: 1800 });
  const [hasCopied, setHasCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [confirmingDismiss, setConfirmingDismiss] = useState(false);
  const [permissionsExpanded, setPermissionsExpanded] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [revokedConfirmation, setRevokedConfirmation] = useState<string | null>(null);
  const [revokedRevealNotice, setRevokedRevealNotice] = useState<string | null>(null);
  const { isPending: isRevokingToken, run: runRevokeToken } = usePendingSet();
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [sessionConfirmation, setSessionConfirmation] = useState<string | null>(null);
  const { isPending: isRevokingSession, run: runRevokeSession } = usePendingSet();
  const [signingOutOthers, setSigningOutOthers] = useState(false);
  const sessionsHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const scopesGroupRef = useRef<HTMLFieldSetElement | null>(null);

  const modalTitleId = useId();
  const modalDescId = useId();
  const scopesErrorId = useId();
  const serverUrlInputId = useId();
  const serverUrlHintId = useId();
  const serverUrlWarningId = useId();
  const serverUrlErrorId = useId();
  const kekFileInputId = useId();
  const kekFileHintId = useId();
  const kekFileErrorId = useId();
  const allowedBackupDirInputId = useId();
  const allowedBackupDirHintId = useId();
  const allowedBackupDirErrorId = useId();
  const workerPreviewLabelId = useId();
  const serverUrlValidation = validateServerUrl(serverUrl);
  const kekFileValidation = validateWorkerPath(kekFile, 'KEK file path');
  const allowedBackupDirValidation = validateWorkerPath(
    allowedBackupDir,
    'Allowed backup directory',
  );
  const showViteProxyWarning = serverUrlValidation.ok && isViteDevProxyUrl(serverUrlValidation.url);
  const revealedIsWorkspacePinned = Boolean(revealedToken?.token.workspace_id);
  const revealedCanExecuteWorker = revealedToken
    ? !revealedIsWorkspacePinned &&
      (revealedToken.token.scopes === null || revealedToken.token.scopes === undefined
        ? canExecuteWorker
        : revealedToken.token.scopes.includes('worker:execute'))
    : canExecuteWorker;
  const canCopyWorkerSnippet =
    revealedCanExecuteWorker &&
    serverUrlValidation.ok &&
    kekFileValidation.ok &&
    allowedBackupDirValidation.ok;
  const workerCommandPreview =
    revealedToken &&
    revealedCanExecuteWorker &&
    serverUrlValidation.ok &&
    kekFileValidation.ok &&
    allowedBackupDirValidation.ok
      ? buildTokenFileSnippet(PREVIEW_TOKEN_PLACEHOLDER, serverUrlValidation.url, {
          kekFile: kekFileValidation.value,
          allowedBackupDir: allowedBackupDirValidation.value,
        })
      : null;
  const permissionsListId = useId();
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const copyButtonRef = useRef<HTMLButtonElement | null>(null);
  const revealedTokenRef = useRef<HTMLElement | null>(null);
  const dismissButtonRef = useRef<HTMLButtonElement | null>(null);
  const keepOpenButtonRef = useRef<HTMLButtonElement | null>(null);
  const tokensHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const restoreModalFocusRef = useRef(true);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (confirmingDismiss) {
      keepOpenButtonRef.current?.focus();
    }
  }, [confirmingDismiss]);

  const tokens = tokensQuery.data ?? [];
  const activeCount = tokens.filter(
    (t) => t.status === 'active' && !getExpiryInfo(t).expired,
  ).length;
  const atLimit = activeCount >= MAX_ACTIVE_TOKENS;
  const permCount = user.permissions.length;

  // Reconcile any open one-time reveal banner against refreshed token state (e.g. after a
  // password-change revocation) so a revoked/expired secret is never left on screen.
  const matchedRevealedToken = revealedToken
    ? tokensQuery.data?.find((t) => t.id === revealedToken.token.id)
    : undefined;
  if (
    revealedToken !== null &&
    !isRevokingToken(revealedToken.token.id) &&
    matchedRevealedToken !== undefined &&
    matchedRevealedToken.status !== 'active'
  ) {
    const inactiveName = revealedToken.token.name;
    const notice =
      matchedRevealedToken.status === 'expired'
        ? `Token "${inactiveName}" has expired and is no longer valid.`
        : `Token "${inactiveName}" was revoked and is no longer valid.`;
    setRevealedToken(null);
    setKekFile('');
    setAllowedBackupDir('');
    setHasCopied(false);
    setCopyError(null);
    setConfirmingDismiss(false);
    setRevokedRevealNotice(notice);
  }

  const hasUncopiedToken = revealedToken !== null && !hasCopied;

  useEffect(() => {
    if (revealedToken === null) {
      resetCopyFeedback();
    }
  }, [revealedToken, resetCopyFeedback]);

  useEffect(() => {
    if (revokedRevealNotice) {
      announce(revokedRevealNotice);
    }
  }, [announce, revokedRevealNotice]);

  function clearRevealedToken() {
    resetCopyFeedback();
    setRevealedToken(null);
    setKekFile('');
    setAllowedBackupDir('');
    setHasCopied(false);
    setCopyError(null);
    setConfirmingDismiss(false);
  }

  async function copyTokenForGuard(): Promise<void> {
    if (!revealedToken) return;
    const writeText =
      typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function'
        ? navigator.clipboard.writeText.bind(navigator.clipboard)
        : null;
    if (!writeText) {
      throw new Error(
        'Clipboard unavailable. Stay on this page to select and copy the token manually.',
      );
    }
    try {
      await writeText(revealedToken.access_token);
    } catch {
      throw new Error(
        'Clipboard unavailable. Stay on this page to select and copy the token manually.',
      );
    }
    if (!mountedRef.current) return;
    setCopyError(null);
    setHasCopied(true);
    setConfirmingDismiss(false);
    announce('API token copied to clipboard.');
  }

  const clearRevealedTokenRef = useRef(clearRevealedToken);
  const copyTokenForGuardRef = useRef(copyTokenForGuard);
  useEffect(() => {
    clearRevealedTokenRef.current = clearRevealedToken;
    copyTokenForGuardRef.current = copyTokenForGuard;
  });

  useEffect(() => {
    if (!onRegisterDirtyGuard) return;
    if (!hasUncopiedToken || !revealedToken) {
      onRegisterDirtyGuard(null);
      return;
    }
    onRegisterDirtyGuard({
      title: 'Uncopied personal API token',
      description: (
        <>
          You have not copied <strong>{revealedToken.token.name}</strong> yet. Once you leave this
          page, the token secret will not be shown again.
        </>
      ),
      discardLabel: 'Leave without copying',
      saveLabel: 'Copy token & continue',
      canSave: true,
      discard: () => clearRevealedTokenRef.current(),
      save: () => copyTokenForGuardRef.current(),
    });
    return () => onRegisterDirtyGuard(null);
  }, [hasUncopiedToken, onRegisterDirtyGuard, revealedToken]);

  function selectRevealedTokenText() {
    const el = revealedTokenRef.current;
    if (!el || typeof window === 'undefined' || typeof document === 'undefined') return;
    const selection = window.getSelection();
    if (!selection) return;
    const range = document.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  const permissionsData = permissionsQuery.data;
  const catalogByPermission = useMemo(() => {
    const map = new Map<Permission, PermissionInfo>();
    for (const info of permissionsData ?? []) {
      map.set(info.permission, info);
    }
    return map;
  }, [permissionsData]);

  const userPermissions = user.permissions;
  const availablePermissionSet = useMemo(
    () => new Set<Permission>(userPermissions),
    [userPermissions],
  );
  const availableDomainGroups = useMemo(() => {
    const catalogEntries = (permissionsData ?? []).filter((info) =>
      availablePermissionSet.has(info.permission),
    );
    const grouped = groupPermissions(catalogEntries);
    const uncataloged = userPermissions.filter((perm) => !catalogByPermission.has(perm));
    if (uncataloged.length > 0) {
      grouped.push([
        'Other',
        uncataloged.map((perm) => ({
          permission: perm,
          category: 'Other',
          label: perm,
          description: '',
          high_risk: false,
        })),
      ]);
    }
    return grouped;
  }, [availablePermissionSet, catalogByPermission, permissionsData, userPermissions]);

  const workerPresetScopes = WORKER_PRESET_PERMISSIONS.filter((p) => availablePermissionSet.has(p));
  const readOnlyPresetScopes = READ_ONLY_PRESET_PERMISSIONS.filter((p) =>
    availablePermissionSet.has(p),
  );
  const allMyScopes = user.permissions;
  const matchesPreset = (preset: ScopePreset): boolean => {
    if (preset === 'all') {
      return allMyScopes.length > 0 && setsEqual(selectedScopes, allMyScopes);
    }
    if (preset === 'worker') {
      return workerPresetScopes.length > 0 && setsEqual(selectedScopes, workerPresetScopes);
    }
    return readOnlyPresetScopes.length > 0 && setsEqual(selectedScopes, readOnlyPresetScopes);
  };
  const activePreset: ScopePreset | 'custom' =
    lastSelectedPreset && matchesPreset(lastSelectedPreset)
      ? lastSelectedPreset
      : matchesPreset('all')
        ? 'all'
        : matchesPreset('worker')
          ? 'worker'
          : matchesPreset('read_only')
            ? 'read_only'
            : 'custom';

  function openCreateDialog() {
    setFormError(null);
    setTokenNameError(null);
    setScopesError(null);
    setTokenName('');
    setExpiresInDays(90);
    setSelectedScopes([...user.permissions]);
    setLastSelectedPreset(user.permissions.length > 0 ? 'all' : null);
    setCreateOpen(true);
  }

  function closeCreateDialog() {
    if (createToken.isPending) return;
    setCreateOpen(false);
    setFormError(null);
    setTokenNameError(null);
    setScopesError(null);
  }

  function toggleScope(perm: Permission) {
    setScopesError(null);
    setLastSelectedPreset(null);
    setSelectedScopes((prev) =>
      prev.includes(perm) ? prev.filter((p) => p !== perm) : [...prev, perm],
    );
  }

  function applyPreset(preset: ScopePreset, scopes: readonly Permission[]) {
    setScopesError(null);
    setLastSelectedPreset(preset);
    setSelectedScopes([...scopes]);
  }

  function handleCreateSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = tokenName.trim();
    if (!trimmed) {
      setTokenNameError('Enter a name for this API token.');
      setFormError(null);
      nameInputRef.current?.focus();
      return;
    }
    if (trimmed.length > 80) {
      setTokenNameError('Token name must be 80 characters or fewer.');
      setFormError(null);
      nameInputRef.current?.focus();
      return;
    }
    if (user.permissions.length > 0 && selectedScopes.length === 0) {
      setScopesError('Select at least one permission scope.');
      setFormError(null);
      focusFirstCheckbox(scopesGroupRef.current);
      return;
    }
    setTokenNameError(null);
    setScopesError(null);
    setFormError(null);
    setActionError(null);
    createToken.mutate(
      {
        name: trimmed,
        expires_in_days: expiresInDays,
        ...(user.permissions.length > 0 ? { scopes: selectedScopes } : {}),
      },
      {
        onSuccess: (created) => {
          if (!mountedRef.current) return;
          restoreModalFocusRef.current = false;
          setCreateOpen(false);
          resetCopyFeedback();
          setRevealedToken(created);
          setRevokedRevealNotice(null);
          setServerUrl(defaultServerUrl());
          setKekFile('');
          setAllowedBackupDir('');
          setHasCopied(false);
          setCopyError(null);
          setConfirmingDismiss(false);
          announce(`Personal API token ${created.token.name} created. Copy it now.`);
          window.requestAnimationFrame(() => {
            if (
              mountedRef.current &&
              (!document.activeElement || document.activeElement === document.body)
            ) {
              copyButtonRef.current?.focus();
            }
          });
        },
        onError: (err) => {
          if (!mountedRef.current) return;
          setFormError(errorMessage(err));
        },
      },
    );
  }

  async function handleCopy(mode: 'token' | 'worker' | 'curl') {
    if (!revealedToken) return;
    let text: string;
    let label: string;
    if (mode === 'token') {
      text = revealedToken.access_token;
      label = 'API token copied to clipboard.';
    } else {
      if (!serverUrlValidation.ok) return;
      if (mode === 'worker') {
        if (!revealedCanExecuteWorker || !kekFileValidation.ok || !allowedBackupDirValidation.ok)
          return;
        text = buildTokenFileSnippet(revealedToken.access_token, serverUrlValidation.url, {
          kekFile: kekFileValidation.value,
          allowedBackupDir: allowedBackupDirValidation.value,
        });
        label = 'Worker snippet copied to clipboard.';
      } else {
        text = buildCurlExampleSnippet(revealedToken.access_token, serverUrlValidation.url);
        label = 'REST API curl example copied to clipboard.';
      }
    }

    const ok = await copyValue(text, mode);
    if (!mountedRef.current) return;
    if (!ok) {
      const failureMsg =
        'Clipboard unavailable. Select and copy the token below before dismissing.';
      setCopyError(failureMsg);
      selectRevealedTokenText();
      announce(failureMsg);
      return;
    }

    setCopyError(null);
    setHasCopied(true);
    setConfirmingDismiss(false);
    announce(label);
  }

  function handleDismissBanner() {
    if (hasCopied) {
      clearRevealedToken();
      restoreFocusOrFallback(tokensHeadingRef);
      return;
    }
    setConfirmingDismiss(true);
  }

  function handleCancelDismiss() {
    setConfirmingDismiss(false);
    window.requestAnimationFrame(() => {
      if (mountedRef.current) {
        dismissButtonRef.current?.focus();
      }
    });
  }

  function handleConfirmDismiss() {
    clearRevealedToken();
    restoreFocusOrFallback(tokensHeadingRef);
  }

  function handleDismissGroupKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape' && !event.defaultPrevented) {
      event.preventDefault();
      event.stopPropagation();
      handleCancelDismiss();
    }
  }

  async function handleRevoke(tok: ApiTokenSummary) {
    await runRevokeToken(tok.id, async () => {
      setActionError(null);
      try {
        await revokeToken.mutateAsync(tok.id);
        if (!mountedRef.current) return;
        if (revealedToken?.token.id === tok.id) {
          clearRevealedToken();
        }
        const msg = `Revoked API token "${tok.name}".`;
        setRevokedConfirmation(msg);
        announce(msg);
      } catch (err) {
        if (!mountedRef.current) return;
        setActionError(errorMessage(err));
      }
    });
  }

  const sessions = sessionsQuery.data ?? [];
  const sessionRows: { session: ActiveSessionSummary; removableIndex: number | null }[] = [];
  let nextRemovableSessionIndex = 0;
  for (const session of sessions) {
    sessionRows.push({
      session,
      removableIndex: session.is_current ? null : nextRemovableSessionIndex++,
    });
  }
  const otherSessionsCount = nextRemovableSessionIndex;
  const { armRemovalFocus: armSessionRemovalFocus, getItemRef: getSessionRevokeRef } =
    useListRemovalFocus({
      itemCount: otherSessionsCount,
      fallbackRef: sessionsHeadingRef,
    });

  async function handleRevokeSession(session: ActiveSessionSummary, removableIndex: number) {
    await runRevokeSession(session.id, async () => {
      setSessionError(null);
      try {
        await revokeSession.mutateAsync(session.id);
        if (!mountedRef.current) return;
        armSessionRemovalFocus(removableIndex);
        const msg = `Revoked session on ${session.device}.`;
        setSessionConfirmation(msg);
        announce(msg);
      } catch (err) {
        if (!mountedRef.current) return;
        setSessionError(errorMessage(err));
        const active = document.activeElement;
        if (active === null || active === document.body) {
          restoreFocusOrFallback(sessionsHeadingRef);
        }
      }
    });
  }

  async function handleLogoutOtherSessions() {
    setSessionError(null);
    setSigningOutOthers(true);
    try {
      const res = await logoutOtherSessions.mutateAsync();
      if (!mountedRef.current) return;
      const count = res.revoked_count;
      const msg = count === 1 ? 'Signed out 1 other device.' : `Signed out ${count} other devices.`;
      setSessionConfirmation(msg);
      announce(msg);
    } catch (err) {
      if (!mountedRef.current) return;
      setSessionError(errorMessage(err));
    } finally {
      if (mountedRef.current) {
        setSigningOutOthers(false);
      }
    }
  }

  return (
    <div className="max-w-5xl w-full mx-auto space-y-5">
      {/* User identity card */}
      <section
        aria-label="Account profile"
        className="rounded-2xl border border-outline-variant bg-surface px-6 py-5 shadow-sm space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3.5 min-w-0">
            <div
              aria-hidden="true"
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-sky-50 text-sky-800 font-semibold text-sm border border-sky-200"
            >
              {initials(user.username)}
            </div>
            <div className="flex items-center gap-2.5 flex-wrap min-w-0">
              <span className="text-sm font-semibold text-on-surface truncate">
                {user.username}
              </span>
              <ul aria-label="Assigned roles" className="flex flex-wrap items-center gap-1.5">
                {user.roles.map((role) => (
                  <li
                    key={role}
                    className="rounded-full border border-outline-variant bg-surface-container-low px-2.5 py-0.5 text-xs font-medium text-on-surface-variant"
                  >
                    {formatRoleLabel(role)}
                  </li>
                ))}
              </ul>
            </div>
          </div>
          {canExecuteWorker ? (
            <span className="inline-flex items-center rounded-full border border-emerald-200 bg-emerald-100 px-2.5 py-0.5 text-xs font-medium text-emerald-900">
              Worker eligible (worker:execute)
            </span>
          ) : (
            <span className="inline-flex items-center rounded-full border border-outline-variant bg-surface-container-low px-2.5 py-0.5 text-xs font-medium text-on-surface-variant">
              REST API only (no worker:execute)
            </span>
          )}
        </div>

        <div className="border-t border-outline-variant pt-2.5">
          <button
            type="button"
            aria-expanded={permissionsExpanded}
            aria-controls={permissionsExpanded ? permissionsListId : undefined}
            onClick={() => setPermissionsExpanded((open) => !open)}
            className="w-full min-h-6 flex items-center justify-between gap-2 rounded-md py-1.5 text-left text-xs font-medium text-on-surface-variant hover:text-on-surface transition-colors"
          >
            <span>
              Personal API tokens can be scoped to any subset of your {permCount} effective{' '}
              {permCount === 1 ? 'permission' : 'permissions'} (ML-DSA-65 signed)
            </span>
            <ChevronDown
              className={`h-4 w-4 shrink-0 text-on-surface-variant transition-transform ${
                permissionsExpanded ? 'rotate-180' : ''
              }`}
              aria-hidden="true"
            />
          </button>

          {permissionsExpanded && (
            <div id={permissionsListId} className="mt-3">
              {user.permissions.length > 0 ? (
                <ul
                  aria-label="Effective permissions"
                  className="flex flex-wrap items-center gap-2"
                >
                  {user.permissions.map((permission) => (
                    <li
                      key={permission}
                      className="rounded-md border border-outline-variant bg-surface-container px-2.5 py-1 font-mono text-xs text-on-surface-variant"
                    >
                      {permission}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-on-surface-variant">
                  No effective permissions assigned.
                </p>
              )}
            </div>
          )}
        </div>
      </section>

      {/* Active Sessions card */}
      <section
        aria-labelledby="active-sessions-heading"
        className="rounded-2xl border border-outline-variant bg-surface shadow-sm overflow-hidden"
      >
        <div className="px-6 py-5 border-b border-outline-variant flex flex-wrap items-center justify-between gap-4">
          <div>
            <Heading
              level="section"
              id="active-sessions-heading"
              ref={sessionsHeadingRef}
              tabIndex={-1}
              className="focus:outline-hidden focus-visible:outline-2 focus-visible:outline-solid"
            >
              Active Sessions
            </Heading>
            <p className="text-xs text-on-surface-variant mt-0.5">
              Interactive browser sessions expire after 12 hours. Revoking sessions does not affect
              personal API tokens.
            </p>
          </div>
          <InlineConfirmAction
            triggerLabel="Sign out other devices"
            triggerDisabled={otherSessionsCount === 0 || signingOutOthers}
            triggerDisabledReason={
              otherSessionsCount === 0 ? 'No other active sessions to sign out' : undefined
            }
            triggerTitle={
              otherSessionsCount > 0 ? 'Sign out all other active interactive sessions' : undefined
            }
            confirmLabel="Confirm sign out"
            confirmPendingLabel="Signing out…"
            cancelLabel="Cancel"
            confirmGroupLabel="Confirm signing out other devices"
            pending={signingOutOthers}
            onConfirm={handleLogoutOtherSessions}
            fallbackFocusRef={sessionsHeadingRef}
            triggerClassName="inline-flex h-9 items-center justify-center rounded-full border border-rose-600 bg-rose-50/70 px-4 text-xs font-semibold text-rose-700 hover:bg-rose-100/80 transition-colors whitespace-nowrap"
          />
        </div>

        <div className="p-6 space-y-4">
          {sessionError && (
            <div
              role="alert"
              className="rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-xs font-medium text-rose-900"
            >
              {sessionError}
            </div>
          )}

          <LiveStatusRegion
            message={sessionConfirmation}
            tone="success"
            bannerTestId="session-revoke-confirmation-banner"
            onDismiss={() => setSessionConfirmation(null)}
            dismissLabel="Dismiss"
            returnFocusRef={sessionsHeadingRef}
            className="text-xs"
          />

          <LoadingStatus
            active={!sessionsQuery.isError && sessionsQuery.isLoading}
            className="py-8 text-center text-sm text-on-surface-variant"
          >
            Loading active sessions…
          </LoadingStatus>
          {sessionsQuery.isError ? (
            <QueryErrorBanner
              error={sessionsQuery.error}
              title="Failed to load active sessions"
              onRetry={() => void sessionsQuery.refetch()}
              isRetrying={sessionsQuery.isFetching}
            />
          ) : sessionsQuery.isLoading ? null : sessions.length === 0 ? (
            <EmptyState
              icon={Monitor}
              title="No active interactive sessions"
              description="Interactive browser sessions appear here when you sign in. Personal API tokens are managed separately below."
            />
          ) : (
            <ScrollableRegion axis="x" ariaLabel="Active sessions table">
              <table aria-label="Active sessions" className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-outline-variant text-[11px] font-semibold uppercase tracking-wider text-on-surface-variant">
                    <th scope="col" className="py-3 pr-4">
                      Device
                    </th>
                    <th scope="col" className="py-3 px-4">
                      IP Address
                    </th>
                    <th scope="col" className="py-3 px-4">
                      Signed In
                    </th>
                    <th scope="col" className="py-3 px-4">
                      Last Seen
                    </th>
                    <th scope="col" className="py-3 px-4">
                      Expires
                    </th>
                    <th scope="col" className="py-3 pl-4 text-right">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-outline-variant text-sm">
                  {sessionRows.map(({ session, removableIndex }) => {
                    const signedIn = formatSessionSignedIn(session.created_at);
                    const lastSeen = formatSessionLastSeen(session.last_seen_at);
                    const expires = formatSessionExpiry(session.expires_at);
                    const isRevoking = isRevokingSession(session.id);
                    return (
                      <tr
                        key={session.id}
                        className="hover:bg-surface-container-low/60 transition-colors"
                      >
                        <td className="py-4 pr-4">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium text-on-surface">{session.device}</span>
                            {session.is_current && (
                              <span className="inline-flex items-center rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-semibold text-emerald-900">
                                Current session
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="py-4 px-4 font-mono text-xs text-on-surface tabular-nums whitespace-nowrap">
                          {session.client_ip ?? '—'}
                        </td>
                        <td className="py-4 px-4 text-xs text-on-surface-variant whitespace-nowrap">
                          {signedIn.exactUtc ? (
                            <DetailPopover
                              heading="Signed in (UTC)"
                              content={signedIn.exactUtc}
                              ariaLabel={`Exact sign-in timestamp: ${signedIn.exactUtc}`}
                              contentMonospace
                              triggerClassName="inline-flex items-center rounded px-1 py-0.5 text-xs text-on-surface-variant hover:bg-slate-100 hover:text-on-surface cursor-pointer"
                            >
                              <time dateTime={session.created_at}>{signedIn.label}</time>
                            </DetailPopover>
                          ) : (
                            <time dateTime={session.created_at}>{signedIn.label}</time>
                          )}
                        </td>
                        <td
                          className={`py-4 px-4 text-xs whitespace-nowrap ${
                            lastSeen.isJustNow
                              ? 'font-medium text-on-surface'
                              : 'text-on-surface-variant'
                          }`}
                        >
                          {lastSeen.exactUtc ? (
                            <DetailPopover
                              heading="Last active (UTC)"
                              content={lastSeen.exactUtc}
                              ariaLabel={`Exact last active timestamp: ${lastSeen.exactUtc}`}
                              contentMonospace
                              triggerClassName={`inline-flex items-center rounded px-1 py-0.5 text-xs hover:bg-slate-100 cursor-pointer ${
                                lastSeen.isJustNow
                                  ? 'font-medium text-on-surface'
                                  : 'text-on-surface-variant hover:text-on-surface'
                              }`}
                            >
                              <time dateTime={session.last_seen_at}>{lastSeen.label}</time>
                            </DetailPopover>
                          ) : (
                            <time dateTime={session.last_seen_at}>{lastSeen.label}</time>
                          )}
                        </td>
                        <td className="py-4 px-4 text-xs text-on-surface-variant whitespace-nowrap">
                          {expires.exactUtc ? (
                            <DetailPopover
                              heading="Session expires (UTC)"
                              content={expires.exactUtc}
                              ariaLabel={`Exact session expiration timestamp: ${expires.exactUtc}`}
                              contentMonospace
                              triggerClassName="inline-flex items-center rounded px-1 py-0.5 text-xs text-on-surface-variant hover:bg-slate-100 hover:text-on-surface cursor-pointer"
                            >
                              <time dateTime={session.expires_at}>{expires.label}</time>
                            </DetailPopover>
                          ) : (
                            <time dateTime={session.expires_at}>{expires.label}</time>
                          )}
                        </td>
                        <td className="py-4 pl-4 text-right whitespace-nowrap">
                          {session.is_current || removableIndex === null ? (
                            <span className="text-xs font-medium text-on-surface-variant">
                              Current
                            </span>
                          ) : (
                            <OutlinedButton
                              ref={getSessionRevokeRef(removableIndex)}
                              pending={isRevoking}
                              disabled={signingOutOthers}
                              aria-label={`Revoke session ${session.device}`}
                              pendingAriaLabel={`Revoking… session ${session.device}`}
                              onClick={() => void handleRevokeSession(session, removableIndex)}
                              size="sm"
                            >
                              {isRevoking ? 'Revoking…' : 'Revoke'}
                            </OutlinedButton>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </ScrollableRegion>
          )}
        </div>
      </section>

      {/* Personal API Tokens card */}
      <section
        aria-labelledby="personal-api-tokens-heading"
        className="rounded-2xl border border-outline-variant bg-surface shadow-sm overflow-hidden"
      >
        <div className="px-6 py-5 border-b border-outline-variant flex flex-wrap items-center justify-between gap-4">
          <div>
            <Heading
              level="section"
              id="personal-api-tokens-heading"
              ref={tokensHeadingRef}
              tabIndex={-1}
              className="focus-ring-visible"
            >
              Personal API Tokens
            </Heading>
            <p className="text-xs text-on-surface-variant mt-0.5">
              Create named bearer tokens for unbak-worker (requires worker:execute) and REST API
              clients ({activeCount}/{MAX_ACTIVE_TOKENS} active)
            </p>
          </div>
          <ActionButton
            type="button"
            icon={<Plus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
            onClick={openCreateDialog}
            disabled={atLimit}
            disabledReason={
              atLimit
                ? `Maximum of ${MAX_ACTIVE_TOKENS} active personal API tokens reached. Revoke an unused token first.`
                : undefined
            }
            className="whitespace-nowrap"
          >
            Create API Token
          </ActionButton>
        </div>

        <div className="p-6 space-y-5">
          {actionError && (
            <div
              role="alert"
              className="rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-xs font-medium text-rose-900"
            >
              {actionError}
            </div>
          )}

          {revokedConfirmation && (
            <div
              data-testid="revoke-confirmation-banner"
              className="flex items-center justify-between gap-4 rounded-xl border border-emerald-300 bg-emerald-50 px-4 py-2.5 text-xs font-medium text-emerald-900"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <CircleCheck className="h-4 w-4 shrink-0 text-emerald-700" aria-hidden="true" />
                <span className="wrap-break-word">{revokedConfirmation}</span>
              </div>
              <button
                type="button"
                aria-label="Dismiss revocation confirmation"
                onClick={() => {
                  setRevokedConfirmation(null);
                  restoreFocusOrFallback(tokensHeadingRef);
                }}
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-emerald-900 hover:bg-emerald-100 transition-colors shrink-0"
              >
                <span>Dismiss</span>
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          )}

          {revokedRevealNotice && (
            <div
              data-testid="revoked-token-notice"
              className="flex items-center justify-between gap-4 rounded-xl border border-amber-300 bg-amber-50 px-4 py-2.5 text-xs font-medium text-amber-950"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <TriangleExclamationPoint
                  className="h-4 w-4 shrink-0 text-amber-800"
                  aria-hidden="true"
                />
                <span className="wrap-break-word">{revokedRevealNotice}</span>
              </div>
              <button
                type="button"
                aria-label="Dismiss revoked token notice"
                onClick={() => {
                  setRevokedRevealNotice(null);
                  restoreFocusOrFallback(tokensHeadingRef);
                }}
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-amber-900 hover:bg-amber-100 transition-colors shrink-0"
              >
                <span>Dismiss</span>
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          )}

          {/* One-time token reveal banner */}
          {revealedToken && (
            <div
              data-testid="one-time-token-banner"
              className={`rounded-xl border p-4 space-y-3 ${
                copyError ? 'border-amber-300 bg-amber-50' : 'border-emerald-300 bg-emerald-50'
              }`}
            >
              <div className="flex items-start justify-between gap-3">
                <div
                  className={`flex items-center gap-2 text-xs font-semibold ${
                    copyError ? 'text-amber-950' : 'text-emerald-900'
                  }`}
                >
                  {copyError ? (
                    <TriangleExclamationPoint
                      className="h-4 w-4 shrink-0 text-amber-800"
                      aria-hidden="true"
                    />
                  ) : (
                    <CircleCheck className="h-4 w-4 shrink-0 text-emerald-700" aria-hidden="true" />
                  )}
                  <span>
                    Token created: <span className="font-mono">{revealedToken.token.name}</span> ·
                    Copy now, it will not be shown again
                  </span>
                </div>
                <button
                  ref={dismissButtonRef}
                  type="button"
                  aria-label="Dismiss new token banner"
                  onClick={handleDismissBanner}
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-colors ${
                    copyError
                      ? 'text-amber-900 hover:bg-amber-100'
                      : 'text-emerald-900 hover:bg-emerald-100'
                  }`}
                >
                  <span>Dismiss</span>
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>

              {copyError && (
                <p role="alert" className="text-xs font-medium text-amber-900">
                  {copyError}
                </p>
              )}

              <div className="flex flex-wrap items-center gap-2.5">
                <ScrollableRegion
                  axis="x"
                  ariaLabel="New personal API token value"
                  className={`flex-1 min-w-[min(240px,100%)] max-w-full rounded-lg border bg-white px-3 py-2 ${
                    copyError ? 'border-amber-300' : 'border-emerald-200'
                  }`}
                >
                  <code
                    ref={revealedTokenRef}
                    data-testid="revealed-token-value"
                    className="block whitespace-nowrap text-xs font-mono text-slate-900 select-all"
                  >
                    {revealedToken.access_token}
                  </code>
                </ScrollableRegion>
                <OutlinedButton
                  ref={copyButtonRef}
                  onClick={() => void handleCopy('token')}
                  className="whitespace-nowrap"
                >
                  {copiedMode === 'token' ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                      Copy token
                    </>
                  )}
                </OutlinedButton>
              </div>

              {revealedCanExecuteWorker ? (
                <div
                  className={`border-t pt-3 space-y-3 ${
                    copyError ? 'border-amber-200' : 'border-emerald-200'
                  }`}
                >
                  <ServerUrlField
                    value={serverUrl}
                    onChange={(nextValue) => {
                      setServerUrl(nextValue);
                      if (copiedMode === 'worker' || copiedMode === 'curl') {
                        resetCopyFeedback();
                      }
                    }}
                    validation={serverUrlValidation}
                    showViteProxyWarning={showViteProxyWarning}
                    copyError={copyError}
                    hintText="Defaults to the local control-plane server. Edit if workers reach a different host."
                    proxyWarningSubject="workers"
                    inputId={serverUrlInputId}
                    hintId={serverUrlHintId}
                    warningId={serverUrlWarningId}
                    errorId={serverUrlErrorId}
                  />

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div>
                      <label
                        htmlFor={kekFileInputId}
                        className={`block text-xs font-medium mb-1 ${
                          copyError ? 'text-amber-950' : 'text-emerald-900'
                        }`}
                      >
                        KEK file path
                      </label>
                      <TextInput
                        id={kekFileInputId}
                        type="text"
                        value={kekFile}
                        placeholder=".dev-secrets/kek.json"
                        onChange={(e) => {
                          setKekFile(e.target.value);
                          if (copiedMode === 'worker') {
                            resetCopyFeedback();
                          }
                        }}
                        aria-invalid={!kekFileValidation.ok}
                        aria-describedby={kekFileValidation.ok ? kekFileHintId : kekFileErrorId}
                        className={`w-full rounded-lg px-3 py-1.5 text-xs font-mono ${
                          kekFileValidation.ok ? '' : 'border-rose-600'
                        }`}
                      />
                      {kekFileValidation.ok && (
                        <p
                          id={kekFileHintId}
                          className={`mt-1 text-[11px] ${
                            copyError ? 'text-amber-900' : 'text-emerald-800'
                          }`}
                        >
                          {kekFileValidation.value
                            ? 'Included as --kek-file for secret-backed probes.'
                            : 'Empty: omits --kek-file. Secret-backed probes stay disabled unless UNBAK_KEK_FILE is set.'}
                        </p>
                      )}
                      <FieldError
                        id={kekFileErrorId}
                        live="polite"
                        error={kekFileValidation.ok ? null : kekFileValidation.error}
                        className="mt-1 text-[11px] text-rose-800"
                      />
                    </div>

                    <div>
                      <label
                        htmlFor={allowedBackupDirInputId}
                        className={`block text-xs font-medium mb-1 ${
                          copyError ? 'text-amber-950' : 'text-emerald-900'
                        }`}
                      >
                        Allowed backup directory
                      </label>
                      <TextInput
                        id={allowedBackupDirInputId}
                        type="text"
                        value={allowedBackupDir}
                        placeholder=".dev-backups"
                        onChange={(e) => {
                          setAllowedBackupDir(e.target.value);
                          if (copiedMode === 'worker') {
                            resetCopyFeedback();
                          }
                        }}
                        aria-invalid={!allowedBackupDirValidation.ok}
                        aria-describedby={
                          allowedBackupDirValidation.ok
                            ? allowedBackupDirHintId
                            : allowedBackupDirErrorId
                        }
                        className={`w-full rounded-lg px-3 py-1.5 text-xs font-mono ${
                          allowedBackupDirValidation.ok ? '' : 'border-rose-600'
                        }`}
                      />
                      {allowedBackupDirValidation.ok && (
                        <p
                          id={allowedBackupDirHintId}
                          className={`mt-1 text-[11px] ${
                            copyError ? 'text-amber-900' : 'text-emerald-800'
                          }`}
                        >
                          {allowedBackupDirValidation.value
                            ? 'Included as --allowed-backup-dir for local .bak discovery and local Iceberg probes.'
                            : 'Empty: omits --allowed-backup-dir. Local .bak discovery and local Iceberg probes fail closed.'}
                        </p>
                      )}
                      <FieldError
                        id={allowedBackupDirErrorId}
                        live="polite"
                        error={
                          allowedBackupDirValidation.ok ? null : allowedBackupDirValidation.error
                        }
                        className="mt-1 text-[11px] text-rose-800"
                      />
                    </div>
                  </div>

                  <div>
                    <p
                      id={workerPreviewLabelId}
                      className={`text-xs font-medium mb-1 ${
                        copyError ? 'text-amber-950' : 'text-emerald-900'
                      }`}
                    >
                      Worker command preview
                    </p>
                    <ScrollableRegion
                      axis="x"
                      ariaLabelledBy={workerPreviewLabelId}
                      className={`w-full max-w-full rounded-lg border bg-white px-3 py-2 ${
                        copyError ? 'border-amber-300' : 'border-emerald-200'
                      }`}
                    >
                      {workerCommandPreview ? (
                        <code
                          data-testid="worker-command-preview"
                          className="block whitespace-nowrap text-xs font-mono text-slate-900 select-all"
                        >
                          {workerCommandPreview}
                        </code>
                      ) : (
                        <p
                          data-testid="worker-command-preview"
                          className="text-xs text-on-surface-variant"
                        >
                          Fix the validation errors above to preview and copy the worker command.
                        </p>
                      )}
                    </ScrollableRegion>
                  </div>

                  <div className="flex flex-wrap items-center justify-end gap-2 pt-0.5">
                    <OutlinedButton
                      onClick={() => void handleCopy('worker')}
                      disabled={!canCopyWorkerSnippet}
                      className="whitespace-nowrap"
                    >
                      {copiedMode === 'worker' ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
                          Copied
                        </>
                      ) : (
                        <>
                          <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
                          Copy worker snippet
                        </>
                      )}
                    </OutlinedButton>
                    <CopyCurlButton
                      copied={copiedMode === 'curl'}
                      disabled={!serverUrlValidation.ok}
                      onClick={() => void handleCopy('curl')}
                    />
                  </div>
                </div>
              ) : (
                <div
                  className={`border-t pt-3 flex flex-wrap items-start gap-2.5 ${
                    copyError ? 'border-amber-200' : 'border-emerald-200'
                  }`}
                >
                  <ServerUrlField
                    className="flex-1 min-w-[min(240px,100%)] max-w-full"
                    value={serverUrl}
                    onChange={(nextValue) => {
                      setServerUrl(nextValue);
                      if (copiedMode === 'curl') {
                        resetCopyFeedback();
                      }
                    }}
                    validation={serverUrlValidation}
                    showViteProxyWarning={showViteProxyWarning}
                    copyError={copyError}
                    hintText="Used as the base URL in copied curl examples; edit if clients reach a different host."
                    proxyWarningSubject="requests"
                    inputId={serverUrlInputId}
                    hintId={serverUrlHintId}
                    warningId={serverUrlWarningId}
                    errorId={serverUrlErrorId}
                  />
                  <div className="flex flex-wrap items-center gap-2 sm:pt-5">
                    <CopyCurlButton
                      copied={copiedMode === 'curl'}
                      disabled={!serverUrlValidation.ok}
                      onClick={() => void handleCopy('curl')}
                    />
                  </div>
                </div>
              )}

              {!revealedCanExecuteWorker && (
                <p
                  data-testid="worker-permission-notice"
                  className="rounded-lg border border-emerald-200 bg-white px-3 py-2 text-xs text-on-surface-variant"
                >
                  {revealedIsWorkspacePinned ? (
                    <>
                      Running <code className="font-mono text-[11px]">unbak-worker</code> requires
                      an unpinned token with{' '}
                      <code className="font-mono text-[11px]">worker:execute</code>. This
                      workspace-pinned token can authenticate permitted REST API requests only.
                    </>
                  ) : canExecuteWorker ? (
                    <>
                      Running <code className="font-mono text-[11px]">unbak-worker</code> requires{' '}
                      <code className="font-mono text-[11px]">worker:execute</code>. This scoped
                      token omits <code className="font-mono text-[11px]">worker:execute</code> and
                      can authenticate permitted REST API requests only.
                    </>
                  ) : (
                    <>
                      Running <code className="font-mono text-[11px]">unbak-worker</code> requires
                      the <code className="font-mono text-[11px]">worker:execute</code> permission
                      (platform admin or worker service account). This token can still authenticate
                      REST API requests permitted by your role.
                    </>
                  )}
                </p>
              )}

              {confirmingDismiss && (
                // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
                <div
                  role="group"
                  aria-label="Confirm dismissing uncopied token"
                  onKeyDown={handleDismissGroupKeyDown}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-100/60 px-3 py-2.5 text-xs text-amber-950"
                >
                  <p className="font-medium">
                    You have not copied this token yet. Once dismissed, it cannot be viewed again.
                  </p>
                  <div className="flex items-center gap-2 shrink-0">
                    <OutlinedButton ref={keepOpenButtonRef} onClick={handleCancelDismiss} size="sm">
                      Keep open
                    </OutlinedButton>
                    <button
                      type="button"
                      onClick={handleConfirmDismiss}
                      className="h-8 rounded-full bg-rose-600 px-3 text-xs font-semibold text-white hover:bg-rose-700 transition-colors"
                    >
                      Dismiss anyway
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          <LoadingStatus
            active={!tokensQuery.isError && tokensQuery.isLoading}
            className="py-10 text-center text-sm text-on-surface-variant"
          >
            Loading personal API tokens…
          </LoadingStatus>
          {tokensQuery.isError ? (
            <QueryErrorBanner
              error={tokensQuery.error}
              title="Failed to load personal API tokens"
              onRetry={() => void tokensQuery.refetch()}
              isRetrying={tokensQuery.isFetching}
            />
          ) : tokensQuery.isLoading ? null : tokens.length === 0 ? (
            <EmptyState
              icon={KeyRound}
              title="No personal API tokens yet"
              description="Create a named ML-DSA-65 token to authenticate unbak-worker (requires worker:execute) or REST API clients without re-logging in every 12 hours."
              action={
                <ActionButton
                  type="button"
                  icon={<Plus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                  onClick={openCreateDialog}
                  className="whitespace-nowrap"
                >
                  Create API Token
                </ActionButton>
              }
            />
          ) : (
            <ScrollableRegion axis="x" ariaLabel="Personal API tokens table">
              <table aria-label="Personal API tokens" className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-outline-variant text-[11px] font-semibold uppercase tracking-wider text-on-surface-variant">
                    <th scope="col" className="py-3 pr-4">
                      Name
                    </th>
                    <th scope="col" className="py-3 px-4">
                      Scopes
                    </th>
                    <th scope="col" className="py-3 px-4">
                      Last used
                    </th>
                    <th scope="col" className="py-3 px-4">
                      Key ID
                    </th>
                    <th scope="col" className="py-3 px-4">
                      Created
                    </th>
                    <th scope="col" className="py-3 px-4">
                      Expires
                    </th>
                    <th scope="col" className="py-3 px-4">
                      Status
                    </th>
                    <th scope="col" className="py-3 pl-4 text-right">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-outline-variant text-sm">
                  {tokens.map((tok) => {
                    const expiry = getExpiryInfo(tok);
                    const lastUsed = formatLastUsed(tok.last_used_at);
                    const effectiveStatus: ApiTokenStatus = expiry.expired ? 'expired' : tok.status;
                    const isInactive = effectiveStatus !== 'active';
                    return (
                      <tr
                        key={tok.id}
                        className="hover:bg-surface-container-low/60 transition-colors"
                      >
                        <td
                          className={`py-4 pr-4 font-medium ${
                            isInactive ? 'text-slate-500' : 'text-on-surface'
                          }`}
                        >
                          {tok.name}
                        </td>
                        <td className="py-4 px-4">
                          <TokenScopesBadge
                            scopes={tok.scopes}
                            isInactive={isInactive}
                            tokenName={tok.name}
                            catalogByPermission={catalogByPermission}
                          />
                        </td>
                        <td className="py-4 px-4 whitespace-nowrap text-xs">
                          {lastUsed.exactUtc && tok.last_used_at ? (
                            <DetailPopover
                              heading="Last used (UTC)"
                              content={lastUsed.exactUtc}
                              ariaLabel={`Exact last used timestamp for ${tok.name}: ${lastUsed.exactUtc}`}
                              contentMonospace
                              triggerClassName={`inline-flex items-center rounded px-1 py-0.5 text-xs hover:bg-slate-100 cursor-pointer ${
                                isInactive
                                  ? 'text-slate-500'
                                  : 'text-on-surface-variant hover:text-on-surface'
                              }`}
                            >
                              <time dateTime={tok.last_used_at}>{lastUsed.label}</time>
                            </DetailPopover>
                          ) : (
                            <span
                              className={
                                isInactive ? 'text-slate-500' : 'font-medium text-amber-800'
                              }
                            >
                              {lastUsed.label}
                            </span>
                          )}
                        </td>
                        <td
                          className={`py-4 px-4 font-mono text-xs ${
                            isInactive ? 'text-slate-500' : 'text-on-surface-variant'
                          }`}
                        >
                          {tok.pqc_key_id ?? '—'}
                        </td>
                        <td className="py-4 px-4 text-slate-500 whitespace-nowrap">
                          {formatDate(tok.created_at)}
                        </td>
                        <td className="py-4 px-4">
                          {expiry.expired ? (
                            <span className="font-medium text-amber-700">{expiry.label}</span>
                          ) : expiry.expiringSoon ? (
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-medium text-amber-700">{expiry.label}</span>
                              <span className="inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-900">
                                Expiring soon
                              </span>
                            </div>
                          ) : (
                            <span className="text-slate-500">{expiry.label}</span>
                          )}
                        </td>
                        <td className="py-4 px-4">
                          <TokenStatusBadge status={effectiveStatus} />
                        </td>
                        <td className="py-4 pl-4 text-right">
                          {effectiveStatus === 'active' ? (
                            <div className="inline-flex justify-end">
                              <InlineConfirmAction
                                triggerLabel="Revoke"
                                triggerAriaLabel={`Revoke API token ${tok.name}`}
                                confirmLabel="Confirm revoke"
                                confirmAriaLabel={`Confirm revoke API token ${tok.name}`}
                                confirmGroupLabel={`Confirm revoking API token ${tok.name}`}
                                pending={isRevokingToken(tok.id)}
                                onConfirm={() => handleRevoke(tok)}
                                fallbackFocusRef={tokensHeadingRef}
                              />
                            </div>
                          ) : (
                            <span className="text-xs font-medium text-slate-500">
                              {effectiveStatus === 'revoked' ? 'Revoked' : 'Expired'}
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </ScrollableRegion>
          )}
        </div>
      </section>

      {/* Create API Token Modal */}
      <ModalDialog
        open={createOpen}
        onClose={closeCreateDialog}
        labelledBy={modalTitleId}
        describedBy={modalDescId}
        initialFocusRef={nameInputRef}
        preventClose={createToken.isPending}
        restoreFocusRef={restoreModalFocusRef}
        className="flex max-h-[calc(100dvh-2rem)] w-full max-w-2xl flex-col rounded-xl border border-outline-variant bg-surface shadow-2xl"
        formProps={{ noValidate: true, onSubmit: handleCreateSubmit }}
        header={
          <div className="flex items-start justify-between gap-4 border-b border-outline-variant px-6 pt-6 pb-4">
            <div>
              <Heading level="dialog" id={modalTitleId}>
                Create Personal API Token
              </Heading>
              <p id={modalDescId} className="mt-1 text-xs text-on-surface-variant">
                Mint a scoped ML-DSA-65 bearer token. The secret is shown once.
              </p>
            </div>
            <button
              type="button"
              aria-label="Close modal"
              onClick={closeCreateDialog}
              disabled={createToken.isPending}
              className="rounded-full p-1.5 text-on-surface-variant hover:bg-surface-container-low hover:text-on-surface transition-colors disabled:opacity-50"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        }
        bodyClassName="p-6 space-y-5"
        footer={
          <div className="flex items-center justify-end gap-2.5 border-t border-outline-variant bg-surface-container-low/50 px-6 py-4">
            <OutlinedButton onClick={closeCreateDialog} disabled={createToken.isPending}>
              Cancel
            </OutlinedButton>
            <ActionButton type="submit" pending={createToken.isPending} pendingLabel="Creating…">
              Create token
            </ActionButton>
          </div>
        }
      >
        <FormErrorSummary error={formError} />

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="sm:col-span-2">
            <FormField
              id="api-token-name"
              label="Token name"
              labelClassName="block text-xs font-semibold text-on-surface"
              hint="Use a descriptive label to identify where this token is deployed (max 80 chars)."
              error={tokenNameError}
              className="space-y-1.5"
            >
              {(controlProps) => (
                <TextInput
                  ref={nameInputRef}
                  {...controlProps}
                  type="text"
                  required
                  maxLength={80}
                  placeholder="e.g. worker-local-1"
                  value={tokenName}
                  onChange={(e) => {
                    setTokenName(e.target.value);
                    if (tokenNameError) setTokenNameError(null);
                  }}
                  disabled={createToken.isPending}
                  className="w-full rounded-lg px-3 py-2 text-sm"
                />
              )}
            </FormField>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="api-token-ttl" className="block text-xs font-semibold text-on-surface">
              Expiration
            </label>
            <Select
              id="api-token-ttl"
              value={expiresInDays}
              onChange={(e) =>
                setExpiresInDays(Number(e.target.value) as (typeof TTL_PRESETS)[number]['days'])
              }
              disabled={createToken.isPending}
              className="w-full rounded-lg px-3 py-2 text-sm"
            >
              {TTL_PRESETS.map((preset) => (
                <option key={preset.days} value={preset.days}>
                  {preset.label}
                </option>
              ))}
            </Select>
          </div>
        </div>

        <CheckboxGroup
          ref={scopesGroupRef}
          legend="Permission scopes"
          legendClassName="text-xs font-semibold text-on-surface"
          className="space-y-3"
          disabled={createToken.isPending}
          error={scopesError}
          errorId={scopesErrorId}
          errorPlacement="top"
          errorClassName="mt-0!"
          header={
            <>
              <p className="text-xs text-on-surface-variant">
                {selectedScopes.length} {selectedScopes.length === 1 ? 'scope' : 'scopes'} selected
              </p>

              {user.permissions.length > 0 && (
                <div
                  className="flex flex-wrap items-center gap-2"
                  role="group"
                  aria-label="Scope presets"
                >
                  <SoftDisabledButton
                    type="button"
                    aria-pressed={activePreset === 'worker'}
                    disabled={workerPresetScopes.length === 0}
                    pending={createToken.isPending}
                    disabledReason={
                      workerPresetScopes.length === 0
                        ? 'Requires worker:execute permission (platform admin or worker service account)'
                        : undefined
                    }
                    title={
                      workerPresetScopes.length > 0
                        ? 'Select only worker:execute for unbak-worker'
                        : undefined
                    }
                    onClick={() => applyPreset('worker', workerPresetScopes)}
                    className={`rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                      activePreset === 'worker'
                        ? 'bg-primary text-on-primary'
                        : 'border border-outline bg-surface text-on-surface-variant hover:bg-surface-container-low'
                    }`}
                  >
                    Worker
                  </SoftDisabledButton>
                  <SoftDisabledButton
                    type="button"
                    aria-pressed={activePreset === 'read_only'}
                    disabled={readOnlyPresetScopes.length === 0}
                    pending={createToken.isPending}
                    disabledReason={
                      readOnlyPresetScopes.length === 0
                        ? 'No read-only permissions available on your account'
                        : undefined
                    }
                    title={
                      readOnlyPresetScopes.length > 0
                        ? 'Select read-only permissions from your account'
                        : undefined
                    }
                    onClick={() => applyPreset('read_only', readOnlyPresetScopes)}
                    className={`rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                      activePreset === 'read_only'
                        ? 'bg-primary text-on-primary'
                        : 'border border-outline bg-surface text-on-surface-variant hover:bg-surface-container-low'
                    }`}
                  >
                    Read-only
                  </SoftDisabledButton>
                  <button
                    type="button"
                    aria-pressed={activePreset === 'all'}
                    disabled={createToken.isPending}
                    onClick={() => applyPreset('all', allMyScopes)}
                    className={`rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors disabled:opacity-45 disabled:cursor-not-allowed ${
                      activePreset === 'all'
                        ? 'bg-primary text-on-primary'
                        : 'border border-outline bg-surface text-on-surface-variant hover:bg-surface-container-low'
                    }`}
                  >
                    All my permissions
                  </button>
                </div>
              )}
            </>
          }
        >
          {user.permissions.length > 0 ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 rounded-lg border border-outline-variant bg-surface-container-low/60 p-4">
              {availableDomainGroups.map(([category, items]) => (
                <fieldset key={category} className="space-y-2">
                  <legend className="text-[11px] font-semibold uppercase tracking-wider text-on-surface-variant">
                    {category}
                  </legend>
                  {items.map((item) => {
                    const checked = selectedScopes.includes(item.permission);
                    const hasCatalogLabel = item.label !== item.permission;
                    const inputId = `${modalTitleId}-scope-${item.permission}`;
                    const codeId = hasCatalogLabel ? `${inputId}-code` : undefined;
                    const riskId = item.high_risk ? `${inputId}-risk` : undefined;
                    const descriptionId = item.description ? `${inputId}-desc` : undefined;
                    const describedBy = mergeDescribedBy(codeId, riskId, descriptionId);
                    return (
                      <div
                        key={item.permission}
                        className="flex items-start gap-2.5 rounded-lg p-1.5 text-xs hover:bg-surface"
                      >
                        <Checkbox
                          id={inputId}
                          checked={checked}
                          onChange={() => toggleScope(item.permission)}
                          aria-describedby={describedBy}
                          className="mt-0.5 shrink-0"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <label
                              htmlFor={inputId}
                              className={`cursor-pointer select-none ${
                                hasCatalogLabel
                                  ? 'font-medium text-on-surface'
                                  : 'font-mono text-on-surface'
                              }`}
                            >
                              {item.label}
                            </label>
                            {hasCatalogLabel && (
                              <code
                                id={codeId}
                                className="font-mono text-[11px] text-on-surface-variant"
                              >
                                {item.permission}
                              </code>
                            )}
                            {item.high_risk && (
                              <span
                                id={riskId}
                                className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-900"
                              >
                                High risk
                              </span>
                            )}
                          </div>
                          {item.description && (
                            <p
                              id={descriptionId}
                              className="mt-0.5 text-[11px] text-on-surface-variant"
                            >
                              {item.description}
                            </p>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </fieldset>
              ))}
            </div>
          ) : (
            <p className="rounded-lg border border-outline-variant bg-surface-container-low/60 px-3.5 py-2.5 text-xs text-on-surface-variant">
              Your account currently has no effective permissions. This token will inherit any
              permissions granted to your account later.
            </p>
          )}
        </CheckboxGroup>
      </ModalDialog>
    </div>
  );
}
