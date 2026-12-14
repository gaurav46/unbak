import { describe, expect, it } from 'vitest';
import type { RealtimeEvent } from '../api/types';
import {
  buildAbsoluteRouteUrl,
  isModifiedClick,
  isScreenId,
  parseRoute,
  resolveInitialRoute,
  routeFromRealtimeEvent,
  routesEqual,
  serializeRoute,
} from './router';

function makeEvent(overrides: Partial<RealtimeEvent>): RealtimeEvent {
  return {
    id: '00000000-0000-4000-8fff-000000000001',
    seq: 1,
    occurred_at: '2026-12-07T15:30:00Z',
    kind: 'policy_version_submitted',
    screen: 'approvals',
    actor_id: 'user-1',
    actor_username: 'alex.steward',
    actor_role: 'data_steward',
    resource_kind: 'policy_version',
    resource_id: 'ver-1',
    parent_id: 'pol-1',
    summary: 'alex.steward submitted policy v4',
    affected_user_ids: null,
    severity: 'info',
    ...overrides,
  };
}

describe('router', () => {
  it('validates screen ids and parses/serializes all screens', () => {
    expect(isScreenId('policies')).toBe(true);
    expect(isScreenId('security')).toBe(true);
    expect(isScreenId('unknown')).toBe(false);

    expect(parseRoute('/connections', '')).toEqual({ screen: 'connections', params: {} });
    expect(parseRoute('/', '')).toEqual({ screen: 'connections', params: {} });
    expect(parseRoute('/unknown/path', '', 'policies')).toEqual({
      screen: 'policies',
      params: {},
    });

    const catalogRoute = parseRoute('/catalog', '?connectionId=conn-1&snapshotId=snap-2');
    expect(catalogRoute).toEqual({
      screen: 'catalog',
      params: { connectionId: 'conn-1', snapshotId: 'snap-2' },
    });
    expect(serializeRoute(catalogRoute)).toBe('/catalog?connectionId=conn-1&snapshotId=snap-2');

    const classificationRoute = parseRoute(
      '/classifications',
      '?connectionId=conn-1&snapshotId=snap-2&table=dbo.Patients&column=ssn',
    );
    expect(classificationRoute).toEqual({
      screen: 'classifications',
      params: {
        connectionId: 'conn-1',
        snapshotId: 'snap-2',
        table: 'dbo.Patients',
        column: 'ssn',
      },
    });
    expect(serializeRoute(classificationRoute)).toBe(
      '/classifications?connectionId=conn-1&snapshotId=snap-2&table=dbo.Patients&column=ssn',
    );
    expect(buildAbsoluteRouteUrl(classificationRoute)).toBe(
      `${window.location.origin}/classifications?connectionId=conn-1&snapshotId=snap-2&table=dbo.Patients&column=ssn`,
    );

    expect(
      isModifiedClick({
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
      }),
    ).toBe(false);
    expect(
      isModifiedClick({
        button: 1,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
      }),
    ).toBe(true);
    expect(
      isModifiedClick({ button: 0, metaKey: true, ctrlKey: false, shiftKey: false, altKey: false }),
    ).toBe(true);

    const policyRoute = parseRoute('/policies/', '?policyId=pol-1&table=dbo.Patients&ignored=1');
    expect(policyRoute).toEqual({
      screen: 'policies',
      params: { policyId: 'pol-1', table: 'dbo.Patients' },
    });
    expect(serializeRoute(policyRoute)).toBe('/policies?policyId=pol-1&table=dbo.Patients');

    const approvalsRoute = parseRoute('/approvals', '?policyId=pol-1&versionId=ver-2');
    expect(serializeRoute(approvalsRoute)).toBe('/approvals?policyId=pol-1&versionId=ver-2');

    const pipelinesRoute = parseRoute('/pipelines', '?runId=run-99');
    expect(serializeRoute(pipelinesRoute)).toBe('/pipelines?runId=run-99');

    const usersRoute = parseRoute('/users', '?tab=roles&roleId=role-1');
    expect(usersRoute).toEqual({
      screen: 'users',
      params: { tab: 'roles', roleId: 'role-1' },
    });
    expect(parseRoute('/users', '?tab=invalid')).toEqual({ screen: 'users', params: {} });
    expect(parseRoute('/users', '?tab=pqc')).toEqual({ screen: 'security', params: {} });

    const securityRoute = parseRoute('/security', '');
    expect(securityRoute).toEqual({ screen: 'security', params: {} });
    expect(serializeRoute(securityRoute)).toBe('/security');
  });

  it('respects initialScreen when browser URL is root without query params', () => {
    window.history.replaceState(null, '', '/');
    expect(resolveInitialRoute('policies')).toEqual({ screen: 'policies', params: {} });

    window.history.replaceState(null, '', '/approvals?policyId=pol-1&versionId=ver-4');
    expect(resolveInitialRoute('connections')).toEqual({
      screen: 'approvals',
      params: { policyId: 'pol-1', versionId: 'ver-4' },
    });
  });

  it('compares routes accurately', () => {
    expect(
      routesEqual(
        { screen: 'policies', params: { policyId: 'p1', table: 'dbo.Patients' } },
        { screen: 'policies', params: { table: 'dbo.Patients', policyId: 'p1' } },
      ),
    ).toBe(true);
    expect(
      routesEqual(
        { screen: 'policies', params: { policyId: 'p1' } },
        { screen: 'policies', params: { policyId: 'p2' } },
      ),
    ).toBe(false);
  });

  it('maps RealtimeEvent payloads to deep-link routes', () => {
    expect(
      routeFromRealtimeEvent(
        makeEvent({
          kind: 'policy_version_submitted',
          screen: 'approvals',
          resource_kind: 'policy_version',
          resource_id: 'ver-4',
          parent_id: 'pol-1',
        }),
      ),
    ).toEqual({
      screen: 'approvals',
      params: { policyId: 'pol-1', versionId: 'ver-4' },
    });

    expect(
      routeFromRealtimeEvent(
        makeEvent({
          kind: 'policy_version_created',
          screen: 'policies',
          resource_kind: 'policy_version',
          resource_id: 'ver-4',
          parent_id: 'pol-1',
        }),
      ),
    ).toEqual({
      screen: 'policies',
      params: { policyId: 'pol-1' },
    });

    expect(
      routeFromRealtimeEvent(
        makeEvent({
          kind: 'run_started',
          screen: 'pipelines',
          resource_kind: 'run',
          resource_id: 'run-77',
          parent_id: 'pipe-1',
        }),
      ),
    ).toEqual({
      screen: 'pipelines',
      params: { runId: 'run-77', pipelineId: 'pipe-1' },
    });

    expect(
      routeFromRealtimeEvent(
        makeEvent({
          kind: 'pqc_keys_rotated',
          screen: 'users',
          resource_kind: 'pqc_key',
          resource_id: 'kem-2',
          parent_id: null,
        }),
      ),
    ).toEqual({
      screen: 'security',
      params: {},
    });

    expect(
      routeFromRealtimeEvent(
        makeEvent({
          screen: 'nonexistent',
        }),
      ),
    ).toBeNull();
  });
});
