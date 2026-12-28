import { Virtualizer, type Range, type Rect } from '@tanstack/react-virtual';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createFocusPinnedRangeExtractor,
  createPinnedRangeExtractor,
  measureDocumentOffsetTop,
  observeElementRectWithFallback,
  observeWindowRectWithFallback,
} from './virtualizer';

function makeElementWithRect(width: number, height: number): HTMLDivElement {
  const element = document.createElement('div');
  vi.spyOn(element, 'getBoundingClientRect').mockImplementation(
    () =>
      ({
        width,
        height,
        top: 0,
        right: width,
        bottom: height,
        left: 0,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) satisfies DOMRect,
  );
  return element;
}

function makeVirtualizer(
  element: HTMLDivElement | null,
  initialRect?: Rect,
): Virtualizer<HTMLDivElement, HTMLElement> {
  const instance = new Virtualizer<HTMLDivElement, HTMLElement>({
    count: 0,
    getScrollElement: () => element,
    estimateSize: () => 48,
    scrollToFn: () => undefined,
    observeElementRect: observeElementRectWithFallback,
    observeElementOffset: () => undefined,
    initialRect,
  });
  instance.scrollElement = element;
  return instance;
}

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

describe('observeElementRectWithFallback', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('returns early without emitting or observing when scrollElement is null', () => {
    const records = installFakeResizeObserver();
    const cb = vi.fn<(rect: Rect) => void>();
    const instance = makeVirtualizer(null, { width: 800, height: 420 });

    const cleanup = observeElementRectWithFallback(instance, cb);

    expect(cleanup).toBeUndefined();
    expect(cb).not.toHaveBeenCalled();
    expect(records).toHaveLength(0);
  });

  it('emits measured positive dimensions immediately', () => {
    installFakeResizeObserver();
    const cb = vi.fn<(rect: Rect) => void>();
    const element = makeElementWithRect(1280, 640);
    const instance = makeVirtualizer(element, { width: 1080, height: 520 });

    const cleanup = observeElementRectWithFallback(instance, cb);

    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenLastCalledWith({ width: 1280, height: 640 });
    expect(typeof cleanup).toBe('function');
  });

  it('falls back per axis to initialRect when width or height is zero or non-positive', () => {
    installFakeResizeObserver();

    const bothZeroCb = vi.fn<(rect: Rect) => void>();
    observeElementRectWithFallback(
      makeVirtualizer(makeElementWithRect(0, 0), { width: 1080, height: 520 }),
      bothZeroCb,
    );
    expect(bothZeroCb).toHaveBeenCalledWith({ width: 1080, height: 520 });

    const zeroWidthCb = vi.fn<(rect: Rect) => void>();
    observeElementRectWithFallback(
      makeVirtualizer(makeElementWithRect(0, 310), { width: 920, height: 460 }),
      zeroWidthCb,
    );
    expect(zeroWidthCb).toHaveBeenCalledWith({ width: 920, height: 310 });

    const zeroHeightCb = vi.fn<(rect: Rect) => void>();
    observeElementRectWithFallback(
      makeVirtualizer(makeElementWithRect(640, 0), { width: 760, height: 320 }),
      zeroHeightCb,
    );
    expect(zeroHeightCb).toHaveBeenCalledWith({ width: 640, height: 320 });
  });

  it('defaults fallback dimensions to 0 when initialRect is omitted', () => {
    installFakeResizeObserver();
    const cb = vi.fn<(rect: Rect) => void>();
    const element = makeElementWithRect(0, 0);
    const instance = makeVirtualizer(element);

    observeElementRectWithFallback(instance, cb);

    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith({ width: 0, height: 0 });
  });

  it('emits initial rect and returns undefined when ResizeObserver is unavailable', () => {
    vi.stubGlobal('ResizeObserver', undefined);
    const cb = vi.fn<(rect: Rect) => void>();
    const element = makeElementWithRect(0, 0);
    const instance = makeVirtualizer(element, { width: 800, height: 720 });

    const cleanup = observeElementRectWithFallback(instance, cb);

    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith({ width: 800, height: 720 });
    expect(cleanup).toBeUndefined();
  });

  it('subscribes with ResizeObserver, emits updates on resize, and disconnects on cleanup', () => {
    const records = installFakeResizeObserver();
    const cb = vi.fn<(rect: Rect) => void>();
    const element = document.createElement('div');
    let currentWidth = 0;
    let currentHeight = 0;
    vi.spyOn(element, 'getBoundingClientRect').mockImplementation(
      () =>
        ({
          width: currentWidth,
          height: currentHeight,
          top: 0,
          right: currentWidth,
          bottom: currentHeight,
          left: 0,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) satisfies DOMRect,
    );
    const instance = makeVirtualizer(element, { width: 760, height: 280 });

    const cleanup = observeElementRectWithFallback(instance, cb);

    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenLastCalledWith({ width: 760, height: 280 });
    expect(records).toHaveLength(1);
    const record = records[0];
    expect(record).toBeDefined();
    expect(record?.observed).toEqual([element]);
    expect(record?.disconnected).toBe(false);

    currentWidth = 1024;
    currentHeight = 512;
    if (record) {
      record.callback([], record.observer);
    }

    expect(cb).toHaveBeenCalledTimes(2);
    expect(cb).toHaveBeenLastCalledWith({ width: 1024, height: 512 });

    expect(cleanup).toBeTypeOf('function');
    cleanup?.();
    expect(record?.disconnected).toBe(true);
  });
});

describe('observeWindowRectWithFallback', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makeWindowVirtualizer(
    win: Window | null,
    initialRect?: Rect,
  ): Virtualizer<Window, HTMLElement> {
    const instance = new Virtualizer<Window, HTMLElement>({
      count: 0,
      getScrollElement: () => win,
      estimateSize: () => 220,
      scrollToFn: () => undefined,
      observeElementRect: observeWindowRectWithFallback,
      observeElementOffset: () => undefined,
      initialRect,
    });
    instance.scrollElement = win;
    return instance;
  }

  it('returns early when scrollElement is null', () => {
    const cb = vi.fn<(rect: Rect) => void>();
    const instance = makeWindowVirtualizer(null, { width: 1024, height: 768 });

    const cleanup = observeWindowRectWithFallback(instance, cb);

    expect(cleanup).toBeUndefined();
    expect(cb).not.toHaveBeenCalled();
  });

  it('falls back per axis to initialRect when window dimensions are non-positive and updates on resize', () => {
    const cb = vi.fn<(rect: Rect) => void>();
    let innerWidth = 0;
    let innerHeight = 0;
    vi.spyOn(window, 'innerWidth', 'get').mockImplementation(() => innerWidth);
    vi.spyOn(window, 'innerHeight', 'get').mockImplementation(() => innerHeight);

    const instance = makeWindowVirtualizer(window, { width: 1024, height: 768 });
    const cleanup = observeWindowRectWithFallback(instance, cb);

    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenLastCalledWith({ width: 1024, height: 768 });

    innerWidth = 1280;
    innerHeight = 900;
    window.dispatchEvent(new Event('resize'));

    expect(cb).toHaveBeenCalledTimes(2);
    expect(cb).toHaveBeenLastCalledWith({ width: 1280, height: 900 });

    cleanup?.();
    innerWidth = 800;
    window.dispatchEvent(new Event('resize'));
    expect(cb).toHaveBeenCalledTimes(2);
  });
});

