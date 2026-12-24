import { Profiler } from 'react';
import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useLiveClock } from './useLiveClock';

function ClockProbe({ enabled, label }: { enabled: boolean; label: string }) {
  const nowMs = useLiveClock(enabled);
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
});
