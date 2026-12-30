import { useRef, useState } from 'react';
import { render, renderHook, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ModalDialog } from './ModalDialog';
import {
  PickerQueryState,
  QueryBackedSelect,
  usePickerQueryStatus,
  type PickerQueryLike,
} from './PickerQueryState';

describe('PickerQueryState', () => {
  it('renders LoadingStatus with role="status" and suppresses error, fallback, empty, and children while loading', () => {
    render(
      <PickerQueryState
        isLoading
        error={new Error('should not show')}
        isEmpty
        loadingLabel="Loading pipelines…"
        emptyContent={<p>No pipelines yet</p>}
        fallbackContent={<input aria-label="Fallback input" />}
      >
        <p>Ready picker</p>
      </PickerQueryState>,
    );

    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('Loading pipelines…');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Fallback input')).not.toBeInTheDocument();
    expect(screen.queryByText('No pipelines yet')).not.toBeInTheDocument();
    expect(screen.queryByText('Ready picker')).not.toBeInTheDocument();
  });

  it('renders compact QueryErrorBanner with Retry when error is present and suppresses empty and children', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();

    render(
      <PickerQueryState
        isLoading={false}
        error={new Error('Backend unavailable')}
        isEmpty
        onRetry={onRetry}
        errorTitle="Could not load pipelines"
        emptyContent={<p>No pipelines yet</p>}
      >
        <p>Ready picker</p>
      </PickerQueryState>,
    );

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Could not load pipelines');
    expect(alert).toHaveTextContent('Backend unavailable');
    expect(screen.queryByText('No pipelines yet')).not.toBeInTheDocument();
    expect(screen.queryByText('Ready picker')).not.toBeInTheDocument();

    const retryButton = screen.getByRole('button', { name: 'Retry' });
    await user.click(retryButton);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('omits the Retry button when onRetry is undefined', () => {
    render(
      <PickerQueryState
        isLoading={false}
        error={new Error('Backend unavailable')}
        errorTitle="Could not load pipelines"
      >
        <p>Ready picker</p>
      </PickerQueryState>,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('Could not load pipelines');
    expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
  });

  it('forwards returnFocusRef to QueryErrorBanner for post-retry focus restoration', async () => {
    const user = userEvent.setup();

    function PickerRetryHarness() {
      const [hasError, setHasError] = useState(true);
      const targetRef = useRef<HTMLInputElement | null>(null);

      return (
        <main id="main-content" tabIndex={-1}>
          <PickerQueryState
            isLoading={false}
            error={hasError ? new Error('Timeout') : undefined}
            onRetry={() => setHasError(false)}
            errorTitle="Could not load pipelines"
            returnFocusRef={targetRef}
          >
            <input ref={targetRef} type="checkbox" aria-label="Primary pipeline" />
          </PickerQueryState>
        </main>
      );
    }

    render(<PickerRetryHarness />);
    const retryButton = screen.getByRole('button', { name: 'Retry' });
    retryButton.focus();
    await user.keyboard('{Enter}');

    expect(document.activeElement).toBe(screen.getByRole('checkbox', { name: 'Primary pipeline' }));
  });

  it('renders fallbackContent alongside the error banner when provided and disables Retry while isFetching', () => {
    render(
      <PickerQueryState
        isLoading={false}
        error={new Error('Timeout')}
        isFetching
        onRetry={vi.fn()}
        errorTitle="Could not load secrets"
        fallbackContent={<input aria-label="Preserved secret UUID" defaultValue="sec-123" />}
      >
        <p>Ready picker</p>
      </PickerQueryState>,
    );

    expect(screen.getByLabelText('Preserved secret UUID')).toHaveValue('sec-123');
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load secrets');
    const retryingButton = screen.getByRole('button', { name: 'Retrying…' });
    expect(retryingButton).toHaveAttribute('aria-disabled', 'true');
    expect(retryingButton).toHaveAttribute('aria-busy', 'true');
    expect(retryingButton).not.toBeDisabled();
    expect(screen.queryByText('Ready picker')).not.toBeInTheDocument();
  });

  it('renders emptyContent only when !isLoading && !error && isEmpty', () => {
    render(
      <PickerQueryState
        isLoading={false}
        isEmpty
        emptyContent={<p>No pipelines configured yet.</p>}
      >
        <p>Ready picker</p>
      </PickerQueryState>,
    );

    expect(screen.getByText('No pipelines configured yet.')).toBeInTheDocument();
    const emptyStatus = screen.getByRole('status');
    expect(emptyStatus).toBeEmptyDOMElement();
    expect(emptyStatus).toHaveClass('sr-only');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText('Ready picker')).not.toBeInTheDocument();
  });

  it('renders children when ready while keeping an empty sr-only role="status" mounted', () => {
    render(
      <PickerQueryState
        isLoading={false}
        isEmpty={false}
        emptyContent={<p>No pipelines configured yet.</p>}
      >
        <p>Ready picker</p>
      </PickerQueryState>,
    );

    expect(screen.getByText('Ready picker')).toBeInTheDocument();
    expect(screen.queryByText('No pipelines configured yet.')).not.toBeInTheDocument();
    const readyStatus = screen.getByRole('status');
    expect(readyStatus).toBeEmptyDOMElement();
    expect(readyStatus).toHaveClass('sr-only');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('reuses the same persistent role="status" node across idle, loading, and ready transitions', () => {
    const { rerender } = render(
      <PickerQueryState isLoading={false} loadingLabel="Loading pipelines…">
        <p>Ready picker</p>
      </PickerQueryState>,
    );

    const statusNode = screen.getByRole('status');
    expect(statusNode).toBeEmptyDOMElement();
    expect(statusNode).toHaveClass('sr-only');

    rerender(
      <PickerQueryState isLoading loadingLabel="Loading pipelines…">
        <p>Ready picker</p>
      </PickerQueryState>,
    );

    expect(screen.getByRole('status')).toBe(statusNode);
    expect(statusNode).not.toHaveClass('sr-only');
    expect(statusNode).toHaveTextContent('Loading pipelines…');

    rerender(
      <PickerQueryState isLoading={false} loadingLabel="Loading pipelines…">
        <p>Ready picker</p>
      </PickerQueryState>,
    );

    expect(screen.getByRole('status')).toBe(statusNode);
    expect(statusNode).toBeEmptyDOMElement();
    expect(statusNode).toHaveClass('sr-only');
  });
});

describe('QueryBackedSelect', () => {
  it('keeps external label bound without duplicate IDs across loading, error (with and without fallbackContent), and ready states', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    const { container, rerender } = render(
      <div>
        <label htmlFor="signing-secret-select">Signing secret</label>
        <QueryBackedSelect
          id="signing-secret-select"
          isLoading
          loadingLabel="Loading signing secrets…"
        >
          <option value="">None</option>
        </QueryBackedSelect>
      </div>,
    );

    expect(screen.getByRole('status')).toHaveTextContent('Loading signing secrets…');
    const loadingSelect = screen.getByLabelText('Signing secret');
    expect(loadingSelect.tagName).toBe('SELECT');
    expect(loadingSelect).toBeDisabled();
    expect(loadingSelect).toHaveAttribute('aria-busy', 'true');
    expect(loadingSelect).toHaveTextContent('Loading signing secrets…');
    expect(container.querySelectorAll('#signing-secret-select')).toHaveLength(1);

    // Error without fallbackContent and without onRetry: keeps labeled disabled <Select>, links aria-describedby, omits Retry.
    rerender(
      <div>
        <label htmlFor="signing-secret-select">Signing secret</label>
        <QueryBackedSelect
          id="signing-secret-select"
          aria-describedby="signing-secret-hint"
          isLoading={false}
          error={new Error('Key service down')}
          errorTitle="Could not load signing secrets"
        >
          <option value="">None</option>
        </QueryBackedSelect>
      </div>,
    );

    const errorAlertNoRetry = screen.getByRole('alert');
    expect(errorAlertNoRetry).toHaveTextContent('Could not load signing secrets');
    expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
    const errorSelect = screen.getByLabelText('Signing secret');
    expect(errorSelect.tagName).toBe('SELECT');
    expect(errorSelect).toBeDisabled();
    expect(errorSelect).toHaveAttribute(
      'aria-describedby',
      `signing-secret-hint ${errorAlertNoRetry.id}`,
    );
    expect(container.querySelectorAll('#signing-secret-select')).toHaveLength(1);

    // Error with fallbackContent carrying the same id: renders fallbackContent only (no duplicate id) and applies errorId to the alert banner.
    rerender(
      <div>
        <label htmlFor="signing-secret-select">Signing secret</label>
        <QueryBackedSelect
          id="signing-secret-select"
          errorId="signing-secret-select-error"
          isLoading={false}
          error={new Error('Key service down')}
          onRetry={onRetry}
          errorTitle="Could not load signing secrets"
          fallbackContent={
            <input
              id="signing-secret-select"
              aria-describedby="signing-secret-hint signing-secret-select-error"
              type="text"
              defaultValue="sec-existing"
            />
          }
        >
          <option value="">None</option>
        </QueryBackedSelect>
      </div>,
    );

    const fallbackInput = screen.getByLabelText('Signing secret');
    expect(fallbackInput.tagName).toBe('INPUT');
    expect(fallbackInput).toHaveValue('sec-existing');
    expect(fallbackInput).toHaveAttribute(
      'aria-describedby',
      'signing-secret-hint signing-secret-select-error',
    );
    expect(screen.getByRole('alert')).toHaveAttribute('id', 'signing-secret-select-error');
    expect(container.querySelectorAll('#signing-secret-select')).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    // Ready state: renders enabled <Select> bound to the external label.
    rerender(
      <div>
        <label htmlFor="signing-secret-select">Signing secret</label>
        <QueryBackedSelect
          id="signing-secret-select"
          isLoading={false}
          value="sec-1"
          onChange={vi.fn()}
        >
          <option value="">None</option>
          <option value="sec-1">prod-hmac (v1)</option>
        </QueryBackedSelect>
      </div>,
    );

    const readySelect = screen.getByLabelText('Signing secret');
    expect(readySelect.tagName).toBe('SELECT');
    expect(readySelect).toBeEnabled();
    expect(readySelect).toHaveValue('sec-1');
    expect(container.querySelectorAll('#signing-secret-select')).toHaveLength(1);
  });

  it('restores keyboard focus to the recovered Select after Retry outside ModalDialog and merges caller ref', async () => {
    const user = userEvent.setup();
    const observedRefs: (HTMLSelectElement | null)[] = [];

    function PageSelectRetryHarness({ withFallback }: { withFallback: boolean }) {
      const [hasError, setHasError] = useState(true);
      const externalRef = useRef<HTMLSelectElement | null>(null);

      return (
        <main id="main-content" tabIndex={-1}>
          <label htmlFor="connector-secret">Connector secret</label>
          <QueryBackedSelect
            id="connector-secret"
            ref={
              withFallback
                ? (node) => {
                    observedRefs.push(node);
                  }
                : externalRef
            }
            isLoading={false}
            error={hasError ? new Error('Upstream timeout') : undefined}
            onRetry={() => setHasError(false)}
            errorTitle="Could not load secrets"
            fallbackContent={
              withFallback ? (
                <input id="connector-secret" type="text" defaultValue="sec-existing" />
              ) : undefined
            }
            value="sec-1"
            onChange={() => {}}
          >
            <option value="">None</option>
            <option value="sec-1">prod-secret</option>
          </QueryBackedSelect>
        </main>
      );
    }

    const withoutFallback = render(<PageSelectRetryHarness withFallback={false} />);
    const retryBtn = screen.getByRole('button', { name: 'Retry' });
    retryBtn.focus();
    await user.keyboard('{Enter}');

    const recoveredSelect = screen.getByLabelText('Connector secret');
    expect(recoveredSelect.tagName).toBe('SELECT');
    expect(recoveredSelect).toBeEnabled();
    expect(document.activeElement).toBe(recoveredSelect);
    withoutFallback.unmount();

    const withFallback = render(<PageSelectRetryHarness withFallback />);
    const fallbackRetryBtn = screen.getByRole('button', { name: 'Retry' });
    fallbackRetryBtn.focus();
    await user.keyboard('{Enter}');

    const recoveredFallbackSelect = screen.getByLabelText('Connector secret');
    expect(recoveredFallbackSelect.tagName).toBe('SELECT');
    expect(recoveredFallbackSelect).toBeEnabled();
    expect(document.activeElement).toBe(recoveredFallbackSelect);
    expect(observedRefs.at(-1)).toBe(recoveredFallbackSelect);
    withFallback.unmount();
  });

  it('restores keyboard focus to the recovered Select after Retry inside ModalDialog', async () => {
    const user = userEvent.setup();

    function ModalSelectRetryHarness() {
      const [hasError, setHasError] = useState(true);
      const closeBtnRef = useRef<HTMLButtonElement | null>(null);

      return (
        <main id="main-content" tabIndex={-1}>
          <ModalDialog
            open
            onClose={() => {}}
            labelledBy="secret-modal-title"
            initialFocusRef={closeBtnRef}
          >
            <h2 id="secret-modal-title">Edit Connector</h2>
            <button ref={closeBtnRef} type="button">
              Close
            </button>
            <label htmlFor="modal-secret-select">Signing secret</label>
            <QueryBackedSelect
              id="modal-secret-select"
              isLoading={false}
              error={hasError ? new Error('Upstream timeout') : undefined}
              onRetry={() => setHasError(false)}
              errorTitle="Could not load signing secrets"
              value="sec-1"
              onChange={() => {}}
            >
              <option value="">None</option>
              <option value="sec-1">prod-hmac</option>
            </QueryBackedSelect>
          </ModalDialog>
        </main>
      );
    }

    render(<ModalSelectRetryHarness />);
    const retryBtn = screen.getByRole('button', { name: 'Retry' });
    retryBtn.focus();
    await user.keyboard('{Enter}');

    const recoveredSelect = screen.getByLabelText('Signing secret');
    expect(recoveredSelect.tagName).toBe('SELECT');
    expect(recoveredSelect).toBeEnabled();
    expect(document.activeElement).toBe(recoveredSelect);
    expect(document.activeElement).not.toBe(screen.getByRole('button', { name: 'Close' }));
    expect(document.activeElement).not.toBe(document.getElementById('main-content'));
    expect(document.activeElement).not.toBe(document.body);
  });

  it('preserves the same persistent role="status" DOM node across error-with-fallback, loading, and ready transitions', () => {
    const { rerender } = render(
      <div>
        <label htmlFor="fallback-secret-select">Signing secret</label>
        <QueryBackedSelect
          id="fallback-secret-select"
          isLoading={false}
          error={new Error('Key service down')}
          errorTitle="Could not load signing secrets"
          loadingLabel="Loading signing secrets…"
          fallbackContent={
            <input id="fallback-secret-select" type="text" defaultValue="sec-existing" />
          }
        >
          <option value="">None</option>
          <option value="sec-1">prod-hmac (v1)</option>
        </QueryBackedSelect>
      </div>,
    );

    const statusNode = screen.getByRole('status');
    expect(statusNode).toBeEmptyDOMElement();
    expect(statusNode).toHaveClass('sr-only');
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load signing secrets');

    // Retry from error-with-fallback into loading: status node must stay mounted in place.
    rerender(
      <div>
        <label htmlFor="fallback-secret-select">Signing secret</label>
        <QueryBackedSelect
          id="fallback-secret-select"
          isLoading
          loadingLabel="Loading signing secrets…"
          fallbackContent={
            <input id="fallback-secret-select" type="text" defaultValue="sec-existing" />
          }
        >
          <option value="">None</option>
          <option value="sec-1">prod-hmac (v1)</option>
        </QueryBackedSelect>
      </div>,
    );

    expect(screen.getByRole('status')).toBe(statusNode);
    expect(statusNode).not.toHaveClass('sr-only');
    expect(statusNode).toHaveTextContent('Loading signing secrets…');
    expect(screen.getByLabelText('Signing secret').tagName).toBe('SELECT');

    // Ready state: status node stays mounted and returns to idle sr-only.
    rerender(
      <div>
        <label htmlFor="fallback-secret-select">Signing secret</label>
        <QueryBackedSelect
          id="fallback-secret-select"
          isLoading={false}
          loadingLabel="Loading signing secrets…"
          value="sec-1"
          onChange={vi.fn()}
        >
          <option value="">None</option>
          <option value="sec-1">prod-hmac (v1)</option>
        </QueryBackedSelect>
      </div>,
    );

    expect(screen.getByRole('status')).toBe(statusNode);
    expect(statusNode).toBeEmptyDOMElement();
    expect(statusNode).toHaveClass('sr-only');
    expect(screen.getByLabelText('Signing secret')).toBeEnabled();
  });

  it('preserves the same persistent role="status" DOM node across empty-with-content, loading, and ready transitions', () => {
    const { rerender } = render(
      <div>
        <label htmlFor="empty-pipeline-select">Pipeline</label>
        <QueryBackedSelect
          id="empty-pipeline-select"
          isLoading={false}
          isEmpty
          loadingLabel="Loading pipelines…"
          emptyContent={<p>No pipelines configured yet.</p>}
        >
          <option value="">None</option>
          <option value="pipe-1">nightly-sync</option>
        </QueryBackedSelect>
      </div>,
    );

    const statusNode = screen.getByRole('status');
    expect(statusNode).toBeEmptyDOMElement();
    expect(statusNode).toHaveClass('sr-only');
    expect(screen.getByText('No pipelines configured yet.')).toBeInTheDocument();

    // Reload from empty state into loading: status node must stay mounted in place.
    rerender(
      <div>
        <label htmlFor="empty-pipeline-select">Pipeline</label>
        <QueryBackedSelect
          id="empty-pipeline-select"
          isLoading
          isEmpty
          loadingLabel="Loading pipelines…"
          emptyContent={<p>No pipelines configured yet.</p>}
        >
          <option value="">None</option>
          <option value="pipe-1">nightly-sync</option>
        </QueryBackedSelect>
      </div>,
    );

    expect(screen.getByRole('status')).toBe(statusNode);
    expect(statusNode).not.toHaveClass('sr-only');
    expect(statusNode).toHaveTextContent('Loading pipelines…');
    expect(screen.getByLabelText('Pipeline').tagName).toBe('SELECT');

    // Ready state: status node stays mounted and returns to idle sr-only.
    rerender(
      <div>
        <label htmlFor="empty-pipeline-select">Pipeline</label>
        <QueryBackedSelect
          id="empty-pipeline-select"
          isLoading={false}
          isEmpty={false}
          loadingLabel="Loading pipelines…"
          emptyContent={<p>No pipelines configured yet.</p>}
          value="pipe-1"
          onChange={vi.fn()}
        >
          <option value="">None</option>
          <option value="pipe-1">nightly-sync</option>
        </QueryBackedSelect>
      </div>,
    );

    expect(screen.getByRole('status')).toBe(statusNode);
    expect(statusNode).toBeEmptyDOMElement();
    expect(statusNode).toHaveClass('sr-only');
    expect(screen.getByLabelText('Pipeline')).toBeEnabled();
  });
});

describe('usePickerQueryStatus', () => {
  it('maps query fields to PickerQueryStatus by default and forwards onRetry to refetch', () => {
    const refetch = vi.fn().mockResolvedValue({ data: [] });
    const error = new Error('Key service unavailable');

    const { result } = renderHook(() =>
      usePickerQueryStatus({
        isLoading: false,
        error,
        isFetching: true,
        refetch,
      }),
    );

    expect(result.current.isLoading).toBe(false);
    expect(result.current.error).toBe(error);
    expect(result.current.isFetching).toBe(true);
    expect(typeof result.current.onRetry).toBe('function');

    const retryReturn = result.current.onRetry?.();
    expect(retryReturn).toBeUndefined();
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('returns undefined when enabled is false and transitions when enabled changes', () => {
    const refetch = vi.fn();
    const query: PickerQueryLike = {
      isLoading: true,
      error: null,
      isFetching: true,
      refetch,
    };

    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => usePickerQueryStatus(query, enabled),
      { initialProps: { enabled: false } },
    );

    expect(result.current).toBeUndefined();

    rerender({ enabled: true });
    expect(result.current).toBeDefined();
    expect(result.current?.isLoading).toBe(true);
    expect(result.current?.error).toBeNull();
    expect(result.current?.isFetching).toBe(true);

    rerender({ enabled: false });
    expect(result.current).toBeUndefined();
  });

  it('preserves memoized object identity across new query wrappers with unchanged fields and invalidates when any tracked field changes', () => {
    const refetchA = vi.fn();
    const refetchB = vi.fn();
    const errA = new Error('Timeout');

    const initialQuery: PickerQueryLike = {
      isLoading: false,
      error: null,
      isFetching: false,
      refetch: refetchA,
    };

    const { result, rerender } = renderHook(
      ({ query, enabled }: { query: PickerQueryLike; enabled: boolean }) =>
        usePickerQueryStatus(query, enabled),
      {
        initialProps: {
          query: initialQuery,
          enabled: true,
        },
      },
    );

    const initial = result.current;

    // Fresh query wrapper object with identical field values preserves reference identity.
    rerender({
      query: { isLoading: false, error: null, isFetching: false, refetch: refetchA },
      enabled: true,
    });
    expect(result.current).toBe(initial);

    // Changing isLoading produces a new memoized object.
    rerender({
      query: { isLoading: true, error: null, isFetching: false, refetch: refetchA },
      enabled: true,
    });
    const loadingStatus = result.current;
    expect(loadingStatus).not.toBe(initial);
    expect(loadingStatus?.isLoading).toBe(true);

    // Changing error produces a new memoized object.
    rerender({
      query: { isLoading: false, error: errA, isFetching: false, refetch: refetchA },
      enabled: true,
    });
    const errorStatus = result.current;
    expect(errorStatus).not.toBe(loadingStatus);
    expect(errorStatus?.error).toBe(errA);

    // Changing isFetching produces a new memoized object.
    rerender({
      query: { isLoading: false, error: errA, isFetching: true, refetch: refetchA },
      enabled: true,
    });
    const fetchingStatus = result.current;
    expect(fetchingStatus).not.toBe(errorStatus);
    expect(fetchingStatus?.isFetching).toBe(true);

    // Changing refetch produces a new memoized object bound to the new refetch callback.
    rerender({
      query: { isLoading: false, error: errA, isFetching: true, refetch: refetchB },
      enabled: true,
    });
    expect(result.current).not.toBe(fetchingStatus);
    result.current?.onRetry?.();
    expect(refetchA).not.toHaveBeenCalled();
    expect(refetchB).toHaveBeenCalledTimes(1);
  });
});
