import { useCallback, useRef, useSyncExternalStore } from 'react';
import {
  BookOpen,
  Check,
  Circle,
  CircleDot,
  CircleExclamationPoint,
  ClipboardList,
  Copy,
  Database,
  KeyRound,
  Network,
  ShieldCheck,
} from 'lucide-react';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import {
  getConnectorSetupGuide,
  type GuideSection,
  type GuideSectionId,
  type GuideSnippet,
  type SetupGuideContext,
} from '../lib/connectorSetupGuides';
import { useCopyFeedback } from '../lib/useCopyFeedback';
import { ScrollableRegion } from './ScrollableRegion';

const SETUP_GUIDE_VISIBILITY_KEY = 'unbak.connectorSetupGuide.visible.v1';
const visibilityListeners = new Set<() => void>();

function emitVisibilityChange(): void {
  for (const listener of visibilityListeners) {
    listener();
  }
}

function subscribeGuideVisibility(listener: () => void): () => void {
  visibilityListeners.add(listener);
  const handleStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === SETUP_GUIDE_VISIBILITY_KEY) {
      listener();
    }
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', handleStorage);
  }
  return () => {
    visibilityListeners.delete(listener);
    if (typeof window !== 'undefined') {
      window.removeEventListener('storage', handleStorage);
    }
  };
}

function readGuideVisibilitySnapshot(): boolean {
  try {
    const raw = window.localStorage.getItem(SETUP_GUIDE_VISIBILITY_KEY);
    if (raw === 'false') return false;
    return true;
  } catch {
    return true;
  }
}

function writeGuideVisibility(visible: boolean): void {
  try {
    window.localStorage.setItem(SETUP_GUIDE_VISIBILITY_KEY, visible ? 'true' : 'false');
  } catch {
    // Ignore storage quota or restricted-environment errors; UI still toggles in memory.
  }
  emitVisibilityChange();
}

export function useSetupGuideVisibility(): {
  isGuideVisible: boolean;
  toggleGuideVisibility: () => void;
} {
  const isGuideVisible = useSyncExternalStore(
    subscribeGuideVisibility,
    readGuideVisibilitySnapshot,
    () => true,
  );

  const toggleGuideVisibility = useCallback(() => {
    writeGuideVisibility(!readGuideVisibilitySnapshot());
  }, []);

  return { isGuideVisible, toggleGuideVisibility };
}

function SectionIcon({
  sectionId,
  highlighted,
}: {
  sectionId: GuideSectionId;
  highlighted: boolean;
}) {
  const cls = `h-4 w-4 shrink-0 ${highlighted ? 'text-indigo-700' : 'text-slate-500'}`;
  switch (sectionId) {
    case 'prerequisites':
      return <ClipboardList className={cls} aria-hidden="true" />;
    case 'permissions':
      return <KeyRound className={cls} aria-hidden="true" />;
    case 'tls':
      return <ShieldCheck className={cls} aria-hidden="true" />;
    case 'ssh':
      return <Network className={cls} aria-hidden="true" />;
    case 'network':
      return <Database className={cls} aria-hidden="true" />;
    case 'errors':
      return <CircleExclamationPoint className={cls} aria-hidden="true" />;
    default: {
      const _exhaustive: never = sectionId;
      return _exhaustive;
    }
  }
}

