import type { AssocStation, BridgeHost, DhcpLeases, HostHints, NeighborEntry, UciConfig } from '../api/types';
import { diffSection, list, sectionsOfType, str, type UciOp } from '../api/uci';
import { inSubnet, isIPv4 } from '../lib/ip';
import { isLocallyAdministered, normalizeMac } from '../lib/mac';
import { ouiVendor, type DeviceKind } from '../lib/oui';
import type { BlockRule } from './firewall';
import type { SpeedLimit } from './speedLimit';
import type { Subnet } from './network';

export interface WirelessLink {
  /** iwinfo device the station is associated to, e.g. "phy0-ap0". */
  ifname: string;
  ssid?: string;
  band?: string;
  signal: number;
  /** Mbit/s */
  rxRate: number;
  txRate: number;
  connectedTime?: number;
  rxBytes?: number;
  txBytes?: number;
  /** ms since the station was last heard from. */
  inactive?: number;
  /** Filled in by withRadioInfo() from the serving device's iwinfo info. */
  channel?: number;
  /** e.g. "HE80"; bounds the link rate the station can reach. */
  htmode?: string;
  /** The adopted access point serving the station (monitor: only watched); absent for this router's own radios. */
  ap?: { mac: string; name: string; monitor?: boolean };
}

/** Heard from on a bridge port other than one of our access point interfaces (netui.traffic bridge). */
export interface WiredLink {
  /**
   * Bridge port, e.g. "lan2": this router's, or the access point's (`ap`)
   * when it reported the device on one of its ports. The mesh interface when
   * it is behind a mesh node nothing more is known about.
   */
  port: string;
  /** Learned on a mesh interface: behind another router of the mesh. */
  mesh: boolean;
  /** Seconds since a frame from it last arrived. */
  age: number;
  /** On a port of this adopted access point. */
  ap?: { mac: string; name: string };
  /**
   * The only device heard on this router's port: the port's counters are its
   * traffic. Not for swconfig VLAN devices ("eth0.1"), which carry a whole VLAN.
   */
  alone?: boolean;
}

/**
 * An adopted access point for the bridge merge: its own table where its
 * agent reports one (netui.agent bridge), else undefined.
 */
export interface ApBridge {
  mac: string;
  name: string;
  bridge?: BridgeHost[];
}

export interface Reservation {
  section: string;
  name?: string;
  ip?: string;
}

export interface Client {
  /** Lowercase colon-separated MAC; the merge key. */
  mac: string;
  /** Best display name: reservation name, then DHCP hostname, then host hint. */
  name?: string;
  ip?: string;
  network?: string;
  /**
   * Further leases for the same MAC, e.g. a host with VLAN subinterfaces that
   * share one MAC and lease on several networks. `ip` is the lease with the
   * most time left.
   */
  otherAddresses?: { ip: string; network?: string }[];
  /** Associated to one of our radios right now. */
  wireless?: WirelessLink;
  /** Heard from through a cable (or a mesh node) in the last few minutes. */
  wired?: WiredLink;
  /**
   * The bridge table was read, so a client neither associated nor in it is
   * away. Without it, live connections stand in (see isOffline).
   */
  bridgeKnown?: boolean;
  /** Seconds left on the DHCP lease; false for a static lease. A lease is not presence: it outlives a visit by hours. */
  leaseExpires?: number | false;
  reservation?: Reservation;
  block?: BlockRule;
  /** Speed limit (model/speedLimit). */
  limit?: SpeedLimit;
  /** Locally administered MAC, usually a phone's per-network random address. */
  randomMac: boolean;
  /** IPv6 addresses from host hints (neighbor table). */
  ip6?: string[];
  /** Has live connections in the router's connection table (set by the traffic model's hook). */
  active?: boolean;
  /**
   * A repeater that puts every device behind it under one MAC of its own
   * (model/repeater.ts). The row is its DHCP identity; `linkMac` is the MAC
   * the router hears it under (its WiFi address), when that differs.
   */
  repeater?: boolean;
  linkMac?: string;
  /**
   * Behind such a repeater: the router hears this device only under the
   * repeater's MAC, and its address answered there `age` seconds ago (at
   * most BRIDGE_FRESH_S: older, it is away).
   */
  via?: { mac: string; name: string; age: number };
}

