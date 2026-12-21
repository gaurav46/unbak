export function ScreenLoadingFallback() {
  return (
    <div
      role="status"
      aria-live="polite"
      className="flex items-center justify-center py-16 text-sm text-on-surface-variant"
    >
      Loading screen…
    </div>
  );
}
