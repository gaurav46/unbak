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
});
