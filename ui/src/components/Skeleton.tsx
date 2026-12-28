import type { ReactNode } from 'react';
import { getScreenMeta, type ScreenId } from '../lib/screenMeta';
import { LoadingStatus } from './LiveStatusRegion';

const CARD_TITLE_WIDTHS = ['w-48', 'w-52', 'w-44', 'w-56'] as const;
const CARD_LINE_ONE_WIDTHS = ['w-3/4', 'w-2/3', 'w-4/5', 'w-3/4'] as const;
const CARD_LINE_TWO_WIDTHS = ['w-1/2', 'w-2/5', 'w-1/2', 'w-5/12'] as const;
const TABLE_CELL_WIDTHS = ['w-36', 'w-28', 'w-20', 'w-24', 'w-16', 'w-28', 'w-20'] as const;
const LIST_TITLE_WIDTHS = ['w-2/5', 'w-1/2', 'w-1/3', 'w-3/5', 'w-2/5', 'w-1/2'] as const;
const LIST_SUBTITLE_WIDTHS = ['w-3/5', 'w-2/3', 'w-1/2', 'w-3/4', 'w-1/2', 'w-2/3'] as const;

function clampCount(value: number, fallback: number): number {
  if (!Number.isFinite(value) || value < 1) return fallback;
  return Math.floor(value);
}

function wrapWithStatus({
  bare,
  label,
  className,
  testId,
  children,
}: {
  bare: boolean;
  label: string;
  className?: string;
  testId?: string;
  children: ReactNode;
}): ReactNode {
  if (bare) {
    return (
      <div className={className} data-testid={testId} aria-hidden="true">
        {children}
      </div>
    );
  }
  return (
    <>
      <div aria-hidden="true" className={className} data-testid={testId}>
        {children}
      </div>
      <LoadingStatus className="sr-only">{label}</LoadingStatus>
    </>
  );
}

export interface SkeletonBlockProps {
  className?: string;
}

/**
 * Primitive pulsing placeholder bar using Material 3 surface tokens and
 * reduced-motion-safe animation (`motion-safe:animate-pulse`).
 */
export function SkeletonBlock({ className = 'h-4 w-full' }: SkeletonBlockProps) {
  return (
    <div
      aria-hidden="true"
      className={`rounded-md bg-surface-container-high motion-safe:animate-pulse ${className}`}
    />
  );
}

export interface SkeletonCardGridProps {
  /** Number of placeholder cards to render. Defaults to `4` (2×2 desktop grid). */
  count?: number;
  /** Number of columns on medium+ viewports. Defaults to `2`. */
  columns?: 1 | 2;
  /** Accessible status text announced to screen readers. */
  label?: string;
  /** Extra classes on the outer container. */
  className?: string;
  /** When true, omits the `LoadingStatus` wrapper for composition inside a parent status container. */
  bare?: boolean;
  /** Optional `data-testid` on the root container. */
  testId?: string;
}

/**
 * Standardized pulsing card grid matching pipeline and review card geometry.
 */
export function SkeletonCardGrid({
  count = 4,
  columns = 2,
  label = 'Loading…',
  className,
  bare = false,
  testId,
}: SkeletonCardGridProps) {
  const safeCount = clampCount(count, 4);
  const gridColsClass = columns === 1 ? 'grid-cols-1' : 'grid-cols-1 md:grid-cols-2';

  return wrapWithStatus({
    bare,
    label,
    className,
    testId,
    children: (
      <div className={`grid ${gridColsClass} gap-4`}>
        {Array.from({ length: safeCount }, (_, index) => {
          const titleWidth = CARD_TITLE_WIDTHS[index % CARD_TITLE_WIDTHS.length]!;
          const lineOneWidth = CARD_LINE_ONE_WIDTHS[index % CARD_LINE_ONE_WIDTHS.length]!;
          const lineTwoWidth = CARD_LINE_TWO_WIDTHS[index % CARD_LINE_TWO_WIDTHS.length]!;
          return (
            <div
              key={index}
              className="rounded-xl border border-slate-200 bg-white p-5 sm:p-6 flex flex-col justify-between gap-5 min-h-[188px]"
            >
              <div className="flex items-center justify-between gap-4">
                <SkeletonBlock className={`h-5 ${titleWidth} rounded-lg`} />
                <SkeletonBlock className="h-6 w-20 rounded-full shrink-0" />
              </div>
              <div className="flex flex-col gap-2.5">
                <SkeletonBlock className={`h-3.5 ${lineOneWidth} rounded-lg`} />
                <SkeletonBlock className={`h-3.5 ${lineTwoWidth} rounded-lg`} />
              </div>
              <div className="flex items-center gap-2 pt-1">
                <SkeletonBlock className="h-8 w-24 rounded-lg" />
                <SkeletonBlock className="h-8 w-28 rounded-lg" />
              </div>
            </div>
          );
        })}
      </div>
    ),
  });
}

