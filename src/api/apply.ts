// The apply/rollback flow (stage, review, apply with rollback, confirm), as a plain async function with its
// side effects injected so every outcome can be tested without a router.
//
// Observed rpcd behavior this relies on (test/fixtures/ubus/dev-container/
// uci.apply-semantics.json):
//   - apply {rollback, timeout} returns 0 and starts the timer; a second apply
//     while one is pending returns 6.
//   - confirm returns 0 once, 5 when nothing is pending (i.e. it already
//     rolled back), 6 when the pending apply belongs to another session.
//   - after a rollback the session's staged changes come back, so we revert
//     the touched packages to leave a clean slate.
//   - an invalid session is -32002 (SessionExpiredError), never a bare 6.

import * as uci from './uci';
import { isHostName } from '../lib/ip';
import { canConfirm, expireSession, getSession, MAX_SESSION_TIMEOUT_MS, saveSession, SessionExpiredError, TransportError, UbusError, UbusStatus, type Session } from './ubus';

export interface ApplyPlan {
  /** Packages that were staged; reverted if the router rolls back. */
  packages: readonly string[];
  /**
   * The UI's address after the change, when it differs from the current one
   * (LAN IP edit). The flow probes it and hands the session over to it.
   */
  newAddress?: string;
  /** Network/firewall changes that may briefly drop the connection. */
  disruptive?: boolean;
  /** Route to open at the new address after a handoff. */
  returnTo?: string;
  /** Runs once the router confirmed the change, e.g. to close the drawer that made it. */
  onConfirmed?: () => void;
  /**
   * Rollback window in seconds (default 30). Longer for changes whose effect
   * takes time to settle, such as spanning tree on the LAN bridge, or that
   * need the user to reconnect this device.
   */
  timeoutS?: number;
  /**
   * What the user may have to do so this device reaches the router again (join
   * the renamed WiFi, replug the cable): shown in the review and while waiting.
   */
  reconnect?: string[];
  /** Ways this device may lose the router for good, warned about in the review. */
  cutoff?: string[];
  /**
   * Packages whose follow-up step (api/services.ts) this change does not need:
   * the service's own reload picks it up (ad blocking's force DNS, say, where
   * the step would download every block list again).
   */
  quiet?: readonly string[];
}

/** Rollback window when the user may have to reconnect this device by hand (model/reconnect.ts). */
export const RECONNECT_TIMEOUT_S = 90;
/** Rollback window for a radar check: 60-70 s off the air, then devices rejoin. */
export const RADAR_TIMEOUT_S = 120;
/**
 * Rollback window when an HTTPS page moves to a new address: the user opens it
 * by hand and gets past the browser's certificate warning there (see the
 * `probing` phase's `manual`). Within HANDOFF_MAX_MS.
 */
export const HTTPS_MOVE_TIMEOUT_S = 120;

export function planTimeout(plan: Pick<ApplyPlan, 'timeoutS'>): number {
  return plan.timeoutS ?? uci.APPLY_TIMEOUT_S;
}

export type ApplyPhase =
  | { phase: 'applying' }
  | { phase: 'waiting'; deadline: number }
  | { phase: 'confirming'; deadline: number }
  /**
   * `manual`: the handoff URL for the user to open by hand. Set on an HTTPS
   * page: the browser does not trust the router's self-signed certificate at
   * the new address until the user accepts it there, and until then the probe
   * fails like an address nobody answers at (JavaScript cannot tell them apart).
   */
  | { phase: 'probing'; address: string; deadline: number; manual?: string }
  | { phase: 'reverting' };

export type ApplyResult =
  | { outcome: 'confirmed' }
  /** Nothing was staged. */
  | { outcome: 'nothing' }
  /** Handing over to the new address; this page is about to navigate away. */
  | { outcome: 'redirected'; url: string }
  /** The router reverted on its own. `address` is set when the new address never answered. */
  | { outcome: 'rolledback'; address?: string }
  /** Another session has an apply pending. Nothing changed. */
  | { outcome: 'busy' }
  /** The session expired while the change was pending; the router will revert. */
  | { outcome: 'expired'; deadline: number };

