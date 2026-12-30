function normalizeSsoIssuer(issuer: string | null | undefined): string | null {
  const trimmed = issuer?.trim();
  return trimmed ? trimmed : null;
}

export function SsoBadge({ size = 'default' }: { size?: 'compact' | 'default' }) {
  return (
    <span
      className={
        size === 'compact'
          ? 'shrink-0 rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-indigo-800'
          : 'rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-xs font-semibold text-indigo-800'
      }
    >
      SSO
    </span>
  );
}

export function SsoIssuerNote({
  issuer,
  variant,
}: {
  issuer?: string | null;
  variant: 'menu' | 'card';
}) {
  const normalizedIssuer = normalizeSsoIssuer(issuer);

  if (variant === 'card') {
    if (!normalizedIssuer) {
      return null;
    }
    return (
      <p className="text-xs text-on-surface-variant wrap-anywhere">
        SSO issuer: <span className="font-mono text-on-surface">{normalizedIssuer}</span>
      </p>
    );
  }

  return (
    <p className="text-[11px] leading-snug text-on-surface-variant wrap-anywhere">
      {normalizedIssuer ? (
        <>
          Sign-in credentials are managed by your SSO identity provider (
          <span className="font-mono text-on-surface">{normalizedIssuer}</span>).
        </>
      ) : (
        'Sign-in credentials are managed by your SSO identity provider.'
      )}
    </p>
  );
}
