import { describe, expect, it } from 'vitest';
import type { RealtimeEvent } from '../api/types';
import {
  buildAbsoluteRouteUrl,
  isModifiedClick,
  isScreenId,
  parsePublicAuthRoute,
  parseRoute,
  patchRouteParams,
  resolveHistoryMode,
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
    expect(isScreenId('presets')).toBe(true);
    expect(isScreenId('security')).toBe(true);
    expect(isScreenId('unknown')).toBe(false);

    const presetsRoute = parseRoute('/presets', '?presetId=preset-1&ignored=1');
    expect(presetsRoute).toEqual({
      screen: 'presets',
      params: { presetId: 'preset-1' },
    });
    expect(serializeRoute(presetsRoute)).toBe('/presets?presetId=preset-1');

    expect(parseRoute('/connections', '')).toEqual({ screen: 'connections', params: {} });
    const sinkRoute = parseRoute('/connections', '?sinkId=sink-2&ignored=1');
    expect(sinkRoute).toEqual({
      screen: 'connections',
      params: { sinkId: 'sink-2' },
    });
    expect(serializeRoute(sinkRoute)).toBe('/connections?sinkId=sink-2');
    expect(parseRoute('/connections', `?sinkId=${'a'.repeat(257)}`)).toEqual({
      screen: 'connections',
      params: {},
    });
    expect(parseRoute('/connections', '?sinkId=bad%0Aid')).toEqual({
      screen: 'connections',
      params: {},
    });
    expect(parseRoute('/', '')).toEqual({ screen: 'connections', params: {} });
    expect(parseRoute('/', '', 'security')).toEqual({ screen: 'security', params: {} });
    expect(parseRoute('/', '?ignored=1', 'account')).toEqual({ screen: 'account', params: {} });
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

    const pipelinesPolicyRoute = parseRoute('/pipelines', '?policyId=pol-42');
    expect(pipelinesPolicyRoute).toEqual({
      screen: 'pipelines',
      params: { policyId: 'pol-42' },
    });
    expect(serializeRoute(pipelinesPolicyRoute)).toBe('/pipelines?policyId=pol-42');

    const usersRoute = parseRoute('/users', '?tab=roles&roleId=role-1');
    expect(usersRoute).toEqual({
      screen: 'users',
      params: { tab: 'roles', roleId: 'role-1' },
    });
    expect(parseRoute('/users', '?tab=invalid')).toEqual({ screen: 'users', params: {} });
    expect(parseRoute('/users', '?tab=pqc')).toEqual({
      screen: 'keys',
      params: { tab: 'pqc' },
    });

    const rulesRoute = parseRoute('/classifications', '?tab=rules');
    expect(rulesRoute).toEqual({
      screen: 'classifications',
      params: { tab: 'rules' },
    });
    expect(serializeRoute(rulesRoute)).toBe('/classifications?tab=rules');
    expect(parseRoute('/classifications', '?tab=roles')).toEqual({
      screen: 'classifications',
      params: {},
    });

    const securityRoute = parseRoute('/security', '');
    expect(securityRoute).toEqual({ screen: 'security', params: {} });
    expect(serializeRoute(securityRoute)).toBe('/security');
    expect(parseRoute('/audit', '')).toEqual({ screen: 'security', params: {} });

    // Legacy Security & Audit tab URLs redirect to their dedicated destinations.
    expect(parseRoute('/security', '?tab=notifications')).toEqual({
      screen: 'alerts',
      params: {},
    });
    expect(parseRoute('/security', '?tab=system')).toEqual({
      screen: 'system',
      params: {},
    });
    expect(parseRoute('/security', '?tab=pqc')).toEqual({
      screen: 'keys',
      params: { tab: 'pqc' },
    });
    expect(parseRoute('/security', '?tab=invalid')).toEqual({ screen: 'security', params: {} });

    expect(parseRoute('/alerts', '')).toEqual({ screen: 'alerts', params: {} });
    expect(serializeRoute({ screen: 'alerts', params: {} })).toBe('/alerts');
    expect(parseRoute('/system', '')).toEqual({ screen: 'system', params: {} });
    expect(serializeRoute({ screen: 'system', params: {} })).toBe('/system');

    const keysPqcRoute = parseRoute('/keys', '?tab=pqc');
    expect(keysPqcRoute).toEqual({ screen: 'keys', params: { tab: 'pqc' } });
    expect(serializeRoute(keysPqcRoute)).toBe('/keys?tab=pqc');
    expect(parseRoute('/keys', '?tab=invalid')).toEqual({ screen: 'keys', params: {} });

    const keysRoute = parseRoute(
      '/keys',
      '?secretId=sec-1&purpose=tokenization&unused=true&ignored=1',
    );
    expect(keysRoute).toEqual({
      screen: 'keys',
      params: { secretId: 'sec-1', purpose: 'tokenization', unused: 'true' },
    });
    expect(serializeRoute(keysRoute)).toBe('/keys?secretId=sec-1&purpose=tokenization&unused=true');
    expect(parseRoute('/keys', '?unused=false&secretId=sec-2')).toEqual({
      screen: 'keys',
      params: { secretId: 'sec-2' },
    });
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
          screen: 'security',
          resource_kind: 'pqc_key',
          resource_id: 'kem-2',
          parent_id: null,
        }),
      ),
    ).toEqual({
      screen: 'keys',
      params: { tab: 'pqc' },
    });

    // Legacy pqc_keys_rotated payloads carrying screen: "users" still route to Keys -> Post-Quantum Keys.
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
      screen: 'keys',
      params: { tab: 'pqc' },
    });

    expect(
      routeFromRealtimeEvent(
        makeEvent({
          kind: 'key_rotated',
          screen: 'security',
          resource_kind: 'pqc_key',
          resource_id: 'dsa-2',
          parent_id: null,
        }),
      ),
    ).toEqual({
      screen: 'keys',
      params: { tab: 'pqc' },
    });

    expect(
      routeFromRealtimeEvent(
        makeEvent({
          kind: 'worker_fleet_updated',
          screen: 'security',
          resource_kind: 'worker_fleet',
          resource_id: 'worker-prod-east-1',
          parent_id: null,
        }),
      ),
    ).toEqual({
      screen: 'system',
      params: {},
    });

    expect(
      routeFromRealtimeEvent(
        makeEvent({
          kind: 'run_started',
          screen: 'security',
          resource_kind: 'worker',
          resource_id: 'worker-prod-east-2',
          parent_id: null,
        }),
      ),
    ).toEqual({
      screen: 'system',
      params: {},
    });

    expect(
      routeFromRealtimeEvent(
        makeEvent({
          kind: 'notification_channel_created',
          screen: 'security',
          resource_kind: 'notification_channel',
          resource_id: 'chan-1',
          parent_id: null,
        }),
      ),
    ).toEqual({
      screen: 'alerts',
      params: {},
    });

    expect(
      routeFromRealtimeEvent(
        makeEvent({
          kind: 'classification_rule_pack_created',
          screen: 'classifications',
          resource_kind: 'classification_rule_pack',
          resource_id: 'pack-1',
          parent_id: null,
        }),
      ),
    ).toEqual({
      screen: 'classifications',
      params: { tab: 'rules' },
    });

    expect(
      routeFromRealtimeEvent(
        makeEvent({
          kind: 'catalog_doc_updated',
          screen: 'catalog',
          resource_kind: 'doc',
          resource_id: 'doc-uuid-123',
          parent_id: 'dbo.Patients',
          route_context: { table: 'dbo.Patients' },
        }),
      ),
    ).toEqual({
      screen: 'catalog',
      params: { table: 'dbo.Patients' },
    });

    // Legacy catalog_doc_updated without route_context still maps table and never puts doc UUID in snapshotId.
    expect(
      routeFromRealtimeEvent(
        makeEvent({
          kind: 'catalog_doc_updated',
          screen: 'catalog',
          resource_kind: 'doc',
          resource_id: 'doc-uuid-123',
          parent_id: 'dbo.Encounters',
        }),
      ),
    ).toEqual({
      screen: 'catalog',
      params: { table: 'dbo.Encounters' },
    });

    expect(
      routeFromRealtimeEvent(
        makeEvent({
          kind: 'classification_reviewed',
          screen: 'classifications',
          resource_kind: 'classification',
          resource_id: 'cls-1',
          parent_id: 'col-uuid-999',
          route_context: { connection_id: 'conn-1', snapshot_id: 'snap-2' },
        }),
      ),
    ).toEqual({
      screen: 'classifications',
      params: { connectionId: 'conn-1', snapshotId: 'snap-2' },
    });

    expect(
      routeFromRealtimeEvent(
        makeEvent({
          kind: 'sample_unmasked',
          screen: 'classifications',
          resource_kind: 'sample',
          resource_id: 'sample-uuid-1',
          parent_id: null,
          route_context: { connection_id: 'conn-1', snapshot_id: 'snap-2' },
        }),
      ),
    ).toEqual({
      screen: 'classifications',
      params: { connectionId: 'conn-1', snapshotId: 'snap-2' },
    });

    // Legacy classification_reviewed without route_context must not put column_id (parent_id) into snapshotId.
    expect(
      routeFromRealtimeEvent(
        makeEvent({
          kind: 'classification_reviewed',
          screen: 'classifications',
          resource_kind: 'classification',
          resource_id: 'cls-1',
          parent_id: 'col-uuid-999',
        }),
      ),
    ).toEqual({
      screen: 'classifications',
      params: {},
    });

    expect(
      routeFromRealtimeEvent(
        makeEvent({
          kind: 'schema_drift_detected',
          screen: 'catalog',
          resource_kind: 'snapshot',
          resource_id: 'snap-2',
          parent_id: 'conn-1',
          route_context: { connection_id: 'conn-1', snapshot_id: 'snap-2' },
        }),
      ),
    ).toEqual({
      screen: 'catalog',
      params: { connectionId: 'conn-1', snapshotId: 'snap-2', view: 'changes' },
    });

    for (const driftKind of ['schema_drift_breaking', 'schema_drift_non_breaking'] as const) {
      expect(
        routeFromRealtimeEvent(
          makeEvent({
            kind: driftKind,
            screen: 'catalog',
            resource_kind: 'snapshot',
            resource_id: 'snap-3',
            parent_id: 'conn-2',
            route_context: { connection_id: 'conn-2', snapshot_id: 'snap-3' },
          }),
        ),
      ).toEqual({
        screen: 'catalog',
        params: { connectionId: 'conn-2', snapshotId: 'snap-3', view: 'changes' },
      });
    }

    expect(
      routeFromRealtimeEvent(
        makeEvent({
          kind: 'key_rotated',
          screen: 'keys',
          resource_kind: 'secret',
          resource_id: 'sec-token-1',
          parent_id: null,
        }),
      ),
    ).toEqual({
      screen: 'keys',
      params: { secretId: 'sec-token-1' },
    });

    expect(
      routeFromRealtimeEvent(
        makeEvent({
          kind: 'key_rotated',
          screen: 'keys',
          resource_kind: 'secret',
          resource_id: '',
          parent_id: null,
        }),
      ),
    ).toEqual({
      screen: 'keys',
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

  it('rejects unsafe paths, control characters, and overly long query parameters', () => {
    const maxLen = 'a'.repeat(256);
    const overMax = 'a'.repeat(257);

    expect(parseRoute('/policies', `?policyId=${maxLen}`)).toEqual({
      screen: 'policies',
      params: { policyId: maxLen },
    });
    expect(parseRoute('/policies', `?policyId=${overMax}`)).toEqual({
      screen: 'policies',
      params: {},
    });
    expect(serializeRoute({ screen: 'policies', params: { policyId: overMax } })).toBe('/policies');
    expect(parseRoute('/keys', `?secretId=${overMax}&purpose=bad%00val`)).toEqual({
      screen: 'keys',
      params: {},
    });

    for (const unsafePath of [
      '//evil.example/steal',
      '/\\evil.example/steal',
      'https://evil.example/approvals',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'constructor',
      '__proto__',
    ]) {
      const route = parseRoute(unsafePath, '?policyId=pol-1', 'connections');
      expect(route).toEqual({ screen: 'connections', params: {} });
      const serialized = serializeRoute(route);
      expect(serialized).toBe('/connections');
      const absolute = buildAbsoluteRouteUrl(route);
      expect(new URL(absolute).origin).toBe(window.location.origin);
      expect(new URL(absolute).pathname).toBe('/connections');
    }

    expect(parseRoute('/catalog', `?table=${'a'.repeat(300)}&view=changes`)).toEqual({
      screen: 'catalog',
      params: { view: 'changes' },
    });
    expect(parseRoute('/classifications', '?table=dbo.Patients%00evil&column=ssn%0Abar')).toEqual({
      screen: 'classifications',
      params: {},
    });
    for (const bad of [
      'pol\x00id',
      'pol\rid',
      'pol\nid',
      'pol\tid',
      'pol\x7fid',
      '\npol-1',
      'pol-1\r\n',
    ]) {
      expect(parseRoute('/policies', `?policyId=${encodeURIComponent(bad)}`)).toEqual({
        screen: 'policies',
        params: {},
      });
      expect(serializeRoute({ screen: 'policies', params: { policyId: bad } })).toBe('/policies');
    }
  });

  it('parses public invite and password-reset routes and ignores workspace paths', () => {
    expect(parsePublicAuthRoute('/invite/unbak_inv_abc')).toEqual({
      kind: 'invite',
      token: 'unbak_inv_abc',
    });
    expect(parsePublicAuthRoute('/invite/unbak_inv_abc/')).toEqual({
      kind: 'invite',
      token: 'unbak_inv_abc',
    });
    expect(parsePublicAuthRoute('/invite/token%20with%20space')).toEqual({
      kind: 'invite',
      token: 'token with space',
    });
    expect(parsePublicAuthRoute('/invite/%E0%A4%A')).toEqual({
      kind: 'invite',
      token: '%E0%A4%A',
    });

    expect(parsePublicAuthRoute('/reset-password/unbak_rst_xyz')).toEqual({
      kind: 'password-reset',
      token: 'unbak_rst_xyz',
    });
    expect(parsePublicAuthRoute('/reset-password/unbak_rst_xyz/')).toEqual({
      kind: 'password-reset',
      token: 'unbak_rst_xyz',
    });
    expect(parsePublicAuthRoute('/reset-password/token%2B1')).toEqual({
      kind: 'password-reset',
      token: 'token+1',
    });
    expect(parsePublicAuthRoute('/reset-password/%E0%A4%A')).toEqual({
      kind: 'password-reset',
      token: '%E0%A4%A',
    });

    expect(parsePublicAuthRoute('/')).toBeNull();
    expect(parsePublicAuthRoute('/connections')).toBeNull();
    expect(parsePublicAuthRoute('/invite/')).toBeNull();
    expect(parsePublicAuthRoute('/invite/a/b')).toBeNull();
    expect(parsePublicAuthRoute('/reset-password/')).toBeNull();
    expect(parsePublicAuthRoute('/reset-password/a/b')).toBeNull();
  });

  it('patches route params while preserving sibling keys, deleting null/undefined, and enforcing allowed screen params', () => {
    const pipelinesRoute = {
      screen: 'pipelines' as const,
      params: { policyId: 'pol-1', pipelineId: 'pipe-1' },
    };

    expect(patchRouteParams(pipelinesRoute, { runId: 'run-2' })).toEqual({
      screen: 'pipelines',
      params: { runId: 'run-2', pipelineId: 'pipe-1', policyId: 'pol-1' },
    });
    expect(patchRouteParams(pipelinesRoute, { policyId: null })).toEqual({
      screen: 'pipelines',
      params: { pipelineId: 'pipe-1' },
    });
    expect(patchRouteParams(pipelinesRoute, { pipelineId: undefined })).toEqual({
      screen: 'pipelines',
      params: { policyId: 'pol-1' },
    });

    // Clearing table/column on classifications preserves tab, connectionId, and snapshotId.
    const classificationRoute = {
      screen: 'classifications' as const,
      params: {
        tab: 'rules' as const,
        connectionId: 'conn-1',
        snapshotId: 'snap-2',
        table: 'dbo.Patients',
        column: 'ssn',
      },
    };
    const clearedClassification = patchRouteParams(classificationRoute, {
      table: null,
      column: null,
    });
    expect(clearedClassification).toEqual({
      screen: 'classifications',
      params: { tab: 'rules', connectionId: 'conn-1', snapshotId: 'snap-2' },
    });
    expect(serializeRoute(clearedClassification)).toBe(
      '/classifications?tab=rules&connectionId=conn-1&snapshotId=snap-2',
    );

    // Enforces ALLOWED_PARAMS_BY_SCREEN and rejects cross-screen, invalid enum, empty, and unsafe values.
    const patchedKeys = patchRouteParams(
      { screen: 'keys', params: { secretId: 'sec-1', policyId: 'disallowed' } },
      {
        purpose: 'tokenization',
        unused: 'true',
        sinkId: 'sink-disallowed',
        tab: 'roles',
      },
    );
    expect(patchedKeys).toEqual({
      screen: 'keys',
      params: { secretId: 'sec-1', purpose: 'tokenization', unused: 'true' },
    });
    expect(
      patchRouteParams(
        { screen: 'connections', params: { connectionId: 'conn-1' } },
        { connectionId: '   ', sinkId: 'bad\nid' },
      ),
    ).toEqual({
      screen: 'connections',
      params: {},
    });
  });

  it('resolves explicit history policy for cross-screen, detail, tab, filter, and clear transitions', () => {
    const connectionsRoute = { screen: 'connections' as const, params: {} };
    const keysSecretsRoute = { screen: 'keys' as const, params: {} };
    const keysPqcRoute = { screen: 'keys' as const, params: { tab: 'pqc' as const } };
    const pipelinesRoute = { screen: 'pipelines' as const, params: { policyId: 'pol-1' } };
    const pipelinesRunRoute = {
      screen: 'pipelines' as const,
      params: { policyId: 'pol-1', runId: 'run-1' },
    };

    // Cross-screen navigation always defaults to push unless explicitly overridden.
    expect(resolveHistoryMode(connectionsRoute, keysPqcRoute, 'tab')).toBe('push');
    expect(resolveHistoryMode(connectionsRoute, keysPqcRoute, 'screen')).toBe('push');
    expect(resolveHistoryMode(connectionsRoute, keysPqcRoute, 'screen', 'replace')).toBe('replace');

    // In-screen transitions follow explicit policy: detail pushes; tab, filter, clear replace.
    expect(resolveHistoryMode(pipelinesRoute, pipelinesRunRoute, 'detail')).toBe('push');
    expect(resolveHistoryMode(keysSecretsRoute, keysPqcRoute, 'tab')).toBe('replace');
    expect(resolveHistoryMode(keysPqcRoute, keysSecretsRoute, 'tab')).toBe('replace');
    expect(resolveHistoryMode(pipelinesRoute, pipelinesRunRoute, 'filter')).toBe('replace');
    expect(resolveHistoryMode(pipelinesRunRoute, pipelinesRoute, 'clear')).toBe('replace');
    expect(resolveHistoryMode(pipelinesRoute, pipelinesRunRoute, 'filter', 'push')).toBe('push');
  });

  it('validates wizard version route parameter as a strictly positive integer', () => {
    expect(parseRoute('/pipelines', '?wizard=setup&step=4&version=1')).toEqual({
      screen: 'pipelines',
      params: { wizard: 'setup', step: '4', version: '1' },
    });
    expect(parseRoute('/pipelines', '?wizard=setup&step=4&version=42')).toEqual({
      screen: 'pipelines',
      params: { wizard: 'setup', step: '4', version: '42' },
    });
    expect(parseRoute('/pipelines', '?wizard=setup&version=0')).toEqual({
      screen: 'pipelines',
      params: { wizard: 'setup' },
    });
    expect(parseRoute('/pipelines', '?wizard=setup&version=-2')).toEqual({
      screen: 'pipelines',
      params: { wizard: 'setup' },
    });
    expect(parseRoute('/pipelines', '?wizard=setup&version=01')).toEqual({
      screen: 'pipelines',
      params: { wizard: 'setup' },
    });
    expect(parseRoute('/pipelines', '?wizard=setup&version=abc')).toEqual({
      screen: 'pipelines',
      params: { wizard: 'setup' },
    });
  });
});
