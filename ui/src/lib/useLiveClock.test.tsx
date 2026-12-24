import { Profiler } from 'react';
import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { refreshLiveClock, useLiveClock } from './useLiveClock';

function ClockProbe({
  enabled,
  intervalMs,
  label,
}: {
  enabled: boolean;
  intervalMs?: number;
  label: string;
}) {
  const nowMs = useLiveClock(enabled, intervalMs);
  return <span data-testid={label}>{nowMs === null ? 'null' : String(nowMs)}</span>;
}

describe('useLiveClock', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('does not start an interval or re-render when disabled', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T10:00:00.000Z'));
    const setIntervalSpy = vi.spyOn(window, 'setInterval');
    const onRender = vi.fn();

    render(
      <Profiler id="disabled-probe" onRender={onRender}>
        <ClockProbe enabled={false} label="disabled" />
      </Profiler>,
    );
    expect(screen.getByTestId('disabled')).toHaveTextContent('null');
    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(onRender).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(5_000);
    });

    expect(onRender).toHaveBeenCalledTimes(1);
    expect(setIntervalSpy).not.toHaveBeenCalled();
  });

  it('shares a single 1-second interval across active subscribers and clears it when the last unmounts', () => {
    vi.useFakeTimers();
    const startMs = Date.parse('2026-12-23T10:00:00.000Z');
    vi.setSystemTime(startMs);
    const setIntervalSpy = vi.spyOn(window, 'setInterval');
    const clearIntervalSpy = vi.spyOn(window, 'clearInterval');

    const { rerender, unmount } = render(
      <>
        <ClockProbe enabled label="a" />
        <ClockProbe enabled label="b" />
        <ClockProbe enabled={false} label="c" />
      </>,
    );

    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('a')).toHaveTextContent(String(startMs));
    expect(screen.getByTestId('b')).toHaveTextContent(String(startMs));
    expect(screen.getByTestId('c')).toHaveTextContent('null');

    act(() => {
      vi.advanceTimersByTime(3_000);
    });

    expect(screen.getByTestId('a')).toHaveTextContent(String(startMs + 3_000));
    expect(screen.getByTestId('b')).toHaveTextContent(String(startMs + 3_000));
    expect(screen.getByTestId('c')).toHaveTextContent('null');

    // Unmount one active subscriber: interval stays running for the remaining subscriber.
    rerender(
      <>
        <ClockProbe enabled label="a" />
        <ClockProbe enabled={false} label="c" />
      </>,
    );
    expect(clearIntervalSpy).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(screen.getByTestId('a')).toHaveTextContent(String(startMs + 5_000));

    // Unmount the last active subscriber: interval is cleared.
    unmount();
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);

    // Mounting a fresh subscriber later starts a new interval with the current time.
    const laterMs = Date.parse('2026-12-23T10:05:00.000Z');
    vi.setSystemTime(laterMs);
    const next = render(<ClockProbe enabled label="d" />);
    expect(setIntervalSpy).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('d')).toHaveTextContent(String(laterMs));
    next.unmount();
    expect(clearIntervalSpy).toHaveBeenCalledTimes(2);
  });

  it('maintains independent ref-counted stores for 1-second and 5-second cadences and cleans up each on unmount', () => {
    vi.useFakeTimers();
    const startMs = Date.parse('2026-12-23T10:00:00.000Z');
    vi.setSystemTime(startMs);
    const setIntervalSpy = vi.spyOn(window, 'setInterval');
    const clearIntervalSpy = vi.spyOn(window, 'clearInterval');

    const { rerender, unmount } = render(
      <>
        <ClockProbe key="fast-a" enabled intervalMs={1_000} label="fast-a" />
        <ClockProbe key="slow-a" enabled intervalMs={5_000} label="slow-a" />
        <ClockProbe key="slow-b" enabled intervalMs={5_000} label="slow-b" />
      </>,
    );

    expect(setIntervalSpy).toHaveBeenCalledTimes(2);
    expect(setIntervalSpy).toHaveBeenNthCalledWith(1, expect.any(Function), 1_000);
    expect(setIntervalSpy).toHaveBeenNthCalledWith(2, expect.any(Function), 5_000);

    act(() => {
      vi.advanceTimersByTime(3_000);
    });

    // 1-second store ticked 3 times; 5-second store has not ticked yet.
    expect(screen.getByTestId('fast-a')).toHaveTextContent(String(startMs + 3_000));
    expect(screen.getByTestId('slow-a')).toHaveTextContent(String(startMs));
    expect(screen.getByTestId('slow-b')).toHaveTextContent(String(startMs));

    act(() => {
      vi.advanceTimersByTime(2_000);
    });

    // At 5 seconds, both stores reflect startMs + 5_000.
    expect(screen.getByTestId('fast-a')).toHaveTextContent(String(startMs + 5_000));
    expect(screen.getByTestId('slow-a')).toHaveTextContent(String(startMs + 5_000));
    expect(screen.getByTestId('slow-b')).toHaveTextContent(String(startMs + 5_000));

    // Unmount one 5-second subscriber: 5-second timer remains active.
    rerender(
      <>
        <ClockProbe key="fast-a" enabled intervalMs={1_000} label="fast-a" />
        <ClockProbe key="slow-a" enabled intervalMs={5_000} label="slow-a" />
      </>,
    );
    expect(clearIntervalSpy).not.toHaveBeenCalled();

    // Unmount the 1-second subscriber: only the 1-second interval is cleared.
    rerender(
      <>
        <ClockProbe key="slow-a" enabled intervalMs={5_000} label="slow-a" />
      </>,
    );
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(screen.getByTestId('slow-a')).toHaveTextContent(String(startMs + 10_000));

    // Unmount the last 5-second subscriber: 5-second interval is cleared.
    unmount();
    expect(clearIntervalSpy).toHaveBeenCalledTimes(2);
  });

  it('updates active subscribers immediately on refreshLiveClock without affecting other cadences', () => {
    vi.useFakeTimers();
    const startMs = Date.parse('2026-12-23T10:00:00.000Z');
    vi.setSystemTime(startMs);
    const setIntervalSpy = vi.spyOn(window, 'setInterval');

    // Calling refreshLiveClock when no subscribers exist is a safe no-op.
    refreshLiveClock(5_000);
    expect(setIntervalSpy).not.toHaveBeenCalled();

    const { unmount } = render(
      <>
        <ClockProbe enabled intervalMs={1_000} label="fast" />
        <ClockProbe enabled intervalMs={5_000} label="slow-a" />
        <ClockProbe enabled intervalMs={5_000} label="slow-b" />
      </>,
    );

    // Move wall-clock forward by 2_500ms without firing the 5-second interval.
    act(() => {
      vi.advanceTimersByTime(2_500);
    });
    expect(screen.getByTestId('fast')).toHaveTextContent(String(startMs + 2_000));
    expect(screen.getByTestId('slow-a')).toHaveTextContent(String(startMs));
    expect(screen.getByTestId('slow-b')).toHaveTextContent(String(startMs));

    // Refresh only the 5-second cadence.
    act(() => {
      refreshLiveClock(5_000);
    });
    expect(screen.getByTestId('slow-a')).toHaveTextContent(String(startMs + 2_500));
    expect(screen.getByTestId('slow-b')).toHaveTextContent(String(startMs + 2_500));
    expect(screen.getByTestId('fast')).toHaveTextContent(String(startMs + 2_000));

    // Refresh default (1-second) cadence.
    act(() => {
      refreshLiveClock();
    });
    expect(screen.getByTestId('fast')).toHaveTextContent(String(startMs + 2_500));

    unmount();
  });

  it('normalizes non-positive and non-finite intervalMs values to 1_000ms', () => {
    vi.useFakeTimers();
    const startMs = Date.parse('2026-12-23T10:00:00.000Z');
    vi.setSystemTime(startMs);
    const setIntervalSpy = vi.spyOn(window, 'setInterval');

    const { unmount } = render(
      <>
        <ClockProbe enabled intervalMs={0} label="zero" />
        <ClockProbe enabled intervalMs={-500} label="negative" />
        <ClockProbe enabled intervalMs={Number.NaN} label="nan" />
        <ClockProbe enabled intervalMs={Number.POSITIVE_INFINITY} label="inf" />
      </>,
    );

    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 1_000);

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(screen.getByTestId('zero')).toHaveTextContent(String(startMs + 1_000));
    expect(screen.getByTestId('negative')).toHaveTextContent(String(startMs + 1_000));
    expect(screen.getByTestId('nan')).toHaveTextContent(String(startMs + 1_000));
    expect(screen.getByTestId('inf')).toHaveTextContent(String(startMs + 1_000));

    unmount();
  });
});
