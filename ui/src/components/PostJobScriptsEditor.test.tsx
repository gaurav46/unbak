import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { PostJobScriptsEditor, type PostJobScriptDraft } from './PostJobScriptsEditor';

function makeDraft(index: number, overrides: Partial<PostJobScriptDraft> = {}): PostJobScriptDraft {
  return {
    clientKey: `script-${index}`,
    id: null,
    name: `Script ${index}`,
    sql: `SELECT ${index};`,
    enabled: true,
    timeout_secs: 120,
    on_failure: 'fail_run',
    ...overrides,
  };
}

function StatefulPostJobScriptsEditor({
  initialScripts,
}: {
  initialScripts: PostJobScriptDraft[];
}) {
  const [scripts, setScripts] = useState<PostJobScriptDraft[]>(initialScripts);
  return <PostJobScriptsEditor idPrefix="test-scripts" scripts={scripts} onChange={setScripts} />;
}

describe('PostJobScriptsEditor', () => {
  it('moves focus to the next surviving Remove script button on 2-to-1 removal', async () => {
    const user = userEvent.setup();
    render(<StatefulPostJobScriptsEditor initialScripts={[makeDraft(1), makeDraft(2)]} />);

    const removeFirst = screen.getByRole('button', { name: 'Remove script 1' });
    await user.click(removeFirst);

    expect(screen.getByText('Script 2')).toBeInTheDocument();
    expect(screen.queryByText('Script 1')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove script 1' })).toHaveFocus();
  });

  it('moves focus to the preceding Remove script button when removing the last item', async () => {
    const user = userEvent.setup();
    render(<StatefulPostJobScriptsEditor initialScripts={[makeDraft(1), makeDraft(2)]} />);

    const removeSecond = screen.getByRole('button', { name: 'Remove script 2' });
    await user.click(removeSecond);

    expect(screen.getByText('Script 1')).toBeInTheDocument();
    expect(screen.queryByText('Script 2')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove script 1' })).toHaveFocus();
  });

  it('moves focus to the Add Script button on 1-to-0 removal', async () => {
    const user = userEvent.setup();
    render(<StatefulPostJobScriptsEditor initialScripts={[makeDraft(1)]} />);

    const removeOnly = screen.getByRole('button', { name: 'Remove script 1' });
    await user.click(removeOnly);

    expect(screen.getByText(/no post-job scripts configured/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /add script/i })).toHaveFocus();
  });
});
