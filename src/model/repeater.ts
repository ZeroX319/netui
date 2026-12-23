// Repeaters that put every device behind them under one MAC of their own.
//
// A WiFi range extender in repeater mode (or a client bridge) joins the
// network as one station: frames from the devices behind it reach the router
// with the repeater's WiFi MAC, while DHCP still carries each device's own
// MAC. So the leases are under the real MACs, which the radios and the bridge
// never see (all Offline), and the router's neighbor table holds all their
// addresses under the repeater's one MAC; so does its own lease, which is
// under its real MAC (its WiFi MAC is a variant of it).
//
// The neighbor table is keyed by address: an address leased to MAC A that
// is reached at MAC B now goes to B. Such a B is a repeater; its own lease is
// the one whose MAC equals B's but for the first octet (the repeater sets
// bits there: issue #29, 30:16:9d:… and 36:16:9d:…). Loaded only where
// clients.ts hasRepeater() finds one.

import type { DhcpLeases, NeighborEntry } from '../api/types';
import { inSubnet, isIPv4 } from '../lib/ip';
import { normalizeMac } from '../lib/mac';
import { BRIDGE_FRESH_S, displayName, leaseOwners, type Client } from './clients';
import type { Subnet } from './network';

export interface RepeaterSources {
  leases?: DhcpLeases;
  /** The gateway's neighbor table (netui.traffic bridge). */
  neigh?: NeighborEntry[];
  routerMacs?: Set<string>;
  subnets?: Subnet[];
}

interface Spoken {
  ip: string;
  mac: string;
  age: number;
}

/**
 * One row per repeater (its lease's MAC, with the WiFi link of the MAC it is
 * heard under) and `via` on each device behind it whose address answered
 * there in the last few minutes. Returns new objects for changed rows; the
 * rest are passed through.
 */
export function placeRepeaters(clients: Client[], src: RepeaterSources): Client[] {
  const owners = leaseOwners(src.leases);
  const skip = src.routerMacs ?? new Set<string>();
  const local = (ip: string) => isIPv4(ip) && (src.subnets ?? []).some((s) => inSubnet(ip, s.address, s.prefix));

  const rows = new Map(clients.map((c) => [c.mac, c]));
  // Repeater MAC -> the addresses it answers for that are leased to others.
  const speaks = new Map<string, Spoken[]>();
  for (const e of src.neigh ?? []) {
    const m = normalizeMac(e.mac);
    const owner = owners.get(e.ip);
    if (!m || !owner || owner === m || skip.has(m) || !local(e.ip)) continue;
    const station = rows.get(m);
    // Only a MAC that is here now speaks for anyone, and only for a device
    // the router does not hear itself: a computer on both cable and WiFi
    // can answer for its WiFi address on the cable (Linux answers ARP on
    // any interface), and is no repeater.
    if (!station || !(station.wireless || station.wired)) continue;
    const held = rows.get(owner);
    if (held && (held.wireless || held.wired)) continue;
    speaks.set(m, [...(speaks.get(m) ?? []), { ip: e.ip, mac: owner, age: e.age }]);
  }
  if (!speaks.size) return clients;

  for (const [m, behind] of speaks) {
    const station = rows.get(m)!;
    const own = behind.find((b) => b.mac.slice(2) === m.slice(2) && rows.has(b.mac));
    let repeater: Client;
    if (own) {
      const r = rows.get(own.mac)!;
      // Firewall rules match the MAC it is heard under (frameMac).
      repeater = {
        ...r,
        wireless: station.wireless,
        wired: station.wired,
        linkMac: m,
        repeater: true,
        active: r.active || station.active,
        block: station.block,
        limit: station.limit,
      };
      rows.delete(m);
    } else {
      repeater = { ...station, repeater: true };
    }
    rows.set(repeater.mac, repeater);
    const via = { mac: repeater.mac, name: displayName(repeater) };
    for (const b of behind) {
      const c = rows.get(b.mac);
      if (!c || c === repeater || c.wireless || c.wired) continue;
      // An address the repeater stopped answering for: that device left.
      if (b.age > BRIDGE_FRESH_S) continue;
      rows.set(b.mac, { ...c, via: { ...via, age: b.age } });
    }
  }
  // Same order as before; a merged repeater takes its lease row's place.
  return clients.flatMap((c) => rows.get(c.mac) ?? []);
}
