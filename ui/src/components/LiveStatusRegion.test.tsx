import { createRef, useRef, useState } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import {
  LiveStatusRegion,
  LoadingStatus,
  restoreFocusOrFallback,
  type LiveStatusTone,
} from './LiveStatusRegion';

describe('LiveStatusRegion', () => {
  it('keeps an empty polite role="status" container mounted before the first announcement', () => {
    const { rerender } = render(<LiveStatusRegion message={null} testId="shared-live-status" />);

    const status = screen.getByTestId('shared-live-status');
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toHaveAttribute('aria-atomic', 'true');
    expect(status).toBeEmptyDOMElement();

    rerender(
      <LiveStatusRegion
        message="Approved Lower-Env Clinical De-ID v3. Audit record saved."
        testId="shared-live-status"
      />,
    );

    expect(screen.getByTestId('shared-live-status')).toBe(status);
    expect(status).toHaveTextContent('Approved Lower-Env Clinical De-ID v3. Audit record saved.');
  });

  it('renders a dismissible inline confirmation banner with Dismiss outside role="status"', async () => {
    const user = userEvent.setup();
    const onDismiss = vi.fn();
    render(
      <LiveStatusRegion
        message="Accepted dbo.Patients.ssn."
        tone="success"
        onDismiss={onDismiss}
        testId="status-region"
      />,
    );

    const status = screen.getByTestId('status-region');
    expect(status).toHaveTextContent('Accepted dbo.Patients.ssn.');
    expect(within(status).queryByRole('button', { name: /^dismiss$/i })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^dismiss$/i }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('renders an optional inline action button beside Dismiss and outside role="status"', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    const onDismiss = vi.fn();
    render(
      <LiveStatusRegion
        message="v3 submitted for approval."
        tone="success"
        action={{ label: 'Open in Approvals', onClick: onAction }}
        onDismiss={onDismiss}
        testId="status-region"
      />,
    );

    const status = screen.getByTestId('status-region');
    expect(status).toHaveTextContent('v3 submitted for approval.');
    expect(
      within(status).queryByRole('button', { name: /open in approvals/i }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /open in approvals/i }));
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it('uses role="alert" for error tone while keeping the polite status container mounted and empty', () => {
    render(
      <LiveStatusRegion
        message="4 reviewed, 1 failed: conflict"
        tone="error"
        testId="status-region"
        alertTestId="alert-region"
      />,
    );

    const status = screen.getByTestId('status-region');
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toBeEmptyDOMElement();

    const alert = screen.getByTestId('alert-region');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert).toHaveTextContent('4 reviewed, 1 failed: conflict');
  });

  it('renders error children, action, actionSlot, and Dismiss inside bannerTestId and outside role="alert"', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    const onSlotClick = vi.fn();
    const onDismiss = vi.fn();

    render(
      <LiveStatusRegion
        id="error-alert-msg"
        message="Export failed due to schema drift."
        tone="error"
        action={{ label: 'Retry export', onClick: onAction }}
        actionSlot={
          <button type="button" onClick={onSlotClick}>
            Inspect drift
          </button>
        }
        onDismiss={onDismiss}
        testId="error-status-region"
        bannerTestId="error-banner-wrapper"
        alertTestId="error-alert-node"
      >
        <p>Check the latest snapshot before retrying.</p>
      </LiveStatusRegion>,
    );

    const status = screen.getByTestId('error-status-region');
    expect(status).toBeEmptyDOMElement();

    const banner = screen.getByTestId('error-banner-wrapper');
    const alert = screen.getByTestId('error-alert-node');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert).toHaveAttribute('id', 'error-alert-msg');
    expect(alert).toHaveTextContent('Export failed due to schema drift.');
    expect(alert).not.toHaveTextContent(/check the latest snapshot/i);
    expect(within(alert).queryByRole('button', { name: /retry export/i })).not.toBeInTheDocument();
    expect(within(alert).queryByRole('button', { name: /inspect drift/i })).not.toBeInTheDocument();
    expect(within(alert).queryByRole('button', { name: /^dismiss$/i })).not.toBeInTheDocument();

    expect(within(banner).getByText(/check the latest snapshot/i)).toBeInTheDocument();
    await user.click(within(banner).getByRole('button', { name: /retry export/i }));
    expect(onAction).toHaveBeenCalledTimes(1);
    await user.click(within(banner).getByRole('button', { name: /inspect drift/i }));
    expect(onSlotClick).toHaveBeenCalledTimes(1);
    await user.click(within(banner).getByRole('button', { name: /^dismiss$/i }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('supports liveRole="alert" with warning tone while keeping amber styling, children, and Dismiss outside role="alert"', async () => {
    const user = userEvent.setup();

    function WarningAlertHarness() {
      const [message, setMessage] = useState<string | null>('Parent sync adjusted 1 rule');
      const targetRef = useRef<HTMLButtonElement | null>(null);
      return (
        <main id="main-content" tabIndex={-1}>
          <button ref={targetRef} type="button">
            Sync control
          </button>
          <LiveStatusRegion
            message={message}
            tone="warning"
            liveRole="alert"
            onDismiss={() => setMessage(null)}
            returnFocusRef={targetRef}
            testId="warning-status-region"
            bannerTestId="warning-alert-banner"
            alertTestId="warning-alert-node"
          >
            <ul>
              <li>dbo.Patients.ssn: locked by parent</li>
            </ul>
          </LiveStatusRegion>
        </main>
      );
    }

    render(<WarningAlertHarness />);

    const status = screen.getByTestId('warning-status-region');
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toBeEmptyDOMElement();

    const banner = screen.getByTestId('warning-alert-banner');
    expect(banner.className).toContain('bg-amber-50');
    expect(banner.className).not.toContain('bg-rose-50');

    const alert = screen.getByTestId('warning-alert-node');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert).toHaveTextContent('Parent sync adjusted 1 rule');
    expect(alert).not.toHaveTextContent(/dbo\.Patients\.ssn/i);
    expect(within(alert).queryByRole('button', { name: /^dismiss$/i })).not.toBeInTheDocument();

    expect(within(banner).getByText(/dbo\.Patients\.ssn/i)).toBeInTheDocument();

    const dismissButton = within(banner).getByRole('button', { name: /^dismiss$/i });
    dismissButton.focus();
    await user.keyboard('{Enter}');

    expect(screen.queryByTestId('warning-alert-banner')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /sync control/i })).toHaveFocus();
  });

  it('forwards statusRef to the role="status" container with tabIndex=-1 for focus handoff', () => {
    const statusRef = createRef<HTMLDivElement>();
    render(
      <LiveStatusRegion
        message="Deleted custom role."
        statusRef={statusRef}
        testId="focusable-status"
      />,
    );

    const status = screen.getByTestId('focusable-status');
    expect(statusRef.current).toBe(status);
    expect(status).toHaveAttribute('tabindex', '-1');
    statusRef.current?.focus();
    expect(status).toHaveFocus();
  });

  it('restores focus to returnFocusRef on dismiss and falls back to #main-content when omitted or disabled', async () => {
    const user = userEvent.setup();

    function DismissHarness({
      tone = 'success',
      useReturnRef = true,
      disableReturnTarget = false,
    }: {
      tone?: LiveStatusTone;
      useReturnRef?: boolean;
      disableReturnTarget?: boolean;
    }) {
      const [message, setMessage] = useState<string | null>('Operation complete.');
      const targetRef = useRef<HTMLButtonElement | null>(null);
      return (
        <main id="main-content" tabIndex={-1}>
          <button ref={targetRef} type="button" disabled={disableReturnTarget}>
            Primary action
          </button>
          <LiveStatusRegion
            message={message}
            tone={tone}
            returnFocusRef={useReturnRef ? targetRef : undefined}
            onDismiss={() => setMessage(null)}
            testId="dismiss-status"
            alertTestId="dismiss-alert"
          />
        </main>
      );
    }

    const first = render(<DismissHarness />);
    await user.click(screen.getByRole('button', { name: /^dismiss$/i }));
    expect(screen.getByRole('button', { name: /primary action/i })).toHaveFocus();
    first.unmount();

    const second = render(<DismissHarness tone="error" useReturnRef={false} />);
    await user.click(screen.getByRole('button', { name: /^dismiss$/i }));
    expect(document.getElementById('main-content')).toHaveFocus();
    second.unmount();

    const third = render(<DismissHarness disableReturnTarget />);
    await user.click(screen.getByRole('button', { name: /^dismiss$/i }));
    expect(document.getElementById('main-content')).toHaveFocus();
    third.unmount();
  });

  it('restoreFocusOrFallback skips detached targets and falls back to #main-content', () => {
    render(
      <main id="main-content" tabIndex={-1}>
        <span>Workspace</span>
      </main>,
    );
    const detachedButton = document.createElement('button');
    restoreFocusOrFallback({ current: detachedButton });
    expect(document.getElementById('main-content')).toHaveFocus();
  });

  it('restores focus when an inline action button unmounts while the banner stays visible, hides, or switches tone', async () => {
    const user = userEvent.setup();

    function ActionHarness({
      mode,
      useReturnRef = true,
    }: {
      mode: 'remove-action' | 'hide-banner' | 'switch-tone-with-action';
      useReturnRef?: boolean;
    }) {
      const [message, setMessage] = useState<string | null>(
        mode === 'switch-tone-with-action' ? '1 review failed.' : 'Rule pack saved.',
      );
      const [tone, setTone] = useState<LiveStatusTone>(
        mode === 'switch-tone-with-action' ? 'error' : 'success',
      );
      const [actionLabel, setActionLabel] = useState<string | null>(
        mode === 'switch-tone-with-action' ? 'Retry Failed (1)' : 'Re-scan Now',
      );
      const targetRef = useRef<HTMLButtonElement | null>(null);

      const handleAction = () => {
        if (mode === 'remove-action') {
          setMessage('Sensitivity re-scan queued.');
          setTone('info');
          setActionLabel(null);
        } else if (mode === 'hide-banner') {
          setMessage(null);
          setActionLabel(null);
        } else {
          setMessage('Retried 1 suggestion.');
          setTone('success');
          setActionLabel('Open Policy Editor');
        }
      };

      return (
        <main id="main-content" tabIndex={-1}>
          <button ref={targetRef} type="button">
            Queue Controls
          </button>
          <LiveStatusRegion
            message={message}
            tone={tone}
            returnFocusRef={useReturnRef ? targetRef : undefined}
            action={actionLabel ? { label: actionLabel, onClick: handleAction } : undefined}
            onDismiss={() => setMessage(null)}
            testId="action-status"
            alertTestId="action-alert"
          />
        </main>
      );
    }

    // 1. Action unmounts while banner remains visible with updated message.
    const first = render(<ActionHarness mode="remove-action" />);
    await user.click(screen.getByRole('button', { name: /re-scan now/i }));
    expect(screen.getByTestId('action-status')).toHaveTextContent('Sensitivity re-scan queued.');
    expect(screen.queryByRole('button', { name: /re-scan now/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /queue controls/i })).toHaveFocus();
    first.unmount();

    // 2. Action hides the banner completely without returnFocusRef -> falls back to #main-content.
    const second = render(<ActionHarness mode="hide-banner" useReturnRef={false} />);
    await user.click(screen.getByRole('button', { name: /re-scan now/i }));
    expect(document.getElementById('main-content')).toHaveFocus();
    second.unmount();

    // 3. Error banner action switches to success banner with a replacement action button.
    const third = render(<ActionHarness mode="switch-tone-with-action" />);
    await user.click(screen.getByRole('button', { name: /retry failed \(1\)/i }));
    expect(screen.getByTestId('action-status')).toHaveTextContent('Retried 1 suggestion.');
    expect(screen.getByRole('button', { name: /open policy editor/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /queue controls/i })).toHaveFocus();
    third.unmount();
  });

  it('renders a persistent inline role="status" without banner chrome or icons when variant="inline"', () => {
    const statusRef = createRef<HTMLDivElement>();
    const { container, rerender } = render(
      <LiveStatusRegion
        variant="inline"
        tone="info"
        message={null}
        className="ml-auto text-[11px] font-medium text-slate-600"
        testId="inline-live-status"
        statusRef={statusRef}
      />,
    );

    const status = screen.getByTestId('inline-live-status');
    expect(statusRef.current).toBe(status);
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toHaveAttribute('aria-atomic', 'true');
    expect(status).toHaveAttribute('tabindex', '-1');
    expect(status).toBeEmptyDOMElement();
    expect(status).toHaveClass('sr-only');
    expect(status).not.toHaveClass('ml-auto');
    expect(container.querySelector('svg')).toBeNull();

    rerender(
      <LiveStatusRegion
        variant="inline"
        tone="info"
        message="Updating (previous estimate)…"
        className="ml-auto text-[11px] font-medium text-slate-600"
        testId="inline-live-status"
        statusRef={statusRef}
      />,
    );

    expect(screen.getByTestId('inline-live-status')).toBe(status);
    expect(status).toHaveTextContent('Updating (previous estimate)…');
    expect(status).toHaveClass('ml-auto', 'text-[11px]', 'font-medium', 'text-slate-600');
    expect(status).not.toHaveClass('sr-only');
    expect(status).not.toHaveClass('rounded-xl');
    expect(container.querySelector('svg')).toBeNull();

    rerender(
      <LiveStatusRegion
        variant="inline"
        tone="info"
        message={null}
        className="ml-auto text-[11px] font-medium text-slate-600"
        testId="inline-live-status"
        statusRef={statusRef}
      />,
    );

    expect(screen.getByTestId('inline-live-status')).toBe(status);
    expect(status).toBeEmptyDOMElement();
    expect(status).toHaveClass('sr-only');
    expect(status).not.toHaveClass('ml-auto');
  });

  it('supports warning tone with amber styling, bannerTestId, and buttons outside role="status"', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    const onDismiss = vi.fn();

    const { rerender } = render(
      <LiveStatusRegion
        message={null}
        tone="warning"
        testId="warning-status"
        bannerTestId="warning-banner"
      />,
    );

    const status = screen.getByTestId('warning-status');
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toHaveAttribute('aria-atomic', 'true');
    expect(status).toBeEmptyDOMElement();
    expect(screen.queryByTestId('warning-banner')).not.toBeInTheDocument();

    rerender(
      <LiveStatusRegion
        message="This pack was updated since you opened it."
        tone="warning"
        testId="warning-status"
        bannerTestId="warning-banner"
        action={{ label: 'Reload latest', onClick: onAction }}
        onDismiss={onDismiss}
      />,
    );

    const banner = screen.getByTestId('warning-banner');
    expect(banner.className).toContain('border-amber-200');
    expect(banner.className).toContain('bg-amber-50');
    expect(screen.getByTestId('warning-status')).toBe(status);
    expect(status).toHaveTextContent('This pack was updated since you opened it.');
    expect(within(status).queryByRole('button', { name: /reload latest/i })).toBeNull();
    expect(within(status).queryByRole('button', { name: /^dismiss$/i })).toBeNull();

    await user.click(within(banner).getByRole('button', { name: /reload latest/i }));
    expect(onAction).toHaveBeenCalledTimes(1);
    await user.click(within(banner).getByRole('button', { name: /^dismiss$/i }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('supports compact and inline variants with custom icons while keeping role="status" mounted', () => {
    const { rerender } = render(
      <LiveStatusRegion
        message={null}
        tone="warning"
        variant="inline"
        testId="compact-inline-status"
      />,
    );

    const status = screen.getByTestId('compact-inline-status');
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toBeEmptyDOMElement();

    rerender(
      <LiveStatusRegion
        message="2 selected columns belong to excluded tables."
        tone="warning"
        variant="inline"
        testId="compact-inline-status"
      />,
    );

    expect(screen.getByTestId('compact-inline-status')).toBe(status);
    expect(status).toHaveTextContent('2 selected columns belong to excluded tables.');
    expect(status.parentElement?.querySelector('svg')).toBeNull();

    rerender(
      <LiveStatusRegion
        message="Four-eyes blocked"
        tone="warning"
        variant="compact"
        icon={<span data-testid="custom-status-icon" aria-hidden="true" />}
        testId="compact-inline-status"
      />,
    );

    expect(screen.getByTestId('compact-inline-status')).toBe(status);
    expect(status).toHaveTextContent('Four-eyes blocked');
    expect(screen.getByTestId('custom-status-icon')).toBeInTheDocument();
  });

  it('supports fallbackRef and fallbackToMainContent={false} for modal/drawer focus containment', async () => {
    const user = userEvent.setup();

    function DrawerHarness() {
      const [message, setMessage] = useState<string | null>('Stale rule pack.');
      const disabledPrimaryRef = useRef<HTMLButtonElement | null>(null);
      const drawerCloseRef = useRef<HTMLButtonElement | null>(null);
      return (
        <main id="main-content" tabIndex={-1}>
          <button ref={disabledPrimaryRef} type="button" disabled>
            Disabled field
          </button>
          <button ref={drawerCloseRef} type="button">
            Close drawer
          </button>
          <LiveStatusRegion
            message={message}
            tone="warning"
            onDismiss={() => setMessage(null)}
            returnFocusRef={disabledPrimaryRef}
            fallbackRef={drawerCloseRef}
            fallbackToMainContent={false}
          />
        </main>
      );
    }

    render(<DrawerHarness />);
    await user.click(screen.getByRole('button', { name: /^dismiss$/i }));
    expect(screen.getByRole('button', { name: /close drawer/i })).toHaveFocus();
  });

  it('forwards optional id to the active role="status" or role="alert" node without duplicate IDs', () => {
    const { container, rerender } = render(
      <LiveStatusRegion
        id="custom-range-err"
        message={null}
        tone="warning"
        testId="id-status"
        alertTestId="id-alert"
      />,
    );

    const status = screen.getByTestId('id-status');
    expect(status).toHaveAttribute('id', 'custom-range-err');
    expect(container.querySelectorAll('#custom-range-err')).toHaveLength(1);

    rerender(
      <LiveStatusRegion
        id="custom-range-err"
        message="Start date must be on or before end date."
        tone="warning"
        testId="id-status"
        alertTestId="id-alert"
      />,
    );

    expect(screen.getByTestId('id-status')).toBe(status);
    expect(status).toHaveAttribute('id', 'custom-range-err');
    expect(container.querySelectorAll('#custom-range-err')).toHaveLength(1);

    rerender(
      <LiveStatusRegion
        id="custom-range-err"
        message="Export failed."
        tone="error"
        testId="id-status"
        alertTestId="id-alert"
      />,
    );

    expect(status).not.toHaveAttribute('id');
    const alert = screen.getByTestId('id-alert');
    expect(alert).toHaveAttribute('id', 'custom-range-err');
    expect(container.querySelectorAll('#custom-range-err')).toHaveLength(1);
  });

  it('supports neutral slate tone and rich body children rendered outside role="status"', () => {
    const { rerender } = render(
      <LiveStatusRegion
        message={null}
        tone="neutral"
        testId="neutral-status"
        bannerTestId="neutral-banner"
      >
        <ul>
          <li>Email Token — created</li>
        </ul>
      </LiveStatusRegion>,
    );

    const status = screen.getByTestId('neutral-status');
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toHaveAttribute('aria-atomic', 'true');
    expect(status).toBeEmptyDOMElement();
    expect(screen.queryByTestId('neutral-banner')).not.toBeInTheDocument();
    expect(screen.queryByRole('list')).not.toBeInTheDocument();

    rerender(
      <LiveStatusRegion
        message="Import summary: 1 created · 0 renamed · 0 skipped · 0 failed"
        tone="neutral"
        testId="neutral-status"
        bannerTestId="neutral-banner"
      >
        <ul>
          <li>Email Token — created</li>
        </ul>
      </LiveStatusRegion>,
    );

    const banner = screen.getByTestId('neutral-banner');
    expect(banner.className).toContain('border-slate-200');
    expect(banner.className).toContain('bg-slate-50');
    expect(banner.className).toContain('text-slate-700');
    expect(screen.getByTestId('neutral-status')).toBe(status);
    expect(status).toHaveTextContent(
      'Import summary: 1 created · 0 renamed · 0 skipped · 0 failed',
    );
    expect(within(status).queryByRole('list')).toBeNull();
    expect(within(banner).getByRole('list')).toHaveTextContent('Email Token — created');

    rerender(
      <LiveStatusRegion
        message={null}
        tone="neutral"
        testId="neutral-status"
        bannerTestId="neutral-banner"
      />,
    );

    expect(screen.getByTestId('neutral-status')).toBe(status);
    expect(status).toBeEmptyDOMElement();
    expect(screen.queryByTestId('neutral-banner')).not.toBeInTheDocument();
  });

  it('renders actionSlot controls outside role="status" when active and hides them when idle', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();

    const { rerender } = render(
      <LiveStatusRegion
        message={null}
        tone="warning"
        testId="slot-status"
        actionSlot={
          <button type="button" onClick={onRetry}>
            Retry telemetry
          </button>
        }
      />,
    );

    const status = screen.getByTestId('slot-status');
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toBeEmptyDOMElement();
    expect(screen.queryByRole('button', { name: /retry telemetry/i })).not.toBeInTheDocument();

    rerender(
      <LiveStatusRegion
        message="Unable to load worker memory limits."
        tone="warning"
        testId="slot-status"
        actionSlot={
          <button type="button" onClick={onRetry}>
            Retry telemetry
          </button>
        }
      />,
    );

    expect(screen.getByTestId('slot-status')).toBe(status);
    expect(status).toHaveTextContent('Unable to load worker memory limits.');
    expect(
      within(status).queryByRole('button', { name: /retry telemetry/i }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /retry telemetry/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
  it('strips conflicting Tailwind v4 default utilities when caller passes className overrides', () => {
    const { rerender } = render(
      <LiveStatusRegion
        tone="neutral"
        message="pipeline.json · Valid v1 config · 4 fields"
        bannerTestId="override-banner"
        className="rounded-lg border-outline bg-slate-50/80 p-3.5 text-xs font-normal text-slate-700"
      />,
    );

    const neutralBanner = screen.getByTestId('override-banner');
    expect(neutralBanner).toHaveClass(
      'rounded-lg',
      'border-outline',
      'bg-slate-50/80',
      'p-3.5',
      'text-xs',
      'font-normal',
      'text-slate-700',
    );
    expect(neutralBanner).not.toHaveClass(
      'rounded-xl',
      'border-slate-200',
      'bg-slate-50',
      'px-4',
      'py-2.5',
      'text-sm',
      'font-medium',
    );

    rerender(
      <LiveStatusRegion
        tone="warning"
        message="Worker memory telemetry unavailable."
        bannerTestId="override-banner"
        className="rounded-md border-amber-300 px-2.5 py-2 text-[11px] font-normal text-amber-900 leading-snug"
      />,
    );

    const warningBanner = screen.getByTestId('override-banner');
    expect(warningBanner).toHaveClass(
      'rounded-md',
      'border-amber-300',
      'bg-amber-50',
      'px-2.5',
      'py-2',
      'text-[11px]',
      'font-normal',
      'text-amber-900',
      'leading-snug',
    );
    expect(warningBanner).not.toHaveClass(
      'rounded-xl',
      'border-amber-200',
      'px-4',
      'py-2.5',
      'text-sm',
      'font-medium',
      'text-amber-950',
    );

    rerender(
      <LiveStatusRegion
        tone="neutral"
        message="Historical run notice."
        bannerTestId="override-banner"
        className="rounded-lg border-outline-variant bg-surface-container-low px-3 py-2 text-xs font-normal text-on-surface-variant"
      />,
    );

    const timelineBanner = screen.getByTestId('override-banner');
    expect(timelineBanner).toHaveClass(
      'rounded-lg',
      'border-outline-variant',
      'bg-surface-container-low',
      'px-3',
      'py-2',
      'text-xs',
      'font-normal',
      'text-on-surface-variant',
    );
    expect(timelineBanner).not.toHaveClass(
      'rounded-xl',
      'border-slate-200',
      'bg-slate-50',
      'px-4',
      'py-2.5',
      'text-sm',
      'font-medium',
      'text-slate-700',
    );
  });
});

describe('LoadingStatus', () => {
  it('exposes role="status" with polite live region attributes and optional testId', () => {
    const { rerender } = render(
      <LoadingStatus testId="queue-loading">Loading approval queue…</LoadingStatus>,
    );
    const divStatus = screen.getByTestId('queue-loading');
    expect(divStatus).toHaveAttribute('role', 'status');
    expect(divStatus.tagName).toBe('DIV');
    expect(divStatus).toHaveAttribute('aria-live', 'polite');
    expect(divStatus).toHaveAttribute('aria-atomic', 'true');
    expect(divStatus).toHaveTextContent('Loading approval queue…');

    rerender(
      <LoadingStatus as="p" testId="run-loading">
        Loading run…
      </LoadingStatus>,
    );
    const pStatus = screen.getByTestId('run-loading');
    expect(pStatus).toHaveAttribute('role', 'status');
    expect(pStatus.tagName).toBe('P');
    expect(pStatus).toHaveTextContent('Loading run…');
  });

  it('keeps an empty sr-only role="status" container mounted when active is false and populates when active becomes true', () => {
    const { rerender } = render(
      <LoadingStatus
        active={false}
        testId="persistent-loading"
        className="flex items-center gap-2 text-xs text-slate-700"
      >
        <span>Loading tokenization keys…</span>
      </LoadingStatus>,
    );

    const status = screen.getByTestId('persistent-loading');
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toHaveAttribute('aria-atomic', 'true');
    expect(status).toHaveClass('sr-only');
    expect(status).not.toHaveClass('flex');
    expect(status).toBeEmptyDOMElement();

    rerender(
      <LoadingStatus
        active
        testId="persistent-loading"
        className="flex items-center gap-2 text-xs text-slate-700"
      >
        <span>Loading tokenization keys…</span>
      </LoadingStatus>,
    );

    expect(screen.getByTestId('persistent-loading')).toBe(status);
    expect(status).not.toHaveClass('sr-only');
    expect(status).toHaveClass('flex', 'items-center', 'gap-2');
    expect(status).toHaveTextContent('Loading tokenization keys…');

    rerender(
      <LoadingStatus
        active={false}
        testId="persistent-loading"
        className="flex items-center gap-2 text-xs text-slate-700"
      >
        <span>Loading tokenization keys…</span>
      </LoadingStatus>,
    );

    expect(screen.getByTestId('persistent-loading')).toBe(status);
    expect(status).toHaveClass('sr-only');
    expect(status).toBeEmptyDOMElement();
  });
});
