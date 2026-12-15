import { ArrowRight, Check, ChevronRight } from 'lucide-react';
import { ScrollableRegion } from './ScrollableRegion';

export type GovernanceStageId =
  'connections' | 'catalog' | 'classifications' | 'policies' | 'approvals' | 'pipelines';

export interface StageHandoffAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
  ariaLabel?: string;
}

export interface StageHandoffBarProps {
  activeStage: GovernanceStageId;
  action?: StageHandoffAction;
  className?: string;
}

const GOVERNANCE_STAGES: readonly { id: GovernanceStageId; label: string }[] = [
  { id: 'connections', label: 'Connections' },
  { id: 'catalog', label: 'Catalog' },
  { id: 'classifications', label: 'Classification' },
  { id: 'policies', label: 'Policy' },
  { id: 'approvals', label: 'Approvals' },
  { id: 'pipelines', label: 'Pipelines' },
];

/**
 * Shared compact 6-stage governance workflow bar rendered above main content on all six
 * governance screens. Marks the active stage and provides one contextual next-step button.
 */
export function StageHandoffBar({ activeStage, action, className }: StageHandoffBarProps) {
  const activeIndex = GOVERNANCE_STAGES.findIndex((stage) => stage.id === activeStage);

  return (
    <section
      aria-label="Governance workflow"
      data-testid="stage-handoff-bar"
      className={`rounded-xl border border-slate-200 bg-white px-4 py-2.5 shadow-xs flex flex-wrap sm:flex-nowrap items-center justify-between gap-2.5 print:hidden ${className ?? ''}`}
    >
      <ScrollableRegion ariaLabel="Governance workflow stages" className="min-w-0 flex-1">
        <ol
          aria-label="Governance workflow stages"
          className="flex items-center gap-1.5 sm:gap-2 text-xs whitespace-nowrap"
        >
          {GOVERNANCE_STAGES.map((stage, index) => {
            const isCompleted = index < activeIndex;
            const isActive = index === activeIndex;
            return (
              <li key={stage.id} className="inline-flex items-center gap-1.5 sm:gap-2 shrink-0">
                {index > 0 && (
                  <ChevronRight
                    className="h-3.5 w-3.5 text-slate-400 shrink-0"
                    aria-hidden="true"
                  />
                )}
                {isActive ? (
                  <span
                    aria-current="step"
                    className="inline-flex items-center rounded-full bg-indigo-100 px-2.5 py-0.5 font-semibold text-indigo-800"
                  >
                    {stage.label}
                  </span>
                ) : isCompleted ? (
                  <span className="inline-flex items-center gap-1 font-medium text-slate-600">
                    <Check className="h-3.5 w-3.5 text-indigo-600 shrink-0" aria-hidden="true" />
                    <span>{stage.label}</span>
                  </span>
                ) : (
                  <span className="inline-flex items-center font-medium text-slate-500">
                    {stage.label}
                  </span>
                )}
              </li>
            );
          })}
        </ol>
      </ScrollableRegion>

      {action && (
        <button
          type="button"
          onClick={action.onClick}
          disabled={action.disabled}
          title={action.title}
          aria-label={action.ariaLabel}
          data-testid="stage-handoff-action"
          className="inline-flex items-center gap-1.5 rounded-full bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0"
        >
          <span>{action.label}</span>
          <ArrowRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        </button>
      )}
    </section>
  );
}
