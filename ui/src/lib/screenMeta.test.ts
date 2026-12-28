import { describe, expect, it } from 'vitest';
import { NAV_GROUPS, NAV_SCREEN_META } from './screenMeta';

describe('screenMeta', () => {
  it('organizes primary navigation into Workflow (7) and Administration (6) groups', () => {
    expect(NAV_GROUPS).toEqual([
      { id: 'workflow', label: 'Workflow' },
      { id: 'administration', label: 'Administration' },
    ]);

    const workflowIds = NAV_SCREEN_META.filter((item) => item.group === 'workflow').map(
      (item) => item.id,
    );
    const adminIds = NAV_SCREEN_META.filter((item) => item.group === 'administration').map(
      (item) => item.id,
    );

    expect(workflowIds).toEqual([
      'connections',
      'catalog',
      'classifications',
      'policies',
      'presets',
      'approvals',
      'pipelines',
    ]);
    expect(adminIds).toEqual(['usage', 'keys', 'users', 'alerts', 'security', 'system']);
  });

  it('keeps every shortLabel contained within its accessible label for WCAG 2.5.3 compliance', () => {
    for (const item of NAV_SCREEN_META) {
      expect(item.label).toContain(item.shortLabel);
    }
  });
});