describe('measureDocumentOffsetTop', () => {
  function setOffsetGeometry(
    element: HTMLElement,
    offsetTop: number,
    offsetParent: Element | null,
  ): void {
    Object.defineProperty(element, 'offsetTop', {
      configurable: true,
      get: () => offsetTop,
    });
    Object.defineProperty(element, 'offsetParent', {
      configurable: true,
      get: () => offsetParent,
    });
  }

  it('returns the element offsetTop when offsetParent is null', () => {
    const node = document.createElement('div');
    setOffsetGeometry(node, 140, null);

    expect(measureDocumentOffsetTop(node)).toBe(140);
  });

  it('sums offsetTop across nested HTMLElement offsetParent chains', () => {
    const root = document.createElement('div');
    const section = document.createElement('section');
    const list = document.createElement('div');

    setOffsetGeometry(root, 48, null);
    setOffsetGeometry(section, 112, root);
    setOffsetGeometry(list, 64, section);

    expect(measureDocumentOffsetTop(list)).toBe(224);
  });

  it('stops walking when an offsetParent is not an HTMLElement', () => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const child = document.createElement('div');
    setOffsetGeometry(child, 85, svg);

    expect(measureDocumentOffsetTop(child)).toBe(85);
  });
});

describe('createFocusPinnedRangeExtractor', () => {
  const baseRange: Range = {
    startIndex: 10,
    endIndex: 12,
    overscan: 2,
    count: 30,
  };

  it('matches defaultRangeExtractor when pinned index is null', () => {
    const extract = createFocusPinnedRangeExtractor(() => null);
    expect(extract(baseRange)).toEqual([8, 9, 10, 11, 12, 13, 14]);
  });

  it('inserts a pinned index before the visible range in ascending order', () => {
    const extract = createFocusPinnedRangeExtractor(() => 2);
    expect(extract(baseRange)).toEqual([2, 8, 9, 10, 11, 12, 13, 14]);
  });

  it('does not duplicate a pinned index already inside the visible or overscan range', () => {
    const extract = createFocusPinnedRangeExtractor(() => 10);
    expect(extract(baseRange)).toEqual([8, 9, 10, 11, 12, 13, 14]);
  });

  it('inserts a pinned index after the visible range in ascending order', () => {
    const extract = createFocusPinnedRangeExtractor(() => 25);
    expect(extract(baseRange)).toEqual([8, 9, 10, 11, 12, 13, 14, 25]);
  });

  it('ignores out-of-bounds and non-integer pinned indices', () => {
    expect(createFocusPinnedRangeExtractor(() => -1)(baseRange)).toEqual([
      8, 9, 10, 11, 12, 13, 14,
    ]);
    expect(createFocusPinnedRangeExtractor(() => 30)(baseRange)).toEqual([
      8, 9, 10, 11, 12, 13, 14,
    ]);
    expect(createFocusPinnedRangeExtractor(() => 100)(baseRange)).toEqual([
      8, 9, 10, 11, 12, 13, 14,
    ]);
    expect(createFocusPinnedRangeExtractor(() => Number.NaN)(baseRange)).toEqual([
      8, 9, 10, 11, 12, 13, 14,
    ]);
    expect(createFocusPinnedRangeExtractor(() => 2.5)(baseRange)).toEqual([
      8, 9, 10, 11, 12, 13, 14,
    ]);
  });

  it('returns an empty array when range count is zero', () => {
    const emptyRange: Range = { startIndex: 0, endIndex: 0, overscan: 2, count: 0 };
    expect(createFocusPinnedRangeExtractor(() => 0)(emptyRange)).toEqual([]);
  });
});

