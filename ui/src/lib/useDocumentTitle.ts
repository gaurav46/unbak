import { useEffect } from 'react';

export const APP_TITLE_SUFFIX = 'unbak';

export function formatDocumentTitle(title: string): string {
  const trimmed = title.trim();
  return trimmed ? `${trimmed} - ${APP_TITLE_SUFFIX}` : APP_TITLE_SUFFIX;
}

/**
 * Sets `document.title` to `<title> - unbak` while mounted and restores the previous title
 * on cleanup. Passing `null` or `undefined` leaves `document.title` untouched.
 */
export function useDocumentTitle(title: string | null | undefined): void {
  useEffect(() => {
    if (!title) return;
    const previousTitle = document.title;
    document.title = formatDocumentTitle(title);
    return () => {
      document.title = previousTitle;
    };
  }, [title]);
}
