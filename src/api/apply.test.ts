import { describe, expect, it, vi } from 'vitest';
import { acceptHandoff,
  buildHandoffUrl,
  markTab,
  planTimeout,
  wakeableSleep,
  completeHandoff,
  runApply,
  takeHandoff,
  takeRollbackNotice,
  type ApplyDeps,
  type ApplyPhase,
} from './apply';
import { getSession, saveSession } from './ubus';
import { onSessionExpired, SessionExpiredError, TransportError, UbusError, type Session } from './ubus';

const session: Session = { id: 'sid', username: 'netui', timeoutMs: 300_000, expiresAt: 0 };

/**
 * Fake deps on a virtual clock. `sleep` advances time instantly; each
 * dependency is a vi.fn so a test can script its answers per call.
 */
function harness(overrides: Partial<ApplyDeps> = {}) {
  let t = 1_000_000;
  const deps: ApplyDeps = {
    apply: vi.fn(async () => [0]),
    confirm: vi.fn(async () => [0]),
    revert: vi.fn(async () => {}),
    probe: vi.fn(async () => false),
    sleep: vi.fn(async (ms: number) => {
      t += ms;
    }),
    now: () => t,
    navigate: vi.fn(),
    session: () => session,
    location: { protocol: 'http:', host: '192.168.1.1', hostname: '192.168.1.1', port: '', pathname: '/netui/' },
    ...overrides,
  };
  const phases: ApplyPhase['phase'][] = [];
  const run = (plan: Parameters<typeof runApply>[0]) =>
    runApply(plan, deps, (p) => phases.push(p.phase));
  return { deps, phases, run, start: t, advance: (ms: number) => (t += ms) };
}

const unreachable = () => new TransportError('Router unreachable');

