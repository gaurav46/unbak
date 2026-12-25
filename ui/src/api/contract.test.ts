/**
 * Guards against the UI drifting from the control-plane API again.
 *
 * Route, method, parameter and response types are already checked at compile time (see
 * `apiCall` in `client.ts`); these tests cover what the type checker cannot see.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { API_BASE, buildApiUrl } from './client';

const uiSrc = resolve(__dirname, '..');
const repoRoot = resolve(uiSrc, '..', '..');

function listSourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return listSourceFiles(full);
    return /\.(ts|tsx)$/.test(name) ? [full] : [];
  });
}

describe('API contract', () => {
  it('uses the spec the server publishes (docs/api/openapi.json)', () => {
    // Regenerate with:
    //   cargo run -p unbak-cli -- openapi --output ui/src/api/openapi.json
    //   (cd ui && npm run gen:api)
    const uiSpec: unknown = JSON.parse(readFileSync(join(uiSrc, 'api/openapi.json'), 'utf8'));
    const serverSpec: unknown = JSON.parse(
      readFileSync(join(repoRoot, 'docs/api/openapi.json'), 'utf8'),
    );
    expect(uiSpec).toEqual(serverSpec);
  });

  it('serves every path under API_BASE', () => {
    const spec = JSON.parse(readFileSync(join(uiSrc, 'api/openapi.json'), 'utf8')) as {
      paths: Record<string, unknown>;
    };
    const apiPaths = Object.keys(spec.paths).filter((p) => p !== '/healthz');
    expect(apiPaths.length).toBeGreaterThan(0);
    for (const path of apiPaths) {
      expect(path.startsWith(`${API_BASE}/`)).toBe(true);
    }
  });

  it('keeps the API prefix in one place (client.ts)', () => {
    const allowed = new Set(['api/client.ts', 'api/contract.test.ts', 'api/generated/schema.ts']);
    const offenders = listSourceFiles(uiSrc)
      .map((file) => relative(uiSrc, file))
      .filter((file) => !allowed.has(file))
      .filter((file) => /['"`]\/api\//.test(readFileSync(join(uiSrc, file), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('expands route templates with encoded parameters', () => {
    expect(buildApiUrl('/runs/{id}', { id: 'a b/c' })).toBe(`${API_BASE}/runs/a%20b%2Fc`);
    expect(buildApiUrl('/policies/{id}/export', { id: 'p1' }, { version: 3 })).toBe(
      `${API_BASE}/policies/p1/export?version=3`,
    );
    expect(buildApiUrl('/sinks/{id}/policy-tables', { id: 's1' })).toBe(
      `${API_BASE}/sinks/s1/policy-tables`,
    );
    expect(
      buildApiUrl('/approvals/queue', undefined, {
        show_all: true,
        include_policy_id: ['p1', 'p2'],
      }),
    ).toBe(`${API_BASE}/approvals/queue?show_all=true&include_policy_id=p1&include_policy_id=p2`);
    expect(() => buildApiUrl('/runs/{id}')).toThrow(/missing path parameter/i);
  });
});