export interface ApplyDeps {
  apply(timeoutS: number): Promise<unknown>;
  confirm(): Promise<unknown>;
  revert(packages: readonly string[]): Promise<void>;
  /** Resolve true if a page at `address` answers. Must not throw. */
  probe(address: string): Promise<boolean>;
  sleep(ms: number): Promise<void>;
  now(): number;
  navigate(url: string): void;
  session(): Session | null;
  /**
   * Mark this tab for a handoff and return the mark (window.name survives the
   * navigation to the new address; see acceptHandoff). Optional in tests.
   */
  markTab?(): string;
  /** Current origin's host and URL pieces, for building the handoff URL. */
  location: Pick<Location, 'protocol' | 'host' | 'hostname' | 'port' | 'pathname'>;
}

export const HANDOFF_PARAM = 'netui-handoff';
const ROLLBACK_NOTICE_KEY = 'netui.rollback';

/** Holdoff before the first confirm: give netifd and the firewall time to settle. */
const HOLDOFF_DISRUPTIVE_MS = 4_000;
const HOLDOFF_MS = 1_000;
const RETRY_MS = 1_500;
/** Stop trying this long before the router's own deadline, so we never confirm into a rollback. */
const SAFETY_MS = 2_000;
/** After the deadline, how long to wait for the router to come back before reverting. */
const RECOVER_MS = 30_000;

export async function runApply(
  plan: ApplyPlan,
  deps: ApplyDeps,
  onPhase: (p: ApplyPhase) => void = () => {},
): Promise<ApplyResult> {
  onPhase({ phase: 'applying' });
  const started = deps.now();
  const timeoutS = planTimeout(plan);
  const deadline = started + timeoutS * 1000;

  try {
    await deps.apply(timeoutS);
  } catch (err) {
    if (err instanceof UbusError && err.status === UbusStatus.PERMISSION_DENIED) return { outcome: 'busy' };
    if (err instanceof UbusError && err.status === UbusStatus.NO_DATA) return { outcome: 'nothing' };
    if (err instanceof SessionExpiredError) {
      // Nothing was applied; this is an ordinary expiry.
      expireSession();
      throw err;
    }
    // A transport error is ambiguous: the request may have landed and taken
    // the network down with it. Carry on as if it applied; confirm will tell.
    if (!(err instanceof TransportError)) throw err;
  }

  onPhase({ phase: 'waiting', deadline });
  await deps.sleep(plan.disruptive || plan.newAddress ? HOLDOFF_DISRUPTIVE_MS : HOLDOFF_MS);

  const movesUi = plan.newAddress !== undefined && plan.newAddress !== deps.location.hostname;
  if (movesUi) return handOff(plan, plan.newAddress!, deadline, deps, onPhase);

  onPhase({ phase: 'confirming', deadline });
  while (deps.now() < deadline - SAFETY_MS) {
    try {
      await deps.confirm();
      return { outcome: 'confirmed' };
    } catch (err) {
      if (err instanceof SessionExpiredError) return expiredMidApply(deadline);
      // NO_DATA: nothing pending any more, so the router already rolled back.
      if (err instanceof UbusError && err.status === UbusStatus.NO_DATA) break;
      if (err instanceof UbusError && err.status === UbusStatus.PERMISSION_DENIED) break;
      if (!(err instanceof TransportError)) throw err;
    }
    await deps.sleep(RETRY_MS);
  }

  await recover(plan, deadline, deps, onPhase);
  return { outcome: 'rolledback' };
}

