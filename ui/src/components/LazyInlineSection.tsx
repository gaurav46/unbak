import { Suspense, useEffect, type ReactNode } from 'react';
import { LoaderCircle } from 'lucide-react';
import type { ResettableLazyHandle } from '../lib/lazyWithRetry';
import { ErrorBoundary } from './ErrorBoundary';
import { LoadingStatus } from './LiveStatusRegion';

export interface LazyInlineSectionProps {
  /** Resettable lazy loader handle whose failed state is cleared on retry or unmount. */
  loader: ResettableLazyHandle;
  /** Heading shown in the inline recovery panel if the section fails to load or render. */
  title: string;
  /** Accessible status message announced while the lazy section chunk loads. */
  loadingLabel: string;
  /** Heading level for the inline recovery panel. Defaults to `'h3'`. */
  headingLevel?: 'h3' | 'h4';
  /** Lazy-loaded section content rendered once the chunk resolves. */
  children: ReactNode;
}

export function LazyInlineSection({
  loader,
  title,
  loadingLabel,
  headingLevel = 'h3',
  children,
}: LazyInlineSectionProps) {
  useEffect(() => {
    return () => {
      loader.resetIfFailed();
    };
  }, [loader]);

  return (
    <ErrorBoundary
      inline
      headingLevel={headingLevel}
      title={title}
      chunkDescription="This section could not be loaded after a brief network interruption. Your current screen and unsaved changes are still intact."
      description="Something went wrong while displaying this section. Your current screen and unsaved changes are still intact."
      onReset={() => {
        loader.reset();
      }}
    >
      <Suspense
        fallback={
          <LoadingStatus className="flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50/70 px-4 py-3 text-xs font-medium text-slate-600">
            <LoaderCircle className="h-3.5 w-3.5 animate-spin text-indigo-600" aria-hidden="true" />
            <span>{loadingLabel}</span>
          </LoadingStatus>
        }
      >
        {children}
      </Suspense>
    </ErrorBoundary>
  );
}