export interface ClientSources {
  leases?: DhcpLeases;
  hints?: HostHints;
  /**
   * iwinfo assoclist results per device, with that device's SSID and band.
   * Entries from an adopted access point name it and carry its radio's
   * channel and width (its interface names can repeat the gateway's).
   */
  assoc?: {
    ifname: string;
    ssid?: string;
    band?: string;
    stations: AssocStation[];
    ap?: { mac: string; name: string; monitor?: boolean };
    channel?: number;
    htmode?: string;
  }[];
  dhcp?: UciConfig;
  blocks?: BlockRule[];
  limits?: SpeedLimit[];
  /** MACs of the router's own interfaces. */
  routerMacs?: Set<string>;
  /** Local subnets; host hints outside them (the WAN gateway etc.) are dropped. */
  subnets?: Subnet[];
  /** The bridges' forwarding tables; undefined when they could not be read. */
  bridge?: BridgeHost[];
  /**
   * This router's wireless interfaces by mode. Bridge entries on an access
   * point interface are ignored (the association list says who is there; the
   * bridge remembers a station for minutes after it left); a mesh interface
   * carries the clients of other mesh nodes.
   */
  wifiPorts?: { ap: Set<string>; mesh: Set<string> };
  /** Adopted access points; a device on a port one of them is on may be its WiFi station (see placeBehindAps). */
  aps?: ApBridge[];
  /**
   * Ports without a link now. The bridge remembers a device for five minutes
   * after its cable was pulled; on a port with no link nothing is there.
   */
  noLink?: Set<string>;
}

/** The bridge forgets a silent device after 300 s; never trust an entry older than that. */
export const BRIDGE_FRESH_S = 300;

/** Which MAC holds the DHCP lease on each address. */
export function leaseOwners(leases: DhcpLeases | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const l of leases?.dhcp_leases ?? []) {
    const mac = normalizeMac(l.macaddr);
    if (mac) out.set(l.ipaddr, mac);
  }
  return out;
}

/**
 * Whether the neighbor table reaches some address leased to another MAC: a
 * repeater that puts the devices behind it under its own MAC. Cheap, so the
 * repeater model (a lazy chunk) is loaded only where there is one.
 */
export function hasRepeater(leases: DhcpLeases | undefined, neigh: NeighborEntry[] | undefined): boolean {
  const owners = leaseOwners(leases);
  return !!neigh?.some((e) => (owners.get(e.ip) ?? e.mac) !== e.mac);
}

/**
 * Merge every source by MAC. A client appears if it holds a lease, is
 * associated, has a reservation or block, or is a host hint on a local
 * subnet. dnsmasq and luci-rpc report uppercase MACs; everything is
 * normalized before comparing.
 */