describe('createPinnedRangeExtractor', () => {
  const baseRange: Range = {
    startIndex: 10,
    endIndex: 12,
    overscan: 2,
    count: 30,
  };

  it('matches defaultRangeExtractor when no pinned indices are provided', () => {
    const extract = createPinnedRangeExtractor(() => []);
    expect(extract(baseRange)).toEqual([8, 9, 10, 11, 12, 13, 14]);
  });

  it('inserts pinned indices before and after the visible range in ascending order without duplicates', () => {
    const extract = createPinnedRangeExtractor(() => [25, 2, 10, 2, 25]);
    expect(extract(baseRange)).toEqual([2, 8, 9, 10, 11, 12, 13, 14, 25]);
  });

  it('does not duplicate pinned indices already inside the visible or overscan range', () => {
    const extract = createPinnedRangeExtractor(() => [8, 10, 14]);
    expect(extract(baseRange)).toEqual([8, 9, 10, 11, 12, 13, 14]);
  });

  it('ignores null, undefined, out-of-bounds, and non-integer pinned indices', () => {
    const extract = createPinnedRangeExtractor(() => [
      null,
      undefined,
      -1,
      30,
      100,
      Number.NaN,
      2.5,
      3,
    ]);
    expect(extract(baseRange)).toEqual([3, 8, 9, 10, 11, 12, 13, 14]);
  });

  it('returns an empty array when range count is zero', () => {
    const emptyRange: Range = { startIndex: 0, endIndex: 0, overscan: 2, count: 0 };
    expect(createPinnedRangeExtractor(() => [0, 1])(emptyRange)).toEqual([]);
  });
});