function GuideSnippetBlock({ snippet }: { snippet: GuideSnippet }) {
  const announce = useLiveAnnounce();
  const { status, copy } = useCopyFeedback({
    allowExecCommandFallback: true,
    resetStatusOnTimeout: true,
    onSuccess: () => announce(`Copied ${snippet.label}`),
    onError: () => announce(`Failed to copy ${snippet.label}`),
  });
  const isCopied = status === 'copied';
  const isFailed = status === 'failed';

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-slate-600">{snippet.label}</span>
        <button
          type="button"
          onClick={() => void copy(snippet.code, snippet.id)}
          aria-label={
            isCopied
              ? `Copied ${snippet.label}`
              : isFailed
                ? `Failed to copy ${snippet.label}`
                : snippet.copyAriaLabel
          }
          className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium focus-ring-visible transition-colors ${
            isFailed
              ? 'border-rose-400 bg-rose-50 text-rose-700 hover:bg-rose-100'
              : 'border-outline bg-slate-50 text-slate-700 hover:bg-slate-100'
          }`}
        >
          {isCopied ? (
            <Check className="h-3 w-3 text-emerald-700" aria-hidden="true" />
          ) : isFailed ? (
            <CircleExclamationPoint className="h-3 w-3 text-rose-700" aria-hidden="true" />
          ) : (
            <Copy className="h-3 w-3 text-slate-500" aria-hidden="true" />
          )}
          <span>{isCopied ? 'Copied' : isFailed ? 'Copy failed' : 'Copy'}</span>
        </button>
      </div>
      <ScrollableRegion
        axis="x"
        ariaLabel={`${snippet.label} code snippet`}
        className="rounded-lg border border-slate-200 bg-slate-50"
      >
        <pre className="p-2.5 font-mono text-[11px] leading-relaxed text-slate-800 whitespace-pre-wrap wrap-anywhere">
          <code>{snippet.code}</code>
        </pre>
      </ScrollableRegion>
      {isFailed && (
        <p className="text-[11px] text-rose-700">Clipboard unavailable. Select snippet to copy.</p>
      )}
    </div>
  );
}

function GuideSectionCard({
  section,
  isHighlighted,
  sectionRef,
  headingRef,
}: {
  section: GuideSection;
  isHighlighted: boolean;
  sectionRef: (node: HTMLElement | null) => void;
  headingRef: (node: HTMLHeadingElement | null) => void;
}) {
  return (
    <section
      ref={sectionRef}
      data-guide-card={section.id}
      data-highlighted={isHighlighted ? 'true' : undefined}
      aria-label={section.title}
      className={`rounded-lg border p-3.5 space-y-2.5 transition-colors ${
        isHighlighted ? 'border-indigo-300 bg-indigo-50/70' : 'border-slate-200/80 bg-white'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <SectionIcon sectionId={section.id} highlighted={isHighlighted} />
          <h4
            ref={headingRef}
            tabIndex={-1}
            className={`rounded-sm text-xs font-semibold focus-ring-visible ${
              isHighlighted ? 'text-indigo-900' : 'text-slate-900'
            }`}
          >
            {section.title}
          </h4>
        </div>
        {section.calloutBadge && (
          <span
            className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
              isHighlighted ? 'bg-indigo-100 text-indigo-800' : 'bg-slate-100 text-slate-700'
            }`}
          >
            {section.calloutBadge}
          </span>
        )}
      </div>

      {section.summary && (
        <p className="text-xs leading-relaxed text-slate-600 wrap-break-word">{section.summary}</p>
      )}

      {section.checklist && section.checklist.length > 0 && (
        <ul className="space-y-1.5 text-xs text-slate-700">
          {section.checklist.map((item) => (
            <li
              key={item.id}
              data-prerequisite-status={item.status}
              className="flex items-start gap-2"
            >
              {item.status === 'configured' ? (
                <CircleDot
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 text-indigo-600"
                  aria-hidden="true"
                />
              ) : (
                <Circle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
              )}
              <div className="min-w-0 flex flex-wrap items-center gap-1.5 wrap-break-word">
                <span>{item.label}</span>
                {item.code && (
                  <code className="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[11px] text-slate-800 wrap-anywhere">
                    {item.code}
                  </code>
                )}
                {item.status === 'configured' ? (
                  <span className="rounded-full bg-indigo-100 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-800">
                    Provided
                  </span>
                ) : item.status === 'optional' ? (
                  <span className="text-[10px] text-slate-600">Optional</span>
                ) : (
                  <span className="text-[10px] text-slate-600">Unverified</span>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      {section.bullets && section.bullets.length > 0 && (
        <ul className="list-disc pl-4 space-y-1 text-xs leading-relaxed text-slate-600">
          {section.bullets.map((bullet, idx) => (
            <li key={idx} className="wrap-break-word">
              {bullet}
            </li>
          ))}
        </ul>
      )}

      {section.snippets && section.snippets.length > 0 && (
        <div className="space-y-2.5">
          {section.snippets.map((snippet) => (
            <GuideSnippetBlock key={snippet.id} snippet={snippet} />
          ))}
        </div>
      )}

      {section.commonErrors && section.commonErrors.length > 0 && (
        <dl className="space-y-2 text-xs">
          {section.commonErrors.map((err, idx) => (
            <div
              key={idx}
              className="rounded-md border border-slate-200 bg-slate-50/80 px-2.5 py-2 space-y-0.5"
            >
              <dt className="font-mono text-[11px] font-medium text-slate-900 wrap-break-word">
                {err.symptom}
              </dt>
              <dd className="text-[11px] leading-relaxed text-slate-600 wrap-break-word">
                {err.resolution}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

export interface ConnectorSetupGuidePanelProps {
  id?: string;
  context: SetupGuideContext;
  activeSection: GuideSectionId | null;
  onSelectSection: (sectionId: GuideSectionId) => void;
}

export function ConnectorSetupGuidePanel({
  id,
  context,
  activeSection,
  onSelectSection,
}: ConnectorSetupGuidePanelProps) {
  const guide = getConnectorSetupGuide(context);
  const sectionRefs = useRef<Partial<Record<GuideSectionId, HTMLElement | null>>>({});
  const headingRefs = useRef<Partial<Record<GuideSectionId, HTMLHeadingElement | null>>>({});

  const effectiveActiveSection: GuideSectionId =
    activeSection !== null && guide.sections.some((section) => section.id === activeSection)
      ? activeSection
      : guide.defaultHighlightSection;

  const handleJump = (sectionId: GuideSectionId) => {
    onSelectSection(sectionId);
    const node = sectionRefs.current[sectionId];
    if (node && typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
    const headingNode = headingRefs.current[sectionId];
    if (headingNode && typeof headingNode.focus === 'function') {
      headingNode.focus({ preventScroll: true });
    }
  };

  return (
    <aside
      id={id}
      aria-label={`Setup Guide: ${guide.connectorLabel}`}
      className="flex flex-col min-w-0 bg-white lg:sticky lg:top-[calc(var(--app-header-offset,5rem)+1rem)] lg:max-h-[calc(100vh-var(--app-header-offset,5rem)-2rem)]"
    >
      {/* Soft teal header matching Material 3 design */}
      <div className="border-b border-slate-200 bg-indigo-50/70 px-4 py-3.5 space-y-2.5 shrink-0">
        <div className="flex items-center gap-2 text-indigo-900">
          <BookOpen className="h-4 w-4 text-indigo-700 shrink-0" aria-hidden="true" />
          <h3 className="text-sm font-semibold text-indigo-900">
            Setup Guide: {guide.connectorLabel}
          </h3>
        </div>
        <nav aria-label="Setup guide sections" className="flex flex-wrap gap-1.5">
          {guide.sections.map((section) => {
            const isSelected = section.id === effectiveActiveSection;
            return (
              <button
                key={section.id}
                type="button"
                aria-current={isSelected ? 'location' : undefined}
                onClick={() => handleJump(section.id)}
                className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors focus-ring-visible ${
                  isSelected
                    ? 'bg-indigo-600 text-white'
                    : 'border border-outline bg-white text-slate-700 hover:border-indigo-400 hover:text-indigo-800'
                }`}
              >
                {section.pillLabel}
              </button>
            );
          })}
        </nav>
      </div>

      {/* Scrollable guide sections */}
      <ScrollableRegion
        axis="y"
        ariaLabel={`${guide.connectorLabel} setup guide details`}
        className="p-4 space-y-3 min-w-0"
      >
        {guide.sections.map((section) => (
          <GuideSectionCard
            key={section.id}
            section={section}
            isHighlighted={section.id === effectiveActiveSection}
            sectionRef={(node) => {
              sectionRefs.current[section.id] = node;
            }}
            headingRef={(node) => {
              headingRefs.current[section.id] = node;
            }}
          />
        ))}
      </ScrollableRegion>
    </aside>
  );
}
