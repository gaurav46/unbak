import { useMemo, useRef, useState, type RefObject } from 'react';
import {
  Check,
  CircleX,
  Clock,
  Copy,
  LinkHorizontal,
  Mail,
  RefreshCw,
  TriangleExclamationPoint,
  X,
} from 'lucide-react';
import type { InvitationDeliveryStatus, UserInvitation } from '../../api/types';
import { OutlinedButton, TextInput } from '../../components/FormControls';
import { InlineConfirmAction } from '../../components/InlineConfirmAction';
import { useLiveAnnounce } from '../../context/LiveAnnouncerContext';
import { formatRoleLabel } from '../../context/SessionContext';
import { formatRowActionLabel } from '../../lib/format';
import { useDismissFocusRestore } from '../../lib/useDismissFocusRestore';

function deliveryBadgeMeta(status: InvitationDeliveryStatus): {
  label: string;
  className: string;
} {
  switch (status) {
    case 'email_sent':
      return {
        label: 'Email sent',
        className: 'bg-emerald-50 text-emerald-800 border border-emerald-200',
      };
    case 'manual_link':
      return {
        label: 'Manual link',
        className: 'bg-amber-50 text-amber-900 border border-amber-200',
      };
    case 'email_failed':
      return {
        label: 'Delivery failed',
        className: 'bg-rose-50 text-rose-800 border border-rose-200',
      };
  }
}

function formatExpiryRelative(expiresAt: string, nowMs: number): string {
  const diffMs = Date.parse(expiresAt) - nowMs;
  if (!Number.isFinite(diffMs) || diffMs <= 0) return 'Expired';
  const totalMinutes = Math.floor(diffMs / 60_000);
  if (totalMinutes < 60) return `Expires in ${Math.max(1, totalMinutes)}m`;
  const totalHours = Math.round(totalMinutes / 60);
  return `Expires in ${totalHours}h`;
}

export interface FreshInviteLink {
  invitationId: string;
  email: string;
  displayName: string;
  deliveryStatus: InvitationDeliveryStatus;
  deliveryError: string | null;
  invitePath: string;
}

export interface PendingInvitationsCardProps {
  invitations: readonly UserInvitation[];
  smtpConfigured: boolean;
  requireSsoAuth?: boolean;
  freshLinksById: Readonly<Record<string, string>>;
  latestFreshLink: FreshInviteLink | null;
  onDismissFreshLink: () => void;
  resendingIds: ReadonlySet<string>;
  revokingIds: ReadonlySet<string>;
  onResend: (invitation: UserInvitation) => Promise<void>;
  onRevoke: (invitation: UserInvitation) => Promise<void>;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
}

