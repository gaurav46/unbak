import {
  Ban,
  CircleCheck,
  CircleX,
  Clock,
  FileExclamationPoint,
  KeyRound,
  Lock,
  type LucideIcon,
  Play,
  ShieldCheck,
  ShieldExclamationPoint,
  Sparkles,
  TriangleExclamationPoint,
} from 'lucide-react';
import type {
  ClassificationLabel,
  PolicyVersionState,
  PostJobScriptStatus,
  RunStatus,
  SuggestionStatus,
} from '../api/types';
import { formatClassificationLabel } from '../lib/presentation';

type Tone = 'emerald' | 'amber' | 'rose' | 'indigo' | 'slate' | 'sky';

// Material 3 tonal chips: container fill with its on-container text (see `src/index.css`).
const TONE_CLASSES: Record<Tone, string> = {
  emerald: 'bg-emerald-100 text-emerald-900',
  amber: 'bg-amber-100 text-amber-900',
  rose: 'bg-rose-100 text-rose-900',
  indigo: 'bg-indigo-100 text-indigo-900',
  slate: 'bg-slate-100 text-slate-700',
  sky: 'bg-sky-50 text-sky-800',
};

function Badge({ tone, icon: Icon, children }: { tone: Tone; icon: LucideIcon; children: string }) {
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-xs font-semibold ${TONE_CLASSES[tone]}`}
    >
      <Icon className="h-3 w-3 shrink-0" aria-hidden="true" />
      {children}
    </span>
  );
}

const CLASSIFICATION_STYLE: Record<ClassificationLabel, [Tone, LucideIcon]> = {
  'phi.direct': ['rose', ShieldExclamationPoint],
  'phi.quasi': ['amber', TriangleExclamationPoint],
  secret: ['rose', KeyRound],
  free_text_possible_phi: ['amber', FileExclamationPoint],
  pii: ['indigo', Lock],
  confidential: ['sky', Lock],
  public: ['emerald', ShieldCheck],
};

function isKnownLabel(label: string): label is ClassificationLabel {
  return Object.hasOwn(CLASSIFICATION_STYLE, label);
}

/** Accepts any string because catalog columns carry the label as free text. */
export function ClassificationBadge({ label }: { label: string | null | undefined }) {
  const displayLabel = formatClassificationLabel(label);
  if (!label) {
    return (
      <Badge tone="slate" icon={FileExclamationPoint}>
        {displayLabel}
      </Badge>
    );
  }
  const [tone, icon] = isKnownLabel(label)
    ? CLASSIFICATION_STYLE[label]
    : (['slate', Lock] as const);
  return (
    <Badge tone={tone} icon={icon}>
      {displayLabel}
    </Badge>
  );
}

const POLICY_STATE_STYLE: Record<PolicyVersionState, [Tone, LucideIcon, string]> = {
  draft: ['sky', FileExclamationPoint, 'Draft'],
  in_review: ['amber', Clock, 'In Review'],
  approved: ['emerald', CircleCheck, 'Approved'],
  rejected: ['rose', CircleX, 'Rejected'],
  retired: ['slate', Ban, 'Retired'],
};

export function PolicyStateBadge({ state }: { state: PolicyVersionState }) {
  const [tone, icon, text] = POLICY_STATE_STYLE[state];
  return (
    <Badge tone={tone} icon={icon}>
      {text}
    </Badge>
  );
}

const RUN_STATUS_STYLE: Record<RunStatus, [Tone, LucideIcon, string]> = {
  planned: ['slate', Clock, 'Planned'],
  running: ['indigo', Play, 'Running'],
  committing: ['indigo', Play, 'Committing'],
  post_job: ['sky', Play, 'Post-Job SQL'],
  committed: ['emerald', CircleCheck, 'Committed'],
  failed: ['rose', CircleX, 'Failed'],
  aborted: ['slate', Ban, 'Aborted'],
};

export function RunStatusBadge({ status }: { status: RunStatus }) {
  const [tone, icon, text] = RUN_STATUS_STYLE[status];
  return (
    <Badge tone={tone} icon={icon}>
      {text}
    </Badge>
  );
}

const POST_JOB_STATUS_STYLE: Record<PostJobScriptStatus, [Tone, LucideIcon, string]> = {
  pending: ['slate', Clock, 'Pending'],
  running: ['sky', Play, 'Running'],
  succeeded: ['emerald', CircleCheck, 'Succeeded'],
  warned: ['amber', TriangleExclamationPoint, 'Warned'],
  failed: ['rose', CircleX, 'Failed'],
  skipped: ['slate', Ban, 'Skipped'],
};

export function PostJobScriptStatusBadge({ status }: { status: PostJobScriptStatus }) {
  const [tone, icon, text] = POST_JOB_STATUS_STYLE[status];
  return (
    <Badge tone={tone} icon={icon}>
      {text}
    </Badge>
  );
}

const SUGGESTION_STATUS_STYLE: Record<SuggestionStatus, [Tone, LucideIcon, string]> = {
  pending: ['amber', Clock, 'pending'],
  accepted: ['emerald', CircleCheck, 'accepted'],
  rejected: ['rose', CircleX, 'rejected'],
  overridden: ['indigo', ShieldCheck, 'overridden'],
};

export function SuggestionStatusBadge({ status }: { status: SuggestionStatus }) {
  const [tone, icon, text] = SUGGESTION_STATUS_STYLE[status];
  return (
    <Badge tone={tone} icon={icon}>
      {text}
    </Badge>
  );
}

/** Tonal pill badge marking synthetic sample dataset records across Connections, Catalog, and Classification screens. */
export function SampleBadge() {
  return (
    <span
      data-testid="sample-badge"
      className="inline-flex items-center gap-1 rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-[11px] font-semibold text-sky-800 shrink-0"
    >
      <Sparkles className="h-3 w-3 shrink-0" aria-hidden="true" />
      Sample
    </span>
  );
}
