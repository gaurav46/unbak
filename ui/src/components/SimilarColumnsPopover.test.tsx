import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { RowSimilarityInfo } from '../lib/columnSimilarity';
import { SimilarColumnsPopover } from './SimilarColumnsPopover';

const SAMPLE_SIMILARITY: RowSimilarityInfo = {
  groupId: 'sim-email-01',
  anchorTableKey: 'public.patients',
  anchorColumnName: 'email',
  matchReason: 'Matched by token synonym, utf8 type, and pii detector',
  tableCount: 2,
  memberRowKeys: new Set([
    'public.patients.email',
    'public.contacts.contact_mail',
    'public.orders.customer_email',
  ]),
  similarColumns: [
    {
      schema_name: 'public',
      table_name: 'contacts',
      table_ref: 'public.contacts',
      column_name: 'contact_mail',
      logical_type: 'Utf8',
      table_included: true,
      label: 'pii',
      current_action: 'keep',
      detector: 'hipaa18.email',
      similarity_score: 0.95,
      match_reasons: ['token synonym', 'utf8 type'],
    },
    {
      schema_name: 'public',
      table_name: 'orders',
      table_ref: 'public.orders',
      column_name: 'customer_email',
      logical_type: 'Utf8',
      table_included: true,
      label: 'pii',
      current_action: 'redact',
      detector: 'hipaa18.email',
      similarity_score: 0.92,
      match_reasons: ['token synonym', 'utf8 type'],
    },
  ],
};

describe('SimilarColumnsPopover', () => {
  it('opens an accessible dialog on click, dismisses on Escape with focus restoration, and triggers filter pivot', async () => {
    const user = userEvent.setup();
    const onFilter = vi.fn();

    render(
      <SimilarColumnsPopover
        similarity={SAMPLE_SIMILARITY}
        ariaLabelName="public.patients.email"
        onFilterSimilarColumns={onFilter}
      />,
    );

    const badge = screen.getByRole('button', {
      name: /2 similar columns for public\.patients\.email/i,
    });
    expect(badge).toHaveTextContent('2 similar');
    expect(badge).toHaveAttribute('aria-expanded', 'false');

    await user.click(badge);

    const dialog = screen.getByRole('dialog');
    expect(badge).toHaveAttribute('aria-expanded', 'true');
    expect(within(dialog).getByText('2 similar columns across 2 tables')).toBeInTheDocument();
    expect(
      within(dialog).getByText('Matched by token synonym, utf8 type, and pii detector'),
    ).toBeInTheDocument();
    expect(within(dialog).getByText('public.contacts.contact_mail')).toBeInTheDocument();
    expect(within(dialog).getByText('public.orders.customer_email')).toBeInTheDocument();
    expect(within(dialog).getByText('keep')).toBeInTheDocument();
    expect(within(dialog).getByText('redact')).toBeInTheDocument();

    // Press Escape -> closes popover and restores focus to trigger badge.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(badge).toHaveFocus();

    // Reopen and click "Filter similar columns".
    await user.click(badge);
    const filterBtn = screen.getByRole('button', { name: 'Filter similar columns' });
    await user.click(filterBtn);

    expect(onFilter).toHaveBeenCalledTimes(1);
    expect(onFilter).toHaveBeenCalledWith(SAMPLE_SIMILARITY);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('moves initial focus into the dialog, keeps focusable list scrollable, and dismisses on outer scroll only', async () => {
    const user = userEvent.setup();

    render(
      <div data-testid="outer-scroll-container">
        <SimilarColumnsPopover
          similarity={SAMPLE_SIMILARITY}
          ariaLabelName="public.patients.email"
          onFilterSimilarColumns={vi.fn()}
        />
      </div>,
    );

    const badge = screen.getByRole('button', {
      name: /2 similar columns for public\.patients\.email/i,
    });
    await user.click(badge);

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('tabindex', '-1');
    const filterBtn = within(dialog).getByRole('button', { name: 'Filter similar columns' });
    expect(filterBtn).toHaveFocus();

    // Member list is keyboard-focusable and scrolling inside it does not close the popover.
    const memberList = within(dialog).getByRole('region', {
      name: /2 similar columns across 2 tables/i,
    });
    expect(memberList).toHaveAttribute('tabindex', '0');
    fireEvent.scroll(memberList);
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    // Scrolling an outer container dismisses the popover.
    fireEvent.scroll(screen.getByTestId('outer-scroll-container'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Reopen and verify window scroll also dismisses the popover.
    await user.click(badge);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.scroll(window);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('focuses the dialog container when no filter action button is rendered and traps Tab / Shift+Tab inside', async () => {
    const user = userEvent.setup();

    render(
      <div>
        <SimilarColumnsPopover
          similarity={SAMPLE_SIMILARITY}
          ariaLabelName="public.patients.email"
        />
        <button type="button">Outside control</button>
      </div>,
    );

    const badge = screen.getByRole('button', {
      name: /2 similar columns for public\.patients\.email/i,
    });
    await user.click(badge);

    const dialog = screen.getByRole('dialog');
    const scrollRegion = within(dialog).getByRole('region', {
      name: /2 similar columns across 2 tables/i,
    });
    const closeBtn = within(dialog).getByRole('button', { name: 'Close' });

    expect(dialog).toHaveAttribute('tabindex', '-1');
    expect(dialog).toHaveFocus();

    await user.tab();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(scrollRegion).toHaveFocus();

    await user.tab();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(closeBtn).toHaveFocus();

    await user.tab();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(scrollRegion).toHaveFocus();

    await user.tab({ shift: true });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(closeBtn).toHaveFocus();

    await user.click(closeBtn);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(badge).toHaveFocus();
  });

  it('cycles Tab and Shift+Tab across the scrollable list, filter button, and Close button without dismissing', async () => {
    const user = userEvent.setup();

    render(
      <div>
        <SimilarColumnsPopover
          similarity={SAMPLE_SIMILARITY}
          ariaLabelName="public.patients.email"
          onFilterSimilarColumns={vi.fn()}
        />
        <button type="button">Outside control</button>
      </div>,
    );

    const badge = screen.getByRole('button', {
      name: /2 similar columns for public\.patients\.email/i,
    });
    badge.focus();
    await user.keyboard('{Enter}');

    const dialog = screen.getByRole('dialog');
    const scrollRegion = within(dialog).getByRole('region', {
      name: /2 similar columns across 2 tables/i,
    });
    const filterBtn = within(dialog).getByRole('button', { name: 'Filter similar columns' });
    const closeBtn = within(dialog).getByRole('button', { name: 'Close' });

    expect(filterBtn).toHaveFocus();

    await user.tab();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(closeBtn).toHaveFocus();

    await user.tab();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(scrollRegion).toHaveFocus();

    await user.tab();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(filterBtn).toHaveFocus();

    await user.tab({ shift: true });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(scrollRegion).toHaveFocus();

    await user.tab({ shift: true });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(closeBtn).toHaveFocus();

    await user.tab({ shift: true });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(filterBtn).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(badge).toHaveFocus();
  });

  it('renders nothing when similarColumns is empty', () => {
    const { container } = render(
      <SimilarColumnsPopover
        similarity={{ ...SAMPLE_SIMILARITY, similarColumns: [], tableCount: 0 }}
        ariaLabelName="public.patients.email"
      />,
    );
    expect(container.firstChild).toBeNull();
  });
});
