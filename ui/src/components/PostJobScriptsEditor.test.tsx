import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import { focusFieldById } from './FormControls';
import {
  draftsToPostJobScriptInputs,
  getPostJobListErrorId,
  postJobScriptsToDrafts,
  validatePostJobScripts,
  type PostJobScriptDraft,
  type PostJobScriptsValidationResult,
} from '../lib/postJobScriptsForm';
import { PostJobScriptsEditor } from './PostJobScriptsEditor';

function makeDraft(overrides: Partial<PostJobScriptDraft> = {}): PostJobScriptDraft {
  return {
    clientKey: 'script-1',
    id: null,
    name: 'Refresh Materialized Views',
    sql: 'REFRESH MATERIALIZED VIEW analytics.mv_orders;',
    enabled: true,
    timeout_secs: '120',
    on_failure: 'fail_run',
    ...overrides,
  };
}

function StatefulEditor({
  initialScripts,
  validation = null,
}: {
  initialScripts: PostJobScriptDraft[];
  validation?: PostJobScriptsValidationResult | null;
}) {
  const [scripts, setScripts] = useState<PostJobScriptDraft[]>(initialScripts);
  return (
    <PostJobScriptsEditor
      idPrefix="test-editor"
      scripts={scripts}
      onChange={setScripts}
      validation={validation}
    />
  );
}

