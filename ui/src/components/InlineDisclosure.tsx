import type { ReactNode } from 'react';
import {
  useDisclosureFocus,
  type DisclosurePanelProps,
  type DisclosureTriggerProps,
  type UseDisclosureFocusOptions,
  type UseDisclosureFocusResult,
} from './useDisclosureFocus';

export {
  useDisclosureFocus,
  type DisclosurePanelProps,
  type DisclosureTriggerProps,
  type UseDisclosureFocusOptions,
  type UseDisclosureFocusResult,
};

export interface InlineDisclosureProps extends UseDisclosureFocusOptions {
  children: (disclosure: UseDisclosureFocusResult) => ReactNode;
}

/**
 * Shared inline disclosure coordinator that preserves existing header/card layouts while wiring
 * `aria-expanded`, `aria-controls`, Escape dismissal, initial control focus on open, and focus
 * restoration to the trigger on close.
 */
export function InlineDisclosure({
  open,
  onOpenChange,
  focusFirstOnOpen = true,
  fallbackFocusRef,
  children,
}: InlineDisclosureProps) {
  const disclosure = useDisclosureFocus({
    open,
    onOpenChange,
    focusFirstOnOpen,
    fallbackFocusRef,
  });
  return <>{children(disclosure)}</>;
}
