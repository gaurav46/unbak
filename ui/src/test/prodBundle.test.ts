/**
 * Verifies that Vite production builds strip all MODE-gated `@testOnly` hooks,
 * render observers, profiler contexts, and mutable test globals.
 */
import { resolve } from 'node:path';
import { build } from 'vite';
import { describe, expect, it } from 'vitest';

const FORBIDDEN_PROD_TEST_ONLY_SYMBOLS = [
  'SyncPanelProfilerContext',
  'wrapWithSectionProfiler',
  'jobLogRenderObserver',
  'subsetGraphRenderObserver',
  'lazyImportInterceptor',
  'lazyRetryBaseDelayMs',
  'registeredLoaders',
  'probePollIntervalMs',
  'probePollTimeoutMs',
  'runPollIntervalMs',
  'queryRetryBaseDelayMs',
] as const;

interface ChunkCode {
  fileName: string;
  code: string;
}

interface SymbolLeak {
  fileName: string;
  symbol: string;
}

function findLeakedTestOnlySymbols(chunks: readonly ChunkCode[]): SymbolLeak[] {
  const leaks: SymbolLeak[] = [];
  for (const chunk of chunks) {
    for (const symbol of FORBIDDEN_PROD_TEST_ONLY_SYMBOLS) {
      if (chunk.code.includes(symbol)) {
        leaks.push({ fileName: chunk.fileName, symbol });
      }
    }
  }
  return leaks;
}

describe('production bundle test-only symbol stripping', () => {
  it('detects when a gated test-only symbol leaks into a chunk', () => {
    const leaks = findLeakedTestOnlySymbols([
      {
        fileName: 'assets/example.js',
        code: 'var jobLogRenderObserver = null; jobLogRenderObserver?.("JobLogList");',
      },
      {
        fileName: 'assets/clean.js',
        code: 'export const ok = 2000;',
      },
    ]);

    expect(leaks).toEqual([{ fileName: 'assets/example.js', symbol: 'jobLogRenderObserver' }]);
  });

  it('emits zero gated test-only symbols in an unminified production Vite build', async () => {
    const uiRoot = resolve(__dirname, '..', '..');
    const output = await build({
      root: uiRoot,
      configFile: resolve(uiRoot, 'vite.config.ts'),
      mode: 'production',
      logLevel: 'silent',
      build: {
        minify: false,
        write: false,
      },
    });

    const outputs = Array.isArray(output) ? output : [output];
    const chunks: ChunkCode[] = [];
    for (const bundle of outputs) {
      if (!('output' in bundle)) {
        continue;
      }
      for (const item of bundle.output) {
        if (item.type === 'chunk') {
          chunks.push({ fileName: item.fileName, code: item.code });
        }
      }
    }

    expect(chunks.length).toBeGreaterThan(0);
    expect(findLeakedTestOnlySymbols(chunks)).toEqual([]);
  }, 30_000);
});
