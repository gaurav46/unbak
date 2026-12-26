import { useEffect, useId, useRef } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import type { PublicAuthRoute } from '../lib/router';
import { ActionButton, OutlinedButton } from './FormControls';
import { ModalDialog } from './ModalDialog';

interface ActiveSessionConflictDialogProps {
  open: boolean;
  username: string;
  routeKind: NonNullable<PublicAuthRoute>['kind'];
  onStaySignedIn: () => void;
  onSignOutAndContinue: () => void;
}

export function ActiveSessionConflictDialog({
  open,
  username,
  routeKind,
  onStaySignedIn,
  onSignOutAndContinue,
}: ActiveSessionConflictDialogProps) {
  const titleId = useId();
  const descriptionId = useId();
  const stayButtonRef = useRef<HTMLButtonElement | null>(null);
  const shouldRestoreFocusRef = useRef(true);
  const announce = useLiveAnnounce();

  const linkPhrase = routeKind === 'invite' ? 'account invitation link' : 'password reset link';
  const calloutTitle = routeKind === 'invite' ? 'Account invitation link' : 'Password reset link';

  useEffect(() => {
    if (!open) return;
    announce(
      `You are already signed in as @${username}. Opening this ${linkPhrase} requires signing out of your active session first.`,
    );
  }, [announce, linkPhrase, open, username]);

  const handleStaySignedIn = () => {
    shouldRestoreFocusRef.current = true;
    onStaySignedIn();
  };

  const handleSignOutAndContinue = () => {
    shouldRestoreFocusRef.current = false;
    onSignOutAndContinue();
  };

  return (
    <ModalDialog
      open={open}
      onClose={handleStaySignedIn}
      labelledBy={titleId}
      describedBy={descriptionId}
      initialFocusRef={stayButtonRef}
      restoreFocusRef={shouldRestoreFocusRef}
      className="relative max-h-[calc(100dvh-2rem)] w-full max-w-[460px] overflow-y-auto rounded-2xl border border-slate-200 bg-white p-6 shadow-2xl"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-amber-200 bg-amber-50 text-amber-600">
            <AlertTriangle className="h-5 w-5" aria-hidden="true" />
          </div>
          <h2 id={titleId} className="text-base font-semibold text-slate-900">
            You are already signed in
          </h2>
        </div>
        <button
          type="button"
          aria-label="Close dialog"
          onClick={handleStaySignedIn}
          className="focus-ring-visible rounded-lg p-1 text-slate-400 transition-colors hover:text-slate-600"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>

      <p id={descriptionId} className="mt-3.5 text-sm leading-relaxed text-slate-600">
        You are currently signed in as{' '}
        <span className="font-semibold text-slate-800 wrap-anywhere">@{username}</span>. Opening
        this {linkPhrase} requires signing out of your active session first.
      </p>

      <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50 p-3.5">
        <p className="text-xs font-semibold text-slate-800">{calloutTitle}</p>
        <p className="mt-1 text-xs text-slate-500">
          Your current console tab will stay intact if you choose to stay signed in.
        </p>
      </div>

      <div className="mt-6 flex flex-wrap items-center justify-end gap-2.5">
        <OutlinedButton
          ref={stayButtonRef}
          onClick={handleStaySignedIn}
          className="rounded-full px-4 py-2 text-xs font-semibold"
        >
          Stay signed in
        </OutlinedButton>
        <ActionButton
          tone="primary"
          onClick={handleSignOutAndContinue}
          className="rounded-full px-4 py-2 text-xs font-semibold shadow-sm"
        >
          Sign out and continue
        </ActionButton>
      </div>
    </ModalDialog>
  );
}
