import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { beforeAll, describe, expect, it } from 'vitest';

const UI_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sharedEslint = new ESLint({ cwd: UI_ROOT });

beforeAll(async () => {
  await sharedEslint.calculateConfigForFile(resolve(UI_ROOT, 'src/components/FormControls.tsx'));
}, 30_000);

describe('ESLint button primitive guardrails', () => {
  async function lintSnippet(code: string, relativePath = 'src/components/FormControls.tsx') {
    const results = await sharedEslint.lintText(code, {
      filePath: resolve(UI_ROOT, relativePath),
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

  it('rejects unmapped bg-black and bg-black/* classes while allowing bg-slate-900/* and bg-scrim/*', async () => {
    const violations = await lintSnippet(
      `
      export function BadBlackHover() {
        return (
          <div className="bg-black/40">
            <button type="button" aria-label="Dismiss" className="rounded-md p-1 hover:bg-black/5">
              X
            </button>
            <div className={\`fixed inset-0 \${'z-50'} bg-black/50\`} />
          </div>
        );
      }
    `,
      'src/components/RealtimeNotifications.tsx',
    );

    expect(violations).toHaveLength(3);
    expect(violations.every((v) => v.message.includes('bg-slate-900/*'))).toBe(true);
    expect(violations.every((v) => v.message.includes('bg-scrim/*'))).toBe(true);

    const allowedViolations = await lintSnippet(
      `
      export function GoodDarkSafeBackgrounds() {
        return (
          <div className="fixed inset-0 bg-scrim/50 dark:bg-scrim/70">
            <button type="button" aria-label="Dismiss" className="rounded-full p-1 hover:bg-slate-900/10">
              X
            </button>
          </div>
        );
      }
    `,
      'src/components/RealtimeNotifications.tsx',
    );

    expect(allowedViolations).toEqual([]);
  });

  it('rejects raw primary <button> elements outside FormControls.tsx while allowing primitives, icon-only close buttons, and tabs/toggles', async () => {
    const violations = await lintSnippet(
      `
      export function BadRawPrimaryButtons() {
        return (
          <div>
            <button type="button" className="rounded-lg bg-primary px-4 py-2 text-on-primary">
              Refresh now
            </button>
            <button type="button" className="rounded-full bg-indigo-600 px-3 py-1.5 text-white">
              Save &amp; continue
            </button>
            <button type="button" className={\`inline-flex bg-primary \${'shrink-0'}\`}>
              Retry
            </button>
          </div>
        );
      }
    `,
      'src/components/RealtimeNotifications.tsx',
    );

    expect(violations).toHaveLength(3);
    expect(violations.every((v) => v.message.includes('ActionButton'))).toBe(true);

    const allowedInConsumer = await lintSnippet(
      `
      import { ActionButton } from './FormControls';

      export function AllowedButtons() {
        return (
          <div>
            <ActionButton tone="primary" size="sm">Refresh now</ActionButton>
            <button type="button" aria-label="Close" className="h-8 w-8 rounded-full hover:bg-slate-100">
              X
            </button>
            <button type="button" role="tab" aria-selected={true} className="bg-primary text-on-primary">
              Active tab
            </button>
            <button type="button" aria-pressed={true} className="bg-indigo-600 text-white">
              All Tables
            </button>
          </div>
        );
      }
    `,
      'src/components/RealtimeNotifications.tsx',
    );

    expect(allowedInConsumer).toEqual([]);

    const allowedInFormControls = await lintSnippet(
      `
      export function PrimitiveButton() {
        return (
          <button type="button" className="rounded-full bg-primary text-on-primary">
            Canonical primitive
          </button>
        );
      }
    `,
      'src/components/FormControls.tsx',
    );

    expect(allowedInFormControls).toEqual([]);
  });

  it('rejects passing disabled and title without disabledReason on ActionButton, OutlinedButton, SoftDisabledButton, and Switch', async () => {
    const violations = await lintSnippet(
      `
      import { ActionButton, OutlinedButton, SoftDisabledButton, Switch } from './FormControls';

      export function BadDisabledTitleControls({ blocked }: { blocked: boolean }) {
        return (
          <div>
            <ActionButton disabled={blocked} title="Blocked by policy">Invite</ActionButton>
            <OutlinedButton disabled={blocked} title="Blocked by policy">Resend</OutlinedButton>
            <SoftDisabledButton disabled={blocked} title="Blocked by policy">Reset</SoftDisabledButton>
            <Switch checked={false} disabled={blocked} title="Blocked by policy" aria-label="Toggle" />
          </div>
        );
      }
    `,
      'src/components/RealtimeNotifications.tsx',
    );

    expect(violations).toHaveLength(4);
    for (const v of violations) {
      expect(v.message).toContain('disabledReason');
    }
  });

  it('allows disabledReason (with or without title), disabled alone, and title alone on button and switch primitives', async () => {
    const violations = await lintSnippet(
      `
      import { ActionButton, OutlinedButton, SoftDisabledButton, Switch } from './FormControls';

      export function GoodDisabledReasonControls({ blocked }: { blocked: boolean }) {
        return (
          <div>
            <ActionButton disabled={blocked} disabledReason={blocked ? 'SSO required' : undefined}>
              Invite
            </ActionButton>
            <OutlinedButton
              disabled={blocked}
              disabledReason={blocked ? 'SSO required' : undefined}
              title="Custom hover tooltip"
            >
              Resend
            </OutlinedButton>
            <SoftDisabledButton disabled={blocked}>Busy</SoftDisabledButton>
            <Switch checked={true} title="Enable feature" aria-label="Enable feature" />
          </div>
        );
      }
    `,
      'src/components/RealtimeNotifications.tsx',
    );

    expect(violations).toEqual([]);
  });

  it('rejects raw <button> elements pairing disabled with title outside FormControls.tsx', async () => {
    const snippet = `
      export function BadRawDisabledTitleButton({ blocked }: { blocked: boolean }) {
        return (
          <button type="button" disabled={blocked} title={blocked ? 'Limit reached' : undefined}>
            Manual path
          </button>
        );
      }
    `;

    for (const filePath of [
      'src/components/JsonDocumentViewModal.tsx',
      'src/components/IncrementalTableModeConfig.tsx',
      'src/components/RealtimeNotifications.tsx',
      'src/components/SubsettingPanelBody.tsx',
      'src/screens/PolicyColumnGrid.tsx',
    ]) {
      const violations = await lintSnippet(snippet, filePath);
      expect(violations).toHaveLength(1);
      expect(violations[0]?.message).toContain('disabledReason');
    }

    const allowedInFormControls = await lintSnippet(
      `
      export function PrimitiveSoftDisabledButton({ disabled, title }: { disabled: boolean; title?: string }) {
        return (
          <button type="button" disabled={disabled} title={title}>
            Action
          </button>
        );
      }
    `,
      'src/components/FormControls.tsx',
    );

    expect(allowedInFormControls).toEqual([]);
  });

  it('rejects combining disabled with title on form input primitives and raw input, select, and textarea elements', async () => {
    const violations = await lintSnippet(
      `
      import { Checkbox, ClearableTextInput, Select, TextArea, TextInput } from './FormControls';

      export function BadDisabledTitleInputs({ locked }: { locked: boolean }) {
        return (
          <div>
            <Checkbox aria-label="Select row" disabled={locked} title="Locked by parent" />
            <Select aria-label="Role" disabled={locked} title="Roles unavailable">
              <option value="all">All</option>
            </Select>
            <TextInput aria-label="Key" disabled={locked} title="Read-only" />
            <ClearableTextInput
              aria-label="Output"
              value=""
              showClear={false}
              clearLabel="Clear"
              onClear={() => {}}
              disabled={locked}
              title="Read-only"
            />
            <TextArea aria-label="Notes" disabled={locked} title="Read-only" />
            <input type="text" aria-label="Raw input" disabled={locked} title="Read-only" />
            <select aria-label="Raw select" disabled={locked} title="Read-only">
              <option value="a">A</option>
            </select>
            <textarea aria-label="Raw textarea" disabled={locked} title="Read-only" />
          </div>
        );
      }
    `,
      'src/components/RealtimeNotifications.tsx',
    );

    expect(violations).toHaveLength(8);
    for (const v of violations) {
      expect(v.message).toContain('aria-describedby');
      expect(v.message).toContain('DetailPopover');
    }

    const allowedViolations = await lintSnippet(
      `
      import { Checkbox, ClearableTextInput, Select, TextArea, TextInput } from './FormControls';

      export function GoodFormInputs({ locked }: { locked: boolean }) {
        return (
          <div>
            <Checkbox aria-label="Select row" disabled={locked} aria-describedby="lock-note" />
            <Select aria-label="Role" disabled={locked} aria-describedby="lock-note">
              <option value="all">All</option>
            </Select>
            <TextInput aria-label="Key" disabled={locked} aria-describedby="lock-note" />
            <ClearableTextInput
              aria-label="Output"
              value=""
              showClear={false}
              clearLabel="Clear"
              onClear={() => {}}
              disabled={locked}
              aria-describedby="lock-note"
            />
            <TextArea aria-label="Notes" title="Optional notes" />
            <input type="text" aria-label="Raw input" disabled={locked} />
            <span id="lock-note">Locked by parent policy.</span>
          </div>
        );
      }
    `,
      'src/components/RealtimeNotifications.tsx',
    );

    expect(allowedViolations).toEqual([]);
  });

  it('rejects manual border-rose-600 on TextInput, Select, and TextArea without invalid, aria-invalid, or spread props', async () => {
    const violations = await lintSnippet(
      `
      import { Select, TextArea, TextInput } from './FormControls';

      export function BadManualErrorBorders({ ok }: { ok: boolean }) {
        return (
          <div>
            <TextInput className={\`w-full \${ok ? '' : 'border-rose-600'}\`} />
            <Select className="w-full border-rose-600" />
            <TextArea className={\`w-full border-rose-600 \${ok ? '' : 'font-mono'}\`} />
          </div>
        );
      }
    `,
      'src/components/WorkerZoneSelector.tsx',
    );

    expect(violations).toHaveLength(3);
    for (const v of violations) {
      expect(v.message).toContain('border-rose-600');
      expect(v.message).toContain('FormField');
    }

    const allowedViolations = await lintSnippet(
      `
      import { FormField, Select, TextArea, TextInput } from './FormControls';

      export function GoodFormControls({ ok }: { ok: boolean }) {
        return (
          <div>
            <FormField label="Zone" error={ok ? null : 'Invalid'}>
              {(controlProps) => <TextInput {...controlProps} className="w-full border-rose-600" />}
            </FormField>
            <Select aria-invalid={!ok} className={ok ? '' : 'border-rose-600'} />
            <TextArea invalid={!ok} className={ok ? '' : 'border-rose-600'} />
          </div>
        );
      }
    `,
      'src/components/WorkerZoneSelector.tsx',
    );

    expect(allowedViolations).toEqual([]);
  });
});

describe('ESLint legacy Lucide icon alias guardrails', () => {
  async function lintLucideImports(code: string) {
    const results = await sharedEslint.lintText(code, {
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

describe('ESLint React 19 context provider guardrails', () => {
  async function lintContextProvider(code: string, relativePath: string) {
    const results = await sharedEslint.lintText(code, {
      filePath: resolve(UI_ROOT, relativePath),
    });
    return results.flatMap((result) =>
      result.messages.filter((msg) => msg.ruleId === 'no-restricted-syntax'),
    );
  }

  it.each([
    'src/components/ModalDialog.tsx',
    'src/components/FormControls.tsx',
    'src/components/ScrollableRegion.tsx',
    'src/components/RecommendedRulesDrawer.tsx',
    'src/components/Tabs.tsx',
  ])('rejects deprecated <Context.Provider> syntax in %s', async (relativePath) => {
    const violations = await lintContextProvider(
      `
      import { createContext, type ReactNode } from 'react';

      const SomeContext = createContext<string>('');

      export function LegacyProvider({ value, children }: { value: string; children: ReactNode }) {
        return <SomeContext.Provider value={value}>{children}</SomeContext.Provider>;
      }
    `,
      relativePath,
    );

    expect(violations).toHaveLength(1);
    expect(violations[0]?.message).toContain('<Context value={...}>');
  });

  it('allows direct React 19 <Context value={...}> syntax', async () => {
    const violations = await lintContextProvider(
      `
      import { createContext, type ReactNode } from 'react';

      const SomeContext = createContext<string>('');

      export function ModernProvider({ value, children }: { value: string; children: ReactNode }) {
        return <SomeContext value={value}>{children}</SomeContext>;
      }
    `,
      'src/components/ModalDialog.tsx',
    );

    expect(violations).toEqual([]);
  });
});

describe('ESLint live status and LoadingStatus guardrails', () => {
  async function lintLiveRegionRules(
    code: string,
    relativePath = 'src/components/RealtimeNotifications.tsx',
  ) {
    const results = await sharedEslint.lintText(code, {
      filePath: resolve(UI_ROOT, relativePath),
    });
    return results.flatMap((result) =>
      result.messages.filter((msg) => msg.ruleId === 'no-restricted-syntax'),
    );
  }

  it('rejects conditionally mounted role="status" elements via &&, ternary, or .map()', async () => {
    const violations = await lintLiveRegionRules(`
      export function BadConditionalStatus({
        ready,
        msg,
        items,
      }: {
        ready: boolean;
        msg: string | null;
        items: string[];
      }) {
        return (
          <div>
            {msg && <div role="status">{msg}</div>}
            {ready ? <p role="status">Ready</p> : <span role="status">Waiting</span>}
            {items.map((item) => (
              <div key={item}>
                <p role="status">{item}</p>
              </div>
            ))}
          </div>
        );
      }
    `);

    expect(violations).toHaveLength(4);
    for (const v of violations) {
      expect(v.message).toContain('role="status"');
      expect(v.message).toContain('LiveStatusRegion');
    }
    expect(violations.some((v) => v.message.includes('.map()'))).toBe(true);
  });

  it('rejects interactive buttons nested inside role="status" or role="alert"', async () => {
    const violations = await lintLiveRegionRules(`
      import { ActionButton, OutlinedButton, SoftDisabledButton } from './FormControls';

      export function BadButtonsInLiveRegions() {
        return (
          <div>
            <div role="status">
              <span>Saved.</span>
              <button type="button">Copy</button>
              <div>
                <OutlinedButton size="sm">Retry</OutlinedButton>
                <ActionButton size="sm">Undo</ActionButton>
                <SoftDisabledButton type="button">Reset</SoftDisabledButton>
              </div>
            </div>
            <div role="alert">
              <span>Sync conflict.</span>
              <button type="button">Dismiss</button>
              <OutlinedButton size="sm">Details</OutlinedButton>
              <ActionButton size="sm">Resolve</ActionButton>
              <SoftDisabledButton type="button">Ignore</SoftDisabledButton>
            </div>
          </div>
        );
      }
    `);

    expect(violations).toHaveLength(8);
    expect(violations.filter((v) => v.message.includes('outside role="status"'))).toHaveLength(4);
    expect(violations.filter((v) => v.message.includes('outside role="alert"'))).toHaveLength(4);
  });

  it('allows sibling buttons adjacent to role="status" or role="alert" inside a shared container', async () => {
    const violations = await lintLiveRegionRules(`
      import { ActionButton, OutlinedButton, SoftDisabledButton } from './FormControls';

      export function GoodSiblingLayout() {
        return (
          <section>
            <p role="status">Saved</p>
            <p role="alert">Sync conflict</p>
            <button type="button">Close</button>
            <OutlinedButton size="sm">Retry</OutlinedButton>
            <ActionButton size="sm">Undo</ActionButton>
            <SoftDisabledButton type="button">Reset</SoftDisabledButton>
          </section>
        );
      }
    `);

    expect(violations).toEqual([]);
  });

  it('rejects <LoadingStatus> without an active prop outside fallback wrappers', async () => {
    const violations = await lintLiveRegionRules(`
      import { LoadingStatus } from './LiveStatusRegion';

      export function BadLoading() {
        return <div><LoadingStatus>Loading…</LoadingStatus></div>;
      }
    `);

    expect(violations).toHaveLength(1);
    expect(violations[0]?.message).toContain('active={...}');
  });

  it('rejects conditionally mounted <LoadingStatus> inside && or ternary branches outside Suspense fallbacks', async () => {
    const violations = await lintLiveRegionRules(`
      import { LoadingStatus } from './LiveStatusRegion';

      export function BadConditionalLoading({
        loading,
        hasError,
      }: {
        loading: boolean;
        hasError: boolean;
      }) {
        return (
          <div>
            {loading && <LoadingStatus active={loading}>Loading…</LoadingStatus>}
            {hasError ? (
              <LoadingStatus active={false}>Loading…</LoadingStatus>
            ) : (
              <LoadingStatus active={loading}>Loading…</LoadingStatus>
            )}
          </div>
        );
      }
    `);

    expect(violations).toHaveLength(3);
    for (const v of violations) {
      expect(v.message).toContain('Do not conditionally mount <LoadingStatus>');
    }
  });

  it('allows persistent role="status", actionSlot siblings, <LoadingStatus active={...}>, Suspense fallbacks, and approved fallback files', async () => {
    const validConsumer = await lintLiveRegionRules(`
      import { Suspense } from 'react';
      import { OutlinedButton } from './FormControls';
      import { LiveStatusRegion, LoadingStatus } from './LiveStatusRegion';

      export function GoodLiveRegions({
        loading,
        notice,
      }: {
        loading: boolean;
        notice: string | null;
      }) {
        return (
          <div>
            <LiveStatusRegion
              message={notice}
              actionSlot={<OutlinedButton size="sm">Retry</OutlinedButton>}
            />
            <LoadingStatus active={loading}>Loading…</LoadingStatus>
            <Suspense fallback={<LoadingStatus>Loading panel…</LoadingStatus>}>
              <div>Content</div>
            </Suspense>
          </div>
        );
      }
    `);

    expect(validConsumer).toEqual([]);

    const validSkeleton = await lintLiveRegionRules(
      `
      import { LoadingStatus } from './LiveStatusRegion';

      export function TableSkeleton() {
        return <LoadingStatus>Loading table…</LoadingStatus>;
      }
    `,
      'src/components/Skeleton.tsx',
    );

    expect(validSkeleton).toEqual([]);

    const validOidc = await lintLiveRegionRules(
      `
      import { LoadingStatus } from '../components/LiveStatusRegion';

      export function OidcCallbackScreen() {
        return <LoadingStatus>Completing sign-in…</LoadingStatus>;
      }
    `,
      'src/screens/OidcCallbackScreen.tsx',
    );

    expect(validOidc).toEqual([]);
  });
});

describe('ESLint disclosure aria-controls guardrails', () => {
  async function lintDisclosure(code: string, relativePath: string) {
    const results = await sharedEslint.lintText(code, {
      filePath: resolve(UI_ROOT, relativePath),
    });
    return results.flatMap((result) =>
      result.messages.filter((msg) => msg.ruleId === 'no-restricted-syntax'),
    );
  }

  it.each([
    'src/components/ModalDialog.tsx',
    'src/components/FormControls.tsx',
    'src/components/ScrollableRegion.tsx',
    'src/components/RecommendedRulesDrawer.tsx',
    'src/components/Tabs.tsx',
  ])('rejects aria-expanded without aria-controls or spread props in %s', async (relativePath) => {
    const violations = await lintDisclosure(
      `
      export function MissingAriaControls({ open }: { open: boolean }) {
        return (
          <button type="button" aria-expanded={open}>
            Toggle details
          </button>
        );
      }
    `,
      relativePath,
    );

    expect(violations).toHaveLength(1);
    expect(violations[0]?.message).toContain('aria-controls');
    expect(violations[0]?.message).toContain('useDisclosureProps');
  });

  it('allows conditional aria-controls and JSX spread props from disclosure helpers', async () => {
    const violations = await lintDisclosure(
      `
      import { useDisclosureProps } from './useDisclosureProps';

      export function ValidDisclosures({ open, panelId }: { open: boolean; panelId: string }) {
        const { triggerProps, panelProps } = useDisclosureProps({ open });
        return (
          <div>
            <button type="button" aria-expanded={open} aria-controls={open ? panelId : undefined}>
              Explicit conditional
            </button>
            <button {...triggerProps} type="button">
              Helper spread
            </button>
            {open && <div {...panelProps}>Content</div>}
          </div>
        );
      }
    `,
      'src/components/ModalDialog.tsx',
    );

    expect(violations).toEqual([]);
  });
});

describe('ESLint hover-only non-interactive title guardrails', () => {
  async function lintTitleGuardrails(
    code: string,
    relativePath = 'src/components/SsoIdentity.tsx',
  ) {
    const results = await sharedEslint.lintText(code, {
      filePath: resolve(UI_ROOT, relativePath),
    });
    return results.flatMap((result) =>
      result.messages.filter((msg) => msg.ruleId === 'no-restricted-syntax'),
    );
  }

  it('rejects hover-only title attributes on non-interactive span, div, code, p, td, time, abbr, h1-h6, and role=group elements', async () => {
    const violations = await lintTitleGuardrails(`
      export function BadTitleElements({ issuer, id, desc }: { issuer: string; id: string; desc: string }) {
        return (
          <div>
            <span title={\`SSO (\${issuer})\`} className="rounded-full bg-indigo-50 px-2 py-0.5 text-xs">
              SSO
            </span>
            <div title={desc} className="max-w-[200px] truncate text-xs">
              {desc}
            </div>
            <code title={id} className="font-mono text-xs">
              {id.slice(0, 8)}
            </code>
            <p title={desc} className="text-xs">
              Summary
            </p>
            <span role="group" aria-label="Live" title="Live" className="rounded-full px-2 py-0.5">
              Live
            </span>
            <time dateTime="2026-04-01" title="April 1, 2026">
              Apr 1
            </time>
            <abbr title="transform:invalid_date">Invalid date</abbr>
            <h1 title={desc}>Heading 1</h1>
            <h2 title={desc}>Heading 2</h2>
            <h3 title={desc}>Heading 3</h3>
            <h4 title={desc}>Heading 4</h4>
            <h5 title={desc}>Heading 5</h5>
            <h6 title={desc}>Heading 6</h6>
            <table aria-label="Sample">
              <tbody>
                <tr>
                  <td title={desc}>Cell</td>
                </tr>
              </tbody>
            </table>
          </div>
        );
      }
    `);

    expect(violations).toHaveLength(14);
    for (const v of violations) {
      expect(v.message).toContain('DetailPopover');
      expect(v.message).toContain('<abbr>');
      expect(v.message).toContain('<h1>–<h6>');
      expect(v.message).toContain('WCAG 2.2 SC 2.1.1');
    }
  });

  it('allows non-interactive elements without title, role=img indicators, and interactive elements', async () => {
    const violations = await lintTitleGuardrails(`
      export function GoodElements({ label }: { label: string }) {
        return (
          <div>
            <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-xs">SSO</span>
            <div className="max-w-[180px] truncate text-xs">{label}</div>
            <code className="font-mono text-xs">{label}</code>
            <p className="text-xs">{label}</p>
            <span role="img" aria-label="Healthy" title="Healthy" className="h-2 w-2 rounded-full" />
            <button type="button" title="Copy value">
              Copy
            </button>
          </div>
        );
      }
    `);

    expect(violations).toEqual([]);
  });
});

describe('ESLint direct navigator.clipboard.writeText guardrails', () => {
  async function lintClipboardGuardrails(code: string, relativePath: string) {
    const results = await sharedEslint.lintText(code, {
      filePath: resolve(UI_ROOT, relativePath),
    });
    return results.flatMap((result) =>
      result.messages.filter((msg) => msg.ruleId === 'no-restricted-syntax'),
    );
  }

  it('rejects direct navigator.clipboard.writeText calls in screens and components', async () => {
    const violations = await lintClipboardGuardrails(
      `
      export async function copyValue(value: string) {
        await navigator.clipboard.writeText(value);
      }
    `,
      'src/screens/user-management/ScimProvisioningTab.tsx',
    );

    expect(violations).toHaveLength(1);
    expect(violations[0]?.message).toContain('CopyButton');
    expect(violations[0]?.message).toContain('useCopyFeedback');
  });

  it('allows navigator.clipboard.writeText inside useCopyFeedback.ts and test files', async () => {
    const hookViolations = await lintClipboardGuardrails(
      `
      export async function writeTextHelper(value: string) {
        await navigator.clipboard.writeText(value);
      }
    `,
      'src/lib/useCopyFeedback.ts',
    );
    expect(hookViolations).toEqual([]);

    const testViolations = await lintClipboardGuardrails(
      `
      export async function testHelper(value: string) {
        await navigator.clipboard.writeText(value);
      }
    `,
      'src/components/CopyButton.test.tsx',
    );
    expect(testViolations).toEqual([]);
  });
});

describe('ESLint deprecated React FormEvent guardrails', () => {
  async function lintFormEventGuardrails(
    code: string,
    relativePath = 'src/screens/user-management/ApplicationsTab.tsx',
  ) {
    const results = await sharedEslint.lintText(code, {
      filePath: resolve(UI_ROOT, relativePath),
    });
    return results.flatMap((result) =>
      result.messages.filter(
        (msg) => msg.ruleId === 'no-restricted-imports' || msg.ruleId === 'no-restricted-syntax',
      ),
    );
  }

  it('rejects deprecated FormEvent imports from react', async () => {
    const inlineTypeImportViolations = await lintFormEventGuardrails(`
      import { useState, type FormEvent } from 'react';

      export function InlineTypeForm() {
        const [value] = useState('');
        const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
          event.preventDefault();
        };
        return <form onSubmit={handleSubmit}>{value}</form>;
      }
    `);

    expect(inlineTypeImportViolations).toHaveLength(1);
    expect(inlineTypeImportViolations[0]?.ruleId).toBe('no-restricted-imports');
    expect(inlineTypeImportViolations[0]?.message).toContain('SubmitEvent<HTMLFormElement>');

    const typeOnlyImportViolations = await lintFormEventGuardrails(`
      import type { FormEvent } from 'react';

      export function handleSubmit(event: FormEvent) {
        event.preventDefault();
      }
    `);

    expect(typeOnlyImportViolations).toHaveLength(1);
    expect(typeOnlyImportViolations[0]?.ruleId).toBe('no-restricted-imports');
    expect(typeOnlyImportViolations[0]?.message).toContain('SubmitEvent<HTMLFormElement>');
  });

  it('rejects deprecated React.FormEvent type annotations with or without type arguments', async () => {
    const violations = await lintFormEventGuardrails(
      `
      export function handleBare(e: React.FormEvent) {
        e.preventDefault();
      }

      export function handleGeneric(e: React.FormEvent<HTMLFormElement>) {
        e.preventDefault();
      }
    `,
      'src/screens/user-management/ScimProvisioningTab.tsx',
    );

    expect(violations).toHaveLength(2);
    for (const v of violations) {
      expect(v.ruleId).toBe('no-restricted-syntax');
      expect(v.message).toContain('SubmitEvent<HTMLFormElement>');
    }
  });

  it('allows SubmitEvent<HTMLFormElement> from react', async () => {
    const violations = await lintFormEventGuardrails(`
      import { type SubmitEvent } from 'react';

      export function ModernForm() {
        const handleSubmit = (event: SubmitEvent<HTMLFormElement>) => {
          event.preventDefault();
        };
        return <form onSubmit={handleSubmit} />;
      }
    `);

    expect(violations).toEqual([]);
  });
});

describe('ESLint accessible table name guardrails', () => {
  async function lintTableGuardrails(
    code: string,
    relativePath = 'src/components/ModalDialog.tsx',
  ) {
    const results = await sharedEslint.lintText(code, {
      filePath: resolve(UI_ROOT, relativePath),
    });
    return results.flatMap((result) =>
      result.messages.filter((msg) => msg.ruleId === 'no-restricted-syntax'),
    );
  }

  it('rejects unnamed <table> elements, including outer tables wrapping a captioned inner table', async () => {
    const violations = await lintTableGuardrails(`
      export function BadTables() {
        return (
          <div>
            <table>
              <tbody>
                <tr>
                  <td>Unnamed</td>
                </tr>
              </tbody>
            </table>
            <table className="w-full">
              <tbody>
                <tr>
                  <td>
                    <table>
                      <caption className="sr-only">Inner summary</caption>
                      <tbody>
                        <tr>
                          <td>Nested</td>
                        </tr>
                      </tbody>
                    </table>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        );
      }
    `);

    expect(violations).toHaveLength(2);
    for (const v of violations) {
      expect(v.message).toContain('WCAG 2.2 SC 1.3.1');
      expect(v.message).toContain('aria-label');
      expect(v.message).toContain('aria-labelledby');
      expect(v.message).toContain('caption');
    }
  });

  it('allows <table> elements named with aria-label, aria-labelledby, child <caption>, or spread props', async () => {
    const violations = await lintTableGuardrails(`
      import type { TableHTMLAttributes } from 'react';

      export function GoodTables(props: TableHTMLAttributes<HTMLTableElement>) {
        return (
          <div>
            <h2 id="heading-id">Summary</h2>
            <table aria-label="Run history">
              <tbody>
                <tr>
                  <td>Row</td>
                </tr>
              </tbody>
            </table>
            <table aria-labelledby="heading-id">
              <tbody>
                <tr>
                  <td>Row</td>
                </tr>
              </tbody>
            </table>
            <table>
              <caption className="sr-only">Formula preview</caption>
              <tbody>
                <tr>
                  <td>Row</td>
                </tr>
              </tbody>
            </table>
            <table {...props}>
              <tbody>
                <tr>
                  <td>Row</td>
                </tr>
              </tbody>
            </table>
          </div>
        );
      }
    `);

    expect(violations).toEqual([]);
  });
});

describe('ESLint interactive control border-slate-300 guardrails', () => {
  async function lintBorderContrastGuardrails(
    code: string,
    relativePath = 'src/components/ModalDialog.tsx',
  ) {
    const results = await sharedEslint.lintText(code, {
      filePath: resolve(UI_ROOT, relativePath),
    });
    return results.flatMap((result) =>
      result.messages.filter((msg) => msg.ruleId === 'no-restricted-syntax'),
    );
  }

  it('rejects border-slate-300 on interactive input, select, textarea, and button elements', async () => {
    const violations = await lintBorderContrastGuardrails(`
      export function LowContrastControls({ active }: { active: boolean }) {
        return (
          <div>
            <input type="text" aria-label="Search" className="rounded border border-slate-300" />
            <select aria-label="Role" className="rounded border border-slate-300">
              <option value="a">A</option>
            </select>
            <textarea aria-label="Notes" className={\`rounded border \${active ? 'border-primary' : 'border-slate-300'}\`} />
            <button type="button" className={\`rounded-full border border-slate-300 \${active ? 'bg-slate-50' : 'bg-white'}\`}>
              Filter
            </button>
          </div>
        );
      }
    `);

    expect(violations).toHaveLength(4);
    for (const v of violations) {
      expect(v.message).toContain('FormControls');
      expect(v.message).toContain('border-outline');
    }
  });

  it('rejects all low-contrast border tokens and ! modifiers on shared interactive wrappers and DetailPopover', async () => {
    const violations = await lintBorderContrastGuardrails(`
      import {
        ActionButton,
        ClearableTextInput,
        CompactPillButton,
        OutlinedButton,
        Select,
        SoftDisabledButton,
        TextArea,
        TextInput,
      } from './FormControls';
      import { DetailPopover } from './DetailPopover';

      export function LowContrastWrappers({ active }: { active: boolean }) {
        return (
          <div>
            <TextInput aria-label="Name" className="rounded border-outline-variant" />
            <ClearableTextInput
              value=""
              clearLabel="Clear"
              onClear={() => {}}
              aria-label="Filter"
              className="rounded border-slate-200"
            />
            <Select aria-label="Pipeline" className="rounded !border-slate-200">
              <option value="a">A</option>
            </Select>
            <TextArea aria-label="Notes" className="rounded border-indigo-200" />
            <OutlinedButton size="sm" className="border-rose-200! text-rose-700!">
              Delete
            </OutlinedButton>
            <SoftDisabledButton
              type="button"
              className={\`rounded-full border \${active ? 'border-emerald-200' : 'border-emerald-300'}\`}
            >
              Toggle
            </SoftDisabledButton>
            <ActionButton tone="outlined" className="border-amber-200">
              Warn
            </ActionButton>
            <CompactPillButton
              type="button"
              className={active ? 'border-amber-300' : 'border-rose-300'}
            >
              Chip
            </CompactPillButton>
            <DetailPopover
              heading="Info"
              content="Details"
              ariaLabel="Info details"
              triggerClassName="rounded-full border border-emerald-200 bg-emerald-50"
            >
              Live
            </DetailPopover>
          </div>
        );
      }
    `);

    expect(violations).toHaveLength(11);
    for (const v of violations) {
      expect(v.message).toContain('border-outline');
      expect(v.message).toContain('WCAG 2.2 SC 1.4.11');
    }
  });

  it('allows low-contrast borders on decorative containers and compliant borders on interactive controls', async () => {
    const violations = await lintBorderContrastGuardrails(`
      import { FormErrorSummary, OutlinedButton, TextInput } from './FormControls';
      import { DetailPopover } from './DetailPopover';

      export function AccessibleControls() {
        return (
          <div className="rounded-lg border border-dashed border-slate-300 p-4">
            <section className="rounded-xl border border-slate-200 p-3">
              <span className="rounded-full border border-outline-variant px-2 py-0.5">Badge</span>
              <span className="rounded-full border border-emerald-200 px-2 py-0.5">Healthy</span>
              <FormErrorSummary message="Check required fields" />
            </section>
            <TextInput type="date" aria-label="From" className="rounded-lg px-2 py-1" />
            <OutlinedButton size="sm" tone="danger">
              Delete
            </OutlinedButton>
            <button type="button" className="rounded-full border border-outline bg-white px-2.5 py-0.5">
              Chip
            </button>
            <button type="button" className="rounded-full border border-primary bg-indigo-50 px-2.5 py-0.5">
              Active
            </button>
            <button type="button" className="rounded-full border border-emerald-600 bg-emerald-50 px-2.5 py-0.5">
              Healthy
            </button>
            <button type="button" className="rounded-full border border-amber-600 bg-amber-50 px-2.5 py-0.5">
              Warning
            </button>
            <button type="button" className="rounded-full border border-rose-600 bg-rose-50 px-2.5 py-0.5">
              Danger
            </button>
            <button type="button" className="rounded-full border border-sky-600 bg-white px-2.5 py-0.5">
              Info
            </button>
            <button type="button" className="rounded-full border border-violet-600 bg-violet-50 px-2.5 py-0.5">
              Virtual
            </button>
            <div>
              <button type="button" aria-pressed={true} className="rounded-lg bg-indigo-50 ring-1 ring-primary">
                Selected
              </button>
            </div>
            <div className="inline-flex rounded-lg border border-outline bg-slate-100/90 p-0.5">
              <button type="button" aria-pressed={true} className="rounded-md bg-white ring-1 ring-outline">
                Source
              </button>
            </div>
            <article className="rounded-xl border border-indigo-500 ring-2 ring-indigo-200">
              <button type="button" aria-pressed={true} className="w-full text-left">
                Audit row
              </button>
            </article>
            <DetailPopover
              heading="Info"
              content="Details"
              ariaLabel="Info details"
              triggerClassName="rounded-full border border-emerald-600 bg-emerald-50"
            >
              Live
            </DetailPopover>
          </div>
        );
      }
    `);

    expect(violations).toEqual([]);
  });

  it('rejects sky, violet, indigo-300/400, and ring-200 tokens on interactive controls and pressed-button div wrappers', async () => {
    const violations = await lintBorderContrastGuardrails(`
      export function ExpandedLowContrastControls({ active }: { active: boolean }) {
        return (
          <div>
            <button type="button" className="rounded-lg border border-sky-200 bg-white">
              Sky 200
            </button>
            <button type="button" className="rounded-lg border border-sky-300 bg-white">
              Sky 300
            </button>
            <button type="button" className="rounded-lg border border-violet-200 bg-violet-50/70">
              Virtual FK
            </button>
            <button type="button" aria-pressed={active} className={\`rounded-full border \${active ? 'border-indigo-300' : 'border-outline'}\`}>
              Filter chip
            </button>
            <button type="button" aria-pressed={active} className={\`rounded-full border \${active ? 'border-indigo-400' : 'border-outline'}\`}>
              Linked group
            </button>
            <button type="button" aria-pressed={active} className={active ? 'bg-indigo-50 ring-1 ring-indigo-200' : ''}>
              Sidebar item
            </button>
            <div className="inline-flex rounded-lg border border-slate-200 bg-slate-100/90 p-0.5">
              <button type="button" aria-pressed={active} className={active ? 'bg-white ring-1 ring-slate-200/80' : ''}>
                Source
              </button>
            </div>
            <div className={\`rounded-xl border \${active ? 'border-primary' : 'border-slate-200 bg-white'}\`}>
              <button type="button" aria-pressed={active} className="w-full text-left">
                Version card
              </button>
            </div>
            <a href="#details" className="rounded-full border border-indigo-300 bg-white px-2 py-0.5">
              Usage link
            </a>
          </div>
        );
      }
    `);

    expect(violations).toHaveLength(10);
    for (const v of violations) {
      expect(v.message).toContain('border-sky-600');
      expect(v.message).toContain('border-violet-600');
      expect(v.message).toContain('ring-outline');
      expect(v.message).toContain('ring-primary');
      expect(v.message).toContain('WCAG 2.2 SC 1.4.11');
    }
  });
});

describe('ESLint low-opacity focus ring guardrails', () => {
  async function lintFocusRingGuardrails(
    code: string,
    relativePath = 'src/components/RealtimeNotifications.tsx',
  ) {
    const results = await sharedEslint.lintText(code, {
      filePath: resolve(UI_ROOT, relativePath),
    });
    return results.flatMap((result) =>
      result.messages.filter((msg) => msg.ruleId === 'no-restricted-syntax'),
    );
  }

  it('rejects focus, focus-visible, and focus-within ring utilities with opacity <= 40%', async () => {
    const violations = await lintFocusRingGuardrails(`
      export function BadFocusRings({ hasError }: { hasError: boolean }) {
        return (
          <div>
            <input type="text" aria-label="Search" className="focus:ring-2 focus:ring-indigo-500/25" />
            <div
              className={\`rounded-lg border \${
                hasError
                  ? 'border-rose-600 focus-within:ring-rose-600/20'
                  : 'border-outline focus-within:ring-indigo-500/20'
              }\`}
            />
            <button type="button" className="focus-visible:ring-emerald-600/20">
              Filter
            </button>
            <input type="text" aria-label="Low" className="focus:ring-primary/5" />
            <input type="text" aria-label="Boundary" className={\`focus:ring-primary/40 \${'w-full'}\`} />
            <input type="text" aria-label="Arbitrary" className="focus:ring-indigo-500/[0.25]" />
          </div>
        );
      }
    `);

    expect(violations).toHaveLength(7);
    for (const v of violations) {
      expect(v.message).toContain('focus-ring-visible');
      expect(v.message).toContain('WCAG 2.2 SC 1.4.11');
    }
  });

  it('allows solid focus outlines, focus-ring-visible, high-opacity focus rings, and non-focus validation halos', async () => {
    const violations = await lintFocusRingGuardrails(`
      export function GoodFocusIndicators({ hasError }: { hasError: boolean }) {
        return (
          <div>
            <input type="text" aria-label="Search" className="focus-ring-visible focus:border-primary" />
            <div
              className={\`rounded-lg border focus-within:outline-2 focus-within:outline-offset-2 \${
                hasError
                  ? 'border-rose-600 focus-within:outline-rose-600'
                  : 'border-outline focus-within:outline-indigo-600'
              }\`}
            />
            <input
              type="text"
              aria-label="Invalid"
              aria-invalid="true"
              className="border-rose-600 ring-2 ring-rose-600/20 focus:border-rose-600"
            />
            <button type="button" className="focus:ring-2 focus:ring-indigo-600">
              Solid ring
            </button>
            <button type="button" className="focus:ring-2 focus:ring-indigo-600/50">
              Higher opacity ring
            </button>
          </div>
        );
      }
    `);

    expect(violations).toEqual([]);
  });
});
