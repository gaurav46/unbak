import { describe, expect, it } from 'vitest';
import { filterColumnRows, type ColumnRowView } from './policyColumnRows';

describe('filterColumnRows hasCommentOnly filter', () => {
  const rows: ColumnRowView[] = [
    {
      name: 'mrn',
      catalogLabel: 'phi.direct',
      rule: {
        column: 'mrn',
        action: 'tokenize',
        classification: 'phi.direct',
        comment: 'Shared patient key across encounters',
      },
    },
    {
      name: 'patient_id',
      catalogLabel: 'public',
      rule: {
        column: 'patient_id',
        action: 'keep',
        classification: 'public',
        comment: '   \n\t  ',
      },
    },
    {
      name: 'email',
      catalogLabel: 'pii',
      rule: {
        column: 'email',
        action: 'fake',
        classification: 'pii',
      },
    },
    {
      name: 'ssn',
      catalogLabel: 'phi.direct',
      rule: undefined,
    },
  ];

  it('returns only rows with non-empty trimmed comments when hasCommentOnly is true', () => {
    const filtered = filterColumnRows(
      rows,
      '',
      '',
      'all',
      '',
      '',
      false,
      false,
      undefined,
      false,
      true,
    );
    expect(filtered.map((r) => r.name)).toEqual(['mrn']);
  });

  it('returns all rows when hasCommentOnly is false', () => {
    const filtered = filterColumnRows(
      rows,
      '',
      '',
      'all',
      '',
      '',
      false,
      false,
      undefined,
      false,
      false,
    );
    expect(filtered.map((r) => r.name)).toEqual(['mrn', 'patient_id', 'email', 'ssn']);
  });
});
