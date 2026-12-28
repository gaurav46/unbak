import { ArrowRight, Check, ChevronRight } from 'lucide-react';
import {
  GOVERNANCE_STAGES,
  type GovernanceStageCompletion,
  type GovernanceStageId,
} from '../lib/governanceStages';
import { ActionButton } from './FormControls';
import { ScrollableRegion } from './ScrollableRegion';
import { StepStatusIndicator } from './StepStatusIndicator';

interface StageHandoffAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  disabledReason?: string;
  title?: string;
  ariaLabel?: string;
}

export interface StageHandoffBarProps {
  activeStage: GovernanceStageId;
  /** Workspace-driven completion booleans per stage; defaults to all incomplete when omitted. */
  completedStages?: Partial<GovernanceStageCompletion>;
  /** Navigates to a non-active governance stage when clicked. */
  onSelectStage?: (stage: GovernanceStageId) => void;
  action?: StageHandoffAction;
  className?: string;
}

/**
 * Shared compact 6-stage governance workflow bar rendered above main content on all six
 * governance screens. Shows workspace-driven completion state, clickable stage navigation, a
 * progress summary, and one contextual next-step button.
 */
export function StageHandoffBar({
  activeStage,
  completedStages,
  onSelectStage,
  action,
  className,
}: StageHandoffBarProps) {
  const completedCount = GOVERNANCE_STAGES.filter((stage) =>
    Boolean(completedStages?.[stage.id]),
  ).length;

  return (
    <section
      aria-label="Governance workflow"
      data-testid="stage-handoff-bar"
      className={`rounded-xl border border-slate-200 bg-white px-4 py-2.5 shadow-xs flex flex-wrap sm:flex-nowrap items-center justify-between gap-2.5 print:hidden ${className ?? ''}`}
    >
      <ScrollableRegion ariaLabel="Governance workflow stages" className="min-w-0 flex-1">
        <ol
          aria-label="Governance workflow stages"
          className="relative flex items-center gap-1.5 sm:gap-2 text-xs whitespace-nowrap"
        >
          {GOVERNANCE_STAGES.map((stage, index) => {
            const isActive = stage.id === activeStage;
            const isCompleted = Boolean(completedStages?.[stage.id]);
            const stageStatus = isCompleted ? 'complete' : 'incomplete';

            return (
              <li
                key={stage.id}
                className="relative inline-flex items-center gap-1.5 sm:gap-2 shrink-0"
              >
                {index > 0 && (
                  <ChevronRight
                    className="h-3.5 w-3.5 text-slate-400 shrink-0"
                    aria-hidden="true"
                  />
                )}
                {isActive ? (
                  <span
                    aria-current="step"
                    data-stage-id={stage.id}
                    data-stage-status={stageStatus}
                    className="inline-flex items-center gap-1.5 rounded-full bg-indigo-100 px-2.5 py-0.5 font-semibold text-indigo-800"
                  >
                    {isCompleted ? (
                      <Check className="h-3.5 w-3.5 text-indigo-600 shrink-0" aria-hidden="true" />
                    ) : (
                      <span
                        className="h-1.5 w-1.5 rounded-full bg-indigo-600 shrink-0"
                        aria-hidden="true"
                      />
                    )}
                    {stage.label}
                    <StepStatusIndicator
                      status={stageStatus}
                      label={stageStatus}
                      prefix=", "
                      showVisual={false}
                    />
                  </span>
                ) : onSelectStage ? (
                  <button
                    type="button"
                    onClick={() => onSelectStage(stage.id)}
                    data-stage-id={stage.id}
                    data-stage-status={stageStatus}
                    className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 font-medium transition-colors hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 ${
                      isCompleted ? 'text-slate-700' : 'text-slate-500'
                    }`}
                  >
                    {isCompleted ? (
                      <Check className="h-3.5 w-3.5 text-indigo-600 shrink-0" aria-hidden="true" />
                    ) : (
                      <span
                        aria-hidden="true"
                        className="inline-flex h-4 w-4 items-center justify-center rounded-full border border-slate-300 text-[10px] font-medium text-slate-500 shrink-0"
                      >
                        {index + 1}
                      </span>
                    )}
                    <span>{stage.label}</span>
                    <StepStatusIndicator
                      status={stageStatus}
                      label={stageStatus}
                      prefix=", "
                      showVisual={false}
                    />
                  </button>
                ) : (
                  <span
                    data-stage-id={stage.id}
                    data-stage-status={stageStatus}
                    className={`inline-flex items-center gap-1.5 font-medium ${
                      isCompleted ? 'text-slate-600' : 'text-slate-500'
                    }`}
                  >
                    {isCompleted ? (
                      <Check className="h-3.5 w-3.5 text-indigo-600 shrink-0" aria-hidden="true" />
                    ) : (
                      <span
                        aria-hidden="true"
                        className="inline-flex h-4 w-4 items-center justify-center rounded-full border border-slate-300 text-[10px] font-medium text-slate-500 shrink-0"
                      >
                        {index + 1}
                      </span>
                    )}
                    <span>{stage.label}</span>
                    <StepStatusIndicator
                      status={stageStatus}
                      label={stageStatus}
                      prefix=", "
                      showVisual={false}
                    />
                  </span>
                )}
              </li>
            );
          })}
        </ol>
      </ScrollableRegion>

      <div className="flex items-center gap-3 shrink-0">
        <span
          data-testid="stage-handoff-summary"
          className="text-xs font-medium text-slate-500 whitespace-nowrap"
        >
          {completedCount} of {GOVERNANCE_STAGES.length} complete
        </span>
        {action && (
          <ActionButton
            tone="primary"
            size="sm"
            onClick={action.onClick}
            disabled={action.disabled}
            disabledReason={action.disabledReason}
            title={action.title}
            aria-label={action.ariaLabel}
            data-testid="stage-handoff-action"
            className="whitespace-nowrap shrink-0"
          >
            <span className="inline-flex items-center gap-1.5">
              <span>{action.label}</span>
              <ArrowRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            </span>
          </ActionButton>
        )}
      </div>
    </section>
  );
}
