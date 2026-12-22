import { createRef } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { Play } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';
import {
  ActionButton,
  Checkbox,
  OutlinedButton,
  Select,
  Switch,
  TextArea,
  TextInput,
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
      <Checkbox
        aria-label="Select row"
        checked={false}
        onChange={onChange}
        className="mt-1 shrink-0"
      />,
    );
    const box = screen.getByRole('checkbox', { name: 'Select row' });
    expect(box.tagName).toBe('INPUT');
    expect(box).toHaveAttribute('type', 'checkbox');
    expect(box).toHaveClass('border', 'border-outline', 'accent-primary');
    expect(box).not.toHaveClass('appearance-none');
    fireEvent.click(box);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('renders OutlinedButton with type="button" default and semantic high-contrast tones', () => {
    const { rerender } = render(
      <OutlinedButton className="rounded-full px-3 py-1.5 text-xs">Cancel</OutlinedButton>,
    );
    const btn = screen.getByRole('button', { name: 'Cancel' });
    expect(btn).toHaveAttribute('type', 'button');
    expect(btn).toHaveClass('border', 'border-outline');

    rerender(
      <OutlinedButton tone="primary" type="submit" className="rounded-lg px-3 py-1.5 text-xs">
        Apply
      </OutlinedButton>,
    );
    const primaryBtn = screen.getByRole('button', { name: 'Apply' });
    expect(primaryBtn).toHaveAttribute('type', 'submit');
    expect(primaryBtn).toHaveClass('border', 'border-primary');

    rerender(
      <OutlinedButton tone="danger" className="rounded-full px-3 py-1.5 text-xs">
        Delete
      </OutlinedButton>,
    );
    expect(screen.getByRole('button', { name: 'Delete' })).toHaveClass('border', 'border-rose-600');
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
        className="rounded-lg px-3 py-1.5 text-xs"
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
        className="rounded-lg px-3 py-1.5 text-xs"
      >
        Start Run
      </ActionButton>,
    );

    const pendingBtn = screen.getByRole('button', { name: 'Starting…' });
    expect(pendingBtn).toBeDisabled();
    expect(pendingBtn).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByTestId('play-icon')).not.toBeInTheDocument();
    expect(pendingBtn.querySelector('.animate-spin')).toBeInTheDocument();

    rerender(
      <ActionButton tone="danger" type="submit" className="rounded-lg px-3 py-1.5 text-xs">
        Abort Run
      </ActionButton>,
    );
    const dangerBtn = screen.getByRole('button', { name: 'Abort Run' });
    expect(dangerBtn).toHaveAttribute('type', 'submit');
    expect(dangerBtn).toHaveClass('bg-rose-600', 'text-white');

    rerender(
      <ActionButton tone="outlined" className="rounded-lg px-3 py-1.5 text-xs">
        Dry Run
      </ActionButton>,
    );
    expect(screen.getByRole('button', { name: 'Dry Run' })).toHaveClass('border', 'border-outline');
  });

  it('wires title, sr-only span, and aria-describedby when ActionButton or OutlinedButton is disabled with disabledReason', () => {
    const { rerender } = render(
      <div>
        <ActionButton
          disabled
          disabledReason="Starting a run requires the Operator or Admin role."
          aria-describedby="extra-hint"
        >
          Start Run
        </ActionButton>
        <span id="extra-hint">Extra context</span>
        <OutlinedButton disabled disabledReason="Rotating keys requires the Admin role.">
          Rotate
        </OutlinedButton>
      </div>,
    );

    const startBtn = screen.getByRole('button', { name: 'Start Run' });
    expect(startBtn).toBeDisabled();
    expect(startBtn).toHaveAttribute(
      'title',
      'Starting a run requires the Operator or Admin role.',
    );
    expect(startBtn).toHaveAccessibleDescription(
      'Extra context Starting a run requires the Operator or Admin role.',
    );

    const rotateBtn = screen.getByRole('button', { name: 'Rotate' });
    expect(rotateBtn).toBeDisabled();
    expect(rotateBtn).toHaveAttribute('title', 'Rotating keys requires the Admin role.');
    expect(rotateBtn).toHaveAccessibleDescription('Rotating keys requires the Admin role.');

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
    expect(pendingBtn).toBeDisabled();
    expect(pendingBtn).not.toHaveAttribute('title');
    expect(pendingBtn).not.toHaveAttribute('aria-describedby');

    const enabledRotate = screen.getByRole('button', { name: 'Rotate' });
    expect(enabledRotate).toBeEnabled();
    expect(enabledRotate).not.toHaveAttribute('title');
    expect(enabledRotate).not.toHaveAttribute('aria-describedby');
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
    expect(disabledToggle).toBeDisabled();
    expect(disabledToggle).toHaveAttribute(
      'title',
      'Managing custom rule packs requires the Data Steward or Admin role.',
    );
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
});