async function handOff(
  plan: ApplyPlan,
  address: string,
  deadline: number,
  deps: ApplyDeps,
  onPhase: (p: ApplyPhase) => void,
): Promise<ApplyResult> {
  const s = deps.session();
  // Opened by name (router.lan): the name may already lead to the new address,
  // or to an address this change did not touch. Then confirm right here.
  const byName = isHostName(deps.location.hostname);
  // Built once: markTab leaves a fresh mark each time, and the link offered by
  // hand must carry the same one as the automatic handoff.
  let url: string | undefined;
  const handoffUrl = (session: Session) => {
    if (url) return url;
    const tab = deps.markTab?.();
    url = buildHandoffUrl(deps.location, address, {
      session,
      from: deps.location.host,
      deadline,
      packages: [...plan.packages],
      returnTo: plan.returnTo ?? '/',
      ...(tab ? { tab } : {}),
    });
    return url;
  };
  const manual = s && !byName && deps.location.protocol === 'https:' ? handoffUrl(s) : undefined;
  onPhase({ phase: 'probing', address, deadline, ...(manual ? { manual } : {}) });
  // Leave enough time for the new page to load and confirm.
  while (s && deps.now() < deadline - SAFETY_MS * 3) {
    if (byName) {
      try {
        await deps.confirm();
        return { outcome: 'confirmed' };
      } catch (err) {
        if (err instanceof SessionExpiredError) return expiredMidApply(deadline);
        if (err instanceof UbusError && (err.status === UbusStatus.NO_DATA || err.status === UbusStatus.PERMISSION_DENIED)) break;
        if (!(err instanceof TransportError)) throw err;
      }
    }
    if (await deps.probe(address)) {
      const to = handoffUrl(s);
      deps.navigate(to);
      return { outcome: 'redirected', url: to };
    }
    await deps.sleep(RETRY_MS);
  }
  await recover(plan, deadline, deps, onPhase);
  return { outcome: 'rolledback', address };
}

/**
 * The router has reverted (or will by the deadline). Wait for the old address
 * to answer, then drop the staged changes that rollback restored.
 */
async function recover(
  plan: ApplyPlan,
  deadline: number,
  deps: ApplyDeps,
  onPhase: (p: ApplyPhase) => void,
): Promise<void> {
  onPhase({ phase: 'reverting' });
  const wait = deadline - deps.now();
  if (wait > 0) await deps.sleep(wait + 1_000);
  const giveUp = deps.now() + RECOVER_MS;
  for (;;) {
    try {
      await deps.revert(plan.packages);
      return;
    } catch (err) {
      if (err instanceof TransportError && deps.now() < giveUp) {
        await deps.sleep(RETRY_MS);
        continue;
      }
      if (err instanceof SessionExpiredError) {
        expireSession();
        return;
      }
      throw err;
    }
  }
}

function expiredMidApply(deadline: number): ApplyResult {
  sessionStorage.setItem(ROLLBACK_NOTICE_KEY, String(deadline));
  expireSession(rollbackNotice(deadline));
  return { outcome: 'expired', deadline };
}

export function rollbackNotice(deadline: number): string {
  const at = new Date(deadline).toLocaleTimeString();
  return `Your session ended before the change was confirmed. The router reverts it automatically at ${at}.`;
}

/** A pending rollback notice left by an expiry mid-apply, consumed once. */
export function takeRollbackNotice(now = Date.now()): string | null {
  const raw = sessionStorage.getItem(ROLLBACK_NOTICE_KEY);
  if (!raw) return null;
  sessionStorage.removeItem(ROLLBACK_NOTICE_KEY);
  const deadline = Number(raw);
  if (!Number.isFinite(deadline)) return null;
  return deadline > now
    ? rollbackNotice(deadline)
    : 'Your session ended before a change was confirmed, so the router reverted it.';
}

// ---------------------------------------------------------------------------
// Handoff between origins after a LAN address change.
//
// The session id travels in the URL fragment, which browsers never send to
// the server. The receiving page strips it with history.replaceState before
// rendering anything. It is still a bearer token in the address bar for a
// moment, which is one more reason to serve netui over HTTPS.

