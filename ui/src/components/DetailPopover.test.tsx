import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DetailPopover } from './DetailPopover';
import { ModalDialog } from './ModalDialog';

describe('DetailPopover', () => {
  afterEach(() => {
    Object.defineProperty(window, 'scrollX', { value: 0, configurable: true, writable: true });
    Object.defineProperty(window, 'scrollY', { value: 0, configurable: true, writable: true });
  });

  it('ignores window scroll events when scroll position has not changed, and closes when it moves', async () => {
    const user = userEvent.setup();
    render(
      <DetailPopover
        heading="Unsupported type"
        content="hierarchyid is not decoded yet"
        ariaLabel="Unsupported type details for org_node"
      >
        Unsupported
      </DetailPopover>,
    );

    const trigger = screen.getByRole('button', { name: 'Unsupported' });
    trigger.focus();
    await user.keyboard('{Enter}');

    const dialog = screen.getByRole('dialog', { name: 'Unsupported type details for org_node' });
    expect(dialog).toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-controls', dialog.id);
    expect(trigger).toHaveAttribute('aria-describedby', dialog.id);

    // Queued BeginMainFrame scroll event at the same scrollX/scrollY must not dismiss the popover.
    fireEvent(window, new Event('scroll'));
    expect(
      screen.getByRole('dialog', { name: 'Unsupported type details for org_node' }),
    ).toBeInTheDocument();

    // Actual window scroll movement dismisses the popover.
    Object.defineProperty(window, 'scrollY', { value: 120, configurable: true, writable: true });
    fireEvent(window, new Event('scroll'));
    expect(
      screen.queryByRole('dialog', { name: 'Unsupported type details for org_node' }),
    ).not.toBeInTheDocument();
    expect(trigger).not.toHaveAttribute('aria-describedby');
  });

  it('does not steal focus on Escape when opened via hover while typing in another input', async () => {
    const user = userEvent.setup();
    render(
      <div>
        <input aria-label="Filter columns" />
        <DetailPopover
          heading="Documentation"
          content="Primary clinical identifier"
          ariaLabel="Documentation for mrn"
        >
          Primary clinical identifier
        </DetailPopover>
      </div>,
    );

    const filterInput = screen.getByLabelText('Filter columns');
    const trigger = screen.getByRole('button', { name: 'Primary clinical identifier' });

    await user.click(filterInput);
    expect(filterInput).toHaveFocus();

    // Hover opens the popover unpinned while focus remains in the filter input.
    await user.hover(trigger);
    expect(screen.getByRole('dialog', { name: 'Documentation for mrn' })).toBeInTheDocument();
    expect(filterInput).toHaveFocus();

    // Pressing Escape dismisses the hover-opened popover without stealing focus from the input.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Documentation for mrn' })).not.toBeInTheDocument();
    expect(filterInput).toHaveFocus();

    // Opening via keyboard (pinned) and pressing Escape still restores focus to the trigger.
    trigger.focus();
    await user.keyboard(' ');
    expect(screen.getByRole('dialog', { name: 'Documentation for mrn' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Documentation for mrn' })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('closes when focus moves outside trigger and popover so multiple popovers do not stay open', async () => {
    const user = userEvent.setup();
    render(
      <div>
        <DetailPopover heading="Documentation" content="First detail" ariaLabel="First dialog">
          First trigger
        </DetailPopover>
        <DetailPopover heading="Documentation" content="Second detail" ariaLabel="Second dialog">
          Second trigger
        </DetailPopover>
      </div>,
    );

    const firstTrigger = screen.getByRole('button', { name: 'First trigger' });
    const secondTrigger = screen.getByRole('button', { name: 'Second trigger' });

    firstTrigger.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('dialog', { name: 'First dialog' })).toBeInTheDocument();

    // Tabbing to the second trigger closes the first popover via focusin.
    await user.tab();
    expect(secondTrigger).toHaveFocus();
    expect(screen.queryByRole('dialog', { name: 'First dialog' })).not.toBeInTheDocument();

    // Opening the second popover leaves only one dialog open.
    await user.keyboard('{Enter}');
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('dialog', { name: 'Second dialog' })).toBeInTheDocument();
  });

  it('clears openState on resetKey change so A -> B -> A does not resurrect a closed popover', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <DetailPopover
        heading="Documentation"
        content="Primary clinical identifier"
        ariaLabel="Documentation for mrn"
        resetKey="A"
      >
        Primary clinical identifier
      </DetailPopover>,
    );

    const trigger = screen.getByRole('button', { name: 'Primary clinical identifier' });
    await user.hover(trigger);
    expect(screen.getByRole('dialog', { name: 'Documentation for mrn' })).toBeInTheDocument();

    // Changing resetKey from A -> B closes the popover (e.g. typing in column filter input).
    rerender(
      <DetailPopover
        heading="Documentation"
        content="Primary clinical identifier"
        ariaLabel="Documentation for mrn"
        resetKey="B"
      >
        Primary clinical identifier
      </DetailPopover>,
    );
    expect(screen.queryByRole('dialog', { name: 'Documentation for mrn' })).not.toBeInTheDocument();

    // Changing resetKey back from B -> A must not resurrect the closed popover.
    rerender(
      <DetailPopover
        heading="Documentation"
        content="Primary clinical identifier"
        ariaLabel="Documentation for mrn"
        resetKey="A"
      >
        Primary clinical identifier
      </DetailPopover>,
    );
    expect(screen.queryByRole('dialog', { name: 'Documentation for mrn' })).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('applies optional triggerTestId to the native trigger button', async () => {
    const user = userEvent.setup();
    render(
      <DetailPopover
        heading="All schedules"
        content="Nightly: 0 2 * * * (UTC)"
        ariaLabel="All schedules for demo-pipeline"
        triggerTestId="pipeline-extra-schedules-demo"
      >
        +1 more
      </DetailPopover>,
    );

    const trigger = screen.getByTestId('pipeline-extra-schedules-demo');
    expect(trigger.tagName).toBe('BUTTON');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    trigger.focus();
    await user.keyboard('{Enter}');
    expect(
      screen.getByRole('dialog', { name: 'All schedules for demo-pipeline' }),
    ).toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'true');

    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', { name: 'All schedules for demo-pipeline' }),
    ).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('applies focus-ring-visible by default and supports optional contentMonospace formatting', async () => {
    const user = userEvent.setup();
    render(
      <DetailPopover
        heading="External reference"
        content="00000000-0000-4000-8014-000000000901"
        ariaLabel="External reference details"
        contentMonospace
      >
        00000000…0901
      </DetailPopover>,
    );

    const trigger = screen.getByRole('button', { name: '00000000…0901' });
    expect(trigger).toHaveClass('focus-ring-visible');

    trigger.focus();
    await user.keyboard('{Enter}');
    const dialog = screen.getByRole('dialog', { name: 'External reference details' });
    expect(dialog).toHaveClass('z-[70]');
    const contentEl = dialog.querySelector('.font-mono');
    expect(contentEl).not.toBeNull();
    expect(contentEl).toHaveTextContent('00000000-0000-4000-8014-000000000901');
  });

  it('keeps popover open when moving pointer into popover and dismisses only the popover on Escape inside a ModalDialog', async () => {
    const user = userEvent.setup();
    const onModalClose = vi.fn();
    render(
      <ModalDialog open onClose={onModalClose} labelledBy="drawer-title">
        <h2 id="drawer-title">Drawer</h2>
        <DetailPopover
          heading="Temporary storage mode"
          content="Data clears on restart"
          ariaLabel="Storage mode details"
        >
          In-memory
        </DetailPopover>
      </ModalDialog>,
    );

    const trigger = screen.getByRole('button', { name: 'In-memory' });
    await user.hover(trigger);
    const popover = screen.getByRole('dialog', { name: 'Storage mode details' });
    await user.hover(popover);
    expect(popover).toBeInTheDocument();

    // Pressing Escape dismisses the popover without closing the enclosing ModalDialog.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Storage mode details' })).not.toBeInTheDocument();
    expect(onModalClose).not.toHaveBeenCalled();

    // Opening via keyboard and pressing Escape restores focus to trigger while keeping ModalDialog open.
    trigger.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('dialog', { name: 'Storage mode details' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Storage mode details' })).not.toBeInTheDocument();
    expect(onModalClose).not.toHaveBeenCalled();
    expect(trigger).toHaveFocus();
  });

  it('applies optional triggerAriaLabel to the native trigger button', async () => {
    const user = userEvent.setup();
    render(
      <DetailPopover
        heading="Real-time updates"
        content="Connected (SharedWorker WS)"
        ariaLabel="Real-time updates status details"
        triggerAriaLabel="Live sync status: Connected (SharedWorker WS)"
      >
        <span>Live Sync</span>
      </DetailPopover>,
    );

    const trigger = screen.getByRole('button', {
      name: 'Live sync status: Connected (SharedWorker WS)',
    });
    trigger.focus();
    await user.keyboard(' ');
    expect(
      screen.getByRole('dialog', { name: 'Real-time updates status details' }),
    ).toHaveTextContent('Connected (SharedWorker WS)');

    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', { name: 'Real-time updates status details' }),
    ).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
});