export function PendingInvitationsCard({
  invitations,
  smtpConfigured,
  requireSsoAuth = false,
  freshLinksById,
  latestFreshLink,
  onDismissFreshLink,
  resendingIds,
  revokingIds,
  onResend,
  onRevoke,
  fallbackFocusRef,
}: PendingInvitationsCardProps) {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copyFailedKey, setCopyFailedKey] = useState<string | null>(null);
  const [confirmingRevokeIds, setConfirmingRevokeIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [nowMs] = useState(() => Date.now());
  const announce = useLiveAnnounce();
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const armFreshLinkDismissFocus = useDismissFocusRestore({
    isVisible: Boolean(latestFreshLink),
    returnFocusRef: headingRef,
    restoreOnUnmount: true,
  });

  const visibleInvitations = useMemo(() => {
    const active = invitations.filter(
      (inv) => inv.status === 'pending' || inv.status === 'expired',
    );
    return [...active].sort((a, b) => {
      if (a.status === b.status) return 0;
      return a.status === 'pending' ? -1 : 1;
    });
  }, [invitations]);

  const pendingCount = useMemo(
    () => visibleInvitations.filter((inv) => inv.status === 'pending').length,
    [visibleInvitations],
  );
  const expiredCount = visibleInvitations.length - pendingCount;

  const statusSummaryLabel = useMemo(() => {
    const parts: string[] = [];
    if (pendingCount > 0) parts.push(`${pendingCount} pending`);
    if (expiredCount > 0) parts.push(`${expiredCount} expired`);
    return parts.join(' · ');
  }, [pendingCount, expiredCount]);

  const setRowConfirmingRevoke = (invitationId: string, confirming: boolean) => {
    setConfirmingRevokeIds((prev) => {
      const next = new Set(prev);
      if (confirming) {
        next.add(invitationId);
      } else {
        next.delete(invitationId);
      }
      return next;
    });
  };

  const copyAbsoluteUrl = async (invitationId: string, invitePath: string, email?: string) => {
    const fullUrl = `${window.location.origin}${invitePath}`;
    const failureKey = `${invitationId}:${invitePath}`;
    if (!navigator.clipboard?.writeText) {
      setCopiedId(null);
      setCopyFailedKey(failureKey);
      announce(
        email
          ? `Unable to copy activation link for ${email}. Copy the link manually.`
          : 'Unable to copy activation link. Copy the link manually.',
      );
      return;
    }
    try {
      await navigator.clipboard.writeText(fullUrl);
      setCopyFailedKey((prev) => (prev === failureKey ? null : prev));
      setCopiedId(invitationId);
      announce(
        email
          ? `Copied activation link for ${email} to clipboard.`
          : 'Copied activation link to clipboard.',
      );
      setTimeout(() => {
        setCopiedId((prev) => (prev === invitationId ? null : prev));
      }, 2500);
    } catch {
      setCopiedId(null);
      setCopyFailedKey(failureKey);
      announce(
        email
          ? `Unable to copy activation link for ${email}. Copy the link manually.`
          : 'Unable to copy activation link. Copy the link manually.',
      );
    }
  };

  if (visibleInvitations.length === 0 && !latestFreshLink) {
    return null;
  }

  const latestFreshUrl = latestFreshLink
    ? `${window.location.origin}${latestFreshLink.invitePath}`
    : null;
  const latestFreshCopyFailed =
    latestFreshLink !== null &&
    copyFailedKey === `${latestFreshLink.invitationId}:${latestFreshLink.invitePath}`;

  return (
    <section
      aria-label="Invitations"
      className="rounded-xl border border-outline bg-white overflow-hidden"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-3 bg-slate-50/70">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Mail className="h-4 w-4 text-indigo-600 shrink-0" aria-hidden="true" />
            <h3
              ref={headingRef}
              tabIndex={-1}
              className="focus-ring-visible rounded text-sm font-semibold text-slate-900"
            >
              Invitations
            </h3>
            {statusSummaryLabel && (
              <span className="rounded-full bg-indigo-50 border border-indigo-200 px-2.5 py-0.5 text-xs font-semibold text-indigo-800">
                {statusSummaryLabel}
              </span>
            )}
          </div>
          <p className="mt-0.5 text-xs text-slate-600">
            {requireSsoAuth
              ? 'SSO authentication is required · Local invitation resends are disabled; legacy pending invitations can still be revoked'
              : smtpConfigured
                ? 'Email invites expire after 72 hours · SMTP relay active'
                : 'Workspace SMTP is not configured · Share one-time manual activation links'}
          </p>
        </div>
      </div>

      {latestFreshLink && latestFreshUrl && (
        <div
          data-testid="fresh-invite-link-banner"
          className={`border-b px-4 py-3 text-xs space-y-2 ${
            latestFreshLink.deliveryStatus === 'email_failed'
              ? 'border-rose-200 bg-rose-50/80 text-rose-900'
              : latestFreshLink.deliveryStatus === 'manual_link'
                ? 'border-amber-200 bg-amber-50/80 text-amber-950'
                : 'border-emerald-200 bg-emerald-50/80 text-emerald-950'
          }`}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-2 min-w-0">
              {latestFreshLink.deliveryStatus === 'email_failed' ? (
                <TriangleExclamationPoint
                  className="mt-0.5 h-4 w-4 shrink-0 text-rose-700"
                  aria-hidden="true"
                />
              ) : (
                <LinkHorizontal
                  className="mt-0.5 h-4 w-4 shrink-0 text-indigo-700"
                  aria-hidden="true"
                />
              )}
              <div className="min-w-0 space-y-0.5">
                <div className="font-semibold">
                  {latestFreshLink.deliveryStatus === 'email_sent'
                    ? `Invitation email sent to ${latestFreshLink.email}`
                    : latestFreshLink.deliveryStatus === 'email_failed'
                      ? `SMTP delivery failed for ${latestFreshLink.email} — share this one-time link manually`
                      : `One-time activation link ready for ${latestFreshLink.displayName} (${latestFreshLink.email})`}
                </div>
                {latestFreshLink.deliveryError && (
                  <div className="text-[11px] text-rose-800">{latestFreshLink.deliveryError}</div>
                )}
                <div className="text-[11px] opacity-90">
                  This activation link is shown only once and cannot be retrieved after leaving this
                  page.
                </div>
              </div>
            </div>
            <button
              type="button"
              aria-label="Dismiss activation link banner"
              onClick={() => {
                armFreshLinkDismissFocus();
                setCopyFailedKey(null);
                onDismissFreshLink();
              }}
              className="focus-ring-visible rounded-md p-1 hover:bg-slate-900/10 shrink-0"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <TextInput
              type="text"
              readOnly
              aria-label="One-time activation link"
              value={latestFreshUrl}
              onClick={(e) => e.currentTarget.select()}
              onFocus={(e) => e.currentTarget.select()}
              className="focus-ring-visible flex-1 min-w-0 rounded-md px-2.5 py-1.5 font-mono text-xs text-slate-800"
            />
            <OutlinedButton
              type="button"
              onClick={() =>
                void copyAbsoluteUrl(
                  latestFreshLink.invitationId,
                  latestFreshLink.invitePath,
                  latestFreshLink.email,
                )
              }
              className="shrink-0"
            >
              {copiedId === latestFreshLink.invitationId ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
                  <span>Copied</span>
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Copy link</span>
                </>
              )}
            </OutlinedButton>
          </div>

          {latestFreshCopyFailed && (
            <p role="alert" className="flex items-center gap-1.5 text-xs font-medium text-rose-700">
              <TriangleExclamationPoint className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>Clipboard blocked. Select and copy the link above.</span>
            </p>
          )}
        </div>
      )}

      {visibleInvitations.length > 0 && (
        <ul className="divide-y divide-slate-200">
          {visibleInvitations.map((inv) => {
            const isExpired = inv.status === 'expired';
            const badge = deliveryBadgeMeta(inv.delivery_status);
            const freshPath = freshLinksById[inv.id];
            const isResending = resendingIds.has(inv.id);
            const isRevoking = revokingIds.has(inv.id);
            const isBusy = isResending || isRevoking;
            const isConfirmingRevoke = confirmingRevokeIds.has(inv.id);
            const rowCopyFailed =
              !isExpired &&
              Boolean(freshPath) &&
              copyFailedKey === `${inv.id}:${freshPath}` &&
              latestFreshLink?.invitationId !== inv.id;

            return (
              <li
                key={inv.id}
                aria-label={`${isExpired ? 'Expired' : 'Pending'} invitation for ${inv.email}`}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold text-slate-900">{inv.display_name}</span>
                    <span className="text-xs text-slate-600 wrap-break-word">{inv.email}</span>
                    <span className="font-mono text-[11px] text-slate-600">@{inv.username}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {inv.roles.map((r) => (
                      <span
                        key={r}
                        className="rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] font-medium text-slate-700"
                      >
                        {formatRoleLabel(r)}
                      </span>
                    ))}
                    {isExpired ? (
                      <span className="rounded-full bg-rose-50 text-rose-800 border border-rose-200 px-2 py-0.5 text-[11px] font-semibold">
                        Expired
                      </span>
                    ) : (
                      <span
                        className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${badge.className}`}
                      >
                        {badge.label}
                      </span>
                    )}
                    <span className="inline-flex items-center gap-1 text-[11px] text-slate-600">
                      <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
                      {isExpired ? 'Expired' : formatExpiryRelative(inv.expires_at, nowMs)}
                    </span>
                  </div>
                  {inv.delivery_error && (
                    <p className="flex items-start gap-1.5 text-xs text-rose-800 wrap-break-word">
                      <TriangleExclamationPoint
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-700"
                        aria-hidden="true"
                      />
                      <span>{inv.delivery_error}</span>
                    </p>
                  )}
                  {rowCopyFailed && freshPath && (
                    <div className="pt-1.5 space-y-1.5">
                      <TextInput
                        type="text"
                        readOnly
                        aria-label={`Activation link for ${inv.email}`}
                        value={`${window.location.origin}${freshPath}`}
                        onClick={(e) => e.currentTarget.select()}
                        onFocus={(e) => e.currentTarget.select()}
                        className="focus-ring-visible w-full rounded-md px-2.5 py-1 font-mono text-xs text-slate-800"
                      />
                      <p
                        role="alert"
                        className="flex items-center gap-1.5 text-xs font-medium text-rose-700"
                      >
                        <TriangleExclamationPoint
                          className="h-3.5 w-3.5 shrink-0"
                          aria-hidden="true"
                        />
                        <span>Clipboard blocked. Select and copy the link above.</span>
                      </p>
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {!isConfirmingRevoke &&
                    !isExpired &&
                    freshPath &&
                    (() => {
                      const isCopied = copiedId === inv.id;
                      const copyLinkLabel = isCopied ? 'Copied' : 'Copy link';
                      return (
                        <OutlinedButton
                          type="button"
                          aria-label={formatRowActionLabel(copyLinkLabel, inv.email)}
                          disabled={isBusy}
                          onClick={() => void copyAbsoluteUrl(inv.id, freshPath, inv.email)}
                          size="sm"
                        >
                          {isCopied ? (
                            <>
                              <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
                              <span>{copyLinkLabel}</span>
                            </>
                          ) : (
                            <>
                              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>{copyLinkLabel}</span>
                            </>
                          )}
                        </OutlinedButton>
                      );
                    })()}
                  {!isConfirmingRevoke &&
                    (() => {
                      const resendLabel = 'Resend';
                      const resendingLabel = 'Resending…';
                      return (
                        <OutlinedButton
                          type="button"
                          pending={isResending}
                          disabled={isRevoking || requireSsoAuth}
                          disabledReason={
                            requireSsoAuth
                              ? 'Invitation resends are disabled because SSO authentication is required.'
                              : undefined
                          }
                          aria-label={formatRowActionLabel(resendLabel, inv.email)}
                          pendingAriaLabel={formatRowActionLabel(resendingLabel, inv.email)}
                          onClick={() => {
                            if (requireSsoAuth) return;
                            void onResend(inv);
                          }}
                          size="sm"
                        >
                          <RefreshCw
                            className={`h-3.5 w-3.5 ${isResending ? 'animate-spin' : ''}`}
                            aria-hidden="true"
                          />
                          <span>{isResending ? resendingLabel : resendLabel}</span>
                        </OutlinedButton>
                      );
                    })()}
                  {(() => {
                    const revokeTriggerLabel = 'Revoke';
                    const revokeConfirmLabel = 'Confirm revoke';
                    const revokePendingLabel = 'Revoking…';
                    return (
                      <InlineConfirmAction
                        confirming={isConfirmingRevoke}
                        onConfirmingChange={(next) => setRowConfirmingRevoke(inv.id, next)}
                        triggerLabel={revokeTriggerLabel}
                        triggerAriaLabel={formatRowActionLabel(revokeTriggerLabel, inv.email)}
                        triggerIcon={<CircleX className="h-3.5 w-3.5" aria-hidden="true" />}
                        triggerDisabled={isBusy}
                        confirmLabel={revokeConfirmLabel}
                        confirmAriaLabel={formatRowActionLabel(revokeConfirmLabel, inv.email)}
                        confirmPendingLabel={revokePendingLabel}
                        confirmPendingAriaLabel={formatRowActionLabel(
                          revokePendingLabel,
                          inv.email,
                        )}
                        cancelLabel="Cancel"
                        confirmGroupLabel={`Confirm revoke invitation for ${inv.email}`}
                        confirmSummary={
                          <span className="pl-1 text-xs font-medium text-slate-700">
                            Revoke invitation?
                          </span>
                        }
                        pending={isRevoking}
                        onConfirm={async () => {
                          await onRevoke(inv);
                          setRowConfirmingRevoke(inv.id, false);
                        }}
                        fallbackFocusRef={fallbackFocusRef}
                        triggerClassName="focus-ring-visible inline-flex items-center gap-1.5 rounded-lg border border-outline bg-white px-2.5 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-45"
                        confirmGroupClassName="inline-flex flex-wrap items-center gap-2 rounded-full border border-slate-200 bg-slate-50 px-2.5 py-1"
                        confirmClassName="focus-ring-visible min-h-8 rounded-full bg-rose-600 px-3 py-1 text-xs font-semibold text-white hover:bg-rose-700 disabled:opacity-50"
                        cancelClassName="focus-ring-visible min-h-8 rounded-full border border-outline bg-white px-3 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                      />
                    );
                  })()}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
