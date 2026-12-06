import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  FileWarning,
  KeyRound,
  Lock,
  Play,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import type { ClassificationLabel, PolicyState } from '../api/types';

type Tone = 'emerald' | 'amber' | 'rose' | 'indigo' | 'slate' | 'sky';

const TONE_CLASSES: Record<Tone, string> = {
  emerald: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  amber: 'bg-amber-50 text-amber-900 border-amber-200',
  rose: 'bg-rose-50 text-rose-800 border-rose-200',
  indigo: 'bg-indigo-50 text-indigo-800 border-indigo-200',
  slate: 'bg-slate-100 text-slate-700 border-slate-200',
  sky: 'bg-sky-50 text-sky-800 border-sky-200',
};

export function ClassificationBadge({ label }: { label: ClassificationLabel }) {
  switch (label) {
    case 'phi.direct':
      return (
        <span
          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-semibold ${TONE_CLASSES.rose}`}
        >
          <ShieldAlert className="h-3 w-3 shrink-0" aria-hidden="true" />
          phi.direct
        </span>
      );
    case 'phi.quasi':
      return (
        <span
          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-semibold ${TONE_CLASSES.amber}`}
        >
          <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
          phi.quasi
        </span>
      );
    case 'secret':
      return (
        <span
          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-semibold ${TONE_CLASSES.rose}`}
        >
          <KeyRound className="h-3 w-3 shrink-0" aria-hidden="true" />
          secret
        </span>
      );
    case 'pii':
      return (
        <span
          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-semibold ${TONE_CLASSES.indigo}`}
        >
          <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
          pii
        </span>
      );
    case 'confidential':
      return (
        <span
          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium ${TONE_CLASSES.sky}`}
        >
          <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
          confidential
        </span>
      );
    case 'public':
      return (
        <span
          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium ${TONE_CLASSES.emerald}`}
        >
          <ShieldCheck className="h-3 w-3 shrink-0" aria-hidden="true" />
          public
        </span>
      );
    default:
      return (
        <span
          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium ${TONE_CLASSES.slate}`}
        >
          <FileWarning className="h-3 w-3 shrink-0" aria-hidden="true" />
          unclassified
        </span>
      );
  }
}

export function HealthBadge({ status }: { status: 'healthy' | 'degraded' | 'unreachable' }) {
  if (status === 'healthy') {
    return (
      <span
        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium ${TONE_CLASSES.emerald}`}
      >
        <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />
        Healthy
      </span>
    );
  }
  if (status === 'degraded') {
    return (
      <span
        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium ${TONE_CLASSES.amber}`}
      >
        <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
        Degraded
      </span>
    );
  }
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium ${TONE_CLASSES.rose}`}
    >
      <XCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
      Unreachable
    </span>
  );
}

export function PolicyStateBadge({ state }: { state: PolicyState }) {
  switch (state) {
    case 'approved':
      return (
        <span
          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${TONE_CLASSES.emerald}`}
        >
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Approved
        </span>
      );
    case 'in_review':
      return (
        <span
          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${TONE_CLASSES.amber}`}
        >
          <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          In Review
        </span>
      );
    case 'draft':
      return (
        <span
          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${TONE_CLASSES.sky}`}
        >
          <FileWarning className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Draft
        </span>
      );
    default:
      return (
        <span
          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${TONE_CLASSES.slate}`}
        >
          <XCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Retired
        </span>
      );
  }
}

export function RunStatusBadge({
  status,
}: {
  status: 'queued' | 'planning' | 'running' | 'committing' | 'succeeded' | 'failed';
}) {
  switch (status) {
    case 'succeeded':
      return (
        <span
          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${TONE_CLASSES.emerald}`}
        >
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Succeeded
        </span>
      );
    case 'running':
    case 'planning':
    case 'committing':
      return (
        <span
          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${TONE_CLASSES.indigo}`}
        >
          <Play className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {status.charAt(0).toUpperCase() + status.slice(1)}
        </span>
      );
    case 'failed':
      return (
        <span
          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${TONE_CLASSES.rose}`}
        >
          <XCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Failed
        </span>
      );
    default:
      return (
        <span
          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${TONE_CLASSES.slate}`}
        >
          <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Queued
        </span>
      );
  }
}
