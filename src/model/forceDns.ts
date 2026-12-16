// Force every device to use the router's DNS. Per local zone, a redirect
// netui_dns_<zone>: DNAT tcp/udp 53 arriving from the zone to the router
// itself, IPv4 and IPv6 (family any). Conntrack rewrites the answers back, so
// a device that asked 8.8.8.8 gets the router's answer "from" 8.8.8.8 and
// never notices; local names, ad blocking and the VPN's chosen sites then
// work for it too. The router's own lookups leave through the output chain
// and are not affected. Not caught: DNS over TLS or HTTPS, and VPNs.
//
// Local zones: not an uplink, and not Tailscale's (tailnet devices choose their
// own DNS). A zone holding a network with Content Filtering keeps its redirect
// switched off (enabled 0): its devices use Cloudflare's filtering servers on
// purpose, and the filter already blocks the others. Content Filtering
// switches it off and on again in the same apply (filterForceDnsOps), so the
// choice survives a filter turned on and off later.
//
// Not caught either: the router's own upstream DNS servers when they sit on a
// local network (an ad blocker on a small computer on the LAN, say). Their
// lookups to the internet would come back to the router, which asks them: a
// loop, and no DNS. Seen on a router after a failover, when the
// ad blocker looked up its DNS-over-HTTPS servers again. Upstream servers are
// dnsmasq's own list, the networks' `dns` options and what netifd uses now
// (handed out by DHCP, or set with peerdns off); those inside a local zone's
// subnets go into a firewall ipset per family (netui_dnsskip4/6) that the
// redirects leave out (`ipset '!netui_dnsskip4'`). fw4 takes a single src_ip
// only, never a list of negations, and an IPv4 set makes the redirect
// IPv4-only, so IPv6 then has its own redirect (netui_dns_<zone>_6). A fw4
// reload adds a set's new entries but keeps removed ones until the firewall
// restarts (fw4 reload-sets): a stale entry only leaves that address's DNS
// alone.

import type { InterfaceDump, UciConfig, UciValue } from '../api/types';
import { bool, diffSection, list, sectionsOfType, str, type UciOp } from '../api/uci';
import { inSubnet, isIPv4 } from '../lib/ip';
import { FILTER_PREFIX } from './contentFilter';
import { zoneList, zoneOfNetwork, type Zone } from './policy';
import { inPrefix6 } from './traffic';

const PREFIX = 'netui_dns_';
const SKIP = 'netui_dnsskip';
const sectionName = (zone: string) => PREFIX + zone.replace(/[^A-Za-z0-9_]/g, '_');
const isOurs = (n: string) => n.startsWith(PREFIX) || n.startsWith(SKIP);

export interface ForceDns {
  /** Some local zone has the redirect (switched off ones included). */
  on: boolean;
  /** Local zones without it while on (a network added since): applying covers them. */
  missing: string[];
}

/** `network` (the network config) tells a VPN service's zone from a VPN server's: without it the firewall config alone decides. */
function localZones(fw: UciConfig, network?: UciConfig): Zone[] {
  return zoneList(fw, network).filter((z) => !z.internet && z.section !== 'netui_tailscale_zone' && z.name !== 'tailscale');
}

/** Zones holding a network with Content Filtering. */
function filteredZones(fw: UciConfig): Set<string> {
  return new Set(
    sectionsOfType(fw, 'rule')
      .map((r) => str(r.name) ?? '')
      .filter((n) => n.startsWith(FILTER_PREFIX))
      .map((n) => zoneOfNetwork(fw, n.slice(FILTER_PREFIX.length))?.name)
      .filter((z): z is string => !!z),
  );
}

/** Zones whose DNS the redirects send to the router (local, no Content Filtering). */
export function forceDnsZones(fw: UciConfig, network?: UciConfig): string[] {
  const filtered = filteredZones(fw);
  return localZones(fw, network)
    .filter((z) => !filtered.has(z.name))
    .map((z) => z.name);
}

/**
 * Content Filtering's side, staged with the filter: a filter switches its
 * zone's redirects off, and its removal switches them on again once no other
 * network in the zone has one. Nothing when force DNS is off.
 */
export function filterForceDnsOps(fw: UciConfig, network: string, filtered: boolean): UciOp[] {
  const zone = zoneOfNetwork(fw, network);
  if (!zone) return [];
  const rules = sectionsOfType(fw, 'rule').map((r) => str(r.name));
  const off = filtered || zone.networks.some((n) => n !== network && rules.includes(FILTER_PREFIX + n));
  return sectionsOfType(fw, 'redirect')
    .filter((s) => s['.name'].startsWith(PREFIX) && str(s.src) === zone.name && (str(s.enabled) === '0') !== off)
    .map((s): UciOp =>
      off
        ? { op: 'set', config: 'firewall', section: s['.name'], values: { enabled: '0' } }
        : { op: 'unset', config: 'firewall', section: s['.name'], options: ['enabled'] },
    );
}

export function readForceDns(fw: UciConfig, network?: UciConfig): ForceDns {
  const zones = forceDnsZones(fw, network);
  const on = sectionsOfType(fw, 'redirect').some((s) => s['.name'].startsWith(PREFIX));
  return { on, missing: on ? zones.filter((z) => !fw[sectionName(z)]) : [] };
}

