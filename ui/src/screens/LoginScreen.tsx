import { useState, type FormEvent } from 'react';
import { KeyRound, LogIn, Shield } from 'lucide-react';
import { errorMessage } from '../api/client';
import { usePqcKeys } from '../api/hooks';
import { ThemeSwitcher } from '../components/ThemeSwitcher';
import { useSession } from '../context/SessionContext';
import { shortFingerprint } from '../lib/pqcCommon';
import { useDocumentTitle } from '../lib/useDocumentTitle';
import { MOCK_LOGIN_HINT } from '../mocks/loginHint';

export function LoginScreen() {
  useDocumentTitle('Sign in');
  const { login, sessionEndedReason } = useSession();
  const pqcKeysQuery = usePqcKeys();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!username.trim() || !password) return;
    setPending(true);
    setError(null);
    try {
      await login(username.trim(), password);
    } catch (err) {
      setError(errorMessage(err, 'Sign-in failed.'));
      setPending(false);
    }
  };

  const kemKey = pqcKeysQuery.data?.credential_kem;

  return (
    <main className="relative min-h-screen bg-surface flex items-center justify-center px-4 py-16">
      <div className="absolute right-4 top-4">
        <ThemeSwitcher />
      </div>
      <div className="w-full max-w-sm space-y-4">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-primary-container text-on-primary-container">
            <Shield className="h-5 w-5" aria-hidden="true" />
          </div>
          <div>
            <h1 className="text-[22px] leading-7 font-medium text-slate-900">Sign in to unbak</h1>
            <p className="text-xs text-slate-500">Governance console · Post-Quantum protected</p>
          </div>
        </div>

        <section
          aria-label="Post-quantum transport status"
          className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900"
        >
          <KeyRound className="h-4 w-4 shrink-0" aria-hidden="true" />
          <div className="min-w-0">
            <div className="font-semibold">ML-KEM-768 + ML-DSA-65 active</div>
            <div className="truncate font-mono text-[11px] opacity-85">
              {kemKey
                ? `${kemKey.key_id} · ${shortFingerprint(kemKey.fingerprint_sha256)}`
                : 'Fetching NIST FIPS 203 public key…'}
            </div>
          </div>
        </section>

        {sessionEndedReason && (
          <div
            role="status"
            className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900"
          >
            {sessionEndedReason}
          </div>
        )}

        <form
          onSubmit={(e) => void handleSubmit(e)}
          aria-label="Sign in"
          className="rounded-2xl border border-slate-200 bg-white p-6 space-y-4"
        >
          <div>
            <label htmlFor="login-username" className="block text-xs font-medium text-slate-700">
              Username
            </label>
            <input
              id="login-username"
              type="text"
              autoComplete="username"
              required
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className="mt-1 w-full rounded-md border border-slate-400 px-3 py-2.5 text-sm"
            />
          </div>
          <div>
            <label htmlFor="login-password" className="block text-xs font-medium text-slate-700">
              Password
            </label>
            <input
              id="login-password"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="mt-1 w-full rounded-md border border-slate-400 px-3 py-2.5 text-sm"
            />
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800"
            >
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={pending}
            className="inline-flex w-full items-center justify-center gap-2 rounded-full bg-indigo-600 px-3 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
          >
            <LogIn className="h-4 w-4" aria-hidden="true" />
            {pending ? 'Encapsulating & signing in…' : 'Sign in'}
          </button>
        </form>

        {MOCK_LOGIN_HINT && (
          <p className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-600">
            {MOCK_LOGIN_HINT}
          </p>
        )}
      </div>
    </main>
  );
}
