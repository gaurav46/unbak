import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { RulePackEditorDrawer } from './RulePackEditorDrawer';

describe('RulePackEditorDrawer', () => {
  it('uses semantic scrim backdrop classes in light and dark mode instead of bg-slate-900/40', () => {
    render(
      <RulePackEditorDrawer
        open
        mode="create"
        initialPack={null}
        saving={false}
        serverError={null}
        onClose={() => {}}
        onSubmit={() => {}}
      />,
    );

    const backdrop = screen.getByRole('presentation');
    expect(backdrop).toHaveClass('justify-end', 'bg-scrim/40', 'dark:bg-scrim/60');
    expect(backdrop).not.toHaveClass('bg-slate-900/40');
  });
});