export interface Handoff {
  session: Session;
  /** The address we came from, to point the user back after a rollback. */
  from: string;
  deadline: number;
  packages: string[];
  returnTo: string;
  /** The mark the sending page left in window.name (markTab). */
  tab?: string;
}

const TAB_PREFIX = 'netui-handoff:';
const TAB = /^[0-9a-f]{32}$/;

/** Leave a random mark in window.name, which stays with the tab across addresses. */
export function markTab(win: Pick<Window, 'name'> = window): string {
  const tab = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
  win.name = TAB_PREFIX + tab;
  return tab;
}

export function buildHandoffUrl(loc: ApplyDeps['location'], address: string, h: Handoff): string {
  const port = loc.port ? `:${loc.port}` : '';
  const host = address.includes(':') ? `[${address}]` : address;
  const payload = encodeURIComponent(btoa(JSON.stringify(h)));
  return `${loc.protocol}//${host}${port}${loc.pathname}#${h.returnTo}?${HANDOFF_PARAM}=${payload}`;
}

// A handoff arrives in a URL, which any web page can link to, so nothing in
// it is trusted beyond its shape: the session must also pass acceptHandoff().

/** The longest window a handoff can have (an HTTPS page's move, 120 s; the deadline is always some seconds away by the time the link is used). */
export const HANDOFF_MAX_MS = 120_000;
const SID = /^[0-9a-f]{32}$/;
// host[:port]: an IPv4 address, a bracketed IPv6 address or a host name.
const HOST = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]{1,253})(:\d{1,5})?$/;
const ROUTE = /^\/[A-Za-z0-9/_.:-]{0,200}$/;
const PKG = /^[a-z0-9_-]{1,32}$/;

/** A handoff rebuilt from only the fields that check out, or null. */
function cleanHandoff(raw: unknown, now: number): Handoff | null {
  const h = raw as Partial<Handoff> | null;
  const s = h?.session;
  if (!s || typeof s.id !== 'string' || !SID.test(s.id)) return null;
  if (typeof h.deadline !== 'number' || h.deadline <= now || h.deadline > now + HANDOFF_MAX_MS) return null;
  if (typeof h.from !== 'string' || !HOST.test(h.from)) return null;
  if (!Array.isArray(h.packages) || !h.packages.every((p) => typeof p === 'string' && PKG.test(p))) return null;
  const returnTo = typeof h.returnTo === 'string' && ROUTE.test(h.returnTo) ? h.returnTo : '/';
  const timeoutMs =
    typeof s.timeoutMs === 'number' && s.timeoutMs >= 60_000 && s.timeoutMs <= MAX_SESSION_TIMEOUT_MS ? s.timeoutMs : 300_000;
  const username = typeof s.username === 'string' && /^[a-z0-9_]{1,32}$/.test(s.username) ? s.username : '';
  return {
    // The role comes from the router (acceptHandoff), never from the link.
    session: { id: s.id, username, timeoutMs, expiresAt: now + timeoutMs },
    from: h.from,
    deadline: h.deadline,
    packages: [...h.packages],
    returnTo,
    ...(typeof h.tab === 'string' && TAB.test(h.tab) ? { tab: h.tab } : {}),
  };
}

/**
 * Read and remove a handoff from the current URL. Returns null when there is
 * none, or it is malformed, implausible or past its deadline.
 */
export function takeHandoff(win: Pick<Window, 'location' | 'history'> = window, now = Date.now()): Handoff | null {
  const hash = win.location.hash;
  const at = hash.indexOf(`${HANDOFF_PARAM}=`);
  if (at < 0) return null;
  const route = hash.slice(1, hash.lastIndexOf('?', at)) || '/';
  win.history.replaceState(null, '', `${win.location.pathname}${win.location.search}#${ROUTE.test(route) ? route : '/'}`);
  try {
    return cleanHandoff(JSON.parse(atob(decodeURIComponent(hash.slice(at + HANDOFF_PARAM.length + 1)))), now);
  } catch {
    return null;
  }
}

