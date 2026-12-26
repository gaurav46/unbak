import { describe, expect, it } from 'vitest';
import { formatRbacRequirement } from './rbacGuidance';

describe('rbacGuidance', () => {
  it('formats contextual RBAC requirement copy and falls back to default action when omitted', () => {
    expect(formatRbacRequirement('connections:manage', 'run discovery scans')).toBe(
      'Requires Operator or Admin role to run discovery scans.',
    );
    expect(formatRbacRequirement('policies:author', 'author policies')).toBe(
      'Requires Data Steward or Admin role to author policies.',
    );
    expect(formatRbacRequirement('pipelines:manage')).toBe(
      'Requires Operator or Admin role to create or manage pipelines.',
    );
    expect(formatRbacRequirement('classifications:review')).toBe(
      'Requires Data Steward or Admin role to review classification suggestions.',
    );
    expect(formatRbacRequirement('policies:approve')).toBe(
      'Requires Approver or Admin role to approve policy versions.',
    );
  });
});
