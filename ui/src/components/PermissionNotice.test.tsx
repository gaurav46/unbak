import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { PermissionNotice } from './PermissionNotice';

describe('PermissionNotice', () => {
  it('renders a role="note" banner with lock icon, title, summary, and optional badge', () => {
    render(
      <PermissionNotice title="Read-only pipeline view" badge="View only">
        Creating pipelines, running dry-run plans, and starting runs require the Operator or Admin
        role.
      </PermissionNotice>,
    );

    const note = screen.getByRole('note');
    expect(note).toBeInTheDocument();
    expect(note).toHaveTextContent(
      /read-only pipeline view:\s*creating pipelines, running dry-run plans, and starting runs require the operator or admin role\./i,
    );
    expect(note).toHaveTextContent(/view only/i);
    expect(note.querySelector('svg[aria-hidden="true"]')).toBeInTheDocument();
  });

  it('renders compact variant without title or badge when omitted', () => {
    render(
      <PermissionNotice compact className="m-2">
        Authoring policies requires the Data Steward or Admin role.
      </PermissionNotice>,
    );

    const note = screen.getByRole('note');
    expect(note).toHaveTextContent(/authoring policies requires the data steward or admin role\./i);
    expect(note).toHaveClass('px-3', 'py-2.5', 'm-2');
    expect(note.querySelector('strong')).not.toBeInTheDocument();
  });
});
