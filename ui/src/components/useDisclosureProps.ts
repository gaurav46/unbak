import { useId, type AriaAttributes } from 'react';

export interface UseDisclosurePropsOptions {
  /** Whether the controlled disclosure content is currently expanded / open. */
  open: boolean;
  /**
   * Optional explicit ID for a single controlled panel.
   * When omitted, a stable ID is generated via React `useId()`.
   */
  panelId?: string;
  /**
   * Optional list of currently mounted target element IDs controlled by this trigger
   * (e.g. virtualized child rows). When provided, `aria-controls` joins the non-empty
   * IDs with spaces while `open` is true, and omits `aria-controls` (`undefined`) when
   * closed or when no target IDs are currently mounted.
   */
  controlledIds?: readonly string[];
  /** Optional `aria-haspopup` value for triggers that open a dialog, menu, or listbox. */
  hasPopup?: AriaAttributes['aria-haspopup'];
}

interface DisclosureTriggerAriaProps {
  'aria-expanded': boolean;
  'aria-controls': string | undefined;
  'aria-haspopup'?: AriaAttributes['aria-haspopup'];
}

interface DisclosurePanelAriaProps {
  id: string;
}

export interface UseDisclosurePropsResult {
  open: boolean;
  panelId: string;
  triggerProps: DisclosureTriggerAriaProps;
  panelProps: DisclosurePanelAriaProps;
}

/**
 * Lightweight hook for pure disclosure ARIA relationship wiring (WCAG 2.2 SC 4.1.2 & 1.3.1).
 *
 * Complements `useDisclosureFocus`:
 * - Use `useDisclosureFocus` when a disclosure needs Escape dismissal, initial focus movement
 *   into the panel, and focus restoration to the trigger on close.
 * - Use `useDisclosureProps` when a disclosure only needs `aria-expanded`, conditional
 *   `aria-controls` (omitted when collapsed or when no controlled target is mounted), optional
 *   `aria-haspopup`, and a matching `panelProps.id` without altering focus behavior.
 */
export function useDisclosureProps({
  open,
  panelId: explicitPanelId,
  controlledIds,
  hasPopup,
}: UseDisclosurePropsOptions): UseDisclosurePropsResult {
  const generatedId = useId();
  const panelId = explicitPanelId ?? generatedId;

  let ariaControls: string | undefined;
  if (open) {
    if (controlledIds !== undefined) {
      const mountedIds = controlledIds.map((id) => id.trim()).filter((id) => id.length > 0);
      ariaControls = mountedIds.length > 0 ? mountedIds.join(' ') : undefined;
    } else {
      const trimmedPanelId = panelId.trim();
      ariaControls = trimmedPanelId.length > 0 ? trimmedPanelId : undefined;
    }
  }

  return {
    open,
    panelId,
    triggerProps: {
      'aria-expanded': open,
      'aria-controls': ariaControls,
      ...(hasPopup !== undefined ? { 'aria-haspopup': hasPopup } : {}),
    },
    panelProps: {
      id: panelId,
    },
  };
}
