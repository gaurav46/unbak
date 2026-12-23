import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type {
  ClassificationLabel,
  PolicyVersionState,
  PostJobScriptStatus,
  RunStatus,
  SuggestionStatus,
} from '../api/types';
import {
  ClassificationBadge,
  PolicyStateBadge,
  PostJobScriptStatusBadge,
  RunStatusBadge,
  SuggestionStatusBadge,
} from './StatusBadge';

describe('StatusBadge components', () => {
  it.each<[ClassificationLabel, string]>([
    ['phi.direct', 'Direct PHI'],
    ['phi.quasi', 'Quasi-Identifier'],
    ['secret', 'Secret'],
    ['pii', 'PII'],
    ['confidential', 'Confidential'],
    ['public', 'Public'],
    ['free_text_possible_phi', 'Possible PHI (Free Text)'],
  ])('renders ClassificationBadge for %s as %s with decorative icon', (label, expectedText) => {
    const { container } = render(<ClassificationBadge label={label} />);
    expect(screen.getByText(expectedText)).toBeInTheDocument();
    expect(container.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });

  it('renders missing and free-text catalog labels', () => {
    const { rerender } = render(<ClassificationBadge label={null} />);
    expect(screen.getByText('Unclassified')).toBeInTheDocument();
    rerender(<ClassificationBadge label="custom.label" />);
    expect(screen.getByText('custom.label')).toBeInTheDocument();
  });

  it.each<[PolicyVersionState, string]>([
    ['approved', 'Approved'],
    ['in_review', 'In Review'],
    ['draft', 'Draft'],
    ['rejected', 'Rejected'],
    ['retired', 'Retired'],
  ])('renders PolicyStateBadge for %s as %s', (state, expectedText) => {
    render(<PolicyStateBadge state={state} />);
    expect(screen.getByText(expectedText)).toBeInTheDocument();
  });

  it.each<[RunStatus, string]>([
    ['planned', 'Planned'],
    ['running', 'Running'],
    ['committing', 'Committing'],
    ['post_job', 'Post-Job SQL'],
    ['committed', 'Committed'],
    ['failed', 'Failed'],
    ['aborted', 'Aborted'],
  ])('renders RunStatusBadge for %s as %s', (status, expectedText) => {
    render(<RunStatusBadge status={status} />);
    expect(screen.getByText(expectedText)).toBeInTheDocument();
  });

  it.each<[PostJobScriptStatus, string]>([
    ['pending', 'Pending'],
    ['running', 'Running'],
    ['succeeded', 'Succeeded'],
    ['warned', 'Warned'],
    ['failed', 'Failed'],
    ['skipped', 'Skipped'],
  ])('renders PostJobScriptStatusBadge for %s as %s', (status, expectedText) => {
    render(<PostJobScriptStatusBadge status={status} />);
    expect(screen.getByText(expectedText)).toBeInTheDocument();
  });

  it.each<SuggestionStatus>(['pending', 'accepted', 'rejected', 'overridden'])(
    'renders SuggestionStatusBadge for %s',
    (status) => {
      render(<SuggestionStatusBadge status={status} />);
      expect(screen.getByText(status)).toBeInTheDocument();
    },
  );
});