export function mergeClients(src: ClientSources): Client[] {
  const byMac = new Map<string, Client>();
  const skip = src.routerMacs ?? new Set<string>();
  const subnets = src.subnets ?? [];

  const get = (raw: string): Client | undefined => {
    const mac = normalizeMac(raw);
    if (!mac || skip.has(mac)) return undefined;
    let c = byMac.get(mac);
    if (!c) {
      c = { mac, randomMac: isLocallyAdministered(mac) };
      byMac.set(mac, c);
    }
    return c;
  };
  const subnetOf = (ip: string) => subnets.find((s) => inSubnet(ip, s.address, s.prefix));

  // Most time left first (static leases first of all): that lease becomes the
  // client's address and name, the rest go to otherAddresses.
  const remaining = (e: number | false) => (e === false ? Infinity : e);
  const leases = [...(src.leases?.dhcp_leases ?? [])].sort((a, b) => remaining(b.expires) - remaining(a.expires));
  const extra = new Map<Client, string[]>();
  for (const l of leases) {
    const c = get(l.macaddr);
    if (!c) continue;
    if (c.ip !== undefined) {
      if (c.ip !== l.ipaddr) extra.set(c, [...(extra.get(c) ?? []), l.ipaddr]);
      continue;
    }
    c.ip = l.ipaddr;
    c.leaseExpires = l.expires;
    if (l.hostname) c.name ??= l.hostname;
  }

  for (const a of src.assoc ?? []) {
    for (const st of a.stations) {
      const c = get(st.mac);
      if (!c) continue;
      c.wireless = {
        ifname: a.ifname,
        ssid: a.ssid,
        band: a.band,
        signal: st.signal,
        rxRate: st.rx.rate / 1000,
        txRate: st.tx.rate / 1000,
        connectedTime: st.connected_time,
        rxBytes: st.rx.bytes,
        txBytes: st.tx.bytes,
        inactive: st.inactive,
        ...(a.ap ? { ap: a.ap, channel: a.channel, htmode: a.htmode } : {}),
      };
    }
  }

  for (const h of src.dhcp ? sectionsOfType(src.dhcp, 'host') : []) {
    for (const raw of list(h.mac)) {
      const c = get(raw);
      if (!c) continue;
      c.reservation = { section: h['.name'], name: str(h.name), ip: str(h.ip) };
      if (c.reservation.name) c.name = c.reservation.name;
      c.ip ??= c.reservation.ip;
    }
  }

  for (const b of src.blocks ?? []) {
    for (const mac of b.macs) {
      const c = get(mac);
      if (c && (!c.block || (b.enabled && !c.block.enabled))) c.block = b;
    }
  }

  for (const l of src.limits ?? []) {
    const c = get(l.mac);
    if (c && !c.limit && l.enabled) c.limit = l;
  }

  // Hints last: they fill in names and addresses but only create a client
  // when the address is on a local subnet. An address leased to another MAC
  // is not this one's: a repeater that puts the devices behind it under its
  // own MAC holds all their addresses in the neighbor table, and the hint's
  // name is then any of theirs (model/repeater.ts places them).
  const owners = leaseOwners(src.leases);
  for (const [raw, h] of Object.entries(src.hints ?? {})) {
    const mac = normalizeMac(raw);
    if (!mac || skip.has(mac)) continue;
    // Not when that other MAC is on WiFi itself (a computer on cable and WiFi
    // answering for both).
    const foreign = (ip: string) => {
      const o = owners.get(ip) ?? mac;
      return o !== mac && !byMac.get(o)?.wireless;
    };
    const others = h.ipaddrs.some(foreign);
    const local = h.ipaddrs.filter(isIPv4).filter((ip) => subnetOf(ip) && !foreign(ip));
    const known = byMac.get(mac);
    if (!known && local.length === 0) continue;
    const c = get(mac)!;
    c.ip ??= local[0];
    if (others) continue;
    // Hints carry mDNS/DNS names ("tv.local", "tv.lan"); show the host part.
    c.name ??= h.name?.split('.')[0] || h.name;
    if (h.ip6addrs.length) c.ip6 = h.ip6addrs;
  }

  if (src.bridge) {
    const ap = src.wifiPorts?.ap ?? new Set<string>();
    const mesh = src.wifiPorts?.mesh ?? new Set<string>();
    // Ports an adopted access point was learned on: what is behind them may
    // be its WiFi stations.
    const apsOn = new Map<string, ApBridge[]>();
    const apByMac = new Map((src.aps ?? []).map((a) => [a.mac.toLowerCase(), a]));
    for (const h of src.bridge) {
      const a = apByMac.get(h.mac.toLowerCase());
      if (a && h.age <= BRIDGE_FRESH_S) apsOn.set(h.port, [...(apsOn.get(h.port) ?? []), a]);
    }
    // Devices heard on each port lately (once each, whatever the VLAN).
    const heard = new Map<string, Set<string>>();
    for (const h of src.bridge) {
      if (h.age > BRIDGE_FRESH_S) continue;
      heard.set(h.port, (heard.get(h.port) ?? new Set()).add(h.mac.toLowerCase()));
    }
    const seen = new Map<Client, BridgeHost>();
    for (const h of src.bridge) {
      if (h.age > BRIDGE_FRESH_S || ap.has(h.port) || src.noLink?.has(h.port)) continue;
      const c = byMac.get(normalizeMac(h.mac) ?? '');
      // The table also lists routers and switches that hold no lease; only
      // devices already known from another source become clients.
      if (!c || c.wireless) continue;
      const before = seen.get(c);
      if (!before || h.age < before.age) seen.set(c, h);
    }
    for (const [c, h] of seen) {
      const behind = apsOn.get(h.port);
      const isMesh = mesh.has(h.port);
      const alone = !isMesh && !h.port.includes('.') && heard.get(h.port)?.size === 1;
      const link = behind
        ? placeBehindAps(c, h, isMesh, behind, skip)
        : { port: h.port, mesh: isMesh, age: h.age, ...(alone && { alone }) };
      if (link) c.wired = link;
    }
    for (const c of byMac.values()) c.bridgeKnown = true;
  }

  for (const c of byMac.values()) if (c.ip) c.network = subnetOf(c.ip)?.network;
  for (const [c, ips] of extra) c.otherAddresses = ips.map((ip) => ({ ip, network: subnetOf(ip)?.network }));

  return [...byMac.values()].sort(compareClients);
}

/**
 * A device this router heard on the port of adopted access points (`h`,
 * `aps` = the ones learned on that port), not associated anywhere. Their own
 * tables decide: on one of an access point's ports = wired there; on its
 * WiFi = a station (associated, or it left); heard only on an access point's
 * uplink = on this router's side of it (a switch shared with it), so on that
 * port. Heard by none of them = a station that left: an access point drops a
 * station from its table the moment it leaves, while this router keeps
 * hearing it on the access point's port for five minutes (bench: Lab AP
 * empty, gateway "lan2, 95 s ago"). Without their tables (an older agent, a
 * read-only login), a randomized MAC, which phones use on WiFi, counts as a
 * station that left.
 */
