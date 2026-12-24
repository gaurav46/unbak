import { ModalDialog, type ModalDialogProps } from './ModalDialog';

const SLIDE_OVER_BACKDROP_CLASS =
  'fixed inset-0 z-50 flex justify-end bg-scrim/40 dark:bg-scrim/60';

const SLIDE_OVER_PANEL_BASE_CLASS =
  'flex h-full w-full flex-col border-l border-outline bg-white shadow-2xl';

const DEFAULT_DRAWER_WIDTH_CLASS = 'max-w-[460px]';

export interface SlideOverDrawerProps extends Omit<
  ModalDialogProps,
  'backdropClassName' | 'className'
> {
  /** Max-width Tailwind class controlling the drawer panel width (defaults to `max-w-[460px]`). */
  widthClassName?: string;
  /** Optional additional classes merged onto the slide-over panel container. */
  panelClassName?: string;
}

/**
 * Shared right-aligned slide-over drawer shell wrapping {@link ModalDialog} with a semantic scrim
 * (`bg-scrim/40 dark:bg-scrim/60`) and consistent left-bordered panel framing.
 */
export function SlideOverDrawer({
  widthClassName = DEFAULT_DRAWER_WIDTH_CLASS,
  panelClassName,
  ...modalProps
}: SlideOverDrawerProps) {
  const resolvedPanelClassName = [SLIDE_OVER_PANEL_BASE_CLASS, widthClassName, panelClassName]
    .filter(Boolean)
    .join(' ');

  return (
    <ModalDialog
      {...modalProps}
      backdropClassName={SLIDE_OVER_BACKDROP_CLASS}
      className={resolvedPanelClassName}
    />
  );
}
