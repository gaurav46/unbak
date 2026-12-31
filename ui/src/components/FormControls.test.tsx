import { createRef, useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Play, Search } from 'lucide-react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import { useListReorderFocus } from '../lib/useDismissFocusRestore';
import {
  ActionButton,
  Checkbox,
  CheckboxGroup,
  ClearableTextInput,
  CompactPillButton,
  CopyButton,
  FieldError,
  FormErrorSummary,
  FormField,
  Heading,
  OutlinedButton,
  ReorderButtons,
  Select,
  Switch,
  TextArea,
  TextInput,
  focusFieldById,
  focusFirstCheckbox,
  mergeDescribedBy,
} from './FormControls';

describe('FormControls', () => {
  it('renders TextInput as a native input with border-outline and forwarded attributes', () => {
    const onChange = vi.fn();
    render(
      <TextInput
        id="conn-name"
        aria-label="Connection name"
        placeholder="clinical-gcs"
        disabled
        onChange={onChange}
        className="rounded-md px-3 py-2 text-sm"
      />,
    );
    const input = screen.getByLabelText('Connection name');
    expect(input.tagName).toBe('INPUT');
    expect(input).toHaveAttribute('id', 'conn-name');
    expect(input).toBeDisabled();
    expect(input).toHaveClass(
      'border',
      'border-outline',
      'placeholder:text-placeholder',
      'placeholder:opacity-100',
      'rounded-md',
    );
  });

  it('renders Select as a native select with border-outline and preserves options', () => {
    const onChange = vi.fn();
    render(
      <Select
        id="env-select"
        aria-label="Environment"
        value="lower-env"
        onChange={onChange}
        className="rounded-md px-2 py-1 text-xs"
      >
        <option value="lower-env">lower-env</option>
        <option value="prod-analytics">prod-analytics</option>
      </Select>,
    );
    const select = screen.getByLabelText('Environment');
    expect(select.tagName).toBe('SELECT');
    expect(select).toHaveClass('border', 'border-outline');
    fireEvent.change(select, { target: { value: 'prod-analytics' } });
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('renders TextArea as a native textarea with border-outline', () => {
    render(
      <TextArea
        id="review-comment"
        aria-label="Review comment"
        rows={3}
        className="w-full rounded-lg px-3 py-2 text-sm"
      />,
    );
    const area = screen.getByLabelText('Review comment');
    expect(area.tagName).toBe('TEXTAREA');
    expect(area).toHaveAttribute('rows', '3');
    expect(area).toHaveClass(
      'border',
      'border-outline',
      'placeholder:text-placeholder',
      'placeholder:opacity-100',
      'rounded-lg',
    );
  });

  it('renders Checkbox as a native checkbox without appearance-none', () => {
    const onChange = vi.fn();
    render(
      <Checkbox aria-label="Select row" checked={false} onChange={onChange} className="mt-1" />,
    );
    const box = screen.getByRole('checkbox', { name: 'Select row' });
    expect(box.tagName).toBe('INPUT');
    expect(box).toHaveAttribute('type', 'checkbox');
    expect(box).toHaveClass('h-4', 'w-4', 'shrink-0', 'border', 'border-outline', 'accent-primary');
    expect(box).not.toHaveClass('appearance-none');
    expect(box).not.toHaveAttribute('aria-invalid');
    fireEvent.click(box);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('supports invalid on Checkbox without leaking the DOM prop or breaking CheckboxGroup propagation', () => {
    const { rerender } = render(
      <Checkbox aria-label="Blocked row" invalid aria-describedby="row-error" />,
    );
    const box = screen.getByRole('checkbox', { name: 'Blocked row' });
    expect(box).toHaveAttribute('aria-invalid', 'true');
    expect(box).toHaveAttribute('aria-describedby', 'row-error');
    expect(box).not.toHaveAttribute('invalid');
    expect(box).toHaveClass('border-rose-600', 'ring-2', 'ring-rose-600/20', 'accent-primary');
    expect(box).not.toHaveClass('border-outline');

    rerender(<Checkbox aria-label="Blocked row" invalid={false} />);
    expect(box).not.toHaveAttribute('aria-invalid');
    expect(box).not.toHaveAttribute('aria-describedby');
    expect(box).toHaveClass('border-outline');
    expect(box).not.toHaveClass('border-rose-600');

    rerender(
      <CheckboxGroup legend="Roles" error="Pick at least one role." errorId="roles-err">
        <label>
          <Checkbox invalid={false} /> Editor
        </label>
        <label>
          <Checkbox disabled /> Locked
        </label>
      </CheckboxGroup>,
    );
    const editor = screen.getByRole('checkbox', { name: 'Editor' });
    expect(editor).toHaveAttribute('aria-invalid', 'true');
    expect(editor).toHaveAttribute('aria-describedby', 'roles-err');
    const locked = screen.getByRole('checkbox', { name: 'Locked' });
    expect(locked).not.toHaveAttribute('aria-invalid');
    expect(locked).not.toHaveAttribute('aria-describedby');
  });

  it('renders OutlinedButton with type="button" default and semantic high-contrast tones', () => {
    const { rerender } = render(<OutlinedButton>Cancel</OutlinedButton>);
    const btn = screen.getByRole('button', { name: 'Cancel' });
    expect(btn).toHaveAttribute('type', 'button');
    expect(btn).toHaveClass(
      'border',
      'border-outline',
      'aria-disabled:cursor-not-allowed',
      'aria-disabled:opacity-50',
    );

    rerender(
      <OutlinedButton tone="primary" type="submit">
        Apply
      </OutlinedButton>,
    );
    const primaryBtn = screen.getByRole('button', { name: 'Apply' });
    expect(primaryBtn).toHaveAttribute('type', 'submit');
    expect(primaryBtn).toHaveClass('border', 'border-primary');

    rerender(<OutlinedButton tone="danger">Delete</OutlinedButton>);
    expect(screen.getByRole('button', { name: 'Delete' })).toHaveClass('border', 'border-rose-600');
  });

  it('keeps OutlinedButton focusable with aria-disabled="true" and aria-busy="true" by default while pending and supports preserveFocusWhenPending={false} opt-out', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    const { rerender } = render(
      <OutlinedButton onClick={onClick} size="sm">
        Server verify
      </OutlinedButton>,
    );

    const btn = screen.getByRole('button', { name: 'Server verify' });
    btn.focus();
    expect(btn).toHaveFocus();
    expect(btn).toBeEnabled();
    expect(btn).not.toHaveAttribute('aria-disabled');
    expect(btn).not.toHaveAttribute('aria-busy');

    rerender(
      <OutlinedButton
        pending
        disabledReason="Non-pending precondition."
        onClick={onClick}
        size="sm"
      >
        Verifying…
      </OutlinedButton>,
    );

    const pendingBtn = screen.getByRole('button', { name: 'Verifying…' });
    expect(pendingBtn).toHaveFocus();
    expect(pendingBtn).not.toBeDisabled();
    expect(pendingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(pendingBtn).toHaveAttribute('aria-busy', 'true');
    expect(pendingBtn).not.toHaveAttribute('title');
    expect(pendingBtn).not.toHaveAttribute('aria-describedby');

    await user.click(pendingBtn);
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(onClick).not.toHaveBeenCalled();
    expect(pendingBtn).toHaveFocus();

    // Passing preserveFocusWhenPending={false} opts back into native disabled while pending.
    rerender(
      <OutlinedButton pending preserveFocusWhenPending={false} onClick={onClick} size="sm">
        Verifying…
      </OutlinedButton>,
    );

    const nativeDisabledPendingBtn = screen.getByRole('button', { name: 'Verifying…' });
    expect(nativeDisabledPendingBtn).toBeDisabled();
    expect(nativeDisabledPendingBtn).not.toHaveAttribute('aria-disabled');
    expect(nativeDisabledPendingBtn).toHaveAttribute('aria-busy', 'true');

    // Pending with preserveFocusWhenPending={true} takes precedence over disabled so focus stays on the button.
    rerender(
      <OutlinedButton
        disabled
        pending
        disabledReason="Requires valid date range."
        onClick={onClick}
        size="sm"
      >
        Export CSV
      </OutlinedButton>,
    );

    const pendingWithDisabledBtn = screen.getByRole('button', { name: 'Export CSV' });
    pendingWithDisabledBtn.focus();
    expect(pendingWithDisabledBtn).toHaveFocus();
    expect(pendingWithDisabledBtn).not.toBeDisabled();
    expect(pendingWithDisabledBtn).toHaveAttribute('aria-disabled', 'true');
    expect(pendingWithDisabledBtn).toHaveAttribute('aria-busy', 'true');
    expect(pendingWithDisabledBtn).not.toHaveAttribute('title');
    expect(pendingWithDisabledBtn).not.toHaveAttribute('aria-describedby');
    await user.click(pendingWithDisabledBtn);
    expect(onClick).not.toHaveBeenCalled();

    // Passing preserveFocusWhenPending={false} alongside disabled and pending with disabledReason keeps aria-disabled="true" so the reason remains focusable.
    rerender(
      <OutlinedButton
        disabled
        pending
        preserveFocusWhenPending={false}
        disabledReason="Requires valid date range."
        onClick={onClick}
        size="sm"
      >
        Export CSV
      </OutlinedButton>,
    );

    const disabledBtn = screen.getByRole('button', { name: 'Export CSV' });
    expect(disabledBtn).not.toBeDisabled();
    expect(disabledBtn).toHaveAttribute('aria-disabled', 'true');
    expect(disabledBtn).toHaveAttribute('aria-busy', 'true');
    expect(disabledBtn).not.toHaveAttribute('title');
    expect(disabledBtn).toHaveAccessibleDescription('Requires valid date range.');
    await user.click(disabledBtn);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('blocks duplicate form submissions on pending type="submit" OutlinedButton while keeping focus', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn((e: React.SubmitEvent<HTMLFormElement>) => e.preventDefault());

    render(
      <form onSubmit={onSubmit}>
        <OutlinedButton type="submit" pending>
          Submitting…
        </OutlinedButton>
      </form>,
    );

    const submitBtn = screen.getByRole('button', { name: 'Submitting…' });
    submitBtn.focus();
    expect(submitBtn).toHaveFocus();
    expect(submitBtn).not.toBeDisabled();
    expect(submitBtn).toHaveAttribute('aria-disabled', 'true');
    expect(submitBtn).toHaveAttribute('aria-busy', 'true');

    await user.click(submitBtn);
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(submitBtn).toHaveFocus();
  });

  it('forwards refs directly to native elements in React 19', () => {
    const inputRef = createRef<HTMLInputElement>();
    const selectRef = createRef<HTMLSelectElement>();
    const textareaRef = createRef<HTMLTextAreaElement>();
    const checkboxRef = createRef<HTMLInputElement>();
    const buttonRef = createRef<HTMLButtonElement>();

    render(
      <div>
        <TextInput ref={inputRef} aria-label="Ref input" />
        <Select ref={selectRef} aria-label="Ref select">
          <option value="a">A</option>
        </Select>
        <TextArea ref={textareaRef} aria-label="Ref textarea" />
        <Checkbox ref={checkboxRef} aria-label="Ref checkbox" />
        <OutlinedButton ref={buttonRef}>Ref button</OutlinedButton>
      </div>,
    );

    expect(inputRef.current).toBe(screen.getByLabelText('Ref input'));
    expect(selectRef.current).toBe(screen.getByLabelText('Ref select'));
    expect(textareaRef.current).toBe(screen.getByLabelText('Ref textarea'));
    expect(checkboxRef.current).toBe(screen.getByRole('checkbox', { name: 'Ref checkbox' }));
    expect(buttonRef.current).toBe(screen.getByRole('button', { name: 'Ref button' }));
  });

  it('renders ActionButton tones, pending spinner + pendingLabel, aria-busy, and ref forwarding', () => {
    const actionRef = createRef<HTMLButtonElement>();
    const onClick = vi.fn();

    const { rerender } = render(
      <ActionButton
        ref={actionRef}
        tone="primary"
        icon={<Play className="h-3.5 w-3.5" data-testid="play-icon" />}
        onClick={onClick}
      >
        Start Run
      </ActionButton>,
    );

    const btn = screen.getByRole('button', { name: 'Start Run' });
    expect(actionRef.current).toBe(btn);
    expect(btn).toHaveAttribute('type', 'button');
    expect(btn).toBeEnabled();
    expect(btn).not.toHaveAttribute('aria-busy');
    expect(btn).toHaveClass('bg-indigo-600', 'text-white');
    expect(screen.getByTestId('play-icon')).toBeInTheDocument();
    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);

    rerender(
      <ActionButton
        tone="primary"
        pending
        pendingLabel="Starting…"
        icon={<Play className="h-3.5 w-3.5" data-testid="play-icon" />}
        onClick={onClick}
      >
        Start Run
      </ActionButton>,
    );

    const pendingBtn = screen.getByRole('button', { name: 'Starting…' });
    expect(pendingBtn).not.toBeDisabled();
    expect(pendingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(pendingBtn).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByTestId('play-icon')).not.toBeInTheDocument();
    expect(pendingBtn.querySelector('.animate-spin')).toBeInTheDocument();

    rerender(
      <ActionButton tone="danger" type="submit">
        Abort Run
      </ActionButton>,
    );
    const dangerBtn = screen.getByRole('button', { name: 'Abort Run' });
    expect(dangerBtn).toHaveAttribute('type', 'submit');
    expect(dangerBtn).toHaveClass('bg-rose-600', 'text-white');

    rerender(<ActionButton tone="outlined">Dry Run</ActionButton>);
    expect(screen.getByRole('button', { name: 'Dry Run' })).toHaveClass('border', 'border-outline');

    rerender(
      <ActionButton tone="outlined-warning" size="sm">
        Retry Check
      </ActionButton>,
    );
    expect(screen.getByRole('button', { name: 'Retry Check' })).toHaveClass(
      'border',
      'border-amber-600',
      'text-amber-900',
    );
  });

  it('keeps ActionButton and OutlinedButton focusable with aria-disabled="true", aria-describedby, visible focus/hover tooltip, and activation blocking when disabled with disabledReason', async () => {
    const user = userEvent.setup();
    const onStart = vi.fn();
    const onSubmit = vi.fn((e: React.SubmitEvent<HTMLFormElement>) => e.preventDefault());
    const { rerender } = render(
      <form onSubmit={onSubmit}>
        <ActionButton
          type="submit"
          disabled
          disabledReason="Starting a run requires the Operator or Admin role."
          aria-describedby="extra-hint"
          onClick={onStart}
        >
          Start Run
        </ActionButton>
        <span id="extra-hint">Extra context</span>
        <OutlinedButton disabled disabledReason="Rotating keys requires the Admin role.">
          Rotate
        </OutlinedButton>
      </form>,
    );

    const startBtn = screen.getByRole('button', { name: 'Start Run' });
    expect(startBtn).not.toBeDisabled();
    expect(startBtn).toHaveAttribute('aria-disabled', 'true');
    expect(startBtn).not.toHaveAttribute('title');
    expect(startBtn).toHaveAccessibleDescription(
      'Extra context Starting a run requires the Operator or Admin role.',
    );

    // Focusing reveals a visible WCAG 1.4.13 tooltip linked by aria-describedby, dismissible with Escape.
    fireEvent.focus(startBtn);
    expect(screen.getByRole('tooltip')).toHaveTextContent(
      'Starting a run requires the Operator or Admin role.',
    );
    expect(startBtn).toHaveAccessibleDescription(
      'Extra context Starting a run requires the Operator or Admin role.',
    );

    // Clicking, Enter, and Space do not invoke onClick or submit the form.
    await user.click(startBtn);
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(onStart).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();

    // Pressing Escape dismisses the visible tooltip while preserving aria-describedby.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    expect(startBtn).toHaveAccessibleDescription(
      'Extra context Starting a run requires the Operator or Admin role.',
    );

    // Hovering opens the tooltip and moving pointer onto the tooltip keeps it open.
    fireEvent.blur(startBtn);
    fireEvent.mouseEnter(startBtn);
    const hoverTooltip = screen.getByRole('tooltip');
    fireEvent.mouseLeave(startBtn);
    fireEvent.mouseEnter(hoverTooltip);
    expect(screen.getByRole('tooltip')).toBeInTheDocument();

    const rotateBtn = screen.getByRole('button', { name: 'Rotate' });
    expect(rotateBtn).not.toBeDisabled();
    expect(rotateBtn).toHaveAttribute('aria-disabled', 'true');
    expect(rotateBtn).not.toHaveAttribute('title');
    expect(rotateBtn).toHaveAccessibleDescription('Rotating keys requires the Admin role.');

    // Even when a caller passes an explicit title alongside disabledReason, native title is omitted while showReason is active, and restored when enabled.
    rerender(
      <div>
        <OutlinedButton
          disabled
          disabledReason="Rotating keys requires the Admin role."
          title="Rotate encryption key"
        >
          Rotate with title
        </OutlinedButton>
        <OutlinedButton
          disabledReason="Rotating keys requires the Admin role."
          title="Rotate encryption key"
        >
          Enabled with title
        </OutlinedButton>
      </div>,
    );
    expect(screen.getByRole('button', { name: 'Rotate with title' })).not.toHaveAttribute('title');
    expect(screen.getByRole('button', { name: 'Enabled with title' })).toHaveAttribute(
      'title',
      'Rotate encryption key',
    );

    // When enabled (or pending without disabled), disabledReason is omitted.
    rerender(
      <div>
        <ActionButton
          pending
          pendingLabel="Starting…"
          disabledReason="Starting a run requires the Operator or Admin role."
        >
          Start Run
        </ActionButton>
        <OutlinedButton disabledReason="Rotating keys requires the Admin role.">
          Rotate
        </OutlinedButton>
      </div>,
    );

    const pendingBtn = screen.getByRole('button', { name: 'Starting…' });
    expect(pendingBtn).not.toBeDisabled();
    expect(pendingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(pendingBtn).toHaveAttribute('aria-busy', 'true');
    expect(pendingBtn).not.toHaveAttribute('title');
    expect(pendingBtn).not.toHaveAttribute('aria-describedby');

    const enabledRotate = screen.getByRole('button', { name: 'Rotate' });
    expect(enabledRotate).toBeEnabled();
    expect(enabledRotate).not.toHaveAttribute('title');
    expect(enabledRotate).not.toHaveAttribute('aria-describedby');
  });

  it('keeps ActionButton focusable with aria-disabled="true" by default while pending and supports preserveFocusWhenPending={false} opt-out', () => {
    const onClick = vi.fn();
    const { rerender } = render(
      <ActionButton tone="outlined-primary" pendingLabel="Refreshing…" onClick={onClick}>
        Refresh
      </ActionButton>,
    );

    const btn = screen.getByRole('button', { name: 'Refresh' });
    btn.focus();
    expect(btn).toHaveFocus();
    expect(btn).toBeEnabled();
    expect(btn).not.toHaveAttribute('aria-disabled');

    rerender(
      <ActionButton tone="outlined-primary" pending pendingLabel="Refreshing…" onClick={onClick}>
        Refresh
      </ActionButton>,
    );

    const pendingBtn = screen.getByRole('button', { name: 'Refreshing…' });
    expect(pendingBtn).toHaveFocus();
    expect(pendingBtn).not.toBeDisabled();
    expect(pendingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(pendingBtn).toHaveAttribute('aria-busy', 'true');
    expect(pendingBtn).toHaveClass('aria-disabled:cursor-not-allowed', 'aria-disabled:opacity-50');
    fireEvent.click(pendingBtn);
    expect(onClick).not.toHaveBeenCalled();

    // Passing preserveFocusWhenPending={false} opts back into native disabled while pending.
    rerender(
      <ActionButton
        tone="outlined-primary"
        pending
        preserveFocusWhenPending={false}
        pendingLabel="Refreshing…"
        onClick={onClick}
      >
        Refresh
      </ActionButton>,
    );

    const nativeDisabledPendingBtn = screen.getByRole('button', { name: 'Refreshing…' });
    expect(nativeDisabledPendingBtn).toBeDisabled();
    expect(nativeDisabledPendingBtn).not.toHaveAttribute('aria-disabled');
    expect(nativeDisabledPendingBtn).toHaveAttribute('aria-busy', 'true');

    // Pending with preserveFocusWhenPending={true} takes precedence over disabled so focus stays on the button.
    rerender(
      <ActionButton
        tone="outlined-primary"
        disabled
        disabledReason="Precondition not met."
        pending
        pendingLabel="Refreshing…"
        onClick={onClick}
      >
        Refresh
      </ActionButton>,
    );

    const pendingWithDisabledBtn = screen.getByRole('button', { name: 'Refreshing…' });
    pendingWithDisabledBtn.focus();
    expect(pendingWithDisabledBtn).toHaveFocus();
    expect(pendingWithDisabledBtn).not.toBeDisabled();
    expect(pendingWithDisabledBtn).toHaveAttribute('aria-disabled', 'true');
    expect(pendingWithDisabledBtn).toHaveAttribute('aria-busy', 'true');
    expect(pendingWithDisabledBtn).not.toHaveAttribute('title');
    expect(pendingWithDisabledBtn).not.toHaveAttribute('aria-describedby');
    fireEvent.click(pendingWithDisabledBtn);
    expect(onClick).not.toHaveBeenCalled();

    // Passing preserveFocusWhenPending={false} alongside disabled and pending with disabledReason keeps aria-disabled="true".
    rerender(
      <ActionButton
        tone="outlined-primary"
        disabled
        disabledReason="Precondition not met."
        pending
        preserveFocusWhenPending={false}
        pendingLabel="Refreshing…"
        onClick={onClick}
      >
        Refresh
      </ActionButton>,
    );

    const nativeDisabledBothBtn = screen.getByRole('button', { name: 'Refreshing…' });
    expect(nativeDisabledBothBtn).not.toBeDisabled();
    expect(nativeDisabledBothBtn).toHaveAttribute('aria-disabled', 'true');
    expect(nativeDisabledBothBtn).toHaveAttribute('aria-busy', 'true');
    expect(nativeDisabledBothBtn).not.toHaveAttribute('title');
    expect(nativeDisabledBothBtn).toHaveAccessibleDescription('Precondition not met.');

    // Caller-supplied aria-busy is preserved when pending is false/omitted.
    rerender(
      <ActionButton
        tone="outlined-primary"
        disabled
        aria-busy={true}
        pendingLabel="Refreshing…"
        onClick={onClick}
      >
        Refresh
      </ActionButton>,
    );

    const callerBusyBtn = screen.getByRole('button', { name: 'Refresh' });
    expect(callerBusyBtn).toBeDisabled();
    expect(callerBusyBtn).toHaveAttribute('aria-busy', 'true');
  });

  it('switches aria-label to pendingAriaLabel while pending on OutlinedButton and ActionButton without leaking the prop', () => {
    const { rerender } = render(
      <div>
        <OutlinedButton
          pending={false}
          aria-label="Export JSON for clinical-lowerenv"
          pendingAriaLabel="Exporting… JSON for clinical-lowerenv"
        >
          Export JSON
        </OutlinedButton>
        <ActionButton
          pending={false}
          pendingLabel="Sending…"
          aria-label="Send test for ops-slack"
          pendingAriaLabel="Sending… test for ops-slack"
        >
          Send test
        </ActionButton>
      </div>,
    );

    const idleOutlined = screen.getByRole('button', { name: 'Export JSON for clinical-lowerenv' });
    expect(idleOutlined).toHaveAttribute('aria-label', 'Export JSON for clinical-lowerenv');
    expect(idleOutlined).not.toHaveAttribute('pendingAriaLabel');
    expect(idleOutlined).not.toHaveAttribute('pendingarialabel');

    const idleAction = screen.getByRole('button', { name: 'Send test for ops-slack' });
    expect(idleAction).toHaveAttribute('aria-label', 'Send test for ops-slack');

    rerender(
      <div>
        <OutlinedButton
          pending
          aria-label="Export JSON for clinical-lowerenv"
          pendingAriaLabel="Exporting… JSON for clinical-lowerenv"
        >
          Exporting…
        </OutlinedButton>
        <ActionButton
          pending
          pendingLabel="Sending…"
          aria-label="Send test for ops-slack"
          pendingAriaLabel="Sending… test for ops-slack"
        >
          Send test
        </ActionButton>
      </div>,
    );

    const pendingOutlined = screen.getByRole('button', {
      name: 'Exporting… JSON for clinical-lowerenv',
    });
    expect(pendingOutlined).toHaveAttribute('aria-label', 'Exporting… JSON for clinical-lowerenv');
    expect(pendingOutlined).toHaveAttribute('aria-busy', 'true');
    expect(pendingOutlined).toHaveAttribute('aria-disabled', 'true');

    const pendingAction = screen.getByRole('button', { name: 'Sending… test for ops-slack' });
    expect(pendingAction).toHaveAttribute('aria-label', 'Sending… test for ops-slack');
    expect(pendingAction).toHaveAttribute('aria-busy', 'true');
    expect(pendingAction).toHaveAttribute('aria-disabled', 'true');
    expect(pendingAction).toHaveTextContent('Sending…');
  });

  it('omits stale static aria-label in ActionButton while pending with pendingLabel when pendingAriaLabel is absent', () => {
    const { rerender } = render(
      <ActionButton
        pending={false}
        pendingLabel="Scanning…"
        // eslint-disable-next-line no-restricted-syntax -- testing runtime fallback when pendingAriaLabel is omitted
        aria-label="Scan for snapshots on prod-mssql"
      >
        Scan for Snapshots
      </ActionButton>,
    );

    const idleBtn = screen.getByRole('button', { name: 'Scan for snapshots on prod-mssql' });
    expect(idleBtn).toHaveAttribute('aria-label', 'Scan for snapshots on prod-mssql');

    rerender(
      <ActionButton
        pending
        pendingLabel="Scanning…"
        // eslint-disable-next-line no-restricted-syntax -- testing runtime fallback when pendingAriaLabel is omitted
        aria-label="Scan for snapshots on prod-mssql"
      >
        Scan for Snapshots
      </ActionButton>,
    );

    const pendingBtn = screen.getByRole('button', { name: 'Scanning…' });
    expect(pendingBtn).not.toHaveAttribute('aria-label');
    expect(pendingBtn).toHaveAttribute('aria-busy', 'true');
    expect(pendingBtn).toHaveAttribute('aria-disabled', 'true');

    // When pendingLabel is omitted, the visible text stays unchanged so aria-label is preserved.
    rerender(
      <ActionButton pending aria-label="Scan for snapshots on prod-mssql">
        Scan for Snapshots
      </ActionButton>,
    );

    const sameLabelPendingBtn = screen.getByRole('button', {
      name: 'Scan for snapshots on prod-mssql',
    });
    expect(sameLabelPendingBtn).toHaveAttribute('aria-label', 'Scan for snapshots on prod-mssql');
  });

  it('blocks duplicate form submissions on pending type="submit" ActionButton while keeping focus', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn((e: React.SubmitEvent<HTMLFormElement>) => e.preventDefault());

    render(
      <form onSubmit={onSubmit}>
        <ActionButton type="submit" pending pendingLabel="Saving…">
          Save
        </ActionButton>
      </form>,
    );

    const submitBtn = screen.getByRole('button', { name: 'Saving…' });
    submitBtn.focus();
    expect(submitBtn).toHaveFocus();
    expect(submitBtn).toHaveAttribute('aria-disabled', 'true');
    expect(submitBtn).toHaveAttribute('aria-busy', 'true');

    await user.click(submitBtn);
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(submitBtn).toHaveFocus();
  });

  it('renders Switch with role="switch", aria-checked, Material 3 tokens, sizes, disabledReason, and ref forwarding', () => {
    const switchRef = createRef<HTMLButtonElement>();
    const onClick = vi.fn();

    const { rerender } = render(
      <Switch
        ref={switchRef}
        checked={false}
        aria-label="Enable custom rule pack"
        onClick={onClick}
      />,
    );

    const toggle = screen.getByRole('switch', { name: 'Enable custom rule pack' });
    expect(switchRef.current).toBe(toggle);
    expect(toggle.tagName).toBe('BUTTON');
    expect(toggle).toHaveAttribute('type', 'button');
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(toggle).toHaveClass(
      'h-6',
      'w-11',
      'border-2',
      'border-outline',
      'bg-surface-container-high',
    );
    expect(toggle.firstElementChild).toHaveClass('h-4', 'w-4', 'bg-outline', 'translate-x-0.5');

    fireEvent.click(toggle);
    expect(onClick).toHaveBeenCalledTimes(1);

    rerender(
      <Switch
        ref={switchRef}
        checked={true}
        size="sm"
        aria-label="Enable custom rule pack"
        onClick={onClick}
      />,
    );

    const checkedToggle = screen.getByRole('switch', { name: 'Enable custom rule pack' });
    expect(checkedToggle).toHaveAttribute('aria-checked', 'true');
    expect(checkedToggle).toHaveClass('h-5', 'w-9', 'border-2', 'border-primary', 'bg-primary');
    expect(checkedToggle.firstElementChild).toHaveClass(
      'h-3',
      'w-3',
      'bg-on-primary',
      'translate-x-4.5',
    );

    rerender(
      <Switch
        checked={false}
        disabled
        disabledReason="Managing custom rule packs requires the Data Steward or Admin role."
        aria-label="Enable custom rule pack"
      />,
    );

    const disabledToggle = screen.getByRole('switch', { name: 'Enable custom rule pack' });
    expect(disabledToggle).not.toBeDisabled();
    expect(disabledToggle).toHaveAttribute('aria-disabled', 'true');
    expect(disabledToggle).not.toHaveAttribute('title');
    expect(disabledToggle).toHaveAccessibleDescription(
      'Managing custom rule packs requires the Data Steward or Admin role.',
    );

    rerender(
      <Switch
        checked={false}
        disabledReason="Managing custom rule packs requires the Data Steward or Admin role."
        aria-label="Enable custom rule pack"
      />,
    );
    const reenabledToggle = screen.getByRole('switch', { name: 'Enable custom rule pack' });
    expect(reenabledToggle).toBeEnabled();
    expect(reenabledToggle).not.toHaveAttribute('title');
    expect(reenabledToggle).not.toHaveAttribute('aria-describedby');
  });

  it('keeps Switch focusable with aria-disabled="true" and aria-busy="true" while pending, suppresses activation, and supports preserveFocusWhenPending={false} opt-out', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    const { rerender } = render(
      <Switch checked={false} aria-label="Enable Slack channel" onClick={onClick} />,
    );

    const toggle = screen.getByRole('switch', { name: 'Enable Slack channel' });
    toggle.focus();
    expect(toggle).toHaveFocus();
    expect(toggle).toBeEnabled();
    expect(toggle).not.toHaveAttribute('aria-disabled');
    expect(toggle).not.toHaveAttribute('aria-busy');

    rerender(
      <Switch checked={false} pending aria-label="Enable Slack channel" onClick={onClick} />,
    );

    const pendingToggle = screen.getByRole('switch', { name: 'Enable Slack channel' });
    expect(pendingToggle).toHaveFocus();
    expect(pendingToggle).not.toBeDisabled();
    expect(pendingToggle).toHaveAttribute('aria-disabled', 'true');
    expect(pendingToggle).toHaveAttribute('aria-busy', 'true');
    expect(pendingToggle).toHaveClass(
      'aria-disabled:cursor-not-allowed',
      'aria-disabled:opacity-50',
    );
    await user.click(pendingToggle);
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(onClick).not.toHaveBeenCalled();
    expect(pendingToggle).toHaveFocus();

    // Passing preserveFocusWhenPending={false} opts back into native disabled while pending.
    rerender(
      <Switch
        checked={false}
        pending
        preserveFocusWhenPending={false}
        aria-label="Enable Slack channel"
        onClick={onClick}
      />,
    );

    const nativeDisabledPendingToggle = screen.getByRole('switch', {
      name: 'Enable Slack channel',
    });
    expect(nativeDisabledPendingToggle).toBeDisabled();
    expect(nativeDisabledPendingToggle).not.toHaveAttribute('aria-disabled');
    expect(nativeDisabledPendingToggle).toHaveAttribute('aria-busy', 'true');

    // Pending with preserveFocusWhenPending={true} takes precedence over disabled so focus stays on the switch.
    rerender(
      <Switch
        checked={false}
        disabled
        disabledReason="Precondition not met."
        pending
        aria-label="Enable Slack channel"
        onClick={onClick}
      />,
    );

    const pendingWithDisabledToggle = screen.getByRole('switch', { name: 'Enable Slack channel' });
    pendingWithDisabledToggle.focus();
    expect(pendingWithDisabledToggle).toHaveFocus();
    expect(pendingWithDisabledToggle).not.toBeDisabled();
    expect(pendingWithDisabledToggle).toHaveAttribute('aria-disabled', 'true');
    expect(pendingWithDisabledToggle).toHaveAttribute('aria-busy', 'true');
    expect(pendingWithDisabledToggle).not.toHaveAttribute('title');
    expect(pendingWithDisabledToggle).not.toHaveAttribute('aria-describedby');
    await user.click(pendingWithDisabledToggle);
    expect(onClick).not.toHaveBeenCalled();

    // Passing preserveFocusWhenPending={false} alongside disabled and pending with disabledReason keeps aria-disabled="true".
    rerender(
      <Switch
        checked={false}
        disabled
        disabledReason="Precondition not met."
        pending
        preserveFocusWhenPending={false}
        aria-label="Enable Slack channel"
        onClick={onClick}
      />,
    );

    const nativeDisabledBothToggle = screen.getByRole('switch', { name: 'Enable Slack channel' });
    expect(nativeDisabledBothToggle).not.toBeDisabled();
    expect(nativeDisabledBothToggle).toHaveAttribute('aria-disabled', 'true');
    expect(nativeDisabledBothToggle).toHaveAttribute('aria-busy', 'true');
    expect(nativeDisabledBothToggle).not.toHaveAttribute('title');
    expect(nativeDisabledBothToggle).toHaveAccessibleDescription('Precondition not met.');

    // Caller-supplied aria-busy is preserved when pending is false/omitted.
    rerender(
      <Switch
        checked={false}
        disabled
        aria-busy={true}
        aria-label="Enable Slack channel"
        onClick={onClick}
      />,
    );

    const callerBusyToggle = screen.getByRole('switch', { name: 'Enable Slack channel' });
    expect(callerBusyToggle).toBeDisabled();
    expect(callerBusyToggle).toHaveAttribute('aria-busy', 'true');
  });

  it('sets aria-invalid and rose error border classes on TextInput, Select, and TextArea when invalid', () => {
    const { rerender } = render(
      <div>
        <TextInput aria-label="Backup URI" invalid />
        <Select aria-label="Engine" invalid>
          <option value="pg">Postgres</option>
        </Select>
        <TextArea aria-label="Reason" invalid />
      </div>,
    );

    for (const label of ['Backup URI', 'Engine', 'Reason']) {
      const control = screen.getByLabelText(label);
      expect(control).toHaveAttribute('aria-invalid', 'true');
      expect(control).toHaveClass('border-rose-600', 'ring-2');
      expect(control).not.toHaveClass('border-outline');
    }

    rerender(
      <div>
        <TextInput aria-label="Backup URI" invalid={false} />
        <Select aria-label="Engine" invalid={false}>
          <option value="pg">Postgres</option>
        </Select>
        <TextArea aria-label="Reason" invalid={false} />
      </div>,
    );

    for (const label of ['Backup URI', 'Engine', 'Reason']) {
      const control = screen.getByLabelText(label);
      expect(control).not.toHaveAttribute('aria-invalid');
      expect(control).toHaveClass('border-outline');
    }
  });

  it('renders FormField with auto-generated or explicit id, merged aria-describedby, and inline FieldError', () => {
    const { rerender } = render(
      <div>
        <p id="extra-context">External guidance</p>
        <FormField
          id="backup-uri"
          label="Backup URI"
          hint="Use s3://, gs://, or a local .bak path."
          extraDescribedBy="extra-context"
          error={null}
        >
          {(fieldProps) => <TextInput {...fieldProps} />}
        </FormField>
      </div>,
    );

    const input = screen.getByLabelText('Backup URI');
    expect(input).toHaveAttribute('id', 'backup-uri');
    expect(input).not.toHaveAttribute('aria-invalid');
    expect(input).toHaveAttribute('aria-describedby', 'extra-context backup-uri-hint');
    expect(input).toHaveAccessibleDescription(
      'External guidance Use s3://, gs://, or a local .bak path.',
    );

    rerender(
      <div>
        <p id="extra-context">External guidance</p>
        <FormField
          id="backup-uri"
          label="Backup URI"
          hint="Use s3://, gs://, or a local .bak path."
          extraDescribedBy="extra-context"
          error="Backup URI must use a supported scheme."
        >
          {(fieldProps) => <TextInput {...fieldProps} />}
        </FormField>
      </div>,
    );

    const invalidInput = screen.getByLabelText('Backup URI');
    expect(invalidInput).toHaveAttribute('aria-invalid', 'true');
    expect(invalidInput).toHaveAttribute(
      'aria-describedby',
      'extra-context backup-uri-hint backup-uri-error',
    );
    const alert = screen.getByRole('alert');
    expect(alert).toHaveAttribute('id', 'backup-uri-error');
    expect(alert).toHaveTextContent('Backup URI must use a supported scheme.');
    expect(alert.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');

    rerender(
      <FormField
        id="compact-limit"
        label="Max attempts"
        error="Max attempts must be an integer between 1 and 20."
        errorLive="polite"
        errorCompact
      >
        {(fieldProps) => <TextInput {...fieldProps} />}
      </FormField>,
    );

    const compactInput = screen.getByLabelText('Max attempts');
    expect(compactInput).toHaveAttribute('aria-invalid', 'true');
    expect(compactInput).toHaveAttribute('aria-describedby', 'compact-limit-error');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    const politeErr = document.getElementById('compact-limit-error');
    expect(politeErr).toHaveAttribute('aria-live', 'polite');
    expect(politeErr).toHaveAttribute('aria-atomic', 'true');
    expect(politeErr).toHaveClass('text-[10px]', 'leading-tight');
    expect(politeErr).toHaveTextContent('Max attempts must be an integer between 1 and 20.');
  });

  it('merges and deduplicates aria-describedby tokens with mergeDescribedBy', () => {
    expect(mergeDescribedBy()).toBeUndefined();
    expect(mergeDescribedBy(undefined, null, false, '', '   ')).toBeUndefined();
    expect(mergeDescribedBy('a', 'b c', 'a  c  d', false, undefined)).toBe('a b c d');
  });

  it('supports inline/row layouts, hintTestId, multi-part hintTrailing, and omits aria-describedby when hint is absent', () => {
    const { rerender } = render(
      <FormField
        id="triage-note"
        layout="inline"
        srOnlyLabel
        label="Bulk triage note"
        hint="No PHI · max 1,024 bytes"
        hintTestId="triage-hint"
      >
        {(fieldProps) => <TextInput {...fieldProps} />}
      </FormField>,
    );

    const inlineInput = screen.getByLabelText('Bulk triage note');
    expect(inlineInput).toHaveAttribute('aria-describedby', 'triage-note-hint');
    const inlineHint = screen.getByTestId('triage-hint');
    expect(inlineHint.tagName).toBe('SPAN');
    expect(inlineHint).toHaveAttribute('id', 'triage-note-hint');
    expect(inlineInput).toHaveAccessibleDescription('No PHI · max 1,024 bytes');

    rerender(
      <FormField id="comment-field" hint="Shown in exports" hintTrailing="0/500">
        {(fieldProps) => <TextArea {...fieldProps} aria-label="Column comment" />}
      </FormField>,
    );

    const area = screen.getByLabelText('Column comment');
    expect(area).toHaveAttribute(
      'aria-describedby',
      'comment-field-hint comment-field-hint-trailing',
    );
    const primaryHint = document.getElementById('comment-field-hint');
    const trailingHint = document.getElementById('comment-field-hint-trailing');
    expect(primaryHint).toHaveTextContent('Shown in exports');
    expect(trailingHint).toHaveTextContent('0/500');
    expect(trailingHint).not.toHaveAttribute('aria-live');
    expect(area).toHaveAccessibleDescription('Shown in exports 0/500');

    rerender(
      <FormField id="action-row" layout="row" label="Transform action" hint={undefined}>
        {(fieldProps) => (
          <Select {...fieldProps}>
            <option value="keep">Keep</option>
          </Select>
        )}
      </FormField>,
    );

    const select = screen.getByLabelText('Transform action');
    expect(select).not.toHaveAttribute('aria-describedby');
    expect(document.getElementById('action-row-hint')).toBeNull();
  });

  it('renders FieldError in alert mode (conditional) and polite mode (stably mounted)', () => {
    const { rerender } = render(
      <div>
        <FieldError id="alert-err" error={null} />
        <FieldError id="polite-err" live="polite" error={null} />
      </div>,
    );

    expect(document.getElementById('alert-err')).toBeNull();
    const politeEl = document.getElementById('polite-err');
    expect(politeEl).toBeInTheDocument();
    expect(politeEl).toHaveAttribute('aria-live', 'polite');
    expect(politeEl).toHaveAttribute('aria-atomic', 'true');
    expect(politeEl).toBeEmptyDOMElement();

    rerender(
      <div>
        <FieldError id="alert-err" error="Field is required." />
        <FieldError id="polite-err" live="polite" error="Invalid cron expression." />
      </div>,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('Field is required.');
    expect(document.getElementById('polite-err')).toHaveTextContent('Invalid cron expression.');
  });

  it('supports compact density in FieldError for both alert and polite modes', () => {
    render(
      <div>
        <FieldError id="compact-alert" compact error="Compact alert error" />
        <FieldError id="compact-polite" live="polite" compact error="Compact polite error" />
      </div>,
    );

    const compactAlert = document.getElementById('compact-alert');
    expect(compactAlert).toHaveClass('mt-0.5', 'gap-1', 'text-[10px]', 'leading-tight');
    expect(compactAlert?.querySelector('svg')).toHaveClass('h-3', 'w-3');

    const compactPolite = document.getElementById('compact-polite');
    expect(compactPolite).toHaveAttribute('aria-live', 'polite');
    expect(compactPolite).toHaveClass('mt-0.5', 'gap-1', 'text-[10px]', 'leading-tight');
    expect(compactPolite?.querySelector('svg')).toHaveClass('h-3', 'w-3');
  });

  it('renders FormErrorSummary only when an error is present and focuses controls via focusFieldById', () => {
    const { rerender } = render(
      <div>
        <TextInput id="target-field" aria-label="Target field" />
        <FormErrorSummary error={null} />
      </div>,
    );

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    rerender(
      <div>
        <TextInput id="target-field" aria-label="Target field" />
        <FormErrorSummary error="Invalid username or password." />
      </div>,
    );

    const summary = screen.getByRole('alert');
    expect(summary).toHaveTextContent('Invalid username or password.');
    expect(summary.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');

    rerender(
      <div>
        <TextInput id="target-field" aria-label="Target field" />
        <div aria-live="assertive" aria-atomic="true" data-testid="assertive-wrapper">
          <FormErrorSummary error="Submission rejected." omitAlertRole />
        </div>
      </div>,
    );

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    const wrapper = screen.getByTestId('assertive-wrapper');
    expect(wrapper).toHaveTextContent('Submission rejected.');
    expect(wrapper.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');

    focusFieldById('target-field');
    expect(screen.getByLabelText('Target field')).toHaveFocus();

    // Missing ID is a safe no-op.
    expect(() => focusFieldById('does-not-exist')).not.toThrow();
  });

  it('focuses explicit tabIndex={-1} containers via focusFieldById and returns false for plain elements without tabindex', () => {
    render(
      <div>
        <div id="list-error-target" tabIndex={-1} className="focus-ring-visible">
          <FormErrorSummary error="Too many scripts configured." />
        </div>
        <div id="plain-container">Non-focusable text</div>
      </div>,
    );

    const listErrorTarget = document.getElementById('list-error-target');
    const plainContainer = document.getElementById('plain-container');
    expect(listErrorTarget).not.toBeNull();
    expect(plainContainer).not.toBeNull();

    expect(focusFieldById('list-error-target')).toBe(true);
    expect(listErrorTarget).toHaveFocus();

    expect(focusFieldById('plain-container')).toBe(false);
    expect(plainContainer).not.toHaveFocus();
  });

  it('renders ClearableTextInput side-by-side clear button only when non-empty and editable, with accessible name and >= 24px target classes', () => {
    const onClear = vi.fn();
    const { rerender } = render(
      <ClearableTextInput
        id="run-search"
        aria-label="Search run ID"
        value=""
        onChange={() => {}}
        onClear={onClear}
        clearLabel="Clear run ID search"
      />,
    );

    expect(screen.queryByRole('button', { name: 'Clear run ID search' })).not.toBeInTheDocument();

    rerender(
      <ClearableTextInput
        id="run-search"
        aria-label="Search run ID"
        value="run-001"
        onChange={() => {}}
        onClear={onClear}
        clearLabel="Clear run ID search"
      />,
    );

    const input = screen.getByLabelText('Search run ID');
    const clearBtn = screen.getByRole('button', { name: 'Clear run ID search' });
    expect(clearBtn).toHaveAttribute('type', 'button');
    expect(clearBtn).toHaveClass('border', 'border-outline', 'shrink-0', 'min-h-8', 'min-w-8');
    // Clear button follows input in DOM order (WCAG 2.2 SC 2.4.3).
    expect(
      Boolean(input.compareDocumentPosition(clearBtn) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    // Hidden when disabled or readOnly.
    rerender(
      <ClearableTextInput
        id="run-search"
        aria-label="Search run ID"
        value="run-001"
        disabled
        onChange={() => {}}
        onClear={onClear}
        clearLabel="Clear run ID search"
      />,
    );
    expect(screen.queryByRole('button', { name: 'Clear run ID search' })).not.toBeInTheDocument();

    rerender(
      <ClearableTextInput
        id="run-search"
        aria-label="Search run ID"
        value="run-001"
        readOnly
        onChange={() => {}}
        onClear={onClear}
        clearLabel="Clear run ID search"
      />,
    );
    expect(screen.queryByRole('button', { name: 'Clear run ID search' })).not.toBeInTheDocument();
  });

  it('supports showClear override and clearButtonSize="sm" (28x28px) in ClearableTextInput', () => {
    const { rerender } = render(
      <ClearableTextInput
        id="output-name-input"
        aria-label="Output name"
        value="   "
        showClear={false}
        clearButtonSize="sm"
        onChange={() => {}}
        onClear={() => {}}
        clearLabel="Reset output name"
      />,
    );

    expect(screen.queryByRole('button', { name: 'Reset output name' })).not.toBeInTheDocument();

    rerender(
      <ClearableTextInput
        id="output-name-input"
        aria-label="Output name"
        value="patient_id"
        showClear={true}
        clearButtonSize="sm"
        onChange={() => {}}
        onClear={() => {}}
        clearLabel="Reset output name"
      />,
    );

    const clearBtn = screen.getByRole('button', { name: 'Reset output name' });
    expect(clearBtn).toHaveClass('h-7', 'w-7', 'min-h-7', 'min-w-7', 'shrink-0');
    expect(clearBtn).not.toHaveClass('min-h-8', 'min-w-8');
  });

  it('restores keyboard focus to the input when ClearableTextInput clear button is activated by click or keyboard', async () => {
    const user = userEvent.setup();

    function ControlledClearable() {
      const [val, setVal] = useState('run-042');
      return (
        <ClearableTextInput
          id="controlled-run-search"
          aria-label="Search run ID"
          value={val}
          onChange={(e) => setVal(e.target.value)}
          onClear={() => setVal('')}
          clearLabel="Clear run ID search"
        />
      );
    }

    render(<ControlledClearable />);
    const input = screen.getByLabelText('Search run ID');
    const clearBtn = screen.getByRole('button', { name: 'Clear run ID search' });

    await user.click(clearBtn);
    expect(input).toHaveValue('');
    expect(screen.queryByRole('button', { name: 'Clear run ID search' })).not.toBeInTheDocument();
    expect(input).toHaveFocus();

    // Repopulate and activate clear button via keyboard Enter.
    await user.paste('run-099');
    const keyboardClearBtn = screen.getByRole('button', { name: 'Clear run ID search' });
    keyboardClearBtn.focus();
    expect(keyboardClearBtn).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(input).toHaveValue('');
    expect(input).toHaveFocus();
  });

  it('supports leadingIcon, forwarded refs, FormField props, custom clearButtonContent, and sibling datalist in ClearableTextInput', () => {
    const inputRef = createRef<HTMLInputElement>();
    let callbackRefNode: HTMLInputElement | null = null;

    const { rerender } = render(
      <FormField id="link-group" label="Link group" hint="Shared seed name" error="Invalid name">
        {(controlProps) => (
          <ClearableTextInput
            {...controlProps}
            ref={inputRef}
            value="bad group!"
            list="link-group-options"
            onChange={() => {}}
            onClear={() => {}}
            clearLabel="Clear link group"
            clearButtonContent="Clear"
            leadingIcon={<Search className="h-3.5 w-3.5" data-testid="search-icon" />}
          >
            <datalist id="link-group-options">
              <option value="patient_identity" />
            </datalist>
          </ClearableTextInput>
        )}
      </FormField>,
    );

    const input = screen.getByLabelText('Link group');
    expect(inputRef.current).toBe(input);
    expect(input).toHaveAttribute('id', 'link-group');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAttribute('aria-describedby', 'link-group-hint link-group-error');
    expect(input).toHaveAttribute('list', 'link-group-options');
    expect(screen.getByTestId('search-icon')).toBeInTheDocument();
    expect(document.getElementById('link-group-options')).toBeInTheDocument();

    const clearBtn = screen.getByRole('button', { name: 'Clear link group' });
    expect(clearBtn).toHaveTextContent('Clear');

    rerender(
      <ClearableTextInput
        ref={(node) => {
          callbackRefNode = node;
        }}
        aria-label="Callback ref input"
        value="abc"
        onChange={() => {}}
        onClear={() => {}}
        clearLabel="Clear callback ref input"
      />,
    );
    expect(callbackRefNode).toBe(screen.getByLabelText('Callback ref input'));
  });

  it('CheckboxGroup omits aria-invalid on fieldset, propagates error attributes to enabled checkboxes, skips disabled checkboxes, and preserves custom aria-describedby', () => {
    const groupRef = createRef<HTMLFieldSetElement>();
    const { rerender } = render(
      <div>
        <CheckboxGroup
          ref={groupRef}
          legend="Assign roles"
          error="Select at least one role."
          errorId="roles-error"
        >
          <p id="viewer-hint">Read-only access</p>
          <label>
            <Checkbox aria-describedby="viewer-hint" /> Viewer
          </label>
          <label>
            <Checkbox disabled aria-describedby="viewer-hint" /> Admin
          </label>
          <fieldset>
            <legend>Nested subgroup</legend>
            <label>
              <Checkbox /> Operator
            </label>
          </fieldset>
        </CheckboxGroup>
        <label>
          <Checkbox aria-describedby="standalone-hint" /> Standalone
        </label>
        <p id="standalone-hint">Outside group</p>
      </div>,
    );

    const group = screen.getByRole('group', { name: 'Assign roles' });
    expect(groupRef.current).toBe(group);
    expect(group.tagName).toBe('FIELDSET');
    expect(group).not.toHaveAttribute('aria-invalid');
    expect(group).toHaveAttribute('aria-describedby', 'roles-error');

    const alert = screen.getByRole('alert');
    expect(alert).toHaveAttribute('id', 'roles-error');
    expect(alert).toHaveTextContent('Select at least one role.');

    const viewer = screen.getByRole('checkbox', { name: 'Viewer' });
    expect(viewer).toHaveAttribute('aria-invalid', 'true');
    expect(viewer).toHaveAttribute('aria-describedby', 'viewer-hint roles-error');

    const admin = screen.getByRole('checkbox', { name: 'Admin' });
    expect(admin).toBeDisabled();
    expect(admin).not.toHaveAttribute('aria-invalid');
    expect(admin).toHaveAttribute('aria-describedby', 'viewer-hint');

    const operator = screen.getByRole('checkbox', { name: 'Operator' });
    expect(operator).toHaveAttribute('aria-invalid', 'true');
    expect(operator).toHaveAttribute('aria-describedby', 'roles-error');

    const standalone = screen.getByRole('checkbox', { name: 'Standalone' });
    expect(standalone).not.toHaveAttribute('aria-invalid');
    expect(standalone).toHaveAttribute('aria-describedby', 'standalone-hint');

    // Clearing the error removes group error attributes while keeping custom descriptions.
    rerender(
      <div>
        <CheckboxGroup ref={groupRef} legend="Assign roles" error={null} errorId="roles-error">
          <p id="viewer-hint">Read-only access</p>
          <label>
            <Checkbox aria-describedby="viewer-hint" /> Viewer
          </label>
          <label>
            <Checkbox disabled aria-describedby="viewer-hint" /> Admin
          </label>
          <fieldset>
            <legend>Nested subgroup</legend>
            <label>
              <Checkbox /> Operator
            </label>
          </fieldset>
        </CheckboxGroup>
        <label>
          <Checkbox aria-describedby="standalone-hint" /> Standalone
        </label>
        <p id="standalone-hint">Outside group</p>
      </div>,
    );

    expect(group).not.toHaveAttribute('aria-invalid');
    expect(group).not.toHaveAttribute('aria-describedby');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(viewer).not.toHaveAttribute('aria-invalid');
    expect(viewer).toHaveAttribute('aria-describedby', 'viewer-hint');
    expect(operator).not.toHaveAttribute('aria-invalid');
    expect(operator).not.toHaveAttribute('aria-describedby');
  });

  it('CheckboxGroup generates a stable default errorId, supports top error placement with header, and suppresses errors when disabled', () => {
    const { rerender } = render(
      <CheckboxGroup
        legend="Permission scopes"
        header={<button type="button">Preset</button>}
        error="Select at least one permission scope."
        errorPlacement="top"
      >
        <div data-testid="scope-list">
          <label>
            <Checkbox /> Read catalog
          </label>
        </div>
      </CheckboxGroup>,
    );

    const group = screen.getByRole('group', { name: 'Permission scopes' });
    const alert = screen.getByRole('alert');
    const presetBtn = screen.getByRole('button', { name: 'Preset' });
    const scopeList = screen.getByTestId('scope-list');
    const scopeCheckbox = screen.getByRole('checkbox', { name: 'Read catalog' });

    expect(alert.id).not.toBe('');
    expect(group).not.toHaveAttribute('aria-invalid');
    expect(group).toHaveAttribute('aria-describedby', alert.id);
    expect(scopeCheckbox).toHaveAttribute('aria-invalid', 'true');
    expect(scopeCheckbox).toHaveAttribute('aria-describedby', alert.id);
    // Order: preset button -> alert -> scope list
    expect(
      presetBtn.compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      alert.compareDocumentPosition(scopeList) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // When the entire group is disabled, descendant checkboxes do not get aria-invalid or error description.
    rerender(
      <CheckboxGroup
        legend="Permission scopes"
        disabled
        error="Select at least one permission scope."
        errorPlacement="top"
      >
        <div data-testid="scope-list">
          <label>
            <Checkbox /> Read catalog
          </label>
        </div>
      </CheckboxGroup>,
    );
    const disabledScopeCheckbox = screen.getByRole('checkbox', { name: 'Read catalog' });
    expect(disabledScopeCheckbox).not.toHaveAttribute('aria-invalid');
    expect(disabledScopeCheckbox).not.toHaveAttribute('aria-describedby');
  });

  it('focusFirstCheckbox focuses the first enabled checkbox and skips preset buttons and disabled checkboxes', () => {
    const groupRef = createRef<HTMLFieldSetElement>();
    render(
      <CheckboxGroup
        ref={groupRef}
        id="scopes-group"
        legend="Permission scopes"
        header={
          <div>
            <button type="button">Worker</button>
            <button type="button">Read-only</button>
          </div>
        }
      >
        <label>
          <Checkbox disabled /> Disabled scope
        </label>
        <label>
          <Checkbox /> First enabled scope
        </label>
        <label>
          <Checkbox /> Second enabled scope
        </label>
      </CheckboxGroup>,
    );

    expect(focusFirstCheckbox(groupRef.current)).toBe(true);
    expect(screen.getByRole('checkbox', { name: 'First enabled scope' })).toHaveFocus();

    // Also works when passed an element ID string.
    screen.getByRole('button', { name: 'Worker' }).focus();
    expect(focusFirstCheckbox('scopes-group')).toBe(true);
    expect(screen.getByRole('checkbox', { name: 'First enabled scope' })).toHaveFocus();

    expect(focusFirstCheckbox(null)).toBe(false);
    expect(focusFirstCheckbox('does-not-exist')).toBe(false);
  });

  it('applies canonical pill corners, font-medium, and typed size presets to OutlinedButton and ActionButton without caller classes', () => {
    render(
      <div>
        <OutlinedButton>Default outlined</OutlinedButton>
        <OutlinedButton size="sm">Small outlined</OutlinedButton>
        <OutlinedButton size="lg">Large outlined</OutlinedButton>
        <OutlinedButton iconOnly aria-label="Icon outlined">
          X
        </OutlinedButton>
        <ActionButton>Default action</ActionButton>
        <ActionButton size="sm">Small action</ActionButton>
        <ActionButton size="lg">Large action</ActionButton>
      </div>,
    );

    const defaultOutlined = screen.getByRole('button', { name: 'Default outlined' });
    expect(defaultOutlined).toHaveClass('rounded-full', 'font-medium', 'min-h-9', 'px-4', 'py-2');

    const smallOutlined = screen.getByRole('button', { name: 'Small outlined' });
    expect(smallOutlined).toHaveClass('rounded-full', 'font-medium', 'min-h-7', 'px-3', 'py-1');

    const largeOutlined = screen.getByRole('button', { name: 'Large outlined' });
    expect(largeOutlined).toHaveClass(
      'rounded-full',
      'font-medium',
      'min-h-10',
      'px-5',
      'py-2.5',
      'text-sm',
    );

    const iconOutlined = screen.getByRole('button', { name: 'Icon outlined' });
    expect(iconOutlined).toHaveClass('rounded-full', 'h-8', 'w-8', 'p-0');

    const defaultAction = screen.getByRole('button', { name: 'Default action' });
    expect(defaultAction).toHaveClass('rounded-full', 'font-medium', 'min-h-9', 'px-4', 'py-2');

    const smallAction = screen.getByRole('button', { name: 'Small action' });
    expect(smallAction).toHaveClass('rounded-full', 'font-medium', 'min-h-7', 'px-3', 'py-1');

    const largeAction = screen.getByRole('button', { name: 'Large action' });
    expect(largeAction).toHaveClass(
      'rounded-full',
      'font-medium',
      'min-h-10',
      'px-5',
      'py-2.5',
      'text-sm',
    );
  });

  it('renders Heading with semantic Material 3 level tokens, default tags, custom tag override, and ref forwarding', () => {
    const headingRef = createRef<HTMLHeadingElement>();
    render(
      <div>
        <Heading level="page" ref={headingRef} tabIndex={-1}>
          Transform Presets
        </Heading>
        <Heading level="section">Masking Presets</Heading>
        <Heading level="dialog">Confirm Action</Heading>
        <Heading level="drawer">Apply Drift to Draft</Heading>
        <Heading level="card" as="h3">
          Preset Card
        </Heading>
      </div>,
    );

    const page = screen.getByRole('heading', { level: 1, name: 'Transform Presets' });
    expect(headingRef.current).toBe(page);
    expect(page).toHaveClass('sm:text-heading-page', 'font-medium', 'text-on-surface');

    const section = screen.getByRole('heading', { level: 2, name: 'Masking Presets' });
    expect(section).toHaveClass('text-heading-section', 'font-semibold', 'text-on-surface');

    const dialog = screen.getByRole('heading', { level: 2, name: 'Confirm Action' });
    expect(dialog).toHaveClass('text-heading-dialog', 'font-semibold', 'text-on-surface');

    const drawer = screen.getByRole('heading', { level: 2, name: 'Apply Drift to Draft' });
    expect(drawer).toHaveClass('text-heading-drawer', 'font-semibold', 'text-on-surface');

    const card = screen.getByRole('heading', { level: 3, name: 'Preset Card' });
    expect(card).toHaveClass('text-heading-card', 'font-semibold', 'text-on-surface');
  });

  it('renders ReorderButtons with accessible labels, boundary disabled states, focus handoff, and polite live announcements', async () => {
    const user = userEvent.setup();

    function ReorderListHarness() {
      const [items, setItems] = useState(['Alpha', 'Beta', 'Gamma']);
      const reorderFocus = useListReorderFocus();

      const moveItem = (index: number, delta: -1 | 1) => {
        setItems((prev) => {
          const target = index + delta;
          if (target < 0 || target >= prev.length) return prev;
          const next = [...prev];
          const [moved] = next.splice(index, 1);
          if (!moved) return prev;
          next.splice(target, 0, moved);
          return next;
        });
      };

      return (
        <LiveAnnouncerProvider>
          <ol>
            {items.map((item, idx) => (
              <li key={item}>
                <span>{item}</span>
                <ReorderButtons
                  index={idx}
                  totalCount={items.length}
                  moveUpLabel={`Move item ${idx + 1} up`}
                  moveDownLabel={`Move item ${idx + 1} down`}
                  itemLabel={item}
                  onMove={(delta) => moveItem(idx, delta)}
                  reorderFocus={reorderFocus}
                  variant="outlined"
                  moveUpTestId={`up-${idx}`}
                  moveDownTestId={`down-${idx}`}
                />
              </li>
            ))}
          </ol>
        </LiveAnnouncerProvider>
      );
    }

    render(<ReorderListHarness />);

    expect(screen.getByTestId('up-0')).toBeDisabled();
    expect(screen.getByTestId('down-0')).not.toBeDisabled();
    expect(screen.getByTestId('down-2')).toBeDisabled();

    // Move Gamma (index 2) up to index 1: keeps focus on same-direction Move item 2 up.
    const move3Up = screen.getByRole('button', { name: 'Move item 3 up' });
    move3Up.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Move item 2 up' })).toHaveFocus();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      'Moved Gamma to position 2 of 3',
    );

    // Move Gamma (index 1) up to index 0: up disables, focus moves to Move item 1 down.
    await user.keyboard(' ');
    expect(screen.getByRole('button', { name: 'Move item 1 down' })).toHaveFocus();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      'Moved Gamma to position 1 of 3',
    );
  });

  it('wraps Checkbox in a 24x24px clickable label when minTargetSize is enabled without leaking props', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();

    const { rerender } = render(
      <Checkbox
        minTargetSize
        aria-label="Select pipeline claims-nightly"
        checked={false}
        onChange={onChange}
        wrapperClassName="-mt-0.5"
        title="Select row"
      />,
    );

    const checkbox = screen.getByRole('checkbox', { name: 'Select pipeline claims-nightly' });
    const wrapper = checkbox.closest('label');
    expect(wrapper).not.toBeNull();
    expect(wrapper).toHaveClass(
      'inline-flex',
      'min-h-6',
      'min-w-6',
      'items-center',
      'justify-center',
      'cursor-pointer',
      '-mt-0.5',
    );
    expect(wrapper).toHaveAttribute('title', 'Select row');
    expect(checkbox).toHaveClass('h-4', 'w-4', 'focus-ring-visible');
    expect(checkbox).not.toHaveAttribute('minTargetSize');
    expect(checkbox).not.toHaveAttribute('wrapperClassName');

    // Clicking the outer 24x24 label toggles the nested checkbox.
    await user.click(wrapper!);
    expect(onChange).toHaveBeenCalledTimes(1);

    rerender(
      <CheckboxGroup legend="Pipelines" error="Select at least one pipeline." errorId="pipe-err">
        <Checkbox
          minTargetSize
          aria-label="Select pipeline claims-nightly"
          checked={false}
          onChange={onChange}
          disabled
        />
      </CheckboxGroup>,
    );
    const disabledCheckbox = screen.getByRole('checkbox', {
      name: 'Select pipeline claims-nightly',
    });
    expect(disabledCheckbox).toBeDisabled();
    expect(disabledCheckbox.closest('label')).toHaveClass('cursor-not-allowed');
    expect(disabledCheckbox).not.toHaveAttribute('aria-invalid');
  });

  it('renders CompactPillButton with 24x24px minimum target floor and tone/shape presets', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();

    const { rerender } = render(
      <CompactPillButton tone="ghost" shape="pill" onClick={onClick}>
        Catalog
      </CompactPillButton>,
    );

    const btn = screen.getByRole('button', { name: 'Catalog' });
    expect(btn).toHaveAttribute('type', 'button');
    expect(btn).toHaveClass('min-h-6', 'min-w-6', 'rounded-full', 'focus-ring-visible');
    await user.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);

    rerender(
      <CompactPillButton
        tone="soft-primary"
        shape="rounded"
        aria-label="View 2 pipelines using prod-pg"
        onClick={onClick}
      >
        2 pipelines
      </CompactPillButton>,
    );

    const badgeBtn = screen.getByRole('button', { name: 'View 2 pipelines using prod-pg' });
    expect(badgeBtn).toHaveClass(
      'min-h-6',
      'min-w-6',
      'rounded-md',
      'bg-indigo-50',
      'text-indigo-700',
    );
  });

  it('renders CopyButton with 24x24px minimum target floor, clipboard feedback, and live announcements', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const onStatusChange = vi.fn();

    render(
      <LiveAnnouncerProvider>
        <CopyButton
          value="GRANT SELECT ON ALL TABLES IN SCHEMA public TO unbak_ro;"
          itemLabel="SQL grants"
          surface="subtle"
          onStatusChange={onStatusChange}
        />
      </LiveAnnouncerProvider>,
    );

    const copyBtn = screen.getByRole('button', { name: 'Copy SQL grants' });
    expect(copyBtn).toHaveAttribute('type', 'button');
    expect(copyBtn).toHaveClass('min-h-6', 'min-w-6', 'border-outline', 'focus-ring-visible');
    expect(copyBtn).toHaveTextContent('Copy');

    await user.click(copyBtn);
    expect(writeText).toHaveBeenCalledWith(
      'GRANT SELECT ON ALL TABLES IN SCHEMA public TO unbak_ro;',
    );
    await waitFor(() => {
      expect(copyBtn).toHaveTextContent('Copied');
    });
    expect(copyBtn).toHaveAttribute('aria-label', 'Copied SQL grants');
    expect(screen.getByTestId('live-announcer')).toHaveTextContent('Copied SQL grants');
    expect(onStatusChange).toHaveBeenCalledWith('copied');

    // Simulate clipboard failure (both navigator.clipboard and execCommand unavailable).
    writeText.mockRejectedValueOnce(new Error('Clipboard blocked'));
    const execSpy = vi.fn().mockReturnValue(false);
    Object.defineProperty(document, 'execCommand', {
      value: execSpy,
      configurable: true,
    });

    await user.click(copyBtn);
    await waitFor(() => {
      expect(copyBtn).toHaveTextContent('Copy failed');
    });
    expect(copyBtn).toHaveAttribute('aria-label', 'Failed to copy SQL grants');
    expect(copyBtn).toHaveClass('border-rose-600', 'bg-rose-50', 'text-rose-700');
    expect(screen.getByTestId('live-announcer')).toHaveTextContent('Failed to copy SQL grants');
    expect(onStatusChange).toHaveBeenCalledWith('failed');
  });

  it('supports outlined and primary variants, ref forwarding, and suppresses duplicate announce when onCopyError handles failures', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockRejectedValue(new Error('Clipboard blocked'));
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const execSpy = vi.fn().mockReturnValue(false);
    Object.defineProperty(document, 'execCommand', {
      value: execSpy,
      configurable: true,
    });
    const onCopySuccess = vi.fn();
    const onCopyError = vi.fn();
    const buttonRef = createRef<HTMLButtonElement>();

    const { rerender } = render(
      <LiveAnnouncerProvider>
        <CopyButton
          ref={buttonRef}
          value="https://example.com/scim/v2"
          itemLabel="SCIM base URL"
          variant="outlined"
          label="Copy URL"
          copiedLabel="Copied"
          failedLabel="Failed"
          onCopySuccess={onCopySuccess}
          onCopyError={onCopyError}
        />
      </LiveAnnouncerProvider>,
    );

    const outlinedBtn = screen.getByRole('button', { name: 'Copy SCIM base URL' });
    expect(buttonRef.current).toBe(outlinedBtn);
    expect(outlinedBtn).toHaveClass('min-h-6', 'min-w-6', 'rounded-full');

    await user.click(outlinedBtn);
    await waitFor(() => {
      expect(onCopyError).toHaveBeenCalledWith(
        'Unable to copy SCIM base URL. Copy it manually or try again.',
      );
    });
    expect(outlinedBtn).toHaveTextContent('Failed');
    // Parent owns the error alert, so LiveAnnouncerContext stays silent on error.
    expect(screen.getByTestId('live-announcer')).toHaveTextContent('');

    writeText.mockResolvedValueOnce(undefined);
    rerender(
      <LiveAnnouncerProvider>
        <CopyButton
          key="primary"
          value="tok_secret"
          itemLabel="SCIM bearer token"
          variant="primary"
          label="Copy Token"
          onCopySuccess={onCopySuccess}
          onCopyError={onCopyError}
        />
      </LiveAnnouncerProvider>,
    );

    const primaryBtn = screen.getByRole('button', { name: 'Copy SCIM bearer token' });
    await user.click(primaryBtn);
    await waitFor(() => {
      expect(onCopySuccess).toHaveBeenCalledWith('Copied SCIM bearer token to clipboard.');
    });
    expect(screen.getByTestId('live-announcer')).toHaveTextContent('Copied SCIM bearer token');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('falls back to document.execCommand when Clipboard API rejects', async () => {
    const user = userEvent.setup();
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const originalExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockRejectedValue(new Error('Not HTTPS')) },
      configurable: true,
    });
    const execCommand = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, 'execCommand', {
      value: execCommand,
      configurable: true,
    });

    try {
      render(
        <LiveAnnouncerProvider>
          <CopyButton value="secret-token-value" itemLabel="Client Secret" variant="primary" />
        </LiveAnnouncerProvider>,
      );

      const button = screen.getByRole('button', { name: 'Copy Client Secret' });
      await user.click(button);

      await waitFor(() => {
        expect(button).toHaveAccessibleName('Copied Client Secret');
      });
      expect(execCommand).toHaveBeenCalledWith('copy');
      expect(screen.getByTestId('live-announcer')).toHaveTextContent('Copied Client Secret');
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, 'clipboard', originalClipboard);
      } else {
        Reflect.deleteProperty(navigator, 'clipboard');
      }
      if (originalExecCommand) {
        Object.defineProperty(document, 'execCommand', originalExecCommand);
      } else {
        Reflect.deleteProperty(document, 'execCommand');
      }
    }
  });

  it('resets copied label and aria-label back to idle after resetMs', async () => {
    vi.useFakeTimers();
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    try {
      render(
        <LiveAnnouncerProvider>
          <CopyButton value="abc" itemLabel="SCIM Base URL" label="Copy URL" resetMs={500} />
        </LiveAnnouncerProvider>,
      );

      const button = screen.getByRole('button', { name: 'Copy SCIM Base URL' });
      expect(button).toHaveTextContent('Copy URL');

      await act(async () => {
        button.click();
        await Promise.resolve();
      });
      expect(button).toHaveAccessibleName('Copied SCIM Base URL');

      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(button).toHaveAccessibleName('Copy SCIM Base URL');
      expect(button).toHaveTextContent('Copy URL');
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, 'clipboard', originalClipboard);
      } else {
        Reflect.deleteProperty(navigator, 'clipboard');
      }
    }
  });
});
