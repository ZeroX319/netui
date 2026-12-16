// netui.packages for component tests: the recorded add-on states, per router
// and per access point. An install reports "installing" once, then the add-on
// is installed; installing ad blocking also creates its config, as the
// package does, so the feature appears afterwards.

import type { FakeReadHandler, FakeRouter } from '../fakeRouter';
import type { AddonKey, PackagesStatus, UciGet } from '../../src/api/types';
import idle from '../fixtures/ubus/bench-v2/netui.packages.status.idle.json';
import installing from '../fixtures/ubus/bench-v2/netui.packages.status.installing.json';
import installed from '../fixtures/ubus/bench-v2/netui.packages.status.installed.json';
import adblockConfig from '../fixtures/ubus/bench-v2/gateway.uci.get.adblock-fast.json';

interface State {
  status: PackagesStatus;
  /** The job finishes on the next status read. */
  pending?: { addon: AddonKey; action: 'install' | 'remove' };
  /** Add-ons a test set explicitly. */
  seeded?: Set<AddonKey>;
}

const states = new WeakMap<FakeRouter, Map<string, State>>();

function stateOf(r: FakeRouter, mac: string): State {
  let m = states.get(r);
  if (!m) states.set(r, (m = new Map()));
  let s = m.get(mac);
  if (!s) m.set(mac, (s = { status: structuredClone(idle) as PackagesStatus }));
  return s;
}

export function seedPackages(r: FakeRouter, mac: string, addons: Partial<Record<AddonKey, boolean>>): void {
  const s = stateOf(r, mac);
  for (const [k, v] of Object.entries(addons)) {
    s.status.addons[k as AddonKey] = { installed: v };
    (s.seeded ??= new Set()).add(k as AddonKey);
  }
}

/** Whether a seeded add-on is installed; undefined when the fixture never named it. */
export function packageInstalled(r: FakeRouter, mac: string, addon: AddonKey): boolean | undefined {
  return stateOf(r, mac).status.addons[addon]?.installed;
}

/** The router's last job, as a finished one left behind. */
export function seedJob(r: FakeRouter, mac: string, job: Partial<NonNullable<PackagesStatus['job']>>): void {
  const done = structuredClone((installed as PackagesStatus).job!);
  stateOf(r, mac).status.job = { ...done, ...job };
}

/** Free storage the router reports, KiB. */
export function seedFreeSpace(r: FakeRouter, mac: string, kib: number): void {
  stateOf(r, mac).status.free = kib;
}

export function packagesCall(router: FakeRouter, mac: string, method: string, args: Record<string, unknown>): unknown {
  const s = stateOf(router, mac);
  const addon = args.addon as AddonKey;
  if (method === 'install' || method === 'remove') {
    if (!(addon in s.status.addons)) return { error: 'unknown add-on' };
    if (method === 'remove' && addon === 'mesh') return { error: 'this add-on cannot be removed from netui' };
    s.pending = { addon, action: method };
    const job = structuredClone((installing as PackagesStatus).job!);
    // Each job gets its own start time, as on the router.
    s.status.job = { ...job, addon, action: method, started: Math.max(job.started, (s.status.job?.started ?? 0) + 1) };
    return { result: true };
  }
  if (method !== 'status') return undefined;
  const out = structuredClone(s.status);
  // A router with mwan3's config has the package (unless a test says otherwise).
  if (!mac && router.configs.mwan3 && !s.seeded?.has('multiwan') && !s.pending) out.addons.multiwan = { installed: true };
  if (s.pending) {
    const { addon, action } = s.pending;
    s.pending = undefined;
    const done = structuredClone((installed as PackagesStatus).job!);
    s.status.job = { ...done, addon, action, started: s.status.job!.started };
    s.status.addons[addon] = { installed: action === 'install' };
    if (addon === 'adblock' && action === 'install' && !mac) router.configs['adblock-fast'] = structuredClone((adblockConfig as UciGet).values);
  }
  return out;
}

export const handle: FakeReadHandler = (object, method, args, router) =>
  object === 'netui.packages' ? packagesCall(router, '', method, args) : undefined;