export interface SkeletonTableRowsProps {
  /** Number of placeholder rows to render. Defaults to `5`. */
  rows?: number;
  /** Number of placeholder columns per row. Defaults to `5`. */
  columns?: number;
  /** Accessible status text announced to screen readers. */
  label?: string;
  /** Whether to render a pulsing header row above the body rows. */
  showHeader?: boolean;
  /** Whether to wrap rows in a rounded card border frame. */
  framed?: boolean;
  /** Extra classes on the outer container. */
  className?: string;
  /** When true, omits the `LoadingStatus` wrapper for composition inside a parent status container. */
  bare?: boolean;
  /** Optional `data-testid` on the root container. */
  testId?: string;
}

/**
 * Pulsing placeholder table rows reserving row height during initial data fetches.
 */
export function SkeletonTableRows({
  rows = 5,
  columns = 5,
  label = 'Loading table…',
  showHeader = false,
  framed = false,
  className,
  bare = false,
  testId,
}: SkeletonTableRowsProps) {
  const safeRows = clampCount(rows, 5);
  const safeColumns = clampCount(columns, 5);
  const frameClass = framed
    ? 'rounded-xl border border-slate-200 bg-white overflow-hidden'
    : 'w-full';

  return wrapWithStatus({
    bare,
    label,
    className,
    testId,
    children: (
      <div className={frameClass}>
        {showHeader && (
          <div className="flex items-center gap-4 border-b border-slate-200 bg-slate-50 px-4 py-3">
            {Array.from({ length: safeColumns }, (_, colIndex) => (
              <div key={colIndex} className={colIndex === 0 ? 'flex-1 min-w-0' : 'shrink-0'}>
                <SkeletonBlock
                  className={`h-3 ${TABLE_CELL_WIDTHS[colIndex % TABLE_CELL_WIDTHS.length]!}`}
                />
              </div>
            ))}
          </div>
        )}
        <div className="divide-y divide-slate-200">
          {Array.from({ length: safeRows }, (_, rowIndex) => (
            <div key={rowIndex} className="flex items-center gap-4 px-4 py-3.5 min-h-[52px]">
              {Array.from({ length: safeColumns }, (_, colIndex) => {
                const widthClass =
                  colIndex === 0
                    ? rowIndex % 2 === 0
                      ? 'w-3/4'
                      : 'w-2/3'
                    : TABLE_CELL_WIDTHS[(colIndex + rowIndex) % TABLE_CELL_WIDTHS.length]!;
                return (
                  <div key={colIndex} className={colIndex === 0 ? 'flex-1 min-w-0' : 'shrink-0'}>
                    <SkeletonBlock className={`h-3.5 ${widthClass}`} />
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    ),
  });
}

export interface SkeletonListRowsProps {
  /** Number of placeholder list items to render. Defaults to `4`. */
  rows?: number;
  /** Compact density for sidebars and nested sub-panels. */
  compact?: boolean;
  /** Accessible status text announced to screen readers. */
  label?: string;
  /** Extra classes on the outer container. */
  className?: string;
  /** When true, omits the `LoadingStatus` wrapper for composition inside a parent status container. */
  bare?: boolean;
  /** Optional `data-testid` on the root container. */
  testId?: string;
}

/**
 * Pulsing placeholder list items for sidebars, resource lists, and stacked panels.
 */
export function SkeletonListRows({
  rows = 4,
  compact = false,
  label = 'Loading list…',
  className,
  bare = false,
  testId,
}: SkeletonListRowsProps) {
  const safeRows = clampCount(rows, 4);

  return wrapWithStatus({
    bare,
    label,
    className,
    testId,
    children: (
      <div className={compact ? 'space-y-2' : 'space-y-3'}>
        {Array.from({ length: safeRows }, (_, index) => {
          const titleWidth = LIST_TITLE_WIDTHS[index % LIST_TITLE_WIDTHS.length]!;
          const subtitleWidth = LIST_SUBTITLE_WIDTHS[index % LIST_SUBTITLE_WIDTHS.length]!;
          if (compact) {
            return (
              <div
                key={index}
                className="flex items-center justify-between gap-3 rounded-lg border border-slate-200/80 bg-white px-3 py-2.5 min-h-[40px]"
              >
                <SkeletonBlock className={`h-3.5 ${titleWidth}`} />
                <SkeletonBlock className="h-4 w-12 rounded-full shrink-0" />
              </div>
            );
          }
          return (
            <div
              key={index}
              className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-200 bg-white px-4 py-4 min-h-[72px]"
            >
              <div className="flex-1 min-w-[200px] space-y-2">
                <SkeletonBlock className={`h-4 ${titleWidth}`} />
                <SkeletonBlock className={`h-3 ${subtitleWidth}`} />
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <SkeletonBlock className="h-6 w-16 rounded-full" />
                <SkeletonBlock className="h-8 w-20 rounded-lg" />
              </div>
            </div>
          );
        })}
      </div>
    ),
  });
}

function renderScreenBody(screen: ScreenId | undefined): ReactNode {
  if (!screen) {
    return (
      <>
        <div className="flex flex-wrap items-center gap-3">
          <SkeletonBlock className="h-10 flex-1 min-w-[220px] rounded-lg" />
          <SkeletonBlock className="h-10 w-32 rounded-lg" />
          <SkeletonBlock className="h-10 w-32 rounded-lg" />
        </div>
        <SkeletonCardGrid count={4} bare />
      </>
    );
  }

  switch (screen) {
    case 'pipelines':
      return (
        <>
          {/* Workspace Health strip placeholder */}
          <div className="rounded-xl border border-slate-200 bg-white px-5 py-4 flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-4 flex-1 min-w-0">
              <SkeletonBlock className="h-4 w-36 shrink-0" />
              <SkeletonBlock className="h-3 flex-1 max-w-md rounded-full" />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <SkeletonBlock className="h-7 w-14 rounded-full" />
              <SkeletonBlock className="h-7 w-16 rounded-full" />
              <SkeletonBlock className="h-7 w-20 rounded-full" />
              <SkeletonBlock className="h-7 w-16 rounded-full" />
            </div>
          </div>
          {/* Filter toolbar placeholder */}
          <div className="flex flex-wrap items-center gap-3">
            <SkeletonBlock className="h-10 flex-1 min-w-0 rounded-lg" />
            <SkeletonBlock className="h-10 w-32 rounded-lg" />
            <SkeletonBlock className="h-10 w-32 rounded-lg" />
            <SkeletonBlock className="h-10 w-36 rounded-lg" />
          </div>
          <SkeletonCardGrid count={4} bare />
        </>
      );

    case 'catalog':
    case 'policies':
      return (
        <>
          <div className="rounded-xl border border-slate-200 bg-white px-5 py-3.5 flex flex-wrap items-center gap-3">
            <SkeletonBlock className="h-9 w-56 rounded-lg" />
            <SkeletonBlock className="h-9 w-56 rounded-lg" />
            <SkeletonBlock className="h-9 w-28 rounded-lg ml-auto" />
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            <div className="lg:col-span-3 rounded-xl border border-slate-200 bg-white p-3.5 space-y-3">
              <SkeletonBlock className="h-8 w-full rounded-lg" />
              <SkeletonListRows rows={6} compact bare />
            </div>
            <div className="lg:col-span-9">
              <SkeletonTableRows rows={7} columns={5} showHeader framed bare />
            </div>
          </div>
        </>
      );

    case 'classifications':
    case 'approvals':
      return (
        <>
          <div className="rounded-xl border border-slate-200 bg-white px-5 py-3.5 flex flex-wrap items-center gap-3">
            <SkeletonBlock className="h-9 flex-1 min-w-[220px] rounded-lg" />
            <SkeletonBlock className="h-9 w-36 rounded-lg" />
            <SkeletonBlock className="h-9 w-28 rounded-lg" />
          </div>
          <SkeletonCardGrid count={4} bare />
        </>
      );

    case 'presets':
    case 'keys':
    case 'users':
    case 'security':
    case 'alerts':
    case 'system':
      return (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {Array.from({ length: 4 }, (_, index) => (
              <div
                key={index}
                className="rounded-xl border border-slate-200 bg-white p-4 space-y-2"
              >
                <SkeletonBlock className="h-3 w-24" />
                <SkeletonBlock className="h-6 w-14" />
              </div>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <SkeletonBlock className="h-10 flex-1 min-w-[220px] rounded-lg" />
            <SkeletonBlock className="h-10 w-32 rounded-lg" />
            <SkeletonBlock className="h-10 w-36 rounded-lg" />
          </div>
          <SkeletonTableRows rows={6} columns={5} showHeader framed bare />
        </>
      );

    case 'connections':
      return (
        <>
          <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
            <div className="flex items-center justify-between gap-4">
              <SkeletonBlock className="h-5 w-44" />
              <SkeletonBlock className="h-9 w-36 rounded-full" />
            </div>
            <SkeletonListRows rows={3} bare />
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
            <div className="flex items-center justify-between gap-4">
              <SkeletonBlock className="h-5 w-40" />
              <SkeletonBlock className="h-9 w-32 rounded-full" />
            </div>
            <SkeletonListRows rows={2} bare />
          </div>
        </>
      );

    case 'account':
      return (
        <>
          <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-3">
            <SkeletonBlock className="h-5 w-40" />
            <SkeletonBlock className="h-3.5 w-64" />
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2">
              <SkeletonBlock className="h-10 w-full rounded-lg" />
              <SkeletonBlock className="h-10 w-full rounded-lg" />
            </div>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
            <div className="flex items-center justify-between gap-4">
              <SkeletonBlock className="h-5 w-36" />
              <SkeletonBlock className="h-9 w-32 rounded-full" />
            </div>
            <SkeletonListRows rows={3} bare />
          </div>
        </>
      );

    case 'usage':
      return (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            {Array.from({ length: 4 }, (_, idx) => (
              <div key={idx} className="rounded-xl border border-slate-200 bg-white p-4 space-y-2">
                <SkeletonBlock className="h-3 w-20" />
                <SkeletonBlock className="h-7 w-28" />
              </div>
            ))}
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
            <SkeletonListRows rows={5} bare />
          </div>
        </>
      );

    default: {
      const _exhaustive: never = screen;
      return _exhaustive;
    }
  }
}

export interface SkeletonScreenShellProps {
  /** Target screen being lazy-loaded so the shell matches its toolbar and grid geometry. */
  screen?: ScreenId;
  /** Accessible status text announced to screen readers. */
  label?: string;
  /** Extra classes on the outer container. */
  className?: string;
  /** Optional `data-testid` on the root container. */
  testId?: string;
}

/**
 * Full-screen skeleton shell reserving at least 65% of the viewport height during
 * lazy route chunk transitions.
 */
export function SkeletonScreenShell({
  screen,
  label,
  className,
  testId = 'screen-loading-skeleton',
}: SkeletonScreenShellProps) {
  const resolvedLabel =
    label ?? (screen ? `Loading ${getScreenMeta(screen).label}…` : 'Loading screen…');

  return (
    <div
      data-testid={testId}
      className={`min-h-[65vh] flex flex-col gap-5 ${className ?? ''}`.trim()}
    >
      <div aria-hidden="true" className="flex flex-col gap-5 flex-1">
        {renderScreenBody(screen)}
      </div>
      <LoadingStatus className="sr-only">{resolvedLabel}</LoadingStatus>
    </div>
  );
}
