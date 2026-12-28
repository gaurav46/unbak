import { useMemo, useRef, type RefObject } from 'react';
import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useWindowVirtualizerGeometry } from './useWindowVirtualizerGeometry';

interface FakeResizeObserverRecord {
  observer: ResizeObserver;
  callback: ResizeObserverCallback;
  observed: Element[];
  disconnected: boolean;
}

function installFakeResizeObserver(): FakeResizeObserverRecord[] {
  const records: FakeResizeObserverRecord[] = [];
  class FakeResizeObserver implements ResizeObserver {
    private readonly record: FakeResizeObserverRecord;

    constructor(callback: ResizeObserverCallback) {
      this.record = { observer: this, callback, observed: [], disconnected: false };
      records.push(this.record);
    }

    observe(target: Element): void {
      this.record.observed.push(target);
    }

    unobserve(): void {}

    disconnect(): void {
      this.record.disconnected = true;
    }
  }
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  return records;
}

function mockElementWidth(
  element: HTMLElement,
  getRectWidth: () => number,
  getOffsetWidth: () => number = () => 0,
): void {
  vi.spyOn(element, 'getBoundingClientRect').mockImplementation(
    () =>
      ({
        width: getRectWidth(),
        height: 400,
        top: 0,
        right: getRectWidth(),
        bottom: 400,
        left: 0,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) satisfies DOMRect,
  );
  Object.defineProperty(element, 'offsetWidth', {
    configurable: true,
    get: getOffsetWidth,
  });
}

function mockOffsetTop(element: HTMLElement, getOffsetTop: () => number): void {
  Object.defineProperty(element, 'offsetTop', {
    configurable: true,
    get: getOffsetTop,
  });
  Object.defineProperty(element, 'offsetParent', {
    configurable: true,
    get: () => null,
  });
}

interface HarnessProps {
  ancestorLevels?: number;
  includeExternalRef?: boolean;
  layoutSyncKey?: string;
  measureKey?: string | boolean;
  onMeasure?: () => void;
  containerRefOut?: RefObject<HTMLDivElement | null>;
  parentRefOut?: RefObject<HTMLDivElement | null>;
  grandparentRefOut?: RefObject<HTMLDivElement | null>;
  externalRefOut?: RefObject<HTMLDivElement | null>;
}

function GeometryHarness({
  ancestorLevels,
  includeExternalRef = false,
  layoutSyncKey,
  measureKey,
  onMeasure,
  containerRefOut,
  parentRefOut,
  grandparentRefOut,
  externalRefOut,
}: HarnessProps) {
  const internalContainerRef = useRef<HTMLDivElement | null>(null);
  const internalExternalRef = useRef<HTMLDivElement | null>(null);
  const containerRef = containerRefOut ?? internalContainerRef;
  const externalRef = externalRefOut ?? internalExternalRef;
  const observedRefs = useMemo(
    () => (includeExternalRef ? [externalRef] : undefined),
    [externalRef, includeExternalRef],
  );

  const scrollMargin = useWindowVirtualizerGeometry({
    containerRef,
    ancestorLevels,
    observedRefs,
    layoutSyncKey,
    measureKey,
    onMeasure,
  });

  return (
    <div ref={grandparentRefOut} data-testid="grandparent">
      <div ref={externalRef} data-testid="external-banners" />
      <div ref={parentRefOut} data-testid="parent">
        <div ref={containerRef} data-testid="container" data-scroll-margin={scrollMargin} />
      </div>
    </div>
  );
}

describe('useWindowVirtualizerGeometry', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('syncs scrollMargin on mount and ResizeObserver updates, calling onMeasure only when width changes', () => {
    const records = installFakeResizeObserver();
    const onMeasure = vi.fn();
    let currentOffsetTop = 180;
    let currentRectWidth = 960;
    let currentOffsetWidth = 0;

    const offsetTopSpy = vi
      .spyOn(HTMLElement.prototype, 'offsetTop', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.getAttribute('data-testid') === 'container' ? currentOffsetTop : 0;
      });

    render(<GeometryHarness layoutSyncKey="v1" measureKey={false} onMeasure={onMeasure} />);
    const container = screen.getByTestId('container');
    mockElementWidth(
      container,
      () => currentRectWidth,
      () => currentOffsetWidth,
    );

    expect(container).toHaveAttribute('data-scroll-margin', '180');
    expect(onMeasure).not.toHaveBeenCalled();
    expect(records).toHaveLength(1);
    const record = records[0]!;

    // First ResizeObserver notification seeds width (from 0 -> 960) and updates scrollMargin.
    currentOffsetTop = 240;
    act(() => {
      record.callback([], record.observer);
    });
    expect(container).toHaveAttribute('data-scroll-margin', '240');
    expect(onMeasure).toHaveBeenCalledTimes(1);

    // Offset change alone without width change updates scrollMargin without calling onMeasure.
    currentOffsetTop = 310;
    act(() => {
      record.callback([], record.observer);
    });
    expect(container).toHaveAttribute('data-scroll-margin', '310');
    expect(onMeasure).toHaveBeenCalledTimes(1);

    // Falling back to offsetWidth when getBoundingClientRect().width is 0 detects width changes.
    currentRectWidth = 0;
    currentOffsetWidth = 720;
    act(() => {
      record.callback([], record.observer);
    });
    expect(onMeasure).toHaveBeenCalledTimes(2);

    offsetTopSpy.mockRestore();
  });

  it('separates layoutSyncKey re-sync from forced measureKey re-measurement', () => {
    installFakeResizeObserver();
    const onMeasure = vi.fn();
    let currentOffsetTop = 120;

    const offsetTopSpy = vi
      .spyOn(HTMLElement.prototype, 'offsetTop', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.getAttribute('data-testid') === 'container' ? currentOffsetTop : 0;
      });

    const { rerender } = render(
      <GeometryHarness layoutSyncKey="banner-0" measureKey={false} onMeasure={onMeasure} />,
    );
    const container = screen.getByTestId('container');
    expect(container).toHaveAttribute('data-scroll-margin', '120');
    expect(onMeasure).not.toHaveBeenCalled();

    // Changing only layoutSyncKey updates scrollMargin without forcing onMeasure.
    currentOffsetTop = 196;
    rerender(<GeometryHarness layoutSyncKey="banner-1" measureKey={false} onMeasure={onMeasure} />);
    expect(container).toHaveAttribute('data-scroll-margin', '196');
    expect(onMeasure).not.toHaveBeenCalled();

    // Changing measureKey updates scrollMargin and forces onMeasure.
    currentOffsetTop = 228;
    rerender(<GeometryHarness layoutSyncKey="banner-1" measureKey={true} onMeasure={onMeasure} />);
    expect(container).toHaveAttribute('data-scroll-margin', '228');
    expect(onMeasure).toHaveBeenCalledTimes(1);

    offsetTopSpy.mockRestore();
  });

  it('observes container plus configured ancestor levels and external element refs', () => {
    const records = installFakeResizeObserver();
    const containerRef = { current: null as HTMLDivElement | null };
    const parentRef = { current: null as HTMLDivElement | null };
    const grandparentRef = { current: null as HTMLDivElement | null };
    const externalRef = { current: null as HTMLDivElement | null };

    render(
      <GeometryHarness
        ancestorLevels={2}
        includeExternalRef
        containerRefOut={containerRef}
        parentRefOut={parentRef}
        grandparentRefOut={grandparentRef}
        externalRefOut={externalRef}
      />,
    );

    expect(records).toHaveLength(1);
    expect(records[0]!.observed).toEqual([
      containerRef.current,
      parentRef.current,
      grandparentRef.current,
      externalRef.current,
    ]);
  });

  it('falls back to window resize and layout keys when ResizeObserver is unavailable, and cleans up on unmount', () => {
    vi.stubGlobal('ResizeObserver', undefined);
    const onMeasure = vi.fn();
    let currentOffsetTop = 150;

    const { rerender, unmount } = render(
      <GeometryHarness layoutSyncKey="k1" measureKey="m1" onMeasure={onMeasure} />,
    );
    const container = screen.getByTestId('container');
    mockOffsetTop(container, () => currentOffsetTop);

    // Sync via layoutSyncKey update without ResizeObserver.
    currentOffsetTop = 210;
    rerender(<GeometryHarness layoutSyncKey="k2" measureKey="m1" onMeasure={onMeasure} />);
    expect(container).toHaveAttribute('data-scroll-margin', '210');
    expect(onMeasure).not.toHaveBeenCalled();

    // Window resize updates scrollMargin and forces onMeasure.
    currentOffsetTop = 275;
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(container).toHaveAttribute('data-scroll-margin', '275');
    expect(onMeasure).toHaveBeenCalledTimes(1);

    // Unmounting removes the window resize listener.
    unmount();
    currentOffsetTop = 340;
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(onMeasure).toHaveBeenCalledTimes(1);
  });

  it('disconnects ResizeObserver and removes window resize listener on unmount', () => {
    const records = installFakeResizeObserver();
    const onMeasure = vi.fn();

    const { unmount } = render(<GeometryHarness ancestorLevels={1} onMeasure={onMeasure} />);
    expect(records).toHaveLength(1);
    expect(records[0]!.disconnected).toBe(false);

    unmount();

    expect(records[0]!.disconnected).toBe(true);
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(onMeasure).not.toHaveBeenCalled();
  });
});
