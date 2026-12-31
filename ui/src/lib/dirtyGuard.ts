import type { ReactNode } from 'react';

export interface WorkspaceDirtyGuard {
  /** Dialog heading, e.g. "Unsaved policy changes" or "Unsaved role changes". */
  title: string;
  /** Dialog body copy describing the active entity with unsaved edits. */
  description: ReactNode;
  /** Label for the discard-and-continue action. Defaults to "Discard changes". */
  discardLabel?: string;
  /** Label for the primary save-and-continue action. Defaults to "Save & continue". */
  saveLabel?: string;
  /** Whether the active form can currently be saved. Defaults to true. */
  canSave?: boolean;
  /** Optional explanation displayed when saving is currently disabled. */
  saveDisabledReason?: string;
  /** Discard local unsaved changes before continuing navigation. */
  discard: () => void;
  /** Persist local changes before continuing navigation. Throw on validation/API error. */
  save: () => Promise<void>;
}

interface RequestNavigationOptions {
  /** Optional callback invoked when the user chooses Stay or dismisses the unsaved-changes dialog. */
  onCancel?: () => void;
}

export type RegisterDirtyGuard = (guard: WorkspaceDirtyGuard | null) => void;
export type RequestNavigation = (action: () => void, options?: RequestNavigationOptions) => boolean;
export type RequestWorkspaceSwitch = (workspaceId: string) => Promise<boolean>;

export function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setB = new Set(b);
  return a.every((item) => setB.has(item));
}
