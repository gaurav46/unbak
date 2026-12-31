import type { RealtimeEvent } from '../api/types';
import type { ScreenId } from './screenMeta';

export type AccessTab = 'users' | 'groups' | 'roles' | 'applications' | 'scim' | 'workspaces';
export type CatalogView = 'tree' | 'changes';
export type ClassificationTab = 'queue' | 'rules';
export type KeysTab = 'secrets' | 'pqc';
export type SystemTab = 'status' | 'settings';
export type PolicyPanel = 'recommendations';
export type KeysUnusedParam = 'true';
export type WorkspaceOpenCreateParam = 'true';
export type PipelineWizardParam = 'setup';
export type PipelineWizardStepParam = '1' | '2' | '3' | '4' | '5';

const MAX_ROUTE_PARAM_LENGTH = 256;

interface RouteParams {
  connectionId?: string;
  sinkId?: string;
  snapshotId?: string;
  policyId?: string;
  presetId?: string;
  versionId?: string;
  version?: string;
  table?: string;
  column?: string;
  runId?: string;
  pipelineId?: string;
  secretId?: string;
  purpose?: string;
  unused?: KeysUnusedParam;
  userId?: string;
  groupId?: string;
  roleId?: string;
  openCreate?: WorkspaceOpenCreateParam;
  tab?: AccessTab | ClassificationTab | KeysTab | SystemTab;
  view?: CatalogView;
  panel?: PolicyPanel;
  wizard?: PipelineWizardParam;
  step?: PipelineWizardStepParam;
}

export type RouteParamsPatch = {
  [K in keyof RouteParams]?: RouteParams[K] | null | undefined;
};

export type RouteHistoryMode = 'push' | 'replace';

export type RouteTransitionKind = 'screen' | 'detail' | 'tab' | 'filter' | 'clear';

const DEFAULT_HISTORY_MODE_BY_TRANSITION: Record<RouteTransitionKind, RouteHistoryMode> = {
  screen: 'push',
  detail: 'push',
  tab: 'replace',
  filter: 'replace',
  clear: 'replace',
};

export interface AppRoute {
  screen: ScreenId;
  params: RouteParams;
}

export type PublicAuthRoute =
  | { kind: 'invite'; token: string }
  | { kind: 'password-reset'; token: string }
  | {
      kind: 'oidc-callback';
      code: string | null;
      returnTo: string | null;
      errorCode: string | null;
      error: string | null;
    }
  | null;

