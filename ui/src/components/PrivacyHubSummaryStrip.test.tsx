import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { PolicyPrivacySummaryResponse } from '../api/types';
import { PrivacyHubSummaryStrip, type PrivacyHubSummaryStripProps } from './PrivacyHubSummaryStrip';

const SAMPLE_SUMMARY: PolicyPrivacySummaryResponse = {
  policy_id: '00000000-0000-0000-0000-000000000001',
  snapshot_id: '00000000-0000-0000-0000-000000000002',
  environment: 'lower-env',
  total_columns: 10,
  at_risk_columns: 2,
  at_risk_pct: 20,
  protected_columns: 5,
  protected_pct: 50,
  not_sensitive_columns: 3,
  not_sensitive_pct: 30,
  total_recommendations: 2,
  recommendation_groups: [],
  similar_column_groups: [],
  tables: [],
  columns: [],
};

function makeProps(
  overrides: Partial<PrivacyHubSummaryStripProps> = {},
): PrivacyHubSummaryStripProps {
  return {
    summary: undefined,
    isLoading: false,
    isFetching: false,
    isSyncingCoverage: false,
    error: null,
    onRetry: vi.fn(),
    atRiskOnly: false,
    onToggleAtRiskOnly: vi.fn(),
    onOpenRecommendations: vi.fn(),
    onExportCsv: vi.fn(),
    onExportJson: vi.fn(),
    canAuthor: true,
    ...overrides,
  };
}

describe('PrivacyHubSummaryStrip', () => {
  it('preserves the same persistent role="status" DOM node across error, initial loading, and summary transitions', () => {
    const { container, rerender } = render(
      <PrivacyHubSummaryStrip
        {...makeProps({ error: new Error('Coverage endpoint timed out') })}
      />,
    );

    const statusNode = screen.getByRole('status');
    expect(statusNode).toBeEmptyDOMElement();
    expect(statusNode).toHaveClass('sr-only');
    expect(screen.getByTestId('privacy-hub-error')).toBeInTheDocument();
    expect(screen.queryByTestId('privacy-hub-strip')).not.toBeInTheDocument();
    expect(container.querySelector('section')).toBeNull();

    // Retry transitions from error to initial loading: status node must stay mounted in place.
    rerender(<PrivacyHubSummaryStrip {...makeProps({ isLoading: true, isFetching: true })} />);

    expect(screen.getByRole('status')).toBe(statusNode);
    expect(screen.getByTestId('privacy-hub-strip')).toBe(statusNode);
    expect(statusNode).not.toHaveClass('sr-only');
    expect(statusNode).toHaveClass(
      'rounded-xl',
      'border',
      'border-slate-200',
      'bg-white',
      'p-4',
      'shadow-xs',
      'text-xs',
      'text-slate-600',
    );
    expect(statusNode).toHaveTextContent('Computing protection coverage…');
    expect(screen.queryByTestId('privacy-hub-error')).not.toBeInTheDocument();
    expect(container.querySelector('section')).toBeNull();

    // Coverage resolves to summary: status node returns to idle sr-only and section mounts with privacy-hub-strip.
    rerender(<PrivacyHubSummaryStrip {...makeProps({ summary: SAMPLE_SUMMARY })} />);

    expect(screen.getByRole('status')).toBe(statusNode);
    expect(statusNode).toBeEmptyDOMElement();
    expect(statusNode).toHaveClass('sr-only');
    expect(statusNode).not.toHaveAttribute('data-testid');

    const summaryStrip = screen.getByTestId('privacy-hub-strip');
    expect(summaryStrip.tagName).toBe('SECTION');
    expect(summaryStrip).toHaveAttribute('aria-label', 'Protection Coverage');
    expect(screen.getByTestId('privacy-hub-at-risk-metric')).toHaveTextContent('2 At-Risk (20%)');
  });

  it('preserves the same persistent role="status" DOM node across empty, initial loading, and summary transitions', () => {
    const { container, rerender } = render(<PrivacyHubSummaryStrip {...makeProps()} />);

    const statusNode = screen.getByRole('status');
    expect(statusNode).toBeEmptyDOMElement();
    expect(statusNode).toHaveClass('sr-only');
    expect(screen.queryByTestId('privacy-hub-strip')).not.toBeInTheDocument();
    expect(container.querySelector('section')).toBeNull();
    expect(container.children).toHaveLength(1);
    expect(container.firstElementChild).toBe(statusNode);

    rerender(<PrivacyHubSummaryStrip {...makeProps({ isLoading: true })} />);

    expect(screen.getByRole('status')).toBe(statusNode);
    expect(screen.getByTestId('privacy-hub-strip')).toBe(statusNode);
    expect(statusNode).not.toHaveClass('sr-only');
    expect(statusNode).toHaveTextContent('Computing protection coverage…');

    rerender(<PrivacyHubSummaryStrip {...makeProps({ summary: SAMPLE_SUMMARY })} />);

    expect(screen.getByRole('status')).toBe(statusNode);
    expect(statusNode).toBeEmptyDOMElement();
    expect(statusNode).toHaveClass('sr-only');
    expect(screen.getByTestId('privacy-hub-strip').tagName).toBe('SECTION');
  });

  it('renders the Not Sensitive coverage bar segment with bg-outline instead of bg-slate-300', () => {
    render(<PrivacyHubSummaryStrip {...makeProps({ summary: SAMPLE_SUMMARY })} />);

    const coverageBar = screen.getByRole('img', {
      name: /protection coverage: 20% at-risk, 50% protected, 30% not sensitive/i,
    });
    const segments = Array.from(coverageBar.children);
    expect(segments).toHaveLength(3);
    const notSensitiveSegment = segments[2];
    expect(notSensitiveSegment).toHaveClass('bg-outline');
    expect(notSensitiveSegment).not.toHaveClass('bg-slate-300');
  });
});
