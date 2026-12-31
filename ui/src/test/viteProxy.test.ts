/**
 * Verifies Vite dev server proxy rules for `/api` and `/scim`, including default
 * target fallback and `VITE_API_PROXY_*` environment variable overrides.
 */
import type { ProxyOptions, UserConfig } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';

const ORIGINAL_TARGET = process.env.VITE_API_PROXY_TARGET;
const ORIGINAL_CHANGE_ORIGIN = process.env.VITE_API_PROXY_CHANGE_ORIGIN;

function restoreEnv(): void {
  if (ORIGINAL_TARGET === undefined) {
    delete process.env.VITE_API_PROXY_TARGET;
  } else {
    process.env.VITE_API_PROXY_TARGET = ORIGINAL_TARGET;
  }
  if (ORIGINAL_CHANGE_ORIGIN === undefined) {
    delete process.env.VITE_API_PROXY_CHANGE_ORIGIN;
  } else {
    process.env.VITE_API_PROXY_CHANGE_ORIGIN = ORIGINAL_CHANGE_ORIGIN;
  }
}

async function loadViteConfig(env: {
  target?: string;
  changeOrigin?: string;
}): Promise<UserConfig> {
  vi.resetModules();
  if (env.target === undefined) {
    delete process.env.VITE_API_PROXY_TARGET;
  } else {
    process.env.VITE_API_PROXY_TARGET = env.target;
  }
  if (env.changeOrigin === undefined) {
    delete process.env.VITE_API_PROXY_CHANGE_ORIGIN;
  } else {
    process.env.VITE_API_PROXY_CHANGE_ORIGIN = env.changeOrigin;
  }
  const mod = await import('../../vite.config');
  return mod.default;
}

function getProxyRule(config: UserConfig, prefix: string): ProxyOptions {
  const proxy = config.server?.proxy;
  expect(proxy).toBeDefined();
  const rule = proxy?.[prefix];
  expect(rule).toBeDefined();
  expect(typeof rule).toBe('object');
  if (typeof rule !== 'object' || rule === null) {
    throw new Error(`Expected proxy rule object for ${prefix}`);
  }
  return rule;
}

describe('vite dev server proxy config', () => {
  afterEach(() => {
    restoreEnv();
    vi.resetModules();
  });

  it('defaults /api and /scim to http://localhost:8080 with changeOrigin disabled', async () => {
    const config = await loadViteConfig({});
    const apiRule = getProxyRule(config, '/api');
    const scimRule = getProxyRule(config, '/scim');

    expect(apiRule).toEqual({
      target: 'http://localhost:8080',
      changeOrigin: false,
      ws: true,
    });
    expect(scimRule).toEqual({
      target: 'http://localhost:8080',
      changeOrigin: false,
    });
    expect(scimRule.ws).toBeUndefined();
  });

  it('forwards both /api and /scim to VITE_API_PROXY_TARGET when set', async () => {
    const config = await loadViteConfig({
      target: 'http://unbak-server:8080',
    });
    const apiRule = getProxyRule(config, '/api');
    const scimRule = getProxyRule(config, '/scim');

    expect(apiRule.target).toBe('http://unbak-server:8080');
    expect(apiRule.changeOrigin).toBe(false);
    expect(apiRule.ws).toBe(true);

    expect(scimRule.target).toBe('http://unbak-server:8080');
    expect(scimRule.changeOrigin).toBe(false);
    expect(scimRule.ws).toBeUndefined();
  });

  it('enables changeOrigin on both /api and /scim only when VITE_API_PROXY_CHANGE_ORIGIN is true', async () => {
    const enabledConfig = await loadViteConfig({
      target: 'https://unbak.example.com',
      changeOrigin: 'true',
    });
    expect(getProxyRule(enabledConfig, '/api')).toEqual({
      target: 'https://unbak.example.com',
      changeOrigin: true,
      ws: true,
    });
    expect(getProxyRule(enabledConfig, '/scim')).toEqual({
      target: 'https://unbak.example.com',
      changeOrigin: true,
    });

    const disabledConfig = await loadViteConfig({
      target: 'https://unbak.example.com',
      changeOrigin: 'false',
    });
    expect(getProxyRule(disabledConfig, '/api').changeOrigin).toBe(false);
    expect(getProxyRule(disabledConfig, '/scim').changeOrigin).toBe(false);
  });
});
