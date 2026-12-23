import { useState } from 'preact/hooks';
import {
  KEEP_SIGNED_IN_TIMEOUT_S,
  LoginError,
  SESSION_TIMEOUT_S,
  TransportError,
  getKeepSignedIn,
  login,
  setKeepSignedIn,
  type Session,
} from '../../api/ubus';
import { Banner, Button } from '../../components/ui';

export function LoginPage({ notice, onLogin }: { notice?: string | null; onLogin: (s: Session) => void }) {
  const [username, setUsername] = useState('netui');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // How long the session survives with no page polling it (a tab in the background, a computer asleep).
  const [keep, setKeep] = useState(getKeepSignedIn);

  const submit = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const s = await login(username, password, keep ? KEEP_SIGNED_IN_TIMEOUT_S : SESSION_TIMEOUT_S);
      setKeepSignedIn(keep);
      onLogin(s);
    } catch (err) {
      setError(
        err instanceof LoginError
          ? err.message
          : err instanceof TransportError
            ? 'Cannot reach the router.'
            : `Login failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      setBusy(false);
    }
  };

  const insecure = location.protocol === 'http:' && location.hostname !== 'localhost';

  return (
    <div class="flex min-h-screen items-center justify-center p-4">
      <div class="w-full max-w-[360px]">
        <div class="mb-6 flex flex-col items-center gap-3">
          <div role="img" aria-label="netui" class="brand-logo h-[114px] w-40" />
          <h1 class="text-xl font-semibold tracking-tight">Sign In to netui</h1>
        </div>
        <form onSubmit={submit} class="space-y-4 rounded-xl border border-line bg-surface p-6 shadow-pop">
          {notice && !error && (
            <Banner tone="warn" role="status">
              {notice}
            </Banner>
          )}
          {error && (
            <Banner tone="bad" role="alert">
              {error}
            </Banner>
          )}
          <label class="block space-y-1.5">
            <span class="text-muted">Username</span>
            <input
              class="input h-10"
              name="username"
              autocomplete="username"
              required
              value={username}
              onInput={(e) => setUsername(e.currentTarget.value)}
            />
          </label>
          <label class="block space-y-1.5">
            <span class="text-muted">Password</span>
            <input
              class="input h-10"
              type="password"
              name="password"
              autocomplete="current-password"
              value={password}
              onInput={(e) => setPassword(e.currentTarget.value)}
            />
          </label>
          <label class="flex cursor-pointer items-start gap-3">
            <input
              type="checkbox"
              name="keep"
              class="mt-1"
              checked={keep}
              onChange={(e) => setKeep(e.currentTarget.checked)}
              aria-describedby="keep-hint"
            />
            <span>
              <span class="block text-fg">Keep me signed in</span>
              <span id="keep-hint" class="block text-xs text-muted">
                Up to a day away. Otherwise 5 minutes.
              </span>
            </span>
          </label>
          <Button type="submit" variant="primary" disabled={busy} class="h-10 w-full">
            {busy ? 'Signing In…' : 'Sign In'}
          </Button>
        </form>
        {insecure && (
          <p class="mt-4 text-center text-xs text-muted">
            Not encrypted: the session token travels in the clear. Serve netui over HTTPS.
          </p>
        )}
      </div>
    </div>
  );
}
