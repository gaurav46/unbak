import { useRef, useState } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { KekMetadataStatus } from './KekMetadataStatus';
import { ModalDialog } from './ModalDialog';

describe('KekMetadataStatus', () => {
  it('keeps focus on Retry with aria-disabled and aria-busy while fetching and restores modal focus on recovery', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();

    function ModalKekHarness() {
      const [phase, setPhase] = useState<'error' | 'retrying' | 'loaded'>('error');
      const inputRef = useRef<HTMLInputElement | null>(null);

      return (
        <main id="main-content" tabIndex={-1}>
          <ModalDialog
            open
            onClose={() => {}}
            labelledBy="kek-modal-title"
            initialFocusRef={inputRef}
          >
            <h2 id="kek-modal-title">Create Secret</h2>
            <label htmlFor="kek-input">KEK ID</label>
            <input ref={inputRef} id="kek-input" type="text" />
            <KekMetadataStatus
              variant="create"
              activeKekId={phase === 'loaded' ? 'kek-2026-active' : ''}
              isLoading={false}
              isError={phase !== 'loaded'}
              isFetching={phase === 'retrying'}
              error={phase !== 'loaded' ? new Error('KMS timeout') : null}
              onRetry={() => {
                onRetry();
                setPhase('retrying');
              }}
            />
            {phase === 'retrying' && (
              <button type="button" onClick={() => setPhase('loaded')}>
                Finish recovery
              </button>
            )}
          </ModalDialog>
        </main>
      );
    }

    render(<ModalKekHarness />);
    const dialog = screen.getByRole('dialog', { name: 'Create Secret' });
    const statusRegion = within(dialog).getByRole('status');
    expect(statusRegion).toHaveAttribute('aria-live', 'polite');
    expect(statusRegion).toHaveAttribute('aria-atomic', 'true');
    expect(statusRegion).toBeEmptyDOMElement();

    const alert = within(dialog).getByRole('alert');
    expect(alert).toHaveTextContent(/could not load server active kek metadata/i);
    expect(alert).toHaveTextContent(/kms timeout/i);

    const retryBtn = within(alert).getByRole('button', { name: 'Retry' });
    retryBtn.focus();
    expect(retryBtn).toHaveFocus();

    await user.keyboard('{Enter}');
    expect(onRetry).toHaveBeenCalledTimes(1);

    const retryingBtn = within(dialog).getByRole('button', { name: 'Retrying…' });
    expect(retryingBtn).toBe(retryBtn);
    expect(retryingBtn).toHaveFocus();
    expect(retryingBtn).not.toBeDisabled();
    expect(retryingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(retryingBtn).toHaveAttribute('aria-busy', 'true');

    // Duplicate activations while fetching are ignored and focus remains on Retry.
    await user.click(retryingBtn);
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(retryingBtn).toHaveFocus();

    // Recovering unmounts KekErrorAlert and restores focus inside the open modal.
    await user.click(within(dialog).getByRole('button', { name: 'Finish recovery' }));
    // Refocus test: simulate recovery while focus was on the retrying button.
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
    expect(within(dialog).getByRole('status')).toBe(statusRegion);
    expect(statusRegion).toHaveTextContent(/server active kek: kek-2026-active/i);
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).not.toBe(document.getElementById('main-content'));
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it('restores focus to initialFocusRef inside ModalDialog when KekErrorAlert unmounts immediately on Retry', async () => {
    const user = userEvent.setup();

    function ImmediateRecoveryHarness() {
      const [isError, setIsError] = useState(true);
      const kekInputRef = useRef<HTMLInputElement | null>(null);

      return (
        <main id="main-content" tabIndex={-1}>
          <ModalDialog
            open
            onClose={() => {}}
            labelledBy="immediate-kek-title"
            initialFocusRef={kekInputRef}
          >
            <h2 id="immediate-kek-title">Rotate Key</h2>
            <label htmlFor="target-kek">Target KEK ID</label>
            <input ref={kekInputRef} id="target-kek" type="text" />
            <KekMetadataStatus
              variant="rotate"
              currentKekId="kek-2025-q4"
              activeKekId={isError ? '' : 'kek-2026-q2'}
              isLoading={false}
              isError={isError}
              isFetching={false}
              error={isError ? new Error('Upstream 503') : null}
              showUseActiveKek={!isError}
              onRetry={() => setIsError(false)}
              onUseActiveKek={() => {}}
            />
          </ModalDialog>
        </main>
      );
    }

    render(<ImmediateRecoveryHarness />);
    const dialog = screen.getByRole('dialog', { name: 'Rotate Key' });
    const retryBtn = within(dialog).getByRole('button', { name: 'Retry' });
    retryBtn.focus();
    expect(retryBtn).toHaveFocus();

    await user.keyboard('{Enter}');
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(within(dialog).getByLabelText('Target KEK ID'));
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).not.toBe(document.getElementById('main-content'));
  });

  it('keeps a persistent LiveStatusRegion mounted across loading, error, and loaded states in both create and rotate variants', () => {
    const { rerender } = render(
      <KekMetadataStatus
        variant="create"
        activeKekId=""
        isLoading
        isError={false}
        isFetching
        error={null}
        onRetry={vi.fn()}
      />,
    );

    const createStatus = screen.getByRole('status');
    expect(createStatus).toHaveAttribute('aria-live', 'polite');
    expect(createStatus).toHaveAttribute('aria-atomic', 'true');
    expect(createStatus).toHaveTextContent(/loading server active kek/i);

    rerender(
      <KekMetadataStatus
        variant="create"
        activeKekId=""
        isLoading={false}
        isError
        isFetching={false}
        error={new Error('KMS unreachable')}
        onRetry={vi.fn()}
      />,
    );
    expect(screen.getByRole('status')).toBe(createStatus);
    expect(createStatus).toBeEmptyDOMElement();
    expect(screen.getByRole('alert')).toHaveTextContent(/kms unreachable/i);

    rerender(
      <KekMetadataStatus
        variant="create"
        activeKekId="kek-2026-prod"
        isLoading={false}
        isError={false}
        isFetching={false}
        error={null}
        onRetry={vi.fn()}
      />,
    );
    expect(screen.getByRole('status')).toBe(createStatus);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(createStatus).toHaveTextContent(/server active kek: kek-2026-prod/i);

    const rotateRender = render(
      <KekMetadataStatus
        variant="rotate"
        currentKekId="kek-2025-q4"
        activeKekId=""
        isLoading
        isError={false}
        isFetching
        error={null}
        showUseActiveKek={false}
        onRetry={vi.fn()}
        onUseActiveKek={vi.fn()}
      />,
    );

    const rotateStatus = within(rotateRender.container).getByRole('status');
    expect(rotateStatus).toHaveAttribute('aria-live', 'polite');
    expect(rotateStatus).toHaveAttribute('aria-atomic', 'true');
    expect(rotateStatus).toHaveTextContent(/loading server active kek/i);

    rotateRender.rerender(
      <KekMetadataStatus
        variant="rotate"
        currentKekId="kek-2025-q4"
        activeKekId=""
        isLoading={false}
        isError
        isFetching={false}
        error={new Error('Store timeout')}
        showUseActiveKek={false}
        onRetry={vi.fn()}
        onUseActiveKek={vi.fn()}
      />,
    );
    expect(within(rotateRender.container).getByRole('status')).toBe(rotateStatus);
    expect(rotateStatus).toBeEmptyDOMElement();
    expect(within(rotateRender.container).getByRole('alert')).toHaveTextContent(/store timeout/i);

    rotateRender.rerender(
      <KekMetadataStatus
        variant="rotate"
        currentKekId="kek-2025-q4"
        activeKekId="kek-2026-q2"
        isLoading={false}
        isError={false}
        isFetching={false}
        error={null}
        showUseActiveKek
        onRetry={vi.fn()}
        onUseActiveKek={vi.fn()}
      />,
    );
    expect(within(rotateRender.container).getByRole('status')).toBe(rotateStatus);
    expect(within(rotateRender.container).queryByRole('alert')).not.toBeInTheDocument();
    expect(rotateStatus).toHaveTextContent(/server active kek loaded: kek-2026-q2/i);
  });

  it('falls back to #main-content on recovery when rendered outside a ModalDialog', async () => {
    const user = userEvent.setup();

    function StandaloneKekHarness() {
      const [isError, setIsError] = useState(true);
      return (
        <main id="main-content" tabIndex={-1}>
          <KekMetadataStatus
            variant="create"
            activeKekId={isError ? '' : 'kek-standalone'}
            isLoading={false}
            isError={isError}
            isFetching={false}
            error={isError ? new Error('Gateway error') : null}
            onRetry={() => setIsError(false)}
          />
        </main>
      );
    }

    render(<StandaloneKekHarness />);
    const retryBtn = screen.getByRole('button', { name: 'Retry' });
    retryBtn.focus();
    await user.keyboard('{Enter}');
    expect(document.activeElement).toBe(document.getElementById('main-content'));
  });

  it('forwards id to role="status" in loading/loaded states and moves it to the error paragraph on error without duplicate IDs', () => {
    const { container, rerender } = render(
      <KekMetadataStatus
        id="secret-kek-id-hint"
        variant="create"
        activeKekId=""
        isLoading
        isError={false}
        isFetching
        error={null}
        onRetry={vi.fn()}
      />,
    );

    const statusRegion = within(container).getByRole('status');
    expect(statusRegion).toHaveAttribute('id', 'secret-kek-id-hint');
    expect(statusRegion).toHaveTextContent(/loading server active kek/i);
    expect(container.querySelectorAll('#secret-kek-id-hint')).toHaveLength(1);

    rerender(
      <KekMetadataStatus
        id="secret-kek-id-hint"
        variant="create"
        activeKekId=""
        isLoading={false}
        isError
        isFetching={false}
        error={new Error('KMS unreachable')}
        onRetry={vi.fn()}
      />,
    );

    expect(within(container).getByRole('status')).toBe(statusRegion);
    expect(statusRegion).toBeEmptyDOMElement();
    expect(statusRegion).not.toHaveAttribute('id');

    const alert = within(container).getByRole('alert');
    const errorParagraph = alert.querySelector('p');
    expect(errorParagraph).toHaveAttribute('id', 'secret-kek-id-hint');
    expect(errorParagraph).toHaveTextContent(/kms unreachable/i);
    expect(container.querySelectorAll('#secret-kek-id-hint')).toHaveLength(1);

    rerender(
      <KekMetadataStatus
        id="secret-kek-id-hint"
        variant="create"
        activeKekId="kek-2026-prod"
        isLoading={false}
        isError={false}
        isFetching={false}
        error={null}
        onRetry={vi.fn()}
      />,
    );

    expect(within(container).getByRole('status')).toBe(statusRegion);
    expect(within(container).queryByRole('alert')).not.toBeInTheDocument();
    expect(statusRegion).toHaveAttribute('id', 'secret-kek-id-hint');
    expect(statusRegion).toHaveTextContent(/server active kek: kek-2026-prod/i);
    expect(container.querySelectorAll('#secret-kek-id-hint')).toHaveLength(1);

    const rotateRender = render(
      <KekMetadataStatus
        id="rotate-kek-id-hint"
        variant="rotate"
        currentKekId="kek-2025-q4"
        activeKekId=""
        isLoading
        isError={false}
        isFetching
        error={null}
        showUseActiveKek={false}
        onRetry={vi.fn()}
        onUseActiveKek={vi.fn()}
      />,
    );

    const rotateStatus = within(rotateRender.container).getByRole('status');
    expect(rotateStatus).toHaveAttribute('id', 'rotate-kek-id-hint');
    expect(rotateRender.container.querySelectorAll('#rotate-kek-id-hint')).toHaveLength(1);

    rotateRender.rerender(
      <KekMetadataStatus
        id="rotate-kek-id-hint"
        variant="rotate"
        currentKekId="kek-2025-q4"
        activeKekId=""
        isLoading={false}
        isError
        isFetching={false}
        error={new Error('Store timeout')}
        showUseActiveKek={false}
        onRetry={vi.fn()}
        onUseActiveKek={vi.fn()}
      />,
    );

    expect(within(rotateRender.container).getByRole('status')).toBe(rotateStatus);
    expect(rotateStatus).toBeEmptyDOMElement();
    expect(rotateStatus).not.toHaveAttribute('id');

    const rotateAlert = within(rotateRender.container).getByRole('alert');
    expect(rotateAlert.querySelector('p')).toHaveAttribute('id', 'rotate-kek-id-hint');
    expect(rotateRender.container.querySelectorAll('#rotate-kek-id-hint')).toHaveLength(1);

    rotateRender.rerender(
      <KekMetadataStatus
        id="rotate-kek-id-hint"
        variant="rotate"
        currentKekId="kek-2025-q4"
        activeKekId="kek-2026-q2"
        isLoading={false}
        isError={false}
        isFetching={false}
        error={null}
        showUseActiveKek
        onRetry={vi.fn()}
        onUseActiveKek={vi.fn()}
      />,
    );

    expect(within(rotateRender.container).getByRole('status')).toBe(rotateStatus);
    expect(rotateStatus).toHaveAttribute('id', 'rotate-kek-id-hint');
    expect(rotateRender.container.querySelectorAll('#rotate-kek-id-hint')).toHaveLength(1);
  });
});
