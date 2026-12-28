import { useCallback, useSyncExternalStore } from 'react';

export type SourceConnectorKind = 'mssql-bak' | 'postgres';
export type SinkConnectorKind = 'clickhouse' | 'iceberg';
export type ConnectorGuideKind = SourceConnectorKind | SinkConnectorKind;

export type GuideSectionId = 'prerequisites' | 'permissions' | 'tls' | 'ssh' | 'network' | 'errors';

const GUIDE_SECTION_IDS: ReadonlySet<string> = new Set<GuideSectionId>([
  'prerequisites',
  'permissions',
  'tls',
  'ssh',
  'network',
  'errors',
]);

export function isGuideSectionId(value: unknown): value is GuideSectionId {
  return typeof value === 'string' && GUIDE_SECTION_IDS.has(value);
}

export function resolveConnectorGuideKind(
  kind: string,
  fallback: ConnectorGuideKind,
): ConnectorGuideKind {
  switch (kind) {
    case 'mssql-bak':
    case 'postgres':
    case 'clickhouse':
    case 'iceberg':
      return kind;
    default:
      return fallback;
  }
}

const SETUP_GUIDE_VISIBILITY_KEY = 'unbak.connectorSetupGuide.visible.v1';
const visibilityListeners = new Set<() => void>();
let memoryVisibilityOverride: boolean | null = null;

/**
 * Test-only helper to clear the in-memory fallback between test cases.
 * @testOnly
 */
export function resetGuideVisibilityFallback(): void {
  memoryVisibilityOverride = null;
}

function emitVisibilityChange(): void {
  for (const listener of visibilityListeners) {
    listener();
  }
}

function subscribeGuideVisibility(listener: () => void): () => void {
  visibilityListeners.add(listener);
  const handleStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === SETUP_GUIDE_VISIBILITY_KEY) {
      memoryVisibilityOverride = null;
      listener();
    }
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', handleStorage);
  }
  return () => {
    visibilityListeners.delete(listener);
    if (typeof window !== 'undefined') {
      window.removeEventListener('storage', handleStorage);
    }
  };
}

function readGuideVisibilitySnapshot(): boolean {
  if (memoryVisibilityOverride !== null) {
    return memoryVisibilityOverride;
  }
  try {
    const raw = window.localStorage.getItem(SETUP_GUIDE_VISIBILITY_KEY);
    if (raw === 'false') return false;
    return true;
  } catch {
    return true;
  }
}

function writeGuideVisibility(visible: boolean): void {
  try {
    window.localStorage.setItem(SETUP_GUIDE_VISIBILITY_KEY, visible ? 'true' : 'false');
    memoryVisibilityOverride = null;
  } catch {
    memoryVisibilityOverride = visible;
  }
  emitVisibilityChange();
}

export function useSetupGuideVisibility(): {
  isGuideVisible: boolean;
  toggleGuideVisibility: () => void;
} {
  const isGuideVisible = useSyncExternalStore(
    subscribeGuideVisibility,
    readGuideVisibilitySnapshot,
    () => true,
  );

  const toggleGuideVisibility = useCallback(() => {
    writeGuideVisibility(!readGuideVisibilitySnapshot());
  }, []);

  return { isGuideVisible, toggleGuideVisibility };
}