function sanitizeRelativeReturnTo(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 512 ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/auth/') ||
    trimmed.includes('\\') ||
    hasControlChars(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

/**
 * Parse a public unauthenticated auth pathname (`/invite/:token`, `/reset-password/:token`,
 * or `/auth/oidc/callback`). Returns `null` for all workspace and root paths.
 */
export function parsePublicAuthRoute(pathname: string, search = ''): PublicAuthRoute {
  const inviteMatch = /^\/invite\/([^/]+)\/?$/.exec(pathname);
  if (inviteMatch?.[1]) {
    try {
      return { kind: 'invite', token: decodeURIComponent(inviteMatch[1]) };
    } catch {
      return { kind: 'invite', token: inviteMatch[1] };
    }
  }
  const resetMatch = /^\/reset-password\/([^/]+)\/?$/.exec(pathname);
  if (resetMatch?.[1]) {
    try {
      return { kind: 'password-reset', token: decodeURIComponent(resetMatch[1]) };
    } catch {
      return { kind: 'password-reset', token: resetMatch[1] };
    }
  }
  if (/^\/auth\/oidc\/callback\/?$/.test(pathname)) {
    const params = new URLSearchParams(search);
    const code = params.get('code')?.trim() || null;
    const returnTo = sanitizeRelativeReturnTo(params.get('return_to'));
    const errorCode = params.get('error_code')?.trim() || null;
    const error = params.get('error')?.trim() || null;
    return { kind: 'oidc-callback', code, returnTo, errorCode, error };
  }
  return null;
}

const SCREEN_PATHS: Record<ScreenId, string> = {
  connections: '/connections',
  catalog: '/catalog',
  classifications: '/classifications',
  policies: '/policies',
  presets: '/presets',
  approvals: '/approvals',
  pipelines: '/pipelines',
  usage: '/usage',
  keys: '/keys',
  users: '/users',
  alerts: '/alerts',
  security: '/security',
  system: '/system',
  account: '/account',
};

const PATH_TO_SCREEN: Record<string, ScreenId> = {
  '/connections': 'connections',
  '/catalog': 'catalog',
  '/classifications': 'classifications',
  '/policies': 'policies',
  '/presets': 'presets',
  '/approvals': 'approvals',
  '/pipelines': 'pipelines',
  '/usage': 'usage',
  '/keys': 'keys',
  '/users': 'users',
  '/alerts': 'alerts',
  '/security': 'security',
  '/audit': 'security',
  '/system': 'system',
  '/account': 'account',
};

const ALLOWED_PARAMS_BY_SCREEN: Record<ScreenId, readonly (keyof RouteParams)[]> = {
  connections: ['connectionId', 'sinkId'],
  catalog: ['connectionId', 'snapshotId', 'table', 'view'],
  classifications: ['tab', 'connectionId', 'snapshotId', 'table', 'column'],
  policies: ['policyId', 'table', 'panel'],
  presets: ['presetId'],
  approvals: ['policyId', 'versionId'],
  pipelines: [
    'runId',
    'pipelineId',
    'policyId',
    'wizard',
    'step',
    'connectionId',
    'sinkId',
    'snapshotId',
    'version',
  ],
  usage: ['pipelineId', 'connectionId', 'sinkId'],
  keys: ['tab', 'secretId', 'purpose', 'unused'],
  users: ['tab', 'userId', 'groupId', 'roleId', 'openCreate'],
  alerts: [],
  security: [],
  system: ['tab'],
  account: [],
};

const VALID_SCREENS = new Set<ScreenId>([
  'connections',
  'catalog',
  'classifications',
  'policies',
  'presets',
  'approvals',
  'pipelines',
  'usage',
  'keys',
  'users',
  'alerts',
  'security',
  'system',
  'account',
]);

const VALID_ACCESS_TABS = new Set<AccessTab>([
  'users',
  'groups',
  'roles',
  'applications',
  'scim',
  'workspaces',
]);
const VALID_CLASSIFICATION_TABS = new Set<ClassificationTab>(['queue', 'rules']);
const VALID_KEYS_TABS = new Set<KeysTab>(['secrets', 'pqc']);
const VALID_SYSTEM_TABS = new Set<SystemTab>(['status', 'settings']);
const VALID_CATALOG_VIEWS = new Set<CatalogView>(['tree', 'changes']);
const VALID_POLICY_PANELS = new Set<PolicyPanel>(['recommendations']);
const VALID_KEYS_UNUSED = new Set<KeysUnusedParam>(['true']);
const VALID_WORKSPACE_OPEN_CREATE = new Set<WorkspaceOpenCreateParam>(['true']);
const VALID_PIPELINE_WIZARDS = new Set<PipelineWizardParam>(['setup']);
const VALID_PIPELINE_WIZARD_STEPS = new Set<PipelineWizardStepParam>(['1', '2', '3', '4', '5']);

export function isScreenId(value: string): value is ScreenId {
  return VALID_SCREENS.has(value as ScreenId);
}

function normalizePathname(pathname: string): string {
  const trimmed = pathname.trim();
  if (!trimmed || trimmed === '/') return '/';
  const withoutTrailing = trimmed.replace(/\/+$/, '');
  return withoutTrailing.startsWith('/') ? withoutTrailing : `/${withoutTrailing}`;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function cleanParam(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  if (hasControlChars(value)) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ROUTE_PARAM_LENGTH) return undefined;
  return trimmed;
}

function setValidatedParam(
  screen: ScreenId,
  params: RouteParams,
  key: keyof RouteParams,
  rawValue: string | null | undefined,
): void {
  const raw = cleanParam(rawValue);
  if (!raw) return;
  if (key === 'tab') {
    if (screen === 'users' && VALID_ACCESS_TABS.has(raw as AccessTab)) {
      params.tab = raw as AccessTab;
    } else if (
      screen === 'classifications' &&
      VALID_CLASSIFICATION_TABS.has(raw as ClassificationTab)
    ) {
      params.tab = raw as ClassificationTab;
    } else if (screen === 'keys' && VALID_KEYS_TABS.has(raw as KeysTab)) {
      params.tab = raw as KeysTab;
    } else if (screen === 'system' && VALID_SYSTEM_TABS.has(raw as SystemTab)) {
      params.tab = raw as SystemTab;
    }
  } else if (key === 'view') {
    if (VALID_CATALOG_VIEWS.has(raw as CatalogView)) {
      params.view = raw as CatalogView;
    }
  } else if (key === 'panel') {
    if (VALID_POLICY_PANELS.has(raw as PolicyPanel)) {
      params.panel = raw as PolicyPanel;
    }
  } else if (key === 'unused') {
    if (VALID_KEYS_UNUSED.has(raw as KeysUnusedParam)) {
      params.unused = raw as KeysUnusedParam;
    }
  } else if (key === 'openCreate') {
    if (screen === 'users' && VALID_WORKSPACE_OPEN_CREATE.has(raw as WorkspaceOpenCreateParam)) {
      params.openCreate = raw as WorkspaceOpenCreateParam;
    }
  } else if (key === 'wizard') {
    if (VALID_PIPELINE_WIZARDS.has(raw as PipelineWizardParam)) {
      params.wizard = raw as PipelineWizardParam;
    }
  } else if (key === 'step') {
    if (VALID_PIPELINE_WIZARD_STEPS.has(raw as PipelineWizardStepParam)) {
      params.step = raw as PipelineWizardStepParam;
    }
  } else if (key === 'version') {
    if (/^[1-9]\d*$/.test(raw)) {
      params.version = raw;
    }
  } else {
    params[key] = raw;
  }
}

/**
 * Parse a browser pathname and query string into a typed {@link AppRoute}.
 * Unknown paths safely fall back to `fallbackScreen` (default `'connections'`).
 */
export function parseRoute(
  pathname: string,
  search = '',
  fallbackScreen: ScreenId = 'connections',
): AppRoute {
  const normalized = normalizePathname(pathname);
  const screen = Object.hasOwn(PATH_TO_SCREEN, normalized)
    ? (PATH_TO_SCREEN[normalized] ?? fallbackScreen)
    : fallbackScreen;
  const searchParams = new URLSearchParams(search);
  const rawTab = cleanParam(searchParams.get('tab'));
  if (screen === 'users' && rawTab === 'pqc') {
    return { screen: 'keys', params: { tab: 'pqc' } };
  }
  if (screen === 'security') {
    if (rawTab === 'pqc') {
      return { screen: 'keys', params: { tab: 'pqc' } };
    }
    if (rawTab === 'notifications') {
      return { screen: 'alerts', params: {} };
    }
    if (rawTab === 'system') {
      return { screen: 'system', params: {} };
    }
  }
  const params: RouteParams = {};

  for (const key of ALLOWED_PARAMS_BY_SCREEN[screen]) {
    setValidatedParam(screen, params, key, searchParams.get(key));
  }

  return { screen, params };
}

/**
 * Merge partial query parameter updates into the active route's params, deleting keys set to
 * `null` or `undefined` and enforcing `ALLOWED_PARAMS_BY_SCREEN` plus per-screen validation.
 */
export function patchRouteParams(route: AppRoute, patch: RouteParamsPatch): AppRoute {
  const nextParams: RouteParams = {};

  for (const key of ALLOWED_PARAMS_BY_SCREEN[route.screen]) {
    if (Object.hasOwn(patch, key)) {
      const nextValue = patch[key];
      if (nextValue !== null && nextValue !== undefined) {
        setValidatedParam(route.screen, nextParams, key, nextValue);
      }
    } else {
      setValidatedParam(route.screen, nextParams, key, route.params[key]);
    }
  }

  return { screen: route.screen, params: nextParams };
}

/**
 * Resolve browser history semantics (`push` vs `replace`) for a route transition.
 * Cross-screen navigation and primary detail transitions default to `push`, while in-screen tab
 * toggles, filter changes, and deep-link clears default to `replace`.
 */
export function resolveHistoryMode(
  current: AppRoute,
  next: AppRoute,
  transition: RouteTransitionKind = current.screen === next.screen ? 'filter' : 'screen',
  override?: RouteHistoryMode,
): RouteHistoryMode {
  if (override) return override;
  if (current.screen !== next.screen) {
    return DEFAULT_HISTORY_MODE_BY_TRANSITION.screen;
  }
  return DEFAULT_HISTORY_MODE_BY_TRANSITION[transition];
}

/**
 * Resolve the initial route on mount. Preserves `AppProps.initialScreen` for unit tests when no
 * explicit browser path or query string is set (i.e. `window.location` is `/`).
 */
export function resolveInitialRoute(initialScreen: ScreenId): AppRoute {
  if (typeof window === 'undefined') {
    return { screen: initialScreen, params: {} };
  }
  const normalized = normalizePathname(window.location.pathname);
  const search = window.location.search ?? '';
  if (normalized === '/' && !search) {
    return { screen: initialScreen, params: {} };
  }
  return parseRoute(normalized, search, initialScreen);
}

/**
 * Serialize a typed {@link AppRoute} to a clean path + query string (only opaque IDs, never
 * sensitive values).
 */
export function serializeRoute(route: AppRoute): string {
  const path = SCREEN_PATHS[route.screen];
  const searchParams = new URLSearchParams();

  for (const key of ALLOWED_PARAMS_BY_SCREEN[route.screen]) {
    const value = cleanParam(route.params[key]);
    if (value) {
      searchParams.set(key, value);
    }
  }

  const query = searchParams.toString();
  return query ? `${path}?${query}` : path;
}

export function routesEqual(a: AppRoute, b: AppRoute): boolean {
  if (a.screen !== b.screen) return false;
  return serializeRoute(a) === serializeRoute(b);
}

/**
 * Build a shareable absolute URL for a typed {@link AppRoute}.
 */
export function buildAbsoluteRouteUrl(route: AppRoute): string {
  const relative = serializeRoute(route);
  if (typeof window === 'undefined' || !window.location?.origin) {
    return relative;
  }
  return new URL(relative, window.location.origin).toString();
}

/**
 * Returns true when an anchor click uses a non-primary button or modifier key so the browser
 * handles new-tab/new-window navigation natively.
 */
export function isModifiedClick(event: {
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}): boolean {
  return event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
}

/**
 * Build a deep-link {@link AppRoute} from a server-pushed {@link RealtimeEvent}, preferring typed
 * `event.route_context` metadata before falling back to safe legacy `resource_id`/`parent_id`
 * mappings.
 */
export function routeFromRealtimeEvent(event: RealtimeEvent): AppRoute | null {
  if (!isScreenId(event.screen)) return null;
  const screen = event.screen;
  const resourceId = cleanParam(event.resource_id);
  const parentId = cleanParam(event.parent_id);
  const ctx = event.route_context ?? undefined;
  const ctxConnectionId = cleanParam(ctx?.connection_id);
  const ctxSnapshotId = cleanParam(ctx?.snapshot_id);
  const ctxTable = cleanParam(ctx?.table);
  const ctxColumn = cleanParam(ctx?.column);

  switch (screen) {
    case 'connections':
      if (ctxConnectionId) {
        return { screen: 'connections', params: { connectionId: ctxConnectionId } };
      }
      if (
        (event.kind === 'snapshot_discovered' || event.kind === 'discovery_job_updated') &&
        parentId
      ) {
        return { screen: 'connections', params: { connectionId: parentId } };
      }
      if (event.kind === 'connection_created' && resourceId) {
        return { screen: 'connections', params: { connectionId: resourceId } };
      }
      return { screen: 'connections', params: {} };

    case 'catalog': {
      if (event.kind === 'catalog_doc_updated' || event.resource_kind === 'doc') {
        const table = ctxTable ?? parentId;
        return {
          screen: 'catalog',
          params: {
            ...(ctxConnectionId ? { connectionId: ctxConnectionId } : {}),
            ...(ctxSnapshotId ? { snapshotId: ctxSnapshotId } : {}),
            ...(table ? { table } : {}),
          },
        };
      }
      const isSchemaDriftEvent =
        event.kind === 'schema_drift_detected' ||
        event.kind === 'schema_drift_breaking' ||
        event.kind === 'schema_drift_non_breaking';
      const isSnapshotEvent = isSchemaDriftEvent || event.resource_kind === 'snapshot';
      const connectionId = ctxConnectionId ?? (isSnapshotEvent ? parentId : undefined);
      const snapshotId = ctxSnapshotId ?? (isSnapshotEvent ? resourceId : undefined);
      return {
        screen: 'catalog',
        params: {
          ...(connectionId ? { connectionId } : {}),
          ...(snapshotId ? { snapshotId } : {}),
          ...(ctxTable ? { table: ctxTable } : {}),
          ...(isSchemaDriftEvent ? { view: 'changes' as const } : {}),
        },
      };
    }

    case 'classifications':
      if (
        event.kind === 'classification_rule_pack_created' ||
        event.kind === 'classification_rule_pack_updated' ||
        event.kind === 'classification_rule_pack_deleted' ||
        event.resource_kind === 'classification_rule_pack'
      ) {
        return {
          screen: 'classifications',
          params: { tab: 'rules' },
        };
      }
      return {
        screen: 'classifications',
        params: {
          ...(ctxConnectionId ? { connectionId: ctxConnectionId } : {}),
          ...(ctxSnapshotId ? { snapshotId: ctxSnapshotId } : {}),
          ...(ctxTable ? { table: ctxTable } : {}),
          ...(ctxColumn ? { column: ctxColumn } : {}),
        },
      };

    case 'policies': {
      const policyId =
        event.kind === 'policy_created' ||
        event.kind === 'policy_updated' ||
        event.kind === 'policy_archived' ||
        event.kind === 'policy_restored' ||
        event.resource_kind === 'policy'
          ? resourceId
          : (parentId ?? resourceId);
      return {
        screen: 'policies',
        params: {
          ...(policyId ? { policyId } : {}),
        },
      };
    }

    case 'presets':
      return {
        screen: 'presets',
        params: {
          ...(resourceId ? { presetId: resourceId } : {}),
        },
      };

    case 'approvals':
      return {
        screen: 'approvals',
        params: {
          ...(parentId ? { policyId: parentId } : {}),
          ...(resourceId ? { versionId: resourceId } : {}),
        },
      };

    case 'pipelines':
      if (
        event.kind === 'pipeline_created' ||
        event.kind === 'pipeline_updated' ||
        event.resource_kind === 'pipeline'
      ) {
        return {
          screen: 'pipelines',
          params: {
            ...(resourceId ? { pipelineId: resourceId } : {}),
          },
        };
      }
      return {
        screen: 'pipelines',
        params: {
          ...(resourceId ? { runId: resourceId } : {}),
          ...(parentId ? { pipelineId: parentId } : {}),
        },
      };

    case 'keys':
      if (event.kind === 'pqc_keys_rotated' || event.resource_kind === 'pqc_key') {
        return { screen: 'keys', params: { tab: 'pqc' } };
      }
      return {
        screen: 'keys',
        params: {
          ...(resourceId ? { secretId: resourceId } : {}),
        },
      };

    case 'users':
      if (
        event.kind === 'workspace_created' ||
        event.kind === 'workspace_updated' ||
        event.kind === 'workspace_membership_updated' ||
        event.resource_kind === 'workspace'
      ) {
        return {
          screen: 'users',
          params: { tab: 'workspaces' },
        };
      }
      if (
        event.kind === 'group_created' ||
        event.kind === 'group_updated' ||
        event.kind === 'group_deleted' ||
        event.resource_kind === 'group'
      ) {
        return {
          screen: 'users',
          params: { tab: 'groups', ...(resourceId ? { groupId: resourceId } : {}) },
        };
      }
      if (
        event.kind === 'role_created' ||
        event.kind === 'role_updated' ||
        event.kind === 'role_deleted' ||
        event.resource_kind === 'role'
      ) {
        return {
          screen: 'users',
          params: { tab: 'roles', ...(resourceId ? { roleId: resourceId } : {}) },
        };
      }
      if (event.kind === 'pqc_keys_rotated' || event.resource_kind === 'pqc_key') {
        return { screen: 'keys', params: { tab: 'pqc' } };
      }
      return {
        screen: 'users',
        params: { tab: 'users', ...(resourceId ? { userId: resourceId } : {}) },
      };

    case 'alerts':
      return { screen: 'alerts', params: {} };

    case 'system':
      return { screen: 'system', params: {} };

    case 'usage':
      return { screen: 'usage', params: {} };

    case 'security':
      if (event.kind === 'pqc_keys_rotated' || event.resource_kind === 'pqc_key') {
        return { screen: 'keys', params: { tab: 'pqc' } };
      }
      if (event.kind === 'worker_fleet_updated' || event.resource_kind === 'worker') {
        return { screen: 'system', params: {} };
      }
      if (
        event.kind === 'notification_channel_created' ||
        event.kind === 'notification_channel_updated' ||
        event.kind === 'notification_channel_deleted' ||
        event.kind === 'notification_delivery_recorded' ||
        event.resource_kind === 'notification_channel' ||
        event.resource_kind === 'notification_delivery'
      ) {
        return { screen: 'alerts', params: {} };
      }
      return { screen: 'security', params: {} };

    case 'account':
      return { screen: 'account', params: {} };
  }
}