describe('PostJobScriptsEditor', () => {
  it('allows clearing and retyping timeout values without coercing empty input to 1 and shows a fallback badge when blank', async () => {
    const user = userEvent.setup();
    render(<StatefulEditor initialScripts={[makeDraft({ timeout_secs: '120' })]} />);

    const timeoutInput = screen.getByLabelText(/timeout \(secs\)/i);
    expect(timeoutInput).toHaveValue(120);

    await user.clear(timeoutInput);
    expect(timeoutInput).toHaveValue(null);
    expect(screen.getByText('—')).toBeInTheDocument();

    await user.type(timeoutInput, '45');
    expect(timeoutInput).toHaveValue(45);
    expect(screen.getByText('45s')).toBeInTheDocument();
  });

  it('converts scripts to string drafts and parses/clamps timeouts only in draftsToPostJobScriptInputs', () => {
    const drafts = postJobScriptsToDrafts([
      {
        id: '00000000-0000-4000-8000-000000000001',
        name: 'Warm Cache',
        sql: 'SELECT 1;',
        enabled: true,
        timeout_secs: 90,
        on_failure: 'warn_continue',
      },
    ]);
    expect(drafts[0]?.timeout_secs).toBe('90');

    const inputs = draftsToPostJobScriptInputs([
      makeDraft({ name: '  Blank timeout  ', timeout_secs: '' }),
      makeDraft({ clientKey: 's-2', name: 'Too low', timeout_secs: '0' }),
      makeDraft({ clientKey: 's-3', name: 'Too high', timeout_secs: '9999' }),
      makeDraft({ clientKey: 's-4', name: 'Valid', timeout_secs: '300' }),
    ]);
    expect(inputs.map((i) => i.timeout_secs)).toEqual([120, 1, 3600, 300]);
    expect(inputs[0]?.name).toBe('Blank timeout');
  });

  it('validates script count, name presence/length/uniqueness, integer timeout bounds, and SQL presence/size', () => {
    expect(validatePostJobScripts([makeDraft()]).isValid).toBe(true);

    // Whitespace-only name and SQL, blank timeout.
    const emptyResult = validatePostJobScripts([
      makeDraft({ clientKey: 'empty', name: '   ', timeout_secs: '', sql: '  \n\t  ' }),
    ]);
    expect(emptyResult.isValid).toBe(false);
    expect(emptyResult.byClientKey['empty']?.name).toMatch(/required/i);
    expect(emptyResult.byClientKey['empty']?.timeout_secs).toMatch(/required/i);
    expect(emptyResult.byClientKey['empty']?.sql).toMatch(/required/i);
    expect(emptyResult.firstInvalidClientKey).toBe('empty');
    expect(emptyResult.firstInvalidField).toBe('name');

    // Case-insensitive duplicate name and out-of-range timeouts.
    const dupAndRange = validatePostJobScripts([
      makeDraft({ clientKey: 'a', name: 'Refresh Views', timeout_secs: '0' }),
      makeDraft({ clientKey: 'b', name: 'refresh views', timeout_secs: '3601' }),
      makeDraft({ clientKey: 'c', name: 'A'.repeat(129), timeout_secs: '12.5' }),
    ]);
    expect(dupAndRange.isValid).toBe(false);
    expect(dupAndRange.byClientKey['a']?.timeout_secs).toMatch(/1 and 3600/i);
    expect(dupAndRange.byClientKey['b']?.name).toMatch(/duplicate/i);
    expect(dupAndRange.byClientKey['b']?.timeout_secs).toMatch(/1 and 3600/i);
    expect(dupAndRange.byClientKey['c']?.name).toMatch(/128/);
    expect(dupAndRange.byClientKey['c']?.timeout_secs).toMatch(/whole number/i);

    // SQL exceeding 64 KiB.
    const oversizedSql = validatePostJobScripts([
      makeDraft({ clientKey: 'big', sql: 'S'.repeat(64 * 1024 + 1) }),
    ]);
    expect(oversizedSql.isValid).toBe(false);
    expect(oversizedSql.byClientKey['big']?.sql).toMatch(/64 KiB/i);

    // More than 32 scripts.
    const tooMany = validatePostJobScripts(
      Array.from({ length: 33 }, (_, i) => makeDraft({ clientKey: `k-${i}`, name: `Script ${i}` })),
    );
    expect(tooMany.isValid).toBe(false);
    expect(tooMany.listError).toMatch(/at most 32/i);
  });

  it('renders inline FormField errors and marks collapsed cards that contain errors', () => {
    const scripts = [
      makeDraft({ clientKey: 'first', name: 'Valid First', sql: 'SELECT 1;' }),
      makeDraft({ clientKey: 'second', name: '', timeout_secs: '0', sql: '' }),
    ];
    const validation = validatePostJobScripts(scripts);

    render(<StatefulEditor initialScripts={scripts} validation={validation} />);

    // Second card starts collapsed and displays its error count badge.
    expect(screen.getByText('3 errors')).toBeInTheDocument();
  });

  it('uses semantic theme tokens instead of hardcoded dark slate classes in the SQL editor', () => {
    render(<StatefulEditor initialScripts={[makeDraft()]} />);

    const textarea = screen.getByLabelText(/sql statements/i);
    const gutter = screen.getByTestId('sql-line-gutter');
    const wrapper = textarea.parentElement;

    expect(wrapper).toHaveClass('bg-surface', 'text-on-surface');
    expect(wrapper?.className).not.toMatch(/bg-slate-950/);

    const gutterColumn = gutter.parentElement;
    expect(gutterColumn).toHaveClass('bg-surface-container', 'border-outline-variant');
    expect(gutterColumn?.className).not.toMatch(/bg-slate-900|border-slate-800/);

    expect(gutter).toHaveClass('text-on-surface-variant', 'overflow-hidden');
    expect(textarea).toHaveClass('text-on-surface', 'placeholder:text-placeholder');
    expect(textarea.className).not.toMatch(/text-slate-100|placeholder:text-slate-500/);
  });

  it('constrains gutter height and synchronizes scrollTop for scripts with more than 10 lines', () => {
    const longSql = Array.from({ length: 20 }, (_, idx) => `SELECT ${idx + 1};`).join('\n');
    render(<StatefulEditor initialScripts={[makeDraft({ sql: longSql })]} />);

    const textarea = screen.getByLabelText<HTMLTextAreaElement>(/sql statements/i);
    const gutter = screen.getByTestId<HTMLDivElement>('sql-line-gutter');

    expect(textarea).toHaveAttribute('rows', '10');
    expect(textarea).toHaveAttribute('wrap', 'off');
    expect(gutter).toHaveClass('absolute', 'inset-0', 'overflow-hidden');
    expect(gutter.children).toHaveLength(20);

    textarea.scrollTop = 140;
    fireEvent.scroll(textarea);
    expect(gutter.scrollTop).toBe(140);
  });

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

  it('applies focus-ring-visible to the list error container and allows focusFieldById to focus it', () => {
    const validation: PostJobScriptsValidationResult = {
      isValid: false,
      listError: 'At most 10 post-job scripts are allowed per pipeline.',
      byClientKey: {},
      firstInvalidClientKey: null,
      firstInvalidIndex: null,
      firstInvalidField: null,
    };

    render(
      <PostJobScriptsEditor
        idPrefix="test-editor"
        scripts={[makeDraft()]}
        onChange={vi.fn()}
        validation={validation}
      />,
    );

    const listErrorId = getPostJobListErrorId('test-editor');
    const listErrorWrapper = document.getElementById(listErrorId);
    expect(listErrorWrapper).not.toBeNull();
    expect(listErrorWrapper).toHaveAttribute('tabindex', '-1');
    expect(listErrorWrapper).toHaveClass('focus-ring-visible');
    expect(listErrorWrapper).not.toHaveClass('focus:outline-none');

    expect(focusFieldById(listErrorId)).toBe(true);
    expect(listErrorWrapper).toHaveFocus();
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

  it('moves focus to the next surviving Remove script button on 2-to-1 removal', async () => {
    const user = userEvent.setup();
    render(
      <StatefulEditor
        initialScripts={[
          makeDraft({ clientKey: 'script-1', name: 'Script 1', sql: 'SELECT 1;' }),
          makeDraft({ clientKey: 'script-2', name: 'Script 2', sql: 'SELECT 2;' }),
        ]}
      />,
    );

    const removeFirst = screen.getByRole('button', { name: 'Remove script 1' });
    await user.click(removeFirst);

    expect(screen.getByText('Script 2')).toBeInTheDocument();
    expect(screen.queryByText('Script 1')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove script 1' })).toHaveFocus();
  });

  it('moves focus to the preceding Remove script button when removing the last item', async () => {
    const user = userEvent.setup();
    render(
      <StatefulEditor
        initialScripts={[
          makeDraft({ clientKey: 'script-1', name: 'Script 1', sql: 'SELECT 1;' }),
          makeDraft({ clientKey: 'script-2', name: 'Script 2', sql: 'SELECT 2;' }),
        ]}
      />,
    );

    const removeSecond = screen.getByRole('button', { name: 'Remove script 2' });
    await user.click(removeSecond);

    expect(screen.getByText('Script 1')).toBeInTheDocument();
    expect(screen.queryByText('Script 2')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove script 1' })).toHaveFocus();
  });

  it('moves focus to the Add Script button on 1-to-0 removal', async () => {
    const user = userEvent.setup();
    render(
      <StatefulEditor
        initialScripts={[makeDraft({ clientKey: 'script-1', name: 'Script 1', sql: 'SELECT 1;' })]}
      />,
    );

    const removeOnly = screen.getByRole('button', { name: 'Remove script 1' });
    await user.click(removeOnly);

    expect(screen.getByText(/no post-job scripts configured/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /add script/i })).toHaveFocus();
  });

  it('shows inline syntax diagnostics, highlights the error line in the gutter, and jumps textarea cursor to the offset', async () => {
    const user = userEvent.setup();
    const brokenSql = 'SELECT 1;\nSELECT FROM broken_table;';
    render(<StatefulEditor initialScripts={[makeDraft({ sql: brokenSql })]} />);

    expect(screen.getByTestId('sql-validation-status')).toHaveTextContent(
      /1 syntax warning \(save still allowed\)/i,
    );

    const gutter = screen.getByTestId('sql-line-gutter');
    const line2Marker = gutter.children[1];
    expect(line2Marker).toHaveAttribute('data-diagnostic-severity', 'warning');

    const panel = screen.getByTestId('sql-diagnostics-panel');
    expect(panel).toHaveTextContent(/Line 2, Col \d+:/);

    const textarea = screen.getByLabelText<HTMLTextAreaElement>('SQL Statements');
    await user.click(screen.getByRole('button', { name: /jump to line/i }));
    expect(textarea).toHaveFocus();
    expect(textarea.selectionStart).toBeGreaterThanOrEqual('SELECT 1;\n'.length);
    expect(textarea.selectionEnd).toBe(textarea.selectionStart);

    // Syntax warnings must never block save in validatePostJobScripts.
    expect(validatePostJobScripts([makeDraft({ sql: brokenSql })]).isValid).toBe(true);
  });

  it('supports immediate Validate SQL and Beautify formatting with malformed-SQL fallback', async () => {
    const user = userEvent.setup();
    render(
      <StatefulEditor
        initialScripts={[
          makeDraft({ sql: 'select id, name from analytics.orders where active = true;' }),
        ]}
      />,
    );

    const textarea = screen.getByLabelText<HTMLTextAreaElement>('SQL Statements');
    expect(screen.getByTestId('sql-validation-status')).toHaveTextContent('Valid SQL');

    await user.click(screen.getByRole('button', { name: /beautify/i }));
    expect(textarea.value).toBe(
      'SELECT\n  id,\n  name\nFROM\n  analytics.orders\nWHERE\n  active = TRUE;',
    );
    expect(screen.getByTestId('sql-validation-status')).toHaveTextContent('Formatted SQL');

    // Update to malformed SQL with unclosed string and verify Beautify preserves original SQL.
    const malformed = "SELECT 1;\nSELECT 'unclosed";
    fireEvent.change(textarea, { target: { value: malformed } });
    await user.click(screen.getByRole('button', { name: /beautify/i }));
    expect(textarea.value).toBe(malformed);
    expect(screen.getByTestId('sql-validation-status')).toHaveTextContent(
      /unable to format malformed sql/i,
    );
    expect(screen.getByTestId('sql-diagnostics-panel')).toHaveTextContent(/Line 2, Col \d+:/);

    // Clicking Validate SQL runs immediate validation without waiting for debounce.
    const unsafeSql = "SELECT 1;\nCOPY users TO '/tmp/out.csv';";
    fireEvent.change(textarea, { target: { value: unsafeSql } });
    await user.click(screen.getByRole('button', { name: /validate sql/i }));
    expect(screen.getByTestId('sql-validation-status')).toHaveTextContent(/1 safety error/i);
    expect(screen.getByTestId('sql-line-gutter').children[1]).toHaveAttribute(
      'data-diagnostic-severity',
      'error',
    );
  });

  it('disables Validate SQL and Beautify buttons when the editor is disabled or SQL is empty', () => {
    const { rerender } = render(
      <PostJobScriptsEditor
        idPrefix="toolbar-disabled"
        scripts={[makeDraft({ sql: '   ' })]}
        onChange={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: /validate sql/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /beautify/i })).toBeDisabled();

    rerender(
      <PostJobScriptsEditor
        idPrefix="toolbar-disabled"
        scripts={[makeDraft({ sql: 'SELECT 1;' })]}
        onChange={vi.fn()}
        disabled
      />,
    );
    expect(screen.getByRole('button', { name: /validate sql/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /beautify/i })).toBeDisabled();
  });

  it('enforces ClickHouse allowlist and database scoping when sqlDialect is clickhouse', async () => {
    const user = userEvent.setup();
    render(
      <PostJobScriptsEditor
        idPrefix="ch-dialect"
        scripts={[makeDraft({ sql: 'SYSTEM REFRESH VIEW other_db.mv_orders;' })]}
        onChange={vi.fn()}
        sqlDialect="clickhouse"
        allowedDatabase="analytics"
      />,
    );

    expect(screen.getByTestId('sql-validation-status')).toHaveAttribute('role', 'status');
    expect(screen.getByTestId('sql-validation-status')).toHaveTextContent(/1 safety error/i);
    expect(screen.getByTestId('sql-diagnostics-panel')).toHaveTextContent(
      /Line 1, Col 21:.*cross-database reference/i,
    );

    const textarea = screen.getByLabelText<HTMLTextAreaElement>('SQL Statements');
    await user.click(screen.getByRole('button', { name: /jump to line/i }));
    expect(textarea).toHaveFocus();
  });

  it('keeps keyboard focus on the moved script across boundary and mid-list reorders and announces position changes', async () => {
    const user = userEvent.setup();
    render(
      <LiveAnnouncerProvider>
        <StatefulEditor
          initialScripts={[
            makeDraft({ clientKey: 's1', name: 'Refresh Views', sql: 'SELECT 1;' }),
            makeDraft({ clientKey: 's2', name: 'Grant Roles', sql: 'SELECT 2;' }),
          ]}
        />
      </LiveAnnouncerProvider>,
    );

    // Move script 2 up with Enter -> moves to position 1, focuses Move script 1 down (never body).
    const move2Up = screen.getByRole('button', { name: 'Move script 2 up' });
    move2Up.focus();
    await user.keyboard('{Enter}');
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByRole('button', { name: 'Move script 1 down' })).toHaveFocus();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      'Moved Grant Roles to position 1 of 2',
    );

    // Move script 1 down with Space -> moves to position 2, focuses Move script 2 up.
    await user.keyboard(' ');
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByRole('button', { name: 'Move script 2 up' })).toHaveFocus();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      'Moved Grant Roles to position 2 of 2',
    );
  });

  it('keeps focus on the same-direction move button when moving a script to the middle of a 3-script list', async () => {
    const user = userEvent.setup();
    render(
      <LiveAnnouncerProvider>
        <StatefulEditor
          initialScripts={[
            makeDraft({ clientKey: 's1', name: 'First Script', sql: 'SELECT 1;' }),
            makeDraft({ clientKey: 's2', name: 'Second Script', sql: 'SELECT 2;' }),
            makeDraft({ clientKey: 's3', name: 'Third Script', sql: 'SELECT 3;' }),
          ]}
        />
      </LiveAnnouncerProvider>,
    );

    const move3Up = screen.getByRole('button', { name: 'Move script 3 up' });
    move3Up.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Move script 2 up' })).toHaveFocus();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      'Moved Third Script to position 2 of 3',
    );
  });

  it('binds aria-controls on PostJobScriptCard disclosure buttons to the expanded panel id', async () => {
    const user = userEvent.setup();
    render(
      <StatefulEditor
        initialScripts={[
          makeDraft({ clientKey: 's1', name: 'First Script', sql: 'SELECT 1;' }),
          makeDraft({ clientKey: 's2', name: 'Second Script', sql: 'SELECT 2;' }),
        ]}
      />,
    );

    const firstToggle = screen.getByRole('button', { name: /1\s*first script/i });
    const secondToggle = screen.getByRole('button', { name: /2\s*second script/i });

    expect(firstToggle).toHaveAttribute('aria-expanded', 'true');
    const firstPanelId = firstToggle.getAttribute('aria-controls');
    expect(firstPanelId).toBe('test-editor-post-job-panel-0');
    expect(document.getElementById(firstPanelId!)).toBeInTheDocument();

    expect(secondToggle).toHaveAttribute('aria-expanded', 'false');
    expect(secondToggle).not.toHaveAttribute('aria-controls');

    // Expanding second script exposes aria-controls matching its panel id.
    await user.click(secondToggle);
    expect(secondToggle).toHaveAttribute('aria-expanded', 'true');
    const secondPanelId = secondToggle.getAttribute('aria-controls');
    expect(secondPanelId).toBe('test-editor-post-job-panel-1');
    expect(document.getElementById(secondPanelId!)).toBeInTheDocument();
  });
});
