import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { ClassificationLabel, PolicyState } from '../api/types';
import { ClassificationBadge, HealthBadge, PolicyStateBadge, RunStatusBadge } from './StatusBadge';

describe('StatusBadge components', () => {
  it.each<ClassificationLabel>([
    'phi.direct',
    'phi.quasi',
    'secret',
    'pii',
    'confidential',
    'public',
    'unclassified',
  ])('renders ClassificationBadge for %s with text label and decorative icon', (label) => {
    const { container } = render(<ClassificationBadge label={label} />);
    expect(screen.getByText(label)).toBeInTheDocument();
    const icon = container.querySelector('svg');
    expect(icon).toHaveAttribute('aria-hidden', 'true');
  });

  it.each<['healthy' | 'degraded' | 'unreachable', string]>([
    ['healthy', 'Healthy'],
    ['degraded', 'Degraded'],
    ['unreachable', 'Unreachable'],
  ])('renders HealthBadge for %s as %s', (status, expectedText) => {
    render(<HealthBadge status={status} />);
    expect(screen.getByText(expectedText)).toBeInTheDocument();
  });

  it.each<[PolicyState, string]>([
    ['approved', 'Approved'],
    ['in_review', 'In Review'],
    ['draft', 'Draft'],
    ['retired', 'Retired'],
  ])('renders PolicyStateBadge for %s as %s', (state, expectedText) => {
    render(<PolicyStateBadge state={state} />);
    expect(screen.getByText(expectedText)).toBeInTheDocument();
  });

  it.each<['queued' | 'planning' | 'running' | 'committing' | 'succeeded' | 'failed', string]>([
    ['succeeded', 'Succeeded'],
    ['running', 'Running'],
    ['planning', 'Planning'],
    ['committing', 'Committing'],
    ['failed', 'Failed'],
    ['queued', 'Queued'],
  ])('renders RunStatusBadge for %s as %s', (status, expectedText) => {
    render(<RunStatusBadge status={status} />);
    expect(screen.getByText(expectedText)).toBeInTheDocument();
  });
});
