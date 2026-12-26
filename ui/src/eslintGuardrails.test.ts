import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const UI_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('ESLint button primitive guardrails', () => {
  const eslint = new ESLint({ cwd: UI_ROOT });

  async function lintSnippet(code: string) {
    const results = await eslint.lintText(code, {
      filePath: resolve(UI_ROOT, 'src/components/FormControls.tsx'),
    });
    return results.flatMap((result) =>
      result.messages.filter((msg) => msg.ruleId === 'no-restricted-syntax'),
    );
  }

  it('rejects ad-hoc rounded-*, padding, and font-weight overrides on OutlinedButton and ActionButton', async () => {
    const violations = await lintSnippet(`
      import { ActionButton, OutlinedButton } from './FormControls';

      export function BadButtons() {
        return (
          <div>
            <OutlinedButton className="rounded-md px-3 py-1.5 font-semibold">Bad outlined</OutlinedButton>
            <ActionButton className="rounded-lg px-4 py-2 font-bold">Bad action</ActionButton>
            <OutlinedButton className={\`rounded-xl \${'shrink-0'}\`}>Bad template</OutlinedButton>
          </div>
        );
      }
    `);

    const messages = violations.map((v) => v.message);
    expect(messages.some((m) => m.includes('rounded-*'))).toBe(true);
    expect(messages.some((m) => m.includes('padding'))).toBe(true);
    expect(messages.some((m) => m.includes('font-weight'))).toBe(true);
    expect(violations.length).toBeGreaterThanOrEqual(7);
  });

  it('allows typed size props, iconOnly, and layout utility classes on OutlinedButton and ActionButton', async () => {
    const violations = await lintSnippet(`
      import { ActionButton, OutlinedButton } from './FormControls';

      export function GoodButtons() {
        return (
          <div>
            <OutlinedButton size="sm" className="shrink-0 whitespace-nowrap">Small</OutlinedButton>
            <OutlinedButton iconOnly aria-label="Close" className="shrink-0">X</OutlinedButton>
            <ActionButton size="lg" className="w-full tabular-nums">Submit</ActionButton>
          </div>
        );
      }
    `);

    expect(violations).toEqual([]);
  });

  it('rejects passing the same pending identifier to both disabled and pending on ActionButton', async () => {
    const violations = await lintSnippet(`
      import { ActionButton } from './FormControls';

      export function RedundantPendingButtons({
        saving,
        submitting,
        isRetryPending,
        canExecute,
        submitIntent,
      }: {
        saving: boolean;
        submitting: boolean;
        isRetryPending: boolean;
        canExecute: boolean;
        submitIntent: 'save' | 'rescan';
      }) {
        return (
          <div>
            <ActionButton disabled={submitting} pending={submitting}>Submit</ActionButton>
            <ActionButton disabled={saving} pending={saving && submitIntent === 'save'}>Save</ActionButton>
            <ActionButton disabled={!canExecute || isRetryPending} pending={isRetryPending && canExecute}>Retry</ActionButton>
          </div>
        );
      }
    `);

    expect(violations).toHaveLength(3);
    for (const v of violations) {
      expect(v.message).toContain('preserving keyboard focus');
    }
  });

  it('allows non-pending preconditions and sibling-exclusion guards on ActionButton', async () => {
    const violations = await lintSnippet(`
      import { ActionButton } from './FormControls';

      export function ValidPendingButtons({
        saving,
        isBlocked,
        isRetryPending,
        isRetryingThisPartition,
        canExecute,
        submitIntent,
      }: {
        saving: boolean;
        isBlocked: boolean;
        isRetryPending: boolean;
        isRetryingThisPartition: boolean;
        canExecute: boolean;
        submitIntent: 'save' | 'rescan';
      }) {
        return (
          <div>
            <ActionButton disabled={isBlocked} pending={saving}>Submit</ActionButton>
            <ActionButton disabled={saving && submitIntent !== 'save'} pending={saving && submitIntent === 'save'}>Save</ActionButton>
            <ActionButton disabled={!canExecute || (isRetryPending && !isRetryingThisPartition)} pending={isRetryPending && isRetryingThisPartition}>Retry</ActionButton>
          </div>
        );
      }
    `);

    expect(violations).toEqual([]);
  });
});

describe('ESLint legacy Lucide icon alias guardrails', () => {
  const eslint = new ESLint({ cwd: UI_ROOT });

  async function lintLucideImports(code: string) {
    const results = await eslint.lintText(code, {
      filePath: resolve(UI_ROOT, 'src/components/FormControls.tsx'),
    });
    return results.flatMap((result) =>
      result.messages.filter((msg) => msg.ruleId === 'no-restricted-imports'),
    );
  }

  it('rejects deprecated lucide-react icon aliases and names the canonical replacements', async () => {
    const violations = await lintLucideImports(`
      import { AlertTriangle, CheckCircle2, Loader2 } from 'lucide-react';

      export const icons = [AlertTriangle, CheckCircle2, Loader2];
    `);

    const messages = violations.map((v) => v.message);
    expect(violations).toHaveLength(3);
    expect(messages.some((m) => m.includes('TriangleExclamationPoint'))).toBe(true);
    expect(messages.some((m) => m.includes('CircleCheck'))).toBe(true);
    expect(messages.some((m) => m.includes('LoaderCircle'))).toBe(true);
  });

  it('allows canonical lucide-react icon imports', async () => {
    const violations = await lintLucideImports(`
      import { CircleCheck, LoaderCircle, TriangleExclamationPoint } from 'lucide-react';

      export const icons = [CircleCheck, LoaderCircle, TriangleExclamationPoint];
    `);

    expect(violations).toEqual([]);
  });
});