export interface LocalNet {
  address: string;
  mask: number;
}

/** The live IPv4 and IPv6 subnets (addresses and delegated prefixes) of the local zones' networks. */
export function localNets(fw: UciConfig, dump: InterfaceDump, network?: UciConfig): LocalNet[] {
  const networks = new Set(localZones(fw, network).flatMap((z) => z.networks));
  return dump.interface
    .filter((i) => networks.has(i.interface))
    .flatMap((i) => [...(i['ipv4-address'] ?? []), ...(i['ipv6-address'] ?? []), ...(i['ipv6-prefix-assignment'] ?? [])])
    .map((a) => ({ address: a.address, mask: a.mask }));
}

/**
 * Every DNS server the router itself may ask: dnsmasq's `server` list
 * (address, address#port or address@interface; not the /domain/ ones),
 * the networks' `dns` options, and the servers netifd uses now.
 */
export function upstreamServers(servers: string[], network: UciConfig | undefined, dump: InterfaceDump | undefined): string[] {
  const all = [
    ...servers.filter((s) => !s.startsWith('/')).map((s) => s.split(/[#@]/)[0]!),
    ...(network ? sectionsOfType(network, 'interface').flatMap((s) => list(s.dns)) : []),
    ...(dump?.interface ?? []).flatMap((i) => i['dns-server'] ?? []),
  ];
  return [...new Set(all.filter(Boolean))];
}

/** Upstream servers inside a local zone's subnets: left out of the redirects. */
export function localServers(servers: string[], nets: LocalNet[]): { v4: string[]; v6: string[] } {
  const inside = (h: string) =>
    nets.some((n) => (isIPv4(h) ? isIPv4(n.address) && inSubnet(h, n.address, n.mask) : !isIPv4(n.address) && inPrefix6(h, n.address, n.mask)));
  const hosts = servers.filter(inside);
  return { v4: hosts.filter(isIPv4), v6: hosts.filter((h) => !isIPv4(h)) };
}

/**
 * Which other packages already send devices' DNS to the router (their own
 * `force_dns`, on by default): ad blocking while it is on, DNS over HTTPS
 * while it runs. netui leaves their settings alone.
 */
export function forcedElsewhere(adblock: UciConfig | undefined, doh: UciConfig | undefined, dohActive: boolean): string[] {
  // Both keep it in their section named config.
  const forces = (cfg: UciConfig | undefined) => !!cfg?.config && bool(cfg.config.force_dns, true);
  const out: string[] = [];
  if (forces(adblock) && bool(adblock!.config!.enabled, false)) out.push('ad blocking');
  if (forces(doh) && dohActive) out.push('DNS over HTTPS');
  return out;
}

const defined = (v: Record<string, UciValue | undefined>) => Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined)) as Record<string, UciValue>;

/** Add, update or delete the redirects (and the sets of servers they leave out) to match `on`; nothing when they already do. */
export function forceDnsOps(fw: UciConfig, on: boolean, skip: { v4: string[]; v6: string[] } = { v4: [], v6: [] }, network?: UciConfig): UciOp[] {
  const want = new Map<string, { type: string; values: Record<string, UciValue | undefined> }>();
  const filtered = filteredZones(fw);
  const zones = on ? localZones(fw, network) : [];
  const set4 = skip.v4.length ? SKIP + '4' : undefined;
  const set6 = skip.v6.length ? SKIP + '6' : undefined;
  for (const z of zones) {
    const zone = z.name;
    const base = {
      name: `netui: router DNS (${zone})`,
      src: zone,
      src_dport: '53',
      dest_port: '53',
      proto: ['tcp', 'udp'],
      target: 'DNAT',
      // undefined: an option dropped since is removed from the section (src_ip: written by an earlier version).
      src_ip: undefined,
      enabled: filtered.has(zone) ? '0' : undefined,
    };
    if (!set4 && !set6) {
      want.set(sectionName(zone), { type: 'redirect', values: { ...base, family: 'any', ipset: undefined } });
      continue;
    }
    want.set(sectionName(zone), { type: 'redirect', values: { ...base, family: 'ipv4', ipset: set4 && '!' + set4 } });
    want.set(sectionName(zone) + '_6', {
      type: 'redirect',
      values: { ...base, name: `netui: router DNS (${zone}, IPv6)`, family: 'ipv6', ipset: set6 && '!' + set6 },
    });
  }
  if (zones.length) {
    const set = (name: string, family: string, entry: string[]) =>
      want.set(name, { type: 'ipset', values: { name, comment: 'netui: router DNS servers on local networks', family, match: ['src_ip'], entry } });
    // Sorted: the same servers found in another order change nothing.
    if (set4) set(set4, 'ipv4', [...skip.v4].sort());
    if (set6) set(set6, 'ipv6', [...skip.v6].sort());
  }
  const ops: UciOp[] = Object.keys(fw)
    .filter((n) => isOurs(n) && !want.has(n))
    .map((section): UciOp => ({ op: 'delete', config: 'firewall', section }));
  for (const [name, { type, values }] of want)
    ops.push(...(fw[name] ? diffSection('firewall', name, fw[name], values) : [{ op: 'add', config: 'firewall', type, name, values: defined(values) } as UciOp]));
  return ops;
}
