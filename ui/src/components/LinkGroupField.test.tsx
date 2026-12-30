import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  applyLinkGroupInputChange,
  LinkGroupField,
  type LinkGroupFieldProps,
} from './LinkGroupField';

function makeProps(overrides: Partial<LinkGroupFieldProps> = {}): LinkGroupFieldProps {
  return {
    id: 'link-group-test',
    datalistId: 'link-group-test-list',
    action: 'fake',
    value: '',
    activeLinkGroup: null,
    existingLinkGroups: ['patient_identity', 'comp_pair'],
    error: null,
    disabled: false,
    siblings: [],
    onChange: vi.fn(),
    onClear: vi.fn(),
    ...overrides,
  };
}

describe('LinkGroupField', () => {
  it('links helper text through aria-describedby in all four non-error states', () => {
    const { rerender } = render(
      <LinkGroupField
        {...makeProps({
          action: 'fake',
          tableLabel: 'dbo.patients',
          activeLinkGroup: null,
        })}
      />,
    );

    const input = screen.getByLabelText('Link group');
    expect(input).toHaveAttribute('aria-describedby', 'link-group-test-hint');
    expect(document.getElementById('link-group-test-hint')).toHaveTextContent(
      'Optional. Columns with the same link group emit coherent synthetic identities per row.',
    );

    rerender(
      <LinkGroupField
        {...makeProps({
          action: 'fake',
          tableLabel: 'dbo.patients',
          value: 'patient_identity',
          activeLinkGroup: 'patient_identity',
          siblings: [],
        })}
      />,
    );

    expect(input).toHaveAttribute('aria-describedby', 'link-group-test-hint');
    expect(document.getElementById('link-group-test-hint')).toHaveTextContent(
      'Assign patient_identity to other fake columns in dbo.patients to share an entity seed.',
    );

    rerender(
      <LinkGroupField
        {...makeProps({
          action: 'fake',
          tableLabel: undefined,
          value: 'patient_identity',
          activeLinkGroup: 'patient_identity',
        })}
      />,
    );

    expect(input).toHaveAttribute('aria-describedby', 'link-group-test-hint');
    expect(document.getElementById('link-group-test-hint')).toHaveTextContent(
      'Shares deterministic synthetic seed across columns in the same link group.',
    );

    rerender(
      <LinkGroupField
        {...makeProps({
          action: 'continuous',
          tableLabel: 'dbo.compensation',
          value: 'comp_pair',
          activeLinkGroup: 'comp_pair',
          siblings: [{ column: 'bonus' }],
        })}
      />,
    );

    expect(input).toHaveAttribute('aria-describedby', 'link-group-test-hint');
    expect(document.getElementById('link-group-test-hint')).toHaveTextContent(
      'Jointly fits covariance across linked numeric columns.',
    );
  });

  it('links continuous mismatch warning via aria-describedby without setting aria-invalid="true"', () => {
    const { rerender } = render(
      <LinkGroupField
        {...makeProps({
          action: 'continuous',
          tableLabel: 'dbo.compensation',
          value: 'comp_pair',
          activeLinkGroup: 'comp_pair',
          siblings: [{ column: 'bonus' }],
        })}
      />,
    );

    const input = screen.getByLabelText('Link group');
    expect(input).not.toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAttribute('aria-describedby', 'link-group-test-hint');

    const warningNode = document.getElementById('link-group-test-mismatch-warning');
    expect(warningNode).not.toBeNull();
    expect(warningNode).toHaveAttribute('role', 'status');
    expect(warningNode).toHaveAttribute('aria-live', 'polite');
    expect(warningNode).toHaveAttribute('aria-atomic', 'true');
    expect(warningNode).toBeEmptyDOMElement();

    rerender(
      <LinkGroupField
        {...makeProps({
          action: 'continuous',
          tableLabel: 'dbo.compensation',
          value: 'comp_pair',
          activeLinkGroup: 'comp_pair',
          siblings: [
            { column: 'bonus' },
            { column: 'equity', mismatchedFields: ['partition_by', 'differential_privacy'] },
          ],
        })}
      />,
    );

    expect(input).not.toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAttribute(
      'aria-describedby',
      'link-group-test-mismatch-warning link-group-test-hint',
    );
    expect(document.getElementById('link-group-test-mismatch-warning')).toBe(warningNode);
    expect(warningNode).toHaveTextContent(
      'Settings differ from linked continuous column (partition_by, differential_privacy). Align these settings across linked columns before saving the policy.',
    );
    expect(warningNode).toHaveClass('text-[11px]', 'text-amber-800');

    rerender(
      <LinkGroupField
        {...makeProps({
          action: 'continuous',
          tableLabel: 'dbo.compensation',
          value: 'comp_pair',
          activeLinkGroup: 'comp_pair',
          siblings: [
            { column: 'bonus', mismatchedFields: ['key_name'] },
            { column: 'equity', mismatchedFields: ['key_name', 'consistent'] },
          ],
        })}
      />,
    );

    expect(warningNode).toHaveTextContent(
      'Settings differ from linked continuous columns (key_name, consistent). Align these settings across linked columns before saving the policy.',
    );
  });

  it('uses a persistent polite FieldError container without mounting role="alert" and clears sibling status on error', () => {
    const { rerender } = render(
      <LinkGroupField
        {...makeProps({
          action: 'continuous',
          tableLabel: 'dbo.compensation',
          value: 'comp_pair',
          activeLinkGroup: 'comp_pair',
          siblings: [{ column: 'equity', mismatchedFields: ['partition_by'] }],
        })}
      />,
    );

    const input = screen.getByLabelText('Link group');
    const errorNode = document.getElementById('link-group-test-error');
    expect(errorNode).not.toBeNull();
    expect(errorNode).toHaveAttribute('aria-live', 'polite');
    expect(errorNode).toHaveAttribute('aria-atomic', 'true');
    expect(errorNode).toBeEmptyDOMElement();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    const statusNodesBefore = screen.getAllByRole('status');
    expect(statusNodesBefore).toHaveLength(2);
    expect(screen.getByTestId('link-group-siblings')).toBeInTheDocument();

    rerender(
      <LinkGroupField
        {...makeProps({
          action: 'continuous',
          tableLabel: 'dbo.compensation',
          value: 'bad group!',
          activeLinkGroup: 'comp_pair',
          error:
            'Link group names may only contain ASCII letters, numbers, underscores, and hyphens.',
          siblings: [{ column: 'equity', mismatchedFields: ['partition_by'] }],
        })}
      />,
    );

    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAttribute('aria-describedby', 'link-group-test-error');
    expect(document.getElementById('link-group-test-error')).toBe(errorNode);
    expect(errorNode).toHaveTextContent(
      'Link group names may only contain ASCII letters, numbers, underscores, and hyphens.',
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByTestId('link-group-siblings')).not.toBeInTheDocument();

    const statusNodesDuringError = screen.getAllByRole('status');
    expect(statusNodesDuringError).toHaveLength(2);
    expect(statusNodesDuringError[0]).toBe(statusNodesBefore[0]);
    expect(statusNodesDuringError[1]).toBe(statusNodesBefore[1]);
    expect(statusNodesDuringError[0]).toBeEmptyDOMElement();
    expect(statusNodesDuringError[1]).toBeEmptyDOMElement();
  });

  it('keeps both role="status" nodes persistently mounted across empty and populated sibling states', () => {
    const { rerender } = render(
      <LinkGroupField
        {...makeProps({
          action: 'fake',
          tableLabel: 'dbo.patients',
          value: '',
          activeLinkGroup: null,
          siblings: [],
        })}
      />,
    );

    expect(screen.queryByTestId('link-group-siblings')).not.toBeInTheDocument();

    const initialStatuses = screen.getAllByRole('status');
    expect(initialStatuses).toHaveLength(2);
    const [warningStatus, siblingStatus] = initialStatuses;
    expect(warningStatus).toHaveAttribute('id', 'link-group-test-mismatch-warning');
    expect(warningStatus).toHaveAttribute('aria-live', 'polite');
    expect(warningStatus).toHaveAttribute('aria-atomic', 'true');
    expect(warningStatus).toBeEmptyDOMElement();

    expect(siblingStatus).toHaveAttribute('aria-live', 'polite');
    expect(siblingStatus).toHaveAttribute('aria-atomic', 'true');
    expect(siblingStatus).toHaveClass('sr-only');
    expect(siblingStatus).toBeEmptyDOMElement();

    rerender(
      <LinkGroupField
        {...makeProps({
          action: 'fake',
          tableLabel: 'dbo.patients',
          value: 'patient_identity',
          activeLinkGroup: 'patient_identity',
          siblings: [{ column: 'first_name' }, { column: 'last_name' }],
        })}
      />,
    );

    const populatedFakeStatuses = screen.getAllByRole('status');
    expect(populatedFakeStatuses[0]).toBe(warningStatus);
    expect(populatedFakeStatuses[1]).toBe(siblingStatus);
    expect(warningStatus).toBeEmptyDOMElement();
    expect(siblingStatus).toHaveClass('sr-only');
    expect(siblingStatus).toHaveTextContent(
      'Shares entity seed with 2 other columns in dbo.patients.',
    );

    const siblingsContainer = screen.getByTestId('link-group-siblings');
    expect(within(siblingsContainer).getByText('first_name')).toBeInTheDocument();
    expect(within(siblingsContainer).getByText('last_name')).toBeInTheDocument();
    expect(screen.getByLabelText('Link group')).not.toHaveAttribute('aria-describedby');

    rerender(
      <LinkGroupField
        {...makeProps({
          action: 'continuous',
          tableLabel: 'dbo.compensation',
          value: 'comp_pair',
          activeLinkGroup: 'comp_pair',
          siblings: [{ column: 'bonus' }],
        })}
      />,
    );

    const populatedContinuousStatuses = screen.getAllByRole('status');
    expect(populatedContinuousStatuses[0]).toBe(warningStatus);
    expect(populatedContinuousStatuses[1]).toBe(siblingStatus);
    expect(warningStatus).toBeEmptyDOMElement();
    expect(siblingStatus).toHaveTextContent(
      'Linked with 1 other continuous column in dbo.compensation.',
    );

    rerender(
      <LinkGroupField
        {...makeProps({
          action: 'continuous',
          tableLabel: 'dbo.compensation',
          value: '',
          activeLinkGroup: null,
          siblings: [],
        })}
      />,
    );

    const clearedStatuses = screen.getAllByRole('status');
    expect(clearedStatuses[0]).toBe(warningStatus);
    expect(clearedStatuses[1]).toBe(siblingStatus);
    expect(warningStatus).toBeEmptyDOMElement();
    expect(siblingStatus).toBeEmptyDOMElement();
    expect(screen.queryByTestId('link-group-siblings')).not.toBeInTheDocument();
  });
});

