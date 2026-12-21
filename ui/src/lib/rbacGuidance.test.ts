import { describe, expect, it } from 'vitest';
import { formatRbacRequirement, getDisabledButtonGuidance, getRbacGuidance } from './rbacGuidance';

describe('rbacGuidance', () => {
  it('maps guided permissions to consistent role labels and default notes', () => {
    expect(getRbacGuidance('connections:manage')).toEqual({
      permission: 'connections:manage',
      requiredRoles: 'Operator or Admin',
      defaultAction: 'manage sources, sinks, and discovery scans',
      note: 'Requires Operator or Admin role to manage sources, sinks, and discovery scans.',
    });

    expect(getRbacGuidance('policies:author')).toEqual({
      permission: 'policies:author',
      requiredRoles: 'Data Steward or Admin',
      defaultAction: 'create or edit policies',
      note: 'Requires Data Steward or Admin role to create or edit policies.',
    });

    expect(getRbacGuidance('pipelines:manage')).toEqual({
      permission: 'pipelines:manage',
      requiredRoles: 'Operator or Admin',
      defaultAction: 'create or manage pipelines',
      note: 'Requires Operator or Admin role to create or manage pipelines.',
    });
  });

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
  });

  it('builds matching title, aria-describedby, and role="note" metadata for disabled buttons', () => {
    const guidance = getDisabledButtonGuidance(
      'policies:author',
      'policy-author-role-note',
      'create or edit policies',
    );
    expect(guidance).toEqual({
      title: 'Requires Data Steward or Admin role to create or edit policies.',
      ariaDescribedBy: 'policy-author-role-note',
      noteId: 'policy-author-role-note',
      noteText: 'Requires Data Steward or Admin role to create or edit policies.',
    });
  });
});
