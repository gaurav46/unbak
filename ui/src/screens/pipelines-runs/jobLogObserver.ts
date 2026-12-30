type JobLogRenderObserver = (component: 'JobLogPanel' | 'JobLogList') => void;
let jobLogRenderObserver: JobLogRenderObserver | null = null;

/**
 * Test-only hook to observe commits of `JobLogPanel` and `JobLogList`
 * without altering production rendering.
 * @testOnly
 */
export function setJobLogRenderObserver(observer: JobLogRenderObserver | null): void {
  jobLogRenderObserver = observer;
}

function useTestJobLogRenderObserver(component: 'JobLogPanel' | 'JobLogList'): void {
  if (jobLogRenderObserver) {
    jobLogRenderObserver(component);
  }
}

export const useJobLogRenderObserver: (component: 'JobLogPanel' | 'JobLogList') => void =
  import.meta.env.MODE === 'test' ? useTestJobLogRenderObserver : () => {};