describe('runApply', () => {
  it('applies with rollback and confirms on success', async () => {
    const h = harness();
    const result = await h.run({ packages: ['dhcp'] });

    expect(result).toEqual({ outcome: 'confirmed' });
    expect(h.deps.apply).toHaveBeenCalledWith(30);
    expect(h.deps.confirm).toHaveBeenCalledOnce();
    expect(h.deps.revert).not.toHaveBeenCalled();
    expect(h.phases).toEqual(['applying', 'waiting', 'confirming']);
  });

  it('keeps retrying confirm while the router is briefly unreachable', async () => {
    const confirm = vi
      .fn()
      .mockRejectedValueOnce(unreachable())
      .mockRejectedValueOnce(unreachable())
      .mockResolvedValue([0]);
    const h = harness({ confirm });

    await expect(h.run({ packages: ['network'], disruptive: true })).resolves.toEqual({ outcome: 'confirmed' });
    expect(confirm).toHaveBeenCalledTimes(3);
  });

  it('gives a longer rollback window to changes that take time to settle', async () => {
    // Unreachable for 40 s (spanning tree converging), then fine: past the
    // default 30 s window, inside the plan's 90 s one.
    const h = harness();
    h.deps.confirm = vi.fn(async () => {
      if (h.deps.now() < h.start + 40_000) throw unreachable();
      return [0];
    });

    const result = await h.run({ packages: ['network', 'wireless'], disruptive: true, timeoutS: 90 });

    expect(h.deps.apply).toHaveBeenCalledWith(90);
    expect(result).toEqual({ outcome: 'confirmed' });
    expect(h.deps.now()).toBeGreaterThanOrEqual(h.start + 40_000);
  });

  it('times out, lets the router roll back, then reverts the restored staged changes', async () => {
    const h = harness({ confirm: vi.fn().mockRejectedValue(unreachable()) });

    const result = await h.run({ packages: ['network', 'firewall'], disruptive: true });

    expect(result).toEqual({ outcome: 'rolledback' });
    // Never confirm at or after the router's deadline.
    expect(h.deps.now()).toBeGreaterThan(h.start + 30_000);
    expect(h.deps.revert).toHaveBeenCalledWith(['network', 'firewall']);
    expect(h.phases.at(-1)).toBe('reverting');
  });

  it('stops confirming as soon as the router reports nothing pending (already rolled back)', async () => {
    const h = harness({ confirm: vi.fn().mockRejectedValue(new UbusError(5, 'uci', 'confirm')) });

    await expect(h.run({ packages: ['wireless'] })).resolves.toEqual({ outcome: 'rolledback' });
    expect(h.deps.confirm).toHaveBeenCalledOnce();
    expect(h.deps.revert).toHaveBeenCalledWith(['wireless']);
  });

  it('retries the revert until the reverted router is reachable again', async () => {
    const revert = vi.fn().mockRejectedValueOnce(unreachable()).mockResolvedValue(undefined);
    const h = harness({ confirm: vi.fn().mockRejectedValue(unreachable()), revert });

    await h.run({ packages: ['network'] });
    expect(revert).toHaveBeenCalledTimes(2);
  });

  it('reports busy when another apply is pending, without changing anything', async () => {
    const h = harness({ apply: vi.fn().mockRejectedValue(new UbusError(6, 'uci', 'apply')) });

    await expect(h.run({ packages: ['dhcp'] })).resolves.toEqual({ outcome: 'busy' });
    expect(h.deps.confirm).not.toHaveBeenCalled();
    expect(h.deps.revert).not.toHaveBeenCalled();
  });

  it('on session expiry mid-apply, routes to login with a rollback notice', async () => {
    const listener = vi.fn();
    const off = onSessionExpired(listener);
    const h = harness({ confirm: vi.fn().mockRejectedValue(new SessionExpiredError()) });

    const result = await h.run({ packages: ['dhcp'] });

    expect(result).toMatchObject({ outcome: 'expired', deadline: h.start + 30_000 });
    expect(listener).toHaveBeenCalledOnce();
    expect(listener.mock.calls[0]![0]).toMatch(/reverts it automatically/);
    // Survives into the login page, then is consumed once.
    expect(takeRollbackNotice(h.start)).toMatch(/reverts it automatically/);
    expect(takeRollbackNotice(h.start)).toBeNull();
    off();
  });

  it('says the change was reverted when the notice is read after the deadline', async () => {
    const h = harness({ confirm: vi.fn().mockRejectedValue(new SessionExpiredError()) });
    const off = onSessionExpired(() => {});
    await h.run({ packages: ['dhcp'] });
    expect(takeRollbackNotice(h.start + 60_000)).toMatch(/router reverted it/);
    off();
  });

  it('hands the session over to the new address once it answers', async () => {
    const probe = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const h = harness({ probe, markTab: () => 'a'.repeat(32) });

    const result = await h.run({ packages: ['network'], newAddress: '192.168.2.1', returnTo: '/settings/networks' });

    expect(result.outcome).toBe('redirected');
    expect(probe).toHaveBeenCalledWith('192.168.2.1');
    expect(h.deps.confirm).not.toHaveBeenCalled();
    const url = vi.mocked(h.deps.navigate).mock.calls[0]![0];
    expect(url).toMatch(/^http:\/\/192\.168\.2\.1\/netui\/#\/settings\/networks\?netui-handoff=/);
    expect(JSON.parse(atob(decodeURIComponent(url.split('netui-handoff=')[1]!))).tab).toBe('a'.repeat(32));
  });

  it('on HTTPS, offers the handoff to open by hand: the browser may not trust the certificate at the new address', async () => {
    // Bench report: https://192.168.1.1 -> 192.168.2.1, every probe failed with
    // ERR_CERT_AUTHORITY_INVALID until the router rolled back.
    const seen: ApplyPhase[] = [];
    const markTab = vi.fn(() => 'b'.repeat(32));
    const probe = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const h = harness({
      probe,
      markTab,
      location: { protocol: 'https:', host: '192.168.1.1', hostname: '192.168.1.1', port: '', pathname: '/netui/' },
    });
    const result = await runApply({ packages: ['network'], newAddress: '192.168.2.1' }, h.deps, (p) => seen.push(p));
    const probing = seen.find((p) => p.phase === 'probing');
    expect(probing && 'manual' in probing && probing.manual).toMatch(/^https:\/\/192\.168\.2\.1\/netui\/#\/\?netui-handoff=/);
    // The automatic handoff uses the same link (one tab mark).
    expect(result).toEqual({ outcome: 'redirected', url: (probing as { manual: string }).manual });
    expect(markTab).toHaveBeenCalledOnce();
  });

  it('over HTTP or opened by name, offers nothing to open by hand', async () => {
    for (const location of [
      { protocol: 'http:', host: '192.168.1.1', hostname: '192.168.1.1', port: '', pathname: '/netui/' },
      { protocol: 'https:', host: 'router.lan', hostname: 'router.lan', port: '', pathname: '/netui/' },
    ]) {
      const seen: ApplyPhase[] = [];
      const h = harness({ location, probe: vi.fn(async () => true) });
      await runApply({ packages: ['network'], newAddress: '192.168.2.1' }, h.deps, (p) => seen.push(p));
      expect(seen.some((p) => 'manual' in p)).toBe(false);
    }
  });

  it('when the new address never answers, reports the rollback and reverts at the old address', async () => {
    const h = harness();

    const result = await h.run({ packages: ['network'], newAddress: '192.168.2.1' });

    expect(result).toEqual({ outcome: 'rolledback', address: '192.168.2.1' });
    expect(h.deps.navigate).not.toHaveBeenCalled();
    expect(h.deps.confirm).not.toHaveBeenCalled();
    expect(h.deps.revert).toHaveBeenCalledWith(['network']);
    expect(h.deps.now()).toBeGreaterThan(h.start + 30_000);
  });

  it('confirms in place when the "new" address is the one already in use', async () => {
    const h = harness();
    await expect(h.run({ packages: ['network'], newAddress: '192.168.1.1' })).resolves.toEqual({
      outcome: 'confirmed',
    });
  });

  it('waits out a reconnect: a subnet move answers only after the user replugs the cable', async () => {
    // Bench, DL-WRX36: the wired laptop kept its old address for good and only
    // reached 10.0.0.1 after a reconnect, 6 s later here.
    let t0 = 0;
    const h = harness({ probe: vi.fn(async () => h.deps.now() - t0 > 50_000) });
    t0 = h.start;
    const result = await h.run({ packages: ['network'], newAddress: '10.0.0.1', timeoutS: 90, reconnect: ['replug'] });
    expect(h.deps.apply).toHaveBeenCalledWith(90);
    expect(result.outcome).toBe('redirected');
  });

  it('opened by name, confirms in place when the name still leads to the router', async () => {
    const h = harness({
      location: { protocol: 'http:', host: 'router.lan', hostname: 'router.lan', port: '', pathname: '/netui/' },
    });
    const result = await h.run({ packages: ['network'], newAddress: '192.168.1.254' });
    expect(result).toEqual({ outcome: 'confirmed' });
    expect(h.deps.navigate).not.toHaveBeenCalled();
  });

  it('opened by name, follows the router to the new address once the name stops working', async () => {
    const h = harness({
      location: { protocol: 'http:', host: 'router.lan', hostname: 'router.lan', port: '', pathname: '/netui/' },
      confirm: vi.fn().mockRejectedValue(unreachable()),
      probe: vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true),
    });
    const result = await h.run({ packages: ['network'], newAddress: '192.168.1.254' });
    expect(result.outcome).toBe('redirected');
    expect(vi.mocked(h.deps.navigate).mock.calls[0]![0]).toMatch(/^http:\/\/192\.168\.1\.254\/netui\/#/);
  });

  it('opened by name, stops when the router already rolled back', async () => {
    const h = harness({
      location: { protocol: 'http:', host: 'router.lan', hostname: 'router.lan', port: '', pathname: '/netui/' },
      confirm: vi.fn().mockRejectedValue(new UbusError(5, 'uci', 'confirm')),
    });
    const result = await h.run({ packages: ['network'], newAddress: '192.168.1.254' });
    expect(result).toEqual({ outcome: 'rolledback', address: '192.168.1.254' });
    expect(h.deps.probe).not.toHaveBeenCalled();
  });
});

describe('handoff', () => {
  const loc = { protocol: 'http:', host: '192.168.1.1', hostname: '192.168.1.1', port: '', pathname: '/netui/' };

  function fakeWindow(url: string) {
    const u = new URL(url);
    const win = {
      location: { hash: u.hash, pathname: u.pathname, search: u.search },
      history: {
        replaceState: vi.fn((_s: unknown, _t: string, next: string) => {
          win.location.hash = next.slice(next.indexOf('#'));
        }),
      },
    };
    return win as unknown as Window & typeof win;
  }

  const sid = '0123456789abcdef0123456789abcdef';
  const valid = (now: number) => ({
    session: { ...session, id: sid },
    from: '192.168.1.1',
    deadline: now + 20_000,
    packages: ['network'],
    returnTo: '/settings/networks',
  });

  it('round-trips through the URL fragment and strips itself from the address bar', () => {
    const now = 1_000;
    const url = buildHandoffUrl(loc, '10.0.0.1', {
      session: { ...session, id: sid },
      from: '192.168.1.1',
      deadline: now + 20_000,
      packages: ['network'],
      returnTo: '/settings/networks',
    });
    const win = fakeWindow(url);

    const h = takeHandoff(win, now);

    expect(h).toMatchObject({ session: { id: sid }, packages: ['network'] });
    expect(win.location.hash).toBe('#/settings/networks');
    expect(win.history.replaceState).toHaveBeenCalledOnce();
  });

  it('ignores an expired handoff but still strips it', () => {
    const url = buildHandoffUrl(loc, '10.0.0.1', { session, from: 'x', deadline: 500, packages: [], returnTo: '/' });
    const win = fakeWindow(url);
    expect(takeHandoff(win, 1_000)).toBeNull();
    expect(win.location.hash).toBe('#/');
  });

  it('refuses links that could not come from netui', () => {
    const now = 1_000;
    const take = (h: object) => takeHandoff(fakeWindow(buildHandoffUrl(loc, '10.0.0.1', h as never)), now);
    expect(take(valid(now))).not.toBeNull();
    // A made-up session id, a far-off deadline, somewhere else to send the user back to.
    expect(take({ ...valid(now), session: { ...session, id: 'sid' } })).toBeNull();
    expect(take({ ...valid(now), deadline: now + 10 * 60_000 })).toBeNull();
    expect(take({ ...valid(now), from: 'evil.example/phish?x=' })).toBeNull();
    expect(take({ ...valid(now), from: 'javascript:alert(1)' })).toBeNull();
    expect(take({ ...valid(now), packages: ['network; rm'] })).toBeNull();
    // The role is not taken from the link.
    expect(take({ ...valid(now), session: { ...session, id: sid, readOnly: true } })?.session.readOnly).toBeUndefined();
  });

  it('keeps an idle timeout chosen at sign-in, up to the longest choice', () => {
    const now = 1_000;
    const timeout = (ms: number) =>
      takeHandoff(fakeWindow(buildHandoffUrl(loc, '10.0.0.1', { ...valid(now), session: { ...session, id: sid, timeoutMs: ms } })), now)
        ?.session.timeoutMs;
    expect(timeout(86_400_000)).toBe(86_400_000);
    expect(timeout(10 * 86_400_000)).toBe(300_000);
  });

  it('takes the session only if the router lets it confirm, and never over a live session', async () => {
    const h = takeHandoff(fakeWindow(buildHandoffUrl(loc, '10.0.0.1', valid(Date.now()))))!;
    sessionStorage.clear();
    expect(await acceptHandoff(h, async () => false)).toBe(false);
    expect(getSession()).toBeNull();
    expect(await acceptHandoff(h, async (id) => id === sid)).toBe(true);
    expect(getSession()).toMatchObject({ id: sid, readOnly: false });
    // A tab that already has a live session keeps it.
    expect(await acceptHandoff({ ...h, session: { ...h.session, id: 'f'.repeat(32) } }, async () => true)).toBe(false);
    expect(getSession()?.id).toBe(sid);
    sessionStorage.clear();
  });

  it('takes its own session back: the router moved away and back again in one tab', async () => {
    // Bench, DL-WRX36: 192.168.1.1 -> 10.0.0.1 -> 192.168.1.1 in one tab. The
    // first address still had the session stored, so the handoff back was
    // refused, nothing confirmed, and the router rolled back.
    const h = takeHandoff(fakeWindow(buildHandoffUrl(loc, '10.0.0.1', valid(Date.now()))))!;
    sessionStorage.clear();
    expect(await acceptHandoff(h, async (id) => id === sid)).toBe(true);
    // Still checked with the router.
    expect(await acceptHandoff(h, async () => false)).toBe(false);
    expect(await acceptHandoff(h, async (id) => id === sid)).toBe(true);
    expect(getSession()).toMatchObject({ id: sid, readOnly: false });
    sessionStorage.clear();
  });

  it('takes over a live stored session only in the tab that handed over', async () => {
    // Bench, DL-WRX36: 192.168.1.1 -> 10.0.0.1 (signed in again there) -> 192.168.1.1
    // in one tab. The first address still held the original session, alive on
    // the router, so the handoff was refused and the router rolled back.
    const tab = markTab({ name: '' });
    expect(tab).toMatch(/^[0-9a-f]{32}$/);
    const h = takeHandoff(fakeWindow(buildHandoffUrl(loc, '10.0.0.1', { ...valid(Date.now()), tab })))!;
    expect(h.tab).toBe(tab);
    const stored = 'e'.repeat(32);
    const admin = async (id: string) => id === sid;

    sessionStorage.clear();
    saveSession({ ...session, id: stored, expiresAt: Date.now() + 60_000 });
    // A link (no mark in this tab, or someone else's mark) changes nothing.
    expect(await acceptHandoff(h, admin, { name: '' })).toBe(false);
    expect(await acceptHandoff(h, admin, { name: 'netui-handoff:' + '0'.repeat(32) })).toBe(false);
    expect(await acceptHandoff({ ...h, tab: undefined }, admin, { name: 'netui-handoff:' })).toBe(false);
    expect(getSession()?.id).toBe(stored);

    // The tab that handed over: taken, and the mark is used up.
    const win = { name: 'netui-handoff:' + tab };
    expect(await acceptHandoff(h, admin, win)).toBe(true);
    expect(win.name).toBe('');
    expect(getSession()?.id).toBe(sid);
    // Still only an admin's session.
    saveSession({ ...session, id: stored, expiresAt: Date.now() + 60_000 });
    expect(await acceptHandoff(h, async () => false, { name: 'netui-handoff:' + tab })).toBe(false);
    sessionStorage.clear();
  });

  it('drops a malformed mark', () => {
    const h = takeHandoff(fakeWindow(buildHandoffUrl(loc, '10.0.0.1', { ...valid(Date.now()), tab: 'not-hex' })));
    expect(h).not.toBeNull();
    expect(h!.tab).toBeUndefined();
  });

  it('ignores a garbled handoff', () => {
    const win = fakeWindow('http://10.0.0.1/netui/#/?netui-handoff=%%%');
    expect(takeHandoff(win, 0)).toBeNull();
  });

  it('confirms at the new address', async () => {
    let t = 0;
    const confirm = vi.fn().mockRejectedValueOnce(unreachable()).mockResolvedValue([0]);
    const result = await completeHandoff(
      { session, from: 'x', deadline: 30_000, packages: ['network'], returnTo: '/' },
      { confirm, sleep: async (ms) => void (t += ms), now: () => t },
    );
    expect(result).toEqual({ outcome: 'confirmed' });
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it('reports a rollback when confirm at the new address finds nothing pending', async () => {
    const result = await completeHandoff(
      { session, from: 'x', deadline: 30_000, packages: ['network'], returnTo: '/' },
      { confirm: vi.fn().mockRejectedValue(new UbusError(5, 'uci', 'confirm')), sleep: async () => {}, now: () => 0 },
    );
    expect(result).toEqual({ outcome: 'rolledback' });
  });
});

describe('planTimeout', () => {
  it('defaults to 30 seconds', () => {
    expect(planTimeout({})).toBe(30);
    expect(planTimeout({ timeoutS: 120 })).toBe(120);
  });
});

describe('wakeableSleep', () => {
  function targets(hidden = false) {
    const win = new EventTarget();
    const doc = Object.assign(new EventTarget(), { hidden });
    return { win: win as unknown as Window, doc: doc as unknown as Document & { hidden: boolean }, raw: { win, doc } };
  }

  it('ends early when the device is back online', async () => {
    vi.useFakeTimers();
    const { win, doc } = targets();
    let done = false;
    void wakeableSleep(60_000, win, doc).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(done).toBe(false);
    win.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(true);
    vi.useRealTimers();
  });

  it('ends early when the page comes back to the foreground, not when it leaves', async () => {
    vi.useFakeTimers();
    const { win, doc } = targets(true);
    let done = false;
    void wakeableSleep(60_000, win, doc).then(() => (done = true));
    doc.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    (doc as { hidden: boolean }).hidden = false;
    doc.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(true);
    vi.useRealTimers();
  });

  it('otherwise sleeps the full time and leaves no listeners behind', async () => {
    vi.useFakeTimers();
    const { win, doc } = targets();
    const remove = vi.spyOn(win, 'removeEventListener');
    let done = false;
    void wakeableSleep(1_500, win, doc).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(1_499);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
    expect(remove).toHaveBeenCalledWith('online', expect.any(Function));
    vi.useRealTimers();
  });
});