describe('applyLinkGroupInputChange', () => {
  it.each(['', '   ', '\t\n'])('commits undefined for blank input %j', (raw) => {
    const onCommit = vi.fn();
    const onInvalid = vi.fn();

    applyLinkGroupInputChange(raw, { onCommit, onInvalid });

    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(undefined);
    expect(onInvalid).not.toHaveBeenCalled();
  });

  it.each([
    { raw: 'patient_identity', expected: 'patient_identity' },
    { raw: '  comp-pair_01  ', expected: 'comp-pair_01' },
  ])('commits trimmed valid name for $raw', ({ raw, expected }) => {
    const onCommit = vi.fn();
    const onInvalid = vi.fn();

    applyLinkGroupInputChange(raw, { onCommit, onInvalid });

    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(expected);
    expect(onInvalid).not.toHaveBeenCalled();
  });

  it.each(['  bad group!  ', 'a'.repeat(65)])(
    'reports raw untrimmed value to onInvalid for invalid input %j',
    (raw) => {
      const onCommit = vi.fn();
      const onInvalid = vi.fn();

      applyLinkGroupInputChange(raw, { onCommit, onInvalid });

      expect(onInvalid).toHaveBeenCalledTimes(1);
      expect(onInvalid).toHaveBeenCalledWith(raw);
      expect(onCommit).not.toHaveBeenCalled();
    },
  );
});
