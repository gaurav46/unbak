import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { ColumnAction } from '../api/types';
import { POLICY_COLUMN_ACTIONS } from '../lib/policyJson';
import { ActionGuardrailField } from './ActionGuardrailField';

function GuardrailFieldHarness({ initialAction = 'categorical' as ColumnAction }) {
  const [action, setAction] = useState<ColumnAction>(initialAction);
  const forbiddenSet = new Set<ColumnAction>([
    'keep',
    'generalize',
    'cast',
    'noise',
    'categorical',
  ]);
  const isForbidden = forbiddenSet.has(action);

  return (
    <main id="main-content" tabIndex={-1}>
      <ActionGuardrailField
        label="Action"
        value={action}
        actions={POLICY_COLUMN_ACTIONS}
        forbiddenSet={forbiddenSet}
        isCurrentActionForbidden={isForbidden}
        onChange={(next) => setAction(next as ColumnAction)}
        safeReplacementAction="tokenize"
        showQuickFix
        onApplySafeReplacement={(safe) => setAction(safe)}
        forbiddenReason={isForbidden ? 'Blocked in lower-env: resampling can leak real PHI' : null}
        blockedHint="Blocked in lower-env: keep, generalize, cast, noise, categorical"
      />
    </main>
  );
}

describe('ActionGuardrailField', () => {
  it('links action Select to forbidden alert via aria-describedby and restores focus to Select on quick fix', async () => {
    const user = userEvent.setup();
    render(<GuardrailFieldHarness initialAction="categorical" />);

    const select = screen.getByLabelText<HTMLSelectElement>('Action');
    const alert = screen.getByRole('alert');
    expect(alert).toHaveAttribute('id');
    expect(select).toHaveAttribute('aria-invalid', 'true');
    expect(select).toHaveAttribute('aria-describedby', alert.id);

    const quickFixBtn = screen.getByRole('button', { name: 'Use tokenize' });
    await user.click(quickFixBtn);

    expect(select).toHaveValue('tokenize');
    expect(select).toHaveFocus();
    expect(select).not.toHaveAttribute('aria-invalid');
    expect(screen.queryByRole('alert')).toBeNull();

    // After quick fix, aria-describedby points to the non-alert blockedHint paragraph.
    const hint = screen.getByText(
      'Blocked in lower-env: keep, generalize, cast, noise, categorical',
    );
    expect(hint).not.toHaveAttribute('role');
    expect(hint).toHaveAttribute('id');
    expect(select).toHaveAttribute('aria-describedby', hint.id);
  });

  it('omits aria-describedby when neither forbiddenReason nor blockedHint is present', () => {
    render(
      <ActionGuardrailField
        ariaLabel="Column action"
        value="keep"
        actions={POLICY_COLUMN_ACTIONS}
        forbiddenSet={new Set()}
        isCurrentActionForbidden={false}
        onChange={() => {}}
      />,
    );

    const select = screen.getByLabelText('Column action');
    expect(select).not.toHaveAttribute('aria-describedby');
    expect(select).not.toHaveAttribute('aria-invalid');
  });
});
