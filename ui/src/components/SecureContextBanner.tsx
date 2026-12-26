import { TriangleExclamationPoint } from 'lucide-react';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useCopyFeedback } from '../lib/useCopyFeedback';
import { Heading } from './FormControls';

export const SSH_TUNNEL_COMMAND = 'ssh -L 5173:localhost:5173 <host>';

export interface SecureContextBannerProps {
  /** Accessible label for the wrapping status region. */
  ariaLabel?: string;
}

/**
 * Accessible amber blocker banner shown when browser Web Crypto (`crypto.subtle`) is unavailable
 * (typically when the console is opened over non-localhost HTTP).
 */
export function SecureContextBanner({
  ariaLabel = 'Sign-in security status',
}: SecureContextBannerProps) {
  const announce = useLiveAnnounce();
  const { status: copyState, copy } = useCopyFeedback({
    resetMs: 1500,
    allowExecCommandFallback: true,
    resetStatusOnTimeout: true,
    onSuccess: () => announce('SSH tunnel command copied to clipboard.'),
    onError: () => announce('Failed to copy SSH tunnel command to clipboard.'),
  });

  const handleCopy = () => copy(SSH_TUNNEL_COMMAND);

  return (
    <section
      aria-label={ariaLabel}
      className="space-y-2.5 rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-amber-950"
    >
      <div role="alert" className="flex items-start gap-2.5">
        <TriangleExclamationPoint
          className="mt-0.5 h-4 w-4 shrink-0 text-amber-600"
          aria-hidden="true"
        />
        <div className="min-w-0">
          <Heading level="card" className="text-amber-950">
            Secure connection required
          </Heading>
          <p className="mt-0.5 text-[11px] leading-relaxed text-amber-900">
            Browser encryption is unavailable on non-localhost HTTP. Open the console using one of
            these options:
          </p>
        </div>
      </div>

      <ol className="list-inside list-decimal space-y-1.5 rounded-lg border border-amber-200 bg-white p-2.5 text-[11px] text-slate-700">
        <li>Open this console over HTTPS</li>
        <li>
          Use{' '}
          <code className="rounded bg-amber-100 px-1 py-0.5 font-mono text-[10.5px] text-amber-950">
            http://localhost:5173
          </code>{' '}
          on the host machine
        </li>
        <li>
          Forward the port over SSH:
          <div className="mt-1.5 flex items-start justify-between gap-2 rounded-md border border-slate-200 bg-slate-100 px-2 py-1.5">
            <code className="min-w-0 flex-1 select-all whitespace-normal wrap-anywhere font-mono text-[10.5px] leading-relaxed text-slate-800">
              {SSH_TUNNEL_COMMAND}
            </code>
            <button
              type="button"
              onClick={() => void handleCopy()}
              className="inline-flex min-h-6 min-w-6 shrink-0 items-center justify-center rounded border border-outline bg-white px-2.5 py-1 text-[10px] font-medium text-slate-700 transition-colors hover:bg-slate-50 active:bg-slate-100"
            >
              {copyState === 'copied' ? 'Copied!' : copyState === 'failed' ? 'Failed' : 'Copy'}
            </button>
          </div>
        </li>
      </ol>
    </section>
  );
}
