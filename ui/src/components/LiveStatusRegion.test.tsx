import { createRef } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { LiveStatusRegion, LoadingStatus } from './LiveStatusRegion';

describe('LiveStatusRegion', () => {
  it('keeps an empty polite role="status" container mounted before the first announcement', () => {
    const { rerender } = render(<LiveStatusRegion message={null} testId="shared-live-status" />);

    const status = screen.getByTestId('shared-live-status');
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toHaveAttribute('aria-atomic', 'true');
    expect(status).toBeEmptyDOMElement();

    rerender(
      <LiveStatusRegion
        message="Approved Lower-Env Clinical De-ID v3. Audit record saved."
        testId="shared-live-status"
      />,
    );

    expect(screen.getByTestId('shared-live-status')).toBe(status);
    expect(status).toHaveTextContent('Approved Lower-Env Clinical De-ID v3. Audit record saved.');
  });

  it('renders a dismissible inline confirmation banner with Dismiss outside role="status"', async () => {
    const user = userEvent.setup();
    const onDismiss = vi.fn();
    render(
      <LiveStatusRegion
        message="Accepted dbo.Patients.ssn."
        tone="success"
        onDismiss={onDismiss}
        testId="status-region"
      />,
    );

    const status = screen.getByTestId('status-region');
    expect(status).toHaveTextContent('Accepted dbo.Patients.ssn.');
    expect(within(status).queryByRole('button', { name: /^dismiss$/i })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^dismiss$/i }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('renders an optional inline action button beside Dismiss and outside role="status"', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    const onDismiss = vi.fn();
    render(
      <LiveStatusRegion
        message="v3 submitted for approval."
        tone="success"
        action={{ label: 'Open in Approvals', onClick: onAction }}
        onDismiss={onDismiss}
        testId="status-region"
      />,
    );

    const status = screen.getByTestId('status-region');
    expect(status).toHaveTextContent('v3 submitted for approval.');
    expect(
      within(status).queryByRole('button', { name: /open in approvals/i }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /open in approvals/i }));
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it('uses role="alert" for error tone while keeping the polite status container mounted and empty', () => {
    render(
      <LiveStatusRegion
        message="4 reviewed, 1 failed: conflict"
        tone="error"
        testId="status-region"
        alertTestId="alert-region"
      />,
    );

    const status = screen.getByTestId('status-region');
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toBeEmptyDOMElement();

    const alert = screen.getByTestId('alert-region');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert).toHaveTextContent('4 reviewed, 1 failed: conflict');
  });

  it('forwards statusRef to the role="status" container with tabIndex=-1 for focus handoff', () => {
    const statusRef = createRef<HTMLDivElement>();
    render(
      <LiveStatusRegion
        message="Deleted custom role."
        statusRef={statusRef}
        testId="focusable-status"
      />,
    );

    const status = screen.getByTestId('focusable-status');
    expect(statusRef.current).toBe(status);
    expect(status).toHaveAttribute('tabindex', '-1');
    statusRef.current?.focus();
    expect(status).toHaveFocus();
  });
});

describe('LoadingStatus', () => {
  it('exposes role="status" with polite live region attributes', () => {
    const { rerender } = render(<LoadingStatus>Loading approval queue…</LoadingStatus>);
    const divStatus = screen.getByRole('status');
    expect(divStatus.tagName).toBe('DIV');
    expect(divStatus).toHaveAttribute('aria-live', 'polite');
    expect(divStatus).toHaveAttribute('aria-atomic', 'true');
    expect(divStatus).toHaveTextContent('Loading approval queue…');

    rerender(<LoadingStatus as="p">Loading run…</LoadingStatus>);
    const pStatus = screen.getByRole('status');
    expect(pStatus.tagName).toBe('P');
    expect(pStatus).toHaveTextContent('Loading run…');
  });
});
