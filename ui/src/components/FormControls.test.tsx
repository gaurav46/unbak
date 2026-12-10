import { createRef } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Checkbox, OutlinedButton, Select, TextArea, TextInput } from './FormControls';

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
    expect(input).toHaveClass('border', 'border-outline', 'rounded-md');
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
    expect(area).toHaveClass('border', 'border-outline', 'rounded-lg');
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
});