/**
 * Whether to take over the handed-over session: only in a tab without a live
 * session of its own, and only if the router says the session exists and may
 * confirm changes, which only an admin's session can. A link carrying anyone
 * else's session (a viewer's, a made-up one) is dropped, so a web page cannot
 * sign the tab into another account or put up a fake rollback notice.
 *
 * Except in the tab that handed over: one that moved the router away and back
 * again still has a session stored for this address (sessionStorage is per
 * address), often still alive on the router. That tab carries the mark it left
 * in window.name before navigating (markTab), which a plain link does not.
 */
export async function acceptHandoff(
  h: Handoff,
  check: (sid: string) => Promise<boolean> = canConfirm,
  win: Pick<Window, 'name'> = window,
): Promise<boolean> {
  const ours = !!h.tab && win.name === TAB_PREFIX + h.tab;
  if (win.name.startsWith(TAB_PREFIX)) win.name = '';
  const own = getSession();
  if (own && own.id !== h.session.id && !ours) return false;
  if (!(await check(h.session.id))) return false;
  saveSession({ ...h.session, readOnly: false });
  return true;
}

/**
 * Finish an apply on the new address: confirm with the handed-over session
 * until the deadline. Runs before the app renders.
 */
export async function completeHandoff(
  h: Handoff,
  deps: Pick<ApplyDeps, 'confirm' | 'sleep' | 'now'>,
): Promise<ApplyResult> {
  while (deps.now() < h.deadline - SAFETY_MS) {
    try {
      await deps.confirm();
      return { outcome: 'confirmed' };
    } catch (err) {
      if (err instanceof SessionExpiredError) return expiredMidApply(h.deadline);
      if (err instanceof UbusError) return { outcome: 'rolledback' };
      if (!(err instanceof TransportError)) throw err;
    }
    await deps.sleep(RETRY_MS);
  }
  return { outcome: 'rolledback' };
}

// ---------------------------------------------------------------------------
// Real dependencies

export async function probeAddress(address: string, loc: Location = window.location): Promise<boolean> {
  const port = loc.port ? `:${loc.port}` : '';
  const host = address.includes(':') ? `[${address}]` : address;
  try {
    // An opaque no-cors response is enough: it proves something at that
    // address served our page path. No CORS on the router is needed.
    await fetch(`${loc.protocol}//${host}${port}${loc.pathname}`, {
      mode: 'no-cors',
      cache: 'no-store',
      signal: AbortSignal.timeout(2_000),
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Sleep that ends early when the device gets a network back or the page comes
 * back to the foreground: right after the user rejoins a WiFi or replugs a
 * cable, or returns from a phone's settings app (which pauses the page).
 */
export function wakeableSleep(ms: number, win: Pick<Window, 'addEventListener' | 'removeEventListener'> = window, doc: Pick<Document, 'addEventListener' | 'removeEventListener' | 'hidden'> = document): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      win.removeEventListener('online', done);
      doc.removeEventListener('visibilitychange', shown);
      resolve();
    };
    const shown = () => {
      if (!doc.hidden) done();
    };
    const timer = setTimeout(done, ms);
    win.addEventListener('online', done);
    doc.addEventListener('visibilitychange', shown);
  });
}

export function browserDeps(): ApplyDeps {
  return {
    apply: (t) => uci.applyWithRollback(t),
    confirm: () => uci.confirm(),
    revert: (p) => uci.revert(p, { deferExpiry: true }),
    probe: (a) => probeAddress(a),
    sleep: (ms) => wakeableSleep(ms),
    now: () => Date.now(),
    navigate: (url) => window.location.assign(url),
    session: getSession,
    markTab: () => markTab(),
    location: window.location,
  };
}