function placeBehindAps(c: Client, h: BridgeHost, isMesh: boolean, aps: ApBridge[], routerMacs: Set<string>): WiredLink | undefined {
  let best: { a: ApBridge; e: BridgeHost } | undefined;
  let onUplink = false;
  for (const a of aps) {
    const table = a.bridge ?? [];
    const uplinks = new Set(table.filter((e) => routerMacs.has(e.mac.toLowerCase())).map((e) => e.port));
    for (const e of table) {
      if (e.mac.toLowerCase() !== c.mac || e.age > BRIDGE_FRESH_S) continue;
      if (uplinks.has(e.port)) onUplink = true;
      else if (!best || e.age < best.e.age) best = { a, e };
    }
  }
  if (best) return best.e.wifi ? undefined : { port: best.e.port, mesh: false, age: best.e.age, ap: { mac: best.a.mac, name: best.a.name } };
  const here = { port: h.port, mesh: isMesh, age: h.age };
  if (aps.every((a) => a.bridge)) return onUplink ? here : undefined;
  return c.randomMac ? undefined : here;
}

function compareClients(a: Client, b: Client): number {
  return (a.name ?? a.mac).localeCompare(b.name ?? b.mac, undefined, { sensitivity: 'base' });
}

/**
 * The MAC the router hears the device under, which firewall rules (block,
 * speed limit, pause) must match: a repeater's WiFi address, not its lease's.
 */
export const frameMac = (c: Client): string => c.linkMac ?? c.mac;

export function displayName(c: Client): string {
  return c.name ?? c.mac;
}

export type ClientFilter = 'all' | 'wired' | 'wireless' | 'blocked' | 'offline';

/**
 * A link can open Client Devices on a filter by passing this as its
 * navigation state (`<Link href="/clients" state={clientsShowing('wired')}>`):
 * it applies to that one visit, and Back/Forward bring it back.
 */
export const clientsShowing = (filter: ClientFilter) => ({ clientFilter: filter });

/** The filter the link that opened the page asked for, else All. */
export function filterFromHistory(): ClientFilter {
  const f = (history.state as { clientFilter?: unknown } | null)?.clientFilter;
  return f === 'wired' || f === 'wireless' || f === 'blocked' || f === 'offline' ? f : 'all';
}

/**
 * Known but not here now: not associated to a radio and not heard from on a
 * bridge port in the last few minutes. A DHCP lease does not count: a phone
 * that left keeps one for up to 12 hours. Without the bridge table (it could
 * not be read), live connections stand in; they too outlast a visit (an open
 * TCP connection stays in the table for up to two hours), so that is the
 * weaker answer. Behind a repeater (`via`): its address answered there in the
 * last few minutes.
 */
export function isOffline(c: Client): boolean {
  if (c.wireless || c.wired || c.via) return false;
  return c.bridgeKnown ? true : !c.active;
}

/**
 * "Wired" only for a device heard from on a cable port (or behind a mesh
 * node). Without the bridge table there is no telling, so the filter holds
 * none.
 */
export function matchesFilter(c: Client, f: ClientFilter): boolean {
  switch (f) {
    case 'all':
      return true;
    case 'wireless':
      // Behind a repeater: through its WiFi, as the Dashboard counts it.
      return !!c.wireless || !!c.via;
    case 'wired':
      return !!c.wired && !c.block?.enabled;
    case 'blocked':
      return !!c.block?.enabled;
    case 'offline':
      return isOffline(c);
  }
}

// ---------------------------------------------------------------------------
// Editing: alias + fixed IP live in a dhcp `host` section; blocking is a
// firewall rule (see model/firewall.ts).

export interface ClientSettings {
  /** DNS name for the client; empty for none. */
  alias: string;
  fixedIp: boolean;
  ip: string;
}

export function clientSettings(c: Client): ClientSettings {
  return {
    alias: c.reservation?.name ?? '',
    fixedIp: !!c.reservation?.ip,
    ip: c.reservation?.ip ?? c.ip ?? '',
  };
}

const HOSTNAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/** First problem with the settings, or null. */
export function validateClientSettings(
  s: ClientSettings,
  c: Client,
  subnets: Subnet[],
  dhcp: UciConfig | undefined,
): string | null {
  if (s.alias && !HOSTNAME.test(s.alias)) {
    return 'Alias is used as a DNS name: letters, digits and hyphens only, no spaces.';
  }
  if (!s.fixedIp) return null;
  if (!isIPv4(s.ip)) return 'Enter an IPv4 address.';
  const subnet = subnets.find((n) => inSubnet(s.ip, n.address, n.prefix));
  if (!subnet) return `${s.ip} is not in any local network.`;
  if (s.ip === subnet.gateway) return `${s.ip} is the router's own address.`;
  const taken = dhcp
    ? sectionsOfType(dhcp, 'host').find((h) => h['.name'] !== c.reservation?.section && str(h.ip) === s.ip)
    : undefined;
  if (taken) return `${s.ip} is already reserved for ${str(taken.name) ?? list(taken.mac)[0] ?? 'another device'}.`;
  return null;
}

/**
 * Ops that make the dhcp host section match `s`. A reservation with neither
 * a name nor an address is deleted. Shared reservations (several MACs) are
 * edited in place, which affects every MAC on them.
 */
export function clientSettingsOps(s: ClientSettings, c: Client, dhcp: UciConfig): UciOp[] {
  const values = { name: s.alias, ip: s.fixedIp ? s.ip : '' };
  const r = c.reservation;
  if (!s.alias && !s.fixedIp) return r ? [{ op: 'delete', config: 'dhcp', section: r.section }] : [];
  if (r) return diffSection('dhcp', r.section, dhcp[r.section], values);
  return [
    {
      op: 'add',
      config: 'dhcp',
      type: 'host',
      values: { mac: [c.mac.toUpperCase()], ...(s.alias ? { name: s.alias } : {}), ...(s.fixedIp ? { ip: s.ip } : {}) },
    },
  ];
}

// ---------------------------------------------------------------------------
// Presentation helpers for the client list (additive to the merge above).

/** Copy channel and width from each station's serving device into its link. */
export function withRadioInfo(
  clients: Client[],
  devices: { ifname: string; info?: { channel?: number; htmode?: string } }[],
): Client[] {
  const by = new Map(devices.map((d) => [d.ifname, d.info]));
  return clients.map((c) => {
    // A station on an access point already carries that radio's details.
    const info = c.wireless && !c.wireless.ap && by.get(c.wireless.ifname);
    return info ? { ...c, wireless: { ...c.wireless!, channel: info.channel, htmode: info.htmode } } : c;
  });
}

/** Every address the client is known by: lease, other leases, IPv6 hints. */
export function clientAddresses(c: Client): string[] {
  return [c.ip, ...(c.otherAddresses ?? []).map((o) => o.ip), ...(c.ip6 ?? [])].filter((x): x is string => !!x);
}

// Hostname patterns, checked before the OUI vendor's kind: names are set by
// the device itself and also cover private (randomized) MACs.
const NAME_KINDS: [RegExp, DeviceKind][] = [
  [/iphone|android|galaxy|pixel|redmi|oneplus|huawei|honor|oppo|vivo|xiaomi|moto|phone/i, 'phone'],
  [/ipad|tablet|kindle|fire-?hd/i, 'phone'],
  [/macbook|imac|mac-?mini|mac-?pro|desktop-|laptop|thinkpad|notebook|-pc\b|^pc-|surface|chromebook|ubuntu|fedora|debian|raspberrypi|workstation/i, 'computer'],
  [/apple-?tv|appletv|chromecast|roku|fire-?tv|aftm|webos|lgwebos|bravia|samsung-?tv|\btv\b|-tv|tv-|shield|vizio|tizen/i, 'tv'],
  [/playstation|ps[345]|xbox|nintendo|steam-?deck/i, 'console'],
  [/sonos|homepod|echo|alexa|google-?home|nest-?(mini|audio|hub)|speaker|bose/i, 'speaker'],
  [/cam(era)?\b|doorbell|ring-|reolink|hikvision|wyze|arlo/i, 'camera'],
  [/printer|epson|canon|brother|hp[0-9a-f]{6}|laserjet|officejet|deskjet/i, 'printer'],
  [/nas\b|synology|diskstation|qnap|truenas/i, 'nas'],
  [/esp[-_]|esp32|esp8266|tasmota|shelly|tuya|wled|hue|tradfri|zigbee|thermostat|ecobee|plug|bulb|sensor|vacuum|roborock|roomba|miio/i, 'iot'],
  [/router|openwrt|switch|access-?point|\bap\b|mesh|repeater|extender/i, 'network'],
];

/** Device type for the list icon: from the hostname, else from the OUI vendor. */
export function clientKind(c: Client): DeviceKind | undefined {
  const name = c.name ?? '';
  for (const [re, kind] of NAME_KINDS) if (re.test(name)) return kind;
  return ouiVendor(c.mac)?.kind;
}
