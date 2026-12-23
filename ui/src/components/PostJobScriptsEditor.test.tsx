import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { PostJobScriptsEditor, type PostJobScriptDraft } from './PostJobScriptsEditor';

function makeDraft(overrides: Partial<PostJobScriptDraft> = {}): PostJobScriptDraft {
  return {
    clientKey: 'script-1',
    id: null,
    name: 'Refresh Materialized Views',
    sql: 'REFRESH MATERIALIZED VIEW analytics.mv_orders;',
    enabled: true,
    timeout_secs: 120,
    on_failure: 'fail_run',
    ...overrides,
  };
}

describe('PostJobScriptsEditor', () => {
  it('preserves global focus-visible outlines on all four form controls and avoids SQL wrapper clipping', () => {
    render(
      <PostJobScriptsEditor idPrefix="test-editor" scripts={[makeDraft()]} onChange={vi.fn()} />,
    );

    const nameInput = screen.getByLabelText('Script Name');
    const timeoutInput = screen.getByLabelText('Timeout (secs)');
    const failureSelect = screen.getByLabelText('On Failure');
    const sqlTextarea = screen.getByLabelText('SQL Statements');

    for (const control of [nameInput, timeoutInput, failureSelect, sqlTextarea]) {
      expect(control).not.toHaveClass('focus:outline-none');
    }

    expect(nameInput).toHaveClass('border', 'border-outline');
    expect(timeoutInput).toHaveClass('border', 'border-outline');
    expect(failureSelect).toHaveClass('border', 'border-outline');

    const sqlWrapper = sqlTextarea.parentElement;
    expect(sqlWrapper).not.toBeNull();
    expect(sqlWrapper).not.toHaveClass('overflow-hidden');
    expect(sqlWrapper?.firstElementChild).toHaveClass('rounded-l-[7px]');
    expect(sqlTextarea).toHaveClass('rounded-r-[7px]');
  });

  it('renders per-script Switch controls with unique accessible names, matching aria-checked, and aria-hidden status labels', async () => {
    const user = userEvent.setup();

    function Harness() {
      const [scripts, setScripts] = useState<PostJobScriptDraft[]>([
        makeDraft({
          clientKey: 's1',
          name: 'Refresh Materialized Views',
          enabled: true,
        }),
        makeDraft({
          clientKey: 's2',
          name: '   ',
          enabled: false,
        }),
      ]);
      return (
        <PostJobScriptsEditor idPrefix="switch-test" scripts={scripts} onChange={setScripts} />
      );
    }

    render(<Harness />);

    const firstSwitch = screen.getByRole('switch', {
      name: 'Enable Refresh Materialized Views',
    });
    const secondSwitch = screen.getByRole('switch', {
      name: 'Enable Untitled script #2',
    });

    expect(firstSwitch).toHaveAttribute('aria-checked', 'true');
    expect(secondSwitch).toHaveAttribute('aria-checked', 'false');

    const enabledLabel = screen.getByText('Enabled');
    const disabledLabel = screen.getByText('Disabled');
    expect(enabledLabel).toHaveAttribute('aria-hidden', 'true');
    expect(disabledLabel).toHaveAttribute('aria-hidden', 'true');

    await user.click(firstSwitch);
    expect(firstSwitch).toHaveAttribute('aria-checked', 'false');

    await user.click(secondSwitch);
    expect(secondSwitch).toHaveAttribute('aria-checked', 'true');
  });

  it('renders the configured heading level and defaults to h3', () => {
    const { rerender } = render(
      <PostJobScriptsEditor idPrefix="heading-default" scripts={[]} onChange={vi.fn()} />,
    );
    expect(screen.getByRole('heading', { level: 3, name: 'Post-Job Scripts' })).toBeInTheDocument();

    rerender(
      <PostJobScriptsEditor
        idPrefix="heading-h4"
        headingLevel="h4"
        scripts={[]}
        onChange={vi.fn()}
      />,
    );
    expect(screen.getByRole('heading', { level: 4, name: 'Post-Job Scripts' })).toBeInTheDocument();

    rerender(
      <PostJobScriptsEditor
        idPrefix="heading-h3"
        headingLevel="h3"
        scripts={[]}
        onChange={vi.fn()}
      />,
    );
    expect(screen.getByRole('heading', { level: 3, name: 'Post-Job Scripts' })).toBeInTheDocument();
  });

  it('propagates disabled state to TextInput, Select, Switch, and SQL textarea', () => {
    render(
      <PostJobScriptsEditor
        idPrefix="disabled-test"
        scripts={[makeDraft()]}
        onChange={vi.fn()}
        disabled
      />,
    );

    expect(
      screen.getByRole('switch', { name: 'Enable Refresh Materialized Views' }),
    ).toBeDisabled();
    expect(screen.getByLabelText('Script Name')).toBeDisabled();
    expect(screen.getByLabelText('Timeout (secs)')).toBeDisabled();
    expect(screen.getByLabelText('On Failure')).toBeDisabled();
    expect(screen.getByLabelText('SQL Statements')).toBeDisabled();
  });
});
