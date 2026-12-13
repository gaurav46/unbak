import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';

export type AnnounceFn = (message: string) => void;

const noopAnnounce: AnnounceFn = () => {};

const LiveAnnouncerContext = createContext<AnnounceFn>(noopAnnounce);

/**
 * Mounts a single persistent visually hidden polite live region (`role="status"`,
 * `aria-live="polite"`, `aria-atomic="true"`) for the lifetime of the application.
 *
 * Repeated identical announcements alternate a trailing non-breaking space so
 * screen readers detect a text mutation and re-announce the status message.
 */
export function LiveAnnouncerProvider({ children }: { children: ReactNode }) {
  const [announcement, setAnnouncement] = useState('');

  const announce = useCallback<AnnounceFn>((rawMessage: string) => {
    const trimmed = rawMessage.trim();
    if (!trimmed) {
      setAnnouncement('');
      return;
    }
    setAnnouncement((prev) => (prev === trimmed ? `${trimmed}\u00A0` : trimmed));
  }, []);

  return (
    <LiveAnnouncerContext.Provider value={announce}>
      {children}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="live-announcer"
        className="sr-only"
      >
        {announcement}
      </div>
    </LiveAnnouncerContext.Provider>
  );
}

/**
 * Returns a stable function to politely announce status messages to assistive technology.
 * Falls back to a safe no-op when called outside `LiveAnnouncerProvider`.
 */
export function useLiveAnnounce(): AnnounceFn {
  return useContext(LiveAnnouncerContext);
}
