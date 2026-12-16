// Who can reach what. Every path between the internet, this router, each
// local network and each device, worked out from the firewall config the way
// fw4 decides it:
//
//   - Devices on one network reach each other directly (a bridge); the
//     firewall never sees that traffic.
//   - Otherwise rules for the pair are read in config order and the first
//     one that covers the whole path decides. Rules covering part of it (some
//     ports, some devices, some hours) are collected on the way.
//   - With no deciding rule, the zone policy decides (model/policy: input for
//     the router, the zone's forward policy within a zone, a forwarding or
//     the default between zones).
//   - From the internet, port forwards (DNAT) open single ports to a device;
//     fw4 accepts forwarded connections without a rule.
//
// Arrows point the way a connection starts; replies always come back.
//
// What netui cannot read (address sets filled while the router runs, marks,
// raw nftables in `extra`, firewall include files) never shows as blocked: a
// path that only such a rule could open is "unknown", "Can't tell" in the UI.

import type { FirewallExtras, UciConfig, UciSection } from '../api/types';
import { bool, list, sectionsOfType, str, type UciOp } from '../api/uci';
import { inSubnet, isIPv4, parseCidr } from '../lib/ip';
import { displayName, type Client } from './clients';
import { normalizeFilters, RESOLVERS, type DnsForcers } from './contentFilter';
import { DMZ_NAME } from './firewall';
import { networkLabel, type Subnet } from './network';
import { cellOps, policyMatrix, ROUTER, zoneList, type PolicyCell, type PolicyMatrix, type Zone } from './policy';

// ---------------------------------------------------------------------------
// Places and paths

export type Place =
  | { kind: 'internet' }
  | { kind: 'router' }
  | { kind: 'network'; network: string }
  | { kind: 'device'; mac: string }
  /** A firewall zone that matches by device or subnet and holds none of the networks netui knows. */
  | { kind: 'zone'; zone: string };

export const INTERNET: Place = { kind: 'internet' };
export const THE_ROUTER: Place = { kind: 'router' };
export const net = (network: string): Place => ({ kind: 'network', network });
export const dev = (mac: string): Place => ({ kind: 'device', mac });

export function placeKey(p: Place): string {
  return p.kind === 'network' ? `network:${p.network}` : p.kind === 'device' ? `device:${p.mac}` : p.kind === 'zone' ? `zone:${p.zone}` : p.kind;
}

export function parsePlace(key: string): Place | undefined {
  if (key === 'internet') return INTERNET;
  if (key === 'router') return THE_ROUTER;
  const m = /^(network|device|zone):(.+)$/.exec(key);
  if (!m) return undefined;
  return m[1] === 'network' ? net(m[2]!) : m[1] === 'zone' ? { kind: 'zone', zone: m[2]! } : dev(m[2]!.toLowerCase());
}

/**
 * all: everything; some: some services, devices or hours; none: blocked;
 * same: the same network, not filtered; unknown: depends on something netui
 * cannot read.
 */
export type Level = 'all' | 'some' | 'none' | 'same' | 'unknown';

/** What a rule or port forward opens: "tcp" + "22 443", "" ports = every port. */
export interface Opening {
  proto: string;
  ports: string;
  /** Also narrowed by something else (some devices, some hours, an address list). */
  conditional?: boolean;
  /** For one address family only. */
  family?: 'ipv4' | 'ipv6';
}

/** One reason behind a path, as a sentence, with the section it comes from. */
export interface Why {
  text: string;
  section?: string;
  /** Where it is edited: a Firewall & Security tab. */
  tab?: 'rules' | 'forwards' | 'policies';
}

export interface ForwardInfo {
  section: string;
  name: string;
  proto: string;
  /** External port(s), "443" or "8080-8089". */
  external: string;
  /** Internal port(s) on the device. */
  internal: string;
  destIp: string;
  /** Only from these addresses, when set. */
  srcIp?: string;
  /** The zone it takes traffic from: an internet zone, or a local one. */
  srcZone: string;
  /** Limited to some senders in another way (MAC, source port, address list). */
  limited?: boolean;
  /** Ports an earlier forward takes first: they never reach this one. */
  shadowed?: { ports: string; by: string }[];
  /** Ports a traffic rule blocks before the forward is accepted: 'all', or the ports. */
  blocked?: string;
  /** NAT loopback: the same forward, used from inside through the router's internet address. */
  loopback?: boolean;
  /** Opened by the device itself (UPnP, NAT-PMP): a mapping active now, not in the config. */
  upnp?: boolean;
  /** Added by a service, not in the config (an ad blocker's DNS redirect, say). */
  injected?: string;
}

export interface Path {
  level: Level;
  /** The arrow's label: "Everything", "DNS, DHCP", "Ports 22, 443", "Blocked", "Can't tell". */
  label: string;
  /** What decided the base answer, so a check can offer a fix. */
  decided: 'same' | 'rule' | 'policy' | 'forward' | 'none';
  /** The policy cell, when the zone policy decided. */
  cell?: PolicyCell;
  /** Without the partial rules: allowed or blocked. */
  base?: 'allow' | 'block';
  /** What gets through a blocked base. */
  openings: Opening[];
  /** What an allowed base loses. */
  closed: Opening[];
  forwards: ForwardInfo[];
  /** From the internet: what rules alone let through, port forwards aside. */
  routed?: Path;
  /** From the internet: opened by rules only, so over IPv6 (or routed IPv4), not through NAT. */
  ruleOnly?: boolean;
  /** Blocked right now by something outside the firewall rules (a pause), with the reason. */
  held?: string;
  why: Why[];
  /** Rules netui cannot evaluate that touch this path. */
  unsure: Why[];
  /** Services open to anyone on the internet that are commonly attacked. */
  risky: string[];
  /** From the internet: only some sender addresses may use it. */
  restricted?: boolean;
  /** Number of TCP/UDP ports a 'some' path from the internet opens; Infinity for every port. */
  portCount?: number;
}

export interface AccessContext {
  fw: UciConfig;
  subnets: Subnet[];
  clients: Client[];
  /** The zone this browser reaches the router through: fixes never cut it off. */
  uiZone?: string;
  /** The wireless config, for WiFi client isolation between devices on one network. */
  wireless?: UciConfig;
  /** The network config: which networks are tunnels (routed, not bridged). */
  network?: UciConfig;
  /** Networks that carry a default route right now: their zone is an internet zone. */
  uplinkNetworks?: string[];
  /** The DHCP config: which networks hand out a content filter's DNS servers. */
  dhcp?: UciConfig;
  /** Ad blocking's and DNS over HTTPS's configs: their force DNS sends a network's lookups past the content filter. */
  forcers?: DnsForcers;
  /** What changes reachability outside the firewall config (see Outside). */
  outside?: Outside;
  /** What fw4 applies besides its config (netui.services firewall); null: could not be read. */
  extras?: FirewallExtras | null;
}

/** Things the firewall config does not hold, read from elsewhere by the caller. */
export interface Outside {
  /** Automatic port forwarding: on for these networks, and the mappings active now. */
  upnp?: { networks: string[]; mappings: { proto: string; external: string; internal: string; ip: string; name: string }[] };
  /** A tunnel service on the router that publishes devices from an outside account. */
  tunnel?: boolean;
  /** Networks behind a sign-in portal. */
  portal?: string[];
  /** MACs paused right now (People), with what to say. */
  paused?: Record<string, string>;
  /** MACs with a bedtime schedule, with what to say. */
  bedtime?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Services

const SERVICE_PORTS: Record<string, string> = {
  '20': 'File transfer (FTP)',
  '21': 'File transfer (FTP)',
  '22': 'SSH',
  '23': 'Telnet',
  '25': 'Mail',
  '53': 'DNS',
  '67': 'DHCP',
  '68': 'DHCP',
  '67-68': 'DHCP',
  '80': 'Web',
  '110': 'Mail',
  '123': 'Time (NTP)',
  '137-139': 'File sharing',
  '139': 'File sharing',
  '143': 'Mail',
  '443': 'Web',
  '445': 'File sharing',
  '500': 'IPsec',
  '4500': 'IPsec',
  '465': 'Mail',
  '515': 'Printing',
  '546': 'DHCPv6',
  '548': 'File sharing',
  '554': 'Camera streams',
  '587': 'Mail',
  '631': 'Printing',
  '853': 'Encrypted DNS',
  '993': 'Mail',
  '995': 'Mail',
  '1194': 'OpenVPN',
  '1883': 'MQTT',
  '1900': 'Discovery (SSDP)',
  '3306': 'Database',
  '3389': 'Remote desktop',
  '5353': 'Discovery (mDNS)',
  '5432': 'Database',
  '5900': 'Screen sharing',
  '6379': 'Database',
  '8080': 'Web (8080)',
  '8443': 'Web (8443)',
  '8883': 'MQTT',
  '9100': 'Printing',
  '27017': 'Database',
  '51820': 'WireGuard',
};

/** Open to anyone, these are what scanners try first. */
const RISKY = new Set(['File transfer (FTP)', 'Telnet', 'File sharing', 'Remote desktop', 'Screen sharing', 'Database', 'MQTT']);

/** The service a port or range is known for. */
export function serviceOf(spec: string): string | undefined {
  return SERVICE_PORTS[spec.replace(':', '-')];
}

function ranges(spec: string): [number, number][] {
  return spec
    .split(/[\s,]+/)
    .map((p) => /^(\d+)(?:[-:](\d+))?$/.exec(p))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => [Number(m[1]), Number(m[2] ?? m[1])] as [number, number])
    .filter(([a, b]) => a <= b);
}

/** How many ports an opening covers; Infinity for "every port". */
export function portCount(openings: Opening[]): number {
  let n = 0;
  const seen = new Set<string>();
  for (const o of openings) {
    if (!o.ports) return Infinity;
    for (const [a, b] of ranges(o.ports)) {
      for (let p = a; p <= b && n < 70000; p++) {
        if (!seen.has(String(p))) {
          seen.add(String(p));
          n++;
        }
      }
    }
  }
  return n;
}

/** "DNS, DHCP", "Ports 22, 8080", "41 ports", "Every port". */
export function openingsLabel(openings: Opening[]): string {
  if (!openings.length) return 'Some services';
  if (openings.some((o) => !o.ports)) {
    const protos = new Set(openings.filter((o) => !o.ports).flatMap((o) => o.proto.split(' ')));
    return protos.has('tcp') && protos.has('udp') ? 'Every port' : `Every ${[...protos].join('/').toUpperCase()} port`;
  }
  const names: string[] = [];
  const others: string[] = [];
  for (const o of openings) {
    for (const spec of o.ports.split(/[\s,]+/).filter(Boolean)) {
      const s = serviceOf(spec);
      if (s) {
        if (!names.includes(s)) names.push(s);
      } else if (!others.includes(spec)) others.push(spec);
    }
  }
  const count = portCount(openings);
  if (names.length + Math.min(others.length, 1) > 3 || others.length > 3) return `${count} ports`;
  const parts = [...names];
  if (others.length) parts.push(`${others.length === 1 && !others[0]!.includes('-') ? 'Port' : 'Ports'} ${others.join(', ')}`);
  return parts.join(', ');
}

// ---------------------------------------------------------------------------
// Endpoints

interface End {
  place: Place;
  label: string;
  /** Zones it lives in: one for a network or device, the uplink zones for the internet. */
  zones: Zone[];
  network?: string;
  subnet?: Subnet;
  mac?: string;
  ip?: string;
  /** A device's IPv4 addresses: the one it has and the one reserved for it. */
  ips: string[];
  ip6?: string[];
  client?: Client;
}

/** Everything computed once per config. */
interface Model {
  ctx: AccessContext;
  zones: Zone[];
  uplinks: Zone[];
  matrix: PolicyMatrix;
  defaults?: UciSection;
  /** Verdict rules for any source zone: fw4 reads them first, in the base chains. */
  anyRules: UciSection[];
  /** Verdict rules for one source zone, in config order. */
  zoneRules: UciSection[];
  forwardings: UciSection[];
  /** Port forwards from the internet to a device, in config order. */
  forwards: ForwardInfo[];
  dmz: UciSection[];
  /** Forwards from the internet to the router itself (no dest_ip). */
  routerForwards: ForwardInfo[];
  /** Port forwards from a local zone to a device, and to the router. */
  localForwards: ForwardInfo[];
  localRedirects: ForwardInfo[];
  /** Include files and zone options netui does not interpret. */
  unread: Why[];
  wifi: WifiIface[];
}

// ---------------------------------------------------------------------------
// WiFi client isolation
//
// Two wifi-iface options keep devices on one network apart (netifd 25.12,
// system_bridge_set_wireless / system_bridge_addif):
//   isolate         hostapd's ap_isolate plus no hairpin on the bridge port:
//                   devices on the same WiFi interface (one SSID on one band
//                   of one router) cannot reach each other. Wired devices,
//                   the other band and other routers' WiFi still can.
//   bridge_isolate  the bridge port is isolated: no traffic between two
//                   isolated ports (or back out the same one).
// Access points get the gateway's wifi-iface options with sync, so the
// gateway's settings stand for theirs.

interface WifiIface {
  ssid: string;
  /** "2.4 GHz", "5 GHz", "6 GHz" (as clients carry it), when known. */
  band?: string;
  networks: string[];
  isolate: boolean;
  bridgeIsolate: boolean;
}

const BAND_NAME: Record<string, string> = { '2g': '2.4 GHz', '5g': '5 GHz', '6g': '6 GHz', '60g': '60 GHz' };

function wifiIfaces(wireless: UciConfig | undefined): WifiIface[] {
  if (!wireless) return [];
  const radios = new Map(sectionsOfType(wireless, 'wifi-device').map((d) => [d['.name'], d]));
  return sectionsOfType(wireless, 'wifi-iface')
    .filter((s) => (str(s.mode) ?? 'ap') === 'ap' && str(s.disabled) !== '1' && str(s.ssid))
    .map((s) => {
      const dev = str(s.device) ?? '';
      const r = radios.get(dev);
      const hw = str(r?.hwmode);
      const code = str(r?.band) ?? /^netui_aps_(\w+)$/.exec(dev)?.[1] ?? (hw === '11a' ? '5g' : hw === '11g' || hw === '11b' ? '2g' : undefined);
      return {
        ssid: str(s.ssid)!,
        band: code ? BAND_NAME[code] : undefined,
        networks: list(s.network),
        isolate: bool(s.isolate, false),
        bridgeIsolate: bool(s.bridge_isolate, false),
      };
    });
}

function ifaceOf(m: Model, c: Client): WifiIface | undefined {
  const w = c.wireless;
  if (!w?.ssid) return undefined;
  const same = m.wifi.filter((i) => i.ssid === w.ssid);
  const band = same.filter((i) => i.band && i.band === w.band);
  const pick = band.length ? band : same;
  // Several interfaces could be the one (two radios on a band): only when they agree.
  return pick.length && pick.every((i) => i.isolate === pick[0]!.isolate && i.bridgeIsolate === pick[0]!.bridgeIsolate) ? pick[0] : undefined;
}

/** Why two devices on one network cannot reach each other, or undefined when they can. */
function keptApart(m: Model, a: Client, b: Client): string | undefined {
  const ia = ifaceOf(m, a);
  const ib = ifaceOf(m, b);
  if (!ia || !ib || !a.wireless || !b.wireless) return undefined;
  // Different routers: the access point's uplink is a wired port.
  if ((a.wireless.ap?.mac ?? '') !== (b.wireless.ap?.mac ?? '')) return undefined;
  // Isolation holds within one interface: two radios carrying the same name meet on the bridge.
  if (ia === ib && ia.isolate && a.wireless.ifname === b.wireless.ifname) return `WiFi isolation on ${ia.ssid}${ia.band ? ` (${ia.band})` : ''} keeps devices on it apart.`;
  if (ia.bridgeIsolate && ib.bridgeIsolate) return `Bridge isolation on ${ia === ib ? ia.ssid : `${ia.ssid} and ${ib.ssid}`} keeps them apart.`;
  return undefined;
}

/** The isolated WiFi on a network, as a sentence, or undefined. */
function isolationNote(m: Model, network: string): string | undefined {
  const on = m.wifi.filter((i) => i.networks.includes(network) && (i.isolate || i.bridgeIsolate));
  if (!on.length) return undefined;
  const names = [...new Set(on.map((i) => i.ssid))];
  const bridge = on.some((i) => i.bridgeIsolate);
  return `WiFi isolation is on for ${names.join(', ')}: devices on the same WiFi band of one router can't reach each other.${bridge ? ' With bridge isolation, that router\'s other isolated WiFi is kept apart too.' : ''} Wired devices${bridge ? '' : ', the other band'} and devices on other access points still can.`;
}

const enabled = (s: UciSection) => bool(s.enabled, true);

/** fw4 takes any prefix of a target or policy name: "ACC", "rej". Undefined for MARK, NOTRACK and the like, and for no target at all (fw4 then emits no verdict). */
function verdictOf(v: string | undefined): 'accept' | 'block' | undefined {
  const t = (v ?? '').toUpperCase();
  if (!t) return undefined;
  if ('ACCEPT'.startsWith(t)) return 'accept';
  if ('REJECT'.startsWith(t) || 'DROP'.startsWith(t)) return 'block';
  return undefined;
}

/** The TCP/UDP part of a proto option, the way fw4's parse_protocol reads it. */
function protocols(v: unknown): { tcpUdp: string[]; other: string[]; negated: boolean } {
  const tcpUdp = new Set<string>();
  const other: string[] = [];
  let negated = false;
  const words = list(v).flatMap((w) => w.toLowerCase().split(/[\s,]+/)).filter(Boolean);
  for (let w of words.length ? words : ['tcp', 'udp']) {
    if (w.startsWith('!')) {
      negated = true;
      w = w.slice(1);
    }
    if (w === 'all' || w === 'any' || w === '*' || w === 'tcpudp') ['tcp', 'udp'].forEach((p) => tcpUdp.add(p));
    else if (w === 'tcp' || w === '6') tcpUdp.add('tcp');
    else if (w === 'udp' || w === '17') tcpUdp.add('udp');
    else other.push(w);
  }
  return { tcpUdp: ['tcp', 'udp'].filter((p) => tcpUdp.has(p)), other, negated };
}

const macOf = (v: string) => v.toLowerCase().replace(/^!/, '').replace(/-/g, ':');

function forwardOf(s: UciSection, fallbackZone: string): ForwardInfo {
  const external = list(s.src_dport).join(' ');
  const { tcpUdp } = protocols(s.proto);
  const by = str(s.source);
  return {
    section: by ? '' : s['.name'],
    name: by ? `added by ${by}` : (str(s.name) ?? 'Port forward'),
    ...(by ? { injected: by } : {}),
    proto: tcpUdp.join(' '),
    external,
    internal: str(s.dest_port) ?? external,
    destIp: str(s.dest_ip) ?? '',
    srcIp: list(s.src_ip).join(' ') || undefined,
    srcZone: str(s.src) ?? fallbackZone,
    // Other conditions fw4 honors: not from just anyone, or not always.
    limited: ['src_mac', 'src_port', 'src_dip', 'ipset', 'limit', 'mark', 'start_time', 'stop_time', 'start_date', 'stop_date', 'weekdays'].some((k) => s[k] !== undefined) || (!!str(s.family) && str(s.family) !== 'any'),
  };
}

function protosOverlap(a: string, b: string): boolean {
  const pa = new Set(a.split(' '));
  return b.split(' ').some((p) => pa.has(p));
}

const span = (spec: string): [number, number][] => (spec ? ranges(spec) : [[1, 65535]]);
const spec = (rs: [number, number][]) => rs.map(([a, b]) => (a === b ? String(a) : `${a}-${b}`)).join(' ');

/** Ports of `b` that `a` covers too, as a spec. */
function overlap(a: string, b: string): string {
  const out: [number, number][] = [];
  for (const [x1, x2] of span(b)) {
    for (const [y1, y2] of span(a)) {
      const lo = Math.max(x1, y1);
      const hi = Math.min(x2, y2);
      if (lo <= hi) out.push([lo, hi]);
    }
  }
  return spec(out);
}

/** `o` without the ports the `taken` openings already cover, per protocol. */
function subtract(o: Opening, taken: Opening[]): Opening[] {
  const out: Opening[] = [];
  for (const proto of o.proto.split(' ')) {
    let left = span(o.ports);
    for (const t of taken) {
      if (!t.proto.split(' ').includes(proto)) continue;
      for (const [a, b] of span(t.ports)) {
        left = left.flatMap(([x, y]) => {
          if (b < x || a > y) return [[x, y] as [number, number]];
          const keep: [number, number][] = [];
          if (x < a) keep.push([x, a - 1]);
          if (y > b) keep.push([b + 1, y]);
          return keep;
        });
      }
    }
    if (!left.length) continue;
    const ports = left.length === 1 && left[0]![0] === 1 && left[0]![1] === 65535 ? '' : spec(left);
    const same = out.find((x) => x.ports === ports);
    if (same) same.proto = `${same.proto} ${proto}`;
    else out.push({ ...o, proto, ports });
  }
  return out;
}

const models = new WeakMap<AccessContext, Model>();

function model(ctx: AccessContext): Model {
  const cached = models.get(ctx);
  if (cached) return cached;
  // A zone switched off does not exist for fw4: its networks are in no zone.
  const local = new Set(ctx.subnets.map((n) => n.network));
  const zones = zoneList(ctx.fw, ctx.network)
    .filter((z) => bool(ctx.fw[z.section]?.enabled, true))
    // A zone that carries the default route and none of the local networks is
    // the internet, whatever its name, whatever it forwards to, and with or
    // without masquerading.
    .map((z) => {
      const up = z.networks.some((n) => ctx.uplinkNetworks?.includes(n));
      if (!z.internet && up && !z.networks.some((n) => local.has(n))) return { ...z, internet: true };
      // Masquerading alone does not make a zone the internet: one whose networks
      // all have a fixed address and no gateway, and carry no default route,
      // is a local network someone turned masquerading on for.
      if (z.internet && z.name !== 'wan' && ctx.network && !up && z.networks.length) {
        const ifaces = z.networks.map((n) => ctx.network![n]);
        if (ifaces.every((i) => i && str(i.proto) === 'static' && !str(i.gateway))) return { ...z, internet: false };
      }
      return z;
    });
  const uplinks = zones.filter((z) => z.internet);
  const uplinkNames = new Set(uplinks.map((z) => z.name));
  // What services hand fw4 is parsed before the config, so it comes first in every chain.
  const injected = (list: FirewallExtras['rules'] | undefined, type: string): UciSection[] =>
    (list ?? []).map((x, i) => ({ ...x, '.name': x.name, '.type': type, '.anonymous': true, '.index': -10000 + i }) as unknown as UciSection);
  const verdicts = [...injected(ctx.extras?.rules, 'rule'), ...sectionsOfType(ctx.fw, 'rule')].filter((r) => enabled(r) && verdictOf(str(r.target)) !== undefined);
  // fw4 puts rules for any source zone into the base input/forward chains,
  // ahead of the jumps into each zone's own chains: they are read first,
  // wherever they stand in the config.
  const anyRules = verdicts.filter((r) => str(r.src) === '*');
  const zoneRules = verdicts.filter((r) => str(r.src) !== '*');
  const zoneNames = new Set(zones.map((z) => z.name));
  // A forwarding that names a zone fw4 does not know is void.
  const forwardings = sectionsOfType(ctx.fw, 'forwarding').filter(
    (f) => enabled(f) && [str(f.src), str(f.dest)].every((z) => z === '*' || (z !== undefined && zoneNames.has(z))),
  );

  const fallback = uplinks[0]?.name ?? 'wan';
  // fw4 skips a redirect without a source zone.
  const redirects = [...injected(ctx.extras?.redirects, 'redirect'), ...sectionsOfType(ctx.fw, 'redirect')].filter(
    (s) => enabled(s) && (str(s.target) ?? 'DNAT').toUpperCase() === 'DNAT' && str(s.src),
  );
  const routerIps = new Set(ctx.subnets.map((n) => n.gateway));
  const dmz = redirects.filter((s) => str(s.name) === DMZ_NAME);
  const forwards: ForwardInfo[] = [];
  const routerForwards: ForwardInfo[] = [];
  const localForwards: ForwardInfo[] = [];
  const localRedirects: ForwardInfo[] = [];
  const unread: Why[] = [];
  const earlier: ForwardInfo[] = [];
  for (const s of redirects) {
    if (str(s.name) === DMZ_NAME) continue;
    const f = forwardOf(s, fallback);
    if (!zones.some((z) => z.name === f.srcZone) || !f.proto) continue;
    // Each zone has its own DNAT chain, filled in config order: the first
    // forward for a port takes it.
    for (const e of earlier) {
      // Only a forward without conditions of its own takes the port from everyone.
      if (e.srcZone !== f.srcZone || !protosOverlap(e.proto, f.proto) || e.srcIp || e.limited) continue;
      const o = overlap(e.external, f.external);
      if (o) f.shadowed = [...(f.shadowed ?? []), { ports: o, by: e.name }];
    }
    earlier.push(f);
    const fromInternet = uplinkNames.has(f.srcZone);
    // Sent to one of the router's own addresses: the router itself answers.
    const toRouter = !f.destIp || routerIps.has(f.destIp);
    if (fromInternet) (toRouter ? routerForwards : forwards).push(f);
    else (toRouter ? localRedirects : localForwards).push(f);
    // NAT loopback: fw4 repeats the forward for devices in the target's own
    // zone (or the zones listed) that use the router's internet address.
    if (fromInternet && !toRouter && bool(s.reflection, true) && !f.destIp.includes(':')) {
      const destZone = str(s.dest) ?? zones.find((z) => z.networks.some((n) => ctx.subnets.some((sn) => sn.network === n && inSubnet(f.destIp, sn.address, sn.prefix))))?.name;
      for (const z of s.reflection_zone !== undefined ? list(s.reflection_zone) : destZone ? [destZone] : []) {
        localForwards.push({ ...f, srcZone: z, loopback: true, shadowed: undefined });
      }
    }
  }

  // What the firewall applies besides its config, where netui cannot evaluate it.
  for (const o of ctx.extras?.other ?? []) {
    unread.push({ text: `${o.source} hands the firewall ${o.type === 'include' ? 'an include file' : `a ${o.type}`}, which netui does not read.` });
  }
  for (const f of ctx.extras?.files ?? []) {
    // miniupnpd's hooks only jump to the chains its mappings fill: those are counted from its status.
    if (/miniupnpd/.test(f.path)) continue;
    unread.push({ text: `The firewall loads ${f.path} (${f.lines} line${f.lines === 1 ? '' : 's'}), which netui does not read.` });
  }
  for (const t of ctx.extras?.tables ?? []) {
    // Another table's chains run beside the firewall's: they can stop more, but an accept there
    // does not get past this firewall. A NAT chain at the start can redirect a connection,
    // which the firewall then lets through like a port forward.
    const redirecting = t.chains.filter((c) => c.type === 'nat' && (c.hook === 'prerouting' || c.hook === 'output') && c.rules > 0);
    if (redirecting.length) {
      unread.push({ text: `The nftables table ${t.family} ${t.name} (kept by another program) can redirect connections (${redirecting.map((c) => c.name).join(', ')}): netui does not read it.` });
    }
  }
  for (const inc of sectionsOfType(ctx.fw, 'include')) {
    if (!enabled(inc)) continue;
    // fw4 ignores script includes that are not marked for it.
    if ((str(inc.type) ?? 'script') === 'script' && !bool(inc.fw4_compatible, false)) continue;
    const path = str(inc.path) ?? '';
    // netui's own include builds speed limits and pauses, read separately.
    if (inc['.name'] === 'netui_limits' || path.startsWith('/usr/share/netui/')) continue;
    unread.push({ text: `The firewall loads ${path || 'an include file'}, which netui does not read.`, section: inc['.name'] });
  }
  for (const z of sectionsOfType(ctx.fw, 'zone')) {
    if (!bool(z.enabled, true)) continue;
    if (list(z.network).length && (z.device !== undefined || z.subnet !== undefined)) {
      unread.push({ text: `The zone ${str(z.name)} also matches ${[...list(z.device), ...list(z.subnet)].join(', ')}: traffic from there follows that zone's rules, wherever this map puts it.`, section: z['.name'] });
    }
    if (str(z.family) && str(z.family) !== 'any') {
      unread.push({ text: `The zone ${str(z.name)} covers ${str(z.family) === 'ipv4' ? 'IPv4' : 'IPv6'} only; the other protocol follows the firewall's defaults.`, section: z['.name'] });
    }
  }
  const m: Model = {
    ctx,
    zones,
    uplinks,
    matrix: policyMatrix(ctx.fw, ctx.uiZone, ctx.network),
    defaults: sectionsOfType(ctx.fw, 'defaults')[0],
    anyRules,
    zoneRules,
    forwardings,
    forwards,
    dmz: dmz.filter((s) => uplinkNames.has(str(s.src) ?? fallback)),
    routerForwards,
    localForwards,
    localRedirects,
    unread,
    wifi: wifiIfaces(ctx.wireless),
  };
  models.set(ctx, m);
  return m;
}

function zoneOf(m: Model, network: string): Zone | undefined {
  return m.zones.find((z) => z.networks.includes(network));
}

/** Local networks netui shows: every network in a zone that is not an uplink. */
export function localNetworks(ctx: AccessContext): string[] {
  const m = model(ctx);
  const known = new Set(ctx.subnets.map((s) => s.network));
  const out: string[] = [];
  for (const z of m.zones) {
    if (z.internet) continue;
    for (const n of z.networks) if (!out.includes(n) && (known.has(n) || !(n.endsWith('6') && z.networks.includes(n.slice(0, -1))))) out.push(n);
  }
  // Networks with an address but no zone are still networks (the firewall's defaults apply).
  for (const s of ctx.subnets) if (!out.includes(s.network) && !m.uplinks.some((z) => z.networks.includes(s.network))) out.push(s.network);
  return out;
}

function resolve(m: Model, p: Place): End {
  const { ctx } = m;
  switch (p.kind) {
    case 'internet':
      return { place: p, label: 'Internet', zones: m.uplinks, ips: [] };
    case 'router':
      return { place: p, label: 'This router', zones: [], ips: [] };
    case 'zone': {
      const z = m.zones.find((x) => x.name === p.zone);
      return { place: p, label: `Zone ${p.zone}`, zones: z ? [z] : [], ips: [] };
    }
    case 'network': {
      const z = zoneOf(m, p.network);
      return {
        place: p,
        label: networkLabel(p.network),
        zones: z ? [z] : [],
        network: p.network,
        subnet: ctx.subnets.find((s) => s.network === p.network),
        ips: [],
      };
    }
    case 'device': {
      const c = ctx.clients.find((x) => x.mac === p.mac);
      // The address it has now and the one reserved for it: a rule or forward
      // for either is about this device.
      const ips = [...new Set([c?.ip, c?.reservation?.ip].filter((x): x is string => !!x))];
      const ip = ips[0];
      const network = c?.network ?? (ip ? ctx.subnets.find((s) => inSubnet(ip, s.address, s.prefix))?.network : undefined);
      const z = network ? zoneOf(m, network) : undefined;
      return {
        place: p,
        label: c ? displayName(c) : p.mac,
        zones: z ? [z] : [],
        network,
        mac: p.mac,
        ip,
        ips,
        ip6: c?.ip6,
        client: c,
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Rule matching

type Match = 'full' | 'partial' | 'none' | 'unsure';

/** How an address condition covers an endpoint. */
function addrMatch(values: string[], e: End): Match {
  if (!values.length) return 'full';
  // Some of the internet, and some address of the router: part of the traffic.
  if (e.place.kind === 'internet' || e.place.kind === 'router' || e.place.kind === 'zone') return 'partial';
  let some = false;
  let unsure = false;
  for (const raw of values) {
    const not = raw.startsWith('!');
    const v = not ? raw.slice(1) : raw;
    // Negated: everything but. Full when the endpoint lies outside, none inside.
    const out = (m: Match): Match => (!not ? m : m === 'full' ? 'none' : m === 'none' ? 'full' : m);
    let m: Match;
    if (v.includes(':')) {
      // IPv6. A network: one of its devices, so part of it. A device: its own
      // known addresses; without any on record netui cannot tell.
      if (e.place.kind === 'network') m = 'partial';
      else if (e.ip6?.some((a) => a.toLowerCase() === v.toLowerCase().split('/')[0])) m = 'full';
      // The neighbor table rarely lists every address a device uses: a miss proves nothing.
      else m = 'unsure';
    } else {
      const c = parseCidr(v) ?? (isIPv4(v) ? { address: v, prefix: 32 } : null);
      if (!c) m = 'unsure';
      else if (e.place.kind === 'network') {
        if (!e.subnet) m = 'unsure';
        else if (c.prefix <= e.subnet.prefix && inSubnet(e.subnet.address, c.address, c.prefix)) m = 'full';
        else m = inSubnet(c.address, e.subnet.address, e.subnet.prefix) ? 'partial' : 'none';
      } else {
        // The address it has and the one reserved for it may differ: a rule for one is about part of it.
        const hit = e.ips.filter((ip) => inSubnet(ip, c.address, c.prefix)).length;
        m = hit === 0 ? 'none' : hit === e.ips.length ? 'full' : 'partial';
      }
    }
    m = out(m);
    // A list of negations must all hold; a list of addresses needs one.
    if (not) {
      if (m === 'none') return 'none';
      if (m === 'partial') some = true;
      else if (m === 'unsure') unsure = true;
      continue;
    }
    if (m === 'full') return 'full';
    if (m === 'partial') some = true;
    else if (m === 'unsure') unsure = true;
  }
  if (values.every((v) => v.startsWith('!'))) return some ? 'partial' : unsure ? 'unsure' : 'full';
  return some ? 'partial' : unsure ? 'unsure' : 'none';
}

/** Options that limit a rule to some hours or some packets; known, so the rule is partial. */
// (fw4 does not support monthdays or extra: it warns and applies the rule without them.)
const NARROWING = ['src_port', 'start_time', 'stop_time', 'start_date', 'stop_date', 'weekdays', 'limit', 'dscp'];
/** Options whose effect netui cannot know from the config. */
const RUNTIME = ['mark', 'helper', 'device', 'direction'];

const isNetuiSet = (v: string) => /^!?netui_/.test(v);

interface RuleHit {
  rule: UciSection;
  match: Match;
  accept: boolean;
  /** The protocols and ports it is about; `conditional` when something else narrows it too. */
  opening: Opening;
  /** Partial only because of ports or protocol: the label can name the service. */
  byPort: boolean;
}

function ruleHit(r: UciSection, src: End, srcZone: Zone | undefined, dest: End, destZone: Zone | undefined): RuleHit | undefined {
  const s = str(r.src);
  if (!s) return undefined; // output rules: the router's own traffic
  if (s !== '*' && s !== srcZone?.name) return undefined;
  const d = str(r.dest);
  if (dest.place.kind === 'router') {
    if (d) return undefined;
  } else if (!d || (d !== '*' && d !== destZone?.name)) return undefined;

  const { tcpUdp, negated: notProto } = protocols(r.proto);
  if (!tcpUdp.length) return undefined; // ICMP and friends: not what "reach" means here

  let m = 'full' as Match;
  const narrow = (x: Match) => {
    const rank = { none: 3, unsure: 2, partial: 1, full: 0 } as const;
    if (rank[x] > rank[m]) m = x;
  };
  const macs = list(r.src_mac);
  if (macs.length) {
    // From the internet a MAC is the upstream gateway's: some of it at most.
    if (src.place.kind !== 'device' || !src.mac) narrow('partial');
    else {
      const not = macs.filter((x) => x.startsWith('!')).map(macOf);
      const yes = macs.filter((x) => !x.startsWith('!')).map(macOf);
      if (not.includes(src.mac) || (yes.length && !yes.includes(src.mac))) return undefined;
    }
  }
  const srcIp = addrMatch(list(r.src_ip), src);
  const destIp = addrMatch(list(r.dest_ip), dest);
  narrow(srcIp);
  narrow(destIp);
  if (m === 'none') return undefined;

  // An address of one family makes the rule about that family only (fw4
  // emits "ip saddr"/"ip6 saddr"): the other family is not touched by it.
  const addrs = [...list(r.src_ip), ...list(r.dest_ip)].map((a) => a.replace(/^!/, ''));
  const fam = str(r.family);
  const family = fam === 'ipv4' || fam === 'ipv6' ? fam : addrs.length && addrs.every((a) => a.includes(':')) ? 'ipv6' : addrs.length && addrs.every((a) => !a.includes(':')) ? 'ipv4' : undefined;
  const timed = NARROWING.some((k) => r[k] !== undefined);
  const sets = list(r.ipset);
  // Narrowed by anything but ports and the address family.
  const conditional = m !== 'full' || timed || sets.length > 0 || notProto;
  if (family) narrow('partial');
  if (timed || notProto) narrow('partial');
  if (sets.length) narrow(sets.every(isNetuiSet) ? 'partial' : 'unsure');
  if (RUNTIME.some((k) => r[k] !== undefined)) narrow('unsure');

  const accept = verdictOf(str(r.target)) === 'accept';
  // "!22": every port but. The same thing said the other way round.
  const given = list(r.dest_port);
  let ports = given.filter((x) => !x.startsWith('!')).join(' ');
  const not = given.filter((x) => x.startsWith('!')).map((x) => x.slice(1));
  if (not.length) ports = subtract({ proto: 'tcp', ports }, [{ proto: 'tcp', ports: not.join(' ') }])[0]?.ports ?? '0';
  if (ports || tcpUdp.length < 2) narrow('partial');

  return {
    rule: r,
    match: m,
    accept,
    opening: { proto: tcpUdp.join(' '), ports, ...(conditional ? { conditional: true } : {}), ...(family ? { family } : {}) },
    byPort: m === 'partial' && !conditional && !!ports && !(family && !accept),
  };
}

const ruleName = (r: UciSection) => str(r.name) ?? r['.name'];
function ruleWhy(r: UciSection, what: string): Why {
  // A rule a service added lives in the service, not in the firewall config: nothing to edit under Traffic Rules.
  const by = str(r.source);
  if (by) return { text: `A rule ${by} adds: ${what}` };
  return { text: `Rule "${ruleName(r)}": ${what}`, section: r['.name'], tab: 'rules' };
}

/** How a port forward is named in a sentence. */
const fwdName = (f: ForwardInfo) => (f.injected ? `A redirect ${f.injected} adds` : `Port forward "${f.name}"`);

/** A partial rule in plain words, for the list behind an arrow. */
function partialText(h: RuleHit, src: End, dest: End): string {
  const r = h.rule;
  const bits: string[] = [];
  if (h.opening.ports) bits.push(openingsLabel([h.opening]));
  else if (h.opening.proto !== 'tcp udp') bits.push(`every ${h.opening.proto.toUpperCase()} port`);
  if (r.src_mac && src.place.kind !== 'device') bits.push(`from ${list(r.src_mac).length} device${list(r.src_mac).length === 1 ? '' : 's'}`);
  if (r.src_ip && src.place.kind !== 'device') bits.push('from some addresses');
  if (r.dest_ip && dest.place.kind !== 'device') bits.push(dest.place.kind === 'router' ? `to the router's address ${list(r.dest_ip).join(', ')}` : 'to some addresses');
  if (r.start_time || r.weekdays || r.stop_time || r.start_date || r.stop_date || r.monthdays) bits.push('on a schedule');
  if (r.limit) bits.push('up to a rate limit');
  if (r.src_port) bits.push('from some source ports');
  if (r.ipset) bits.push('for an address list');
  if (h.opening.family && (!h.accept || str(r.family))) bits.push(`${h.opening.family === 'ipv4' ? 'IPv4' : 'IPv6'} only`);
  const what = bits.join(', ') || 'part of the traffic';
  return `${h.accept ? 'allows' : 'blocks'} ${what}`;
}

// ---------------------------------------------------------------------------
// One zone pair

interface Walk {
  level: Level;
  decided: Path['decided'];
  cell?: PolicyCell;
  base: 'allow' | 'block';
  /** What gets through a blocked base, after earlier blocks. */
  openings: Opening[];
  /** What an allowed base loses, after earlier allows. */
  closed: Opening[];
  why: Why[];
  unsure: Why[];
  /** Partial allow rules, for the label. */
  allows: RuleHit[];
  blocks: RuleHit[];
  /** Every rule that applies, in the order fw4 reads them, up to the deciding one. */
  hits: RuleHit[];
}

/** The verdict rules alone give one port, in fw4's order: the first rule about it. */
function ruleVerdict(hits: RuleHit[], proto: string, port: number): 'accept' | 'block' | undefined {
  for (const h of hits) {
    if (h.match === 'unsure' || h.opening.conditional || h.opening.family === 'ipv6') continue;
    if (!h.opening.proto.split(' ').includes(proto)) continue;
    if (span(h.opening.ports).some(([a, b]) => a <= port && port <= b)) return h.accept ? 'accept' : 'block';
  }
  return undefined;
}

interface Base {
  allow: boolean;
  cell?: PolicyCell;
  text: string;
  /** Allowed for one address family only (a forwarding with a family). */
  family?: 'ipv4' | 'ipv6';
}

const famOf = (f: UciSection) => (str(f.family) === 'ipv4' || str(f.family) === 'ipv6' ? (str(f.family) as 'ipv4' | 'ipv6') : undefined);

/** The family a set of matching forwardings is limited to, if all of them are. */
function onlyFamily(fs: UciSection[]): 'ipv4' | 'ipv6' | undefined {
  const fams = fs.map(famOf);
  return fams.every((f) => f && f === fams[0]) ? fams[0] : undefined;
}

/** What decides when no rule does: a forwarding, the zone's policy, or the firewall's defaults. */
function basePolicy(m: Model, src: End, srcZone: Zone | undefined, dest: End, destZone: Zone | undefined): Base {
  const def = (k: 'input' | 'forward') => verdictOf(str(m.defaults?.[k])) === 'accept';
  const s = src.place.kind === 'internet' ? 'The internet' : src.place.kind === 'zone' ? src.label : networkLabel(src.network ?? srcZone?.name ?? '');
  if (dest.place.kind === 'router') {
    if (!srcZone) {
      return { allow: def('input'), text: `${s} is in no firewall zone, so the firewall's default for the router decides: ${def('input') ? 'Accept' : 'Reject'}.` };
    }
    const cell = m.matrix.cell(srcZone.name, ROUTER);
    return { allow: cell.verdict === 'allow', cell, text: policyText(cell, src, dest, srcZone, destZone) };
  }
  // Forwardings come after the zone's rules, before its own forward policy:
  // one from the zone to this target, to any zone, or to itself.
  const fwds = srcZone ? m.forwardings.filter((f) => str(f.src) === srcZone.name && (str(f.dest) === '*' || str(f.dest) === destZone?.name)) : [];
  const exact = srcZone && destZone && srcZone !== destZone ? m.matrix.cell(srcZone.name, destZone.name) : undefined;
  if (fwds.length) {
    const family = onlyFamily(fwds);
    const wild = fwds.every((f) => str(f.dest) === '*');
    const text = wild
      ? `${s} is allowed to start connections to any zone (a forwarding to "*").`
      : exact
        ? policyText({ ...exact, verdict: 'allow', via: 'forwarding' }, src, dest, srcZone!, destZone)
        : `A forwarding lets ${s} start connections within its own zone.`;
    if (family) return { allow: def('forward'), family, text: `${text} For ${family === 'ipv4' ? 'IPv4' : 'IPv6'} only.` };
    return { allow: true, cell: wild ? undefined : exact, text };
  }
  if (!srcZone || !destZone) {
    const which = !srcZone ? s : dest.label;
    return { allow: def('forward'), text: `${which} is in no firewall zone, so the firewall's default forward policy decides: ${def('forward') ? 'Accept' : 'Reject'}.` };
  }
  const cell = m.matrix.cell(srcZone.name, destZone.name);
  return { allow: cell.verdict === 'allow', cell, text: policyText(cell, src, dest, srcZone, destZone) };
}

function walk(m: Model, src: End, srcZone: Zone | undefined, dest: End, destZone: Zone | undefined): Walk {
  const hits: RuleHit[] = [];
  const unsure: Why[] = [];
  const why: Why[] = [];
  const fromInternet = src.place.kind === 'internet';
  const toRouter = dest.place.kind === 'router';

  const read = (rules: UciSection[]): RuleHit | undefined => {
    for (const r of rules) {
      const h = ruleHit(r, src, srcZone, dest, destZone);
      if (!h) continue;
      // From the internet to the router: the replies to the router's own DHCP
      // requests are not something anyone "reaches".
      if (fromInternet && toRouter && /^(68|546|547)$/.test(h.opening.ports) && h.opening.proto === 'udp') {
        why.push(ruleWhy(r, `lets in the replies to the router's own address requests (UDP ${h.opening.ports}); not counted as open.`));
        continue;
      }
      hits.push(h);
      if (h.match === 'unsure') {
        unsure.push(ruleWhy(r, `${h.accept ? 'may allow' : 'may block'} this, depending on ${r.ipset ? `the address list ${list(r.ipset).join(', ')}` : 'options netui cannot read'}.`));
        continue;
      }
      if (h.match === 'partial') {
        why.push(ruleWhy(r, `${partialText(h, src, dest)}.`));
        continue;
      }
      // The first rule covering the whole path decides.
      why.push(ruleWhy(r, h.accept ? 'allows everything here.' : 'blocks everything else.'));
      return h;
    }
    return undefined;
  };

  // fw4's order: rules for any zone (the base chain), then forwardings from
  // any zone, then the source zone's own rules, its forwardings, its policy.
  let decider = read(m.anyRules);
  let base: Base | undefined;
  if (!decider && !toRouter) {
    const anyFwd = m.forwardings.filter((f) => str(f.src) === '*' && (str(f.dest) === '*' || str(f.dest) === destZone?.name));
    if (anyFwd.length) {
      const family = onlyFamily(anyFwd);
      const text = `A forwarding from any zone to ${str(anyFwd[0]!.dest) === '*' ? 'any zone' : dest.label} allows it${family ? `, for ${family === 'ipv4' ? 'IPv4' : 'IPv6'} only` : ''}.`;
      if (!family) base = { allow: true, text };
      else why.push({ text, tab: 'policies' });
    }
  }
  if (!decider && !base) decider = read(m.zoneRules);
  if (!decider && !base) base = basePolicy(m, src, srcZone, dest, destZone);
  if (base) why.push({ text: base.text, tab: 'policies' });
  const allow = decider ? decider.accept : base!.allow;

  // What each partial rule still decides once the rules before it had their say.
  const known = hits.filter((h) => h.match === 'partial');
  const taken: Opening[] = [];
  const openings: Opening[] = [];
  const closed: Opening[] = [];
  for (const h of known) {
    const rest = subtract(h.opening, taken);
    (h.accept ? openings : closed).push(...rest);
    if (!h.opening.conditional && !h.opening.family) taken.push(h.opening);
  }
  // A forwarding for one family: that family gets through a blocked base
  // (or, with accepting defaults, nothing changes).
  if (base?.family && !allow) openings.push({ proto: 'tcp udp', ports: '', family: base.family });
  const allows = known.filter((h) => h.accept);
  const blocks = known.filter((h) => !h.accept);
  const maybeOpen = hits.some((h) => h.match === 'unsure' && h.accept);

  let level: Level;
  if (allow) level = closed.length ? 'some' : 'all';
  else level = openings.length ? 'some' : maybeOpen ? 'unknown' : 'none';
  return {
    level,
    decided: decider ? 'rule' : 'policy',
    cell: base?.cell,
    base: allow ? 'allow' : 'block',
    openings: allow ? [] : openings,
    closed: allow ? closed : [],
    why,
    unsure,
    allows,
    blocks,
    hits,
  };
}

function policyText(c: PolicyCell, src: End, dest: End, sz: Zone, dz: Zone | undefined): string {
  const allow = c.verdict === 'allow';
  // With more than one way in, each says which.
  const s = src.place.kind === 'internet' ? `The internet${sz.name !== 'wan' ? ` (${networkLabel(sz.networks[0] ?? sz.name)})` : ''}` : `${networkLabel(src.network ?? sz.name)}`;
  switch (c.via) {
    case 'input':
      return allow
        ? `${s} may use everything the router offers, its settings page included (incoming policy Accept).`
        : `Everything else to the router is refused (incoming policy ${src.place.kind === 'internet' ? 'Drop/Reject' : 'Reject'}).`;
    case 'zone-forward':
      return allow
        ? `${s} and ${dest.label} share a firewall zone that lets its networks talk.`
        : `${s} and ${dest.label} share a firewall zone that keeps its networks apart.`;
    case 'forwarding':
      return allow
        ? `${s} is allowed to start connections to ${dz?.internet ? `the internet${dz.name !== 'wan' ? ` (${networkLabel(dz.networks[0] ?? dz.name)})` : ''}` : (dz ? networkLabel(dz.networks[0] ?? dz.name) : dest.label)}.`
        : `Everything else is blocked: no forwarding from ${s.replace(/^The internet/, 'the internet')} to ${dz?.internet ? 'the internet' : dest.label}.`;
    case 'default':
      return allow ? 'The firewall’s default forward policy allows it.' : 'The firewall’s default forward policy blocks it.';
  }
}

// ---------------------------------------------------------------------------
// Paths

const RANK: Record<Level, number> = { all: 4, some: 3, unknown: 2, none: 1, same: 5 };
/** How open a path is, for picking the most open of several: "all but a few" beats "a few". */
const openness = (p: { level: Level; base?: 'allow' | 'block' }) => RANK[p.level] * 2 + (p.base === 'allow' ? 1 : 0);

function blank(level: Level, label: string, decided: Path['decided'], why: Why[] = []): Path {
  return { level, label, decided, openings: [], closed: [], forwards: [], why, unsure: [], risky: [] };
}

function labelFor(w: Walk, dest: End): string {
  switch (w.level) {
    case 'all':
      return 'Everything';
    case 'none':
      return 'Blocked';
    case 'unknown':
      return 'Can’t tell';
    case 'same':
      return 'Same network';
    case 'some': {
      // Everything, for one address family: an IPv4-addressed block leaves IPv6 alone.
      const whole = (list: Opening[]) => list.length > 0 && list.every((o) => !o.ports && !o.conditional && o.proto === 'tcp udp' && o.family && o.family === list[0]!.family);
      if (w.base === 'allow') {
        if (whole(w.closed)) return `Everything (${w.closed[0]!.family === 'ipv4' ? 'IPv6' : 'IPv4'})`;
        return w.blocks.every((b) => b.byPort) && w.closed.every((o) => o.ports) ? `All but ${openingsLabel(w.closed)}` : 'Partly';
      }
      if (whole(w.openings)) return `Everything (${w.openings[0]!.family === 'ipv4' ? 'IPv4' : 'IPv6'})`;
      if (w.allows.length && w.allows.every((a) => a.byPort) && w.openings.every((o) => o.ports)) return openingsLabel(w.openings);
      if (dest.place.kind === 'internet' && w.allows.every((a) => a.rule.dest_ip || a.rule.ipset)) return 'Some sites';
      return `${Math.max(1, w.allows.length)} exception${w.allows.length > 1 ? 's' : ''}`;
    }
  }
}

function fromWalk(w: Walk, dest: End): Path {
  return {
    level: w.level,
    label: labelFor(w, dest),
    decided: w.decided,
    cell: w.cell,
    base: w.base,
    openings: w.openings,
    closed: w.closed,
    forwards: [],
    why: w.why,
    unsure: w.unsure,
    risky: [],
  };
}

function riskyOf(openings: Opening[], forwards: ForwardInfo[]): string[] {
  const out = new Set<string>();
  for (const f of forwards) {
    if (f.srcIp || f.limited || f.blocked) continue;
    for (const s of f.external.split(/[\s,]+/)) {
      const name = serviceOf(s);
      if (name && RISKY.has(name)) out.add(name);
    }
  }
  for (const o of openings) {
    for (const s of o.ports.split(/[\s,]+/).filter(Boolean)) {
      const name = serviceOf(s);
      if (name && RISKY.has(name)) out.add(name);
    }
  }
  return [...out];
}

function forwardMatches(destIp: string, dest: End): boolean {
  // An IPv6 forward: a device with that address on record.
  if (destIp.includes(':')) return dest.place.kind === 'device' && !!dest.ip6?.some((a) => a.toLowerCase() === destIp.toLowerCase());
  if (!isIPv4(destIp)) return false;
  if (dest.place.kind === 'device') return dest.ips.includes(destIp);
  return !!dest.subnet && inSubnet(destIp, dest.subnet.address, dest.subnet.prefix);
}

/**
 * fw4 accepts a forwarded (DNAT) connection after the source zone's rules:
 * a rule that blocks the device's port there stops the forward too.
 */
function withBlocks(f: ForwardInfo, hits: RuleHit[]): ForwardInfo {
  const inner = f.internal || f.external;
  // Every port where a rule's span starts or ends inside the range begins a
  // stretch with one verdict: check each stretch, not just the range's ends.
  const edges = new Set<number>();
  for (const h of hits) for (const [x, y] of span(h.opening.ports)) [x, y + 1].forEach((n) => edges.add(n));
  const blocked: [number, number][] = [];
  let all = true;
  for (const proto of f.proto.split(' ')) {
    for (const [a, b] of span(inner)) {
      const starts = [a, ...[...edges].filter((n) => n > a && n <= b)].sort((x, y) => x - y);
      starts.forEach((from, i) => {
        const to = (starts[i + 1] ?? b + 1) - 1;
        if (ruleVerdict(hits, proto, from) === 'block') blocked.push([from, to]);
        else all = false;
      });
    }
  }
  if (!blocked.length) return f;
  const merged = blocked.sort((x, y) => x[0] - y[0]).reduce<[number, number][]>((acc, r) => {
    const last = acc.at(-1);
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else acc.push([...r]);
    return acc;
  }, []);
  return { ...f, blocked: all ? 'all' : spec(merged) };
}

function forwardWhy(f: ForwardInfo, from: string, dest: End): Why[] {
  const ext = f.external ? `${/[ -]/.test(f.external) ? 'ports' : 'port'} ${f.external}` : `every ${f.proto.toUpperCase().replace(' ', ' and ')} port`;
  const to = !f.internal || f.internal === f.external ? '' : `, port ${f.internal}`;
  const who = f.srcIp ? `, only from ${f.srcIp}` : f.limited ? ', from some senders' : from === 'the internet' ? ', from anyone' : '';
  const out: Why[] = [
    {
      text: `${fwdName(f)} sends ${ext} from ${from} to ${dest.place.kind === 'device' ? 'this device' : f.destIp}${to}${who}.`,
      section: f.section,
      tab: 'forwards',
    },
  ];
  for (const sh of f.shadowed ?? []) {
    const many = /[ -]/.test(sh.ports) || !sh.ports;
    out.push({ text: `${many ? 'Ports' : 'Port'} ${sh.ports || 'of it'} of "${f.name}" never ${many ? 'apply' : 'applies'}: "${sh.by}" takes ${many ? 'them' : 'it'} first.`, section: f.section, tab: 'forwards' });
  }
  if (f.blocked) {
    out.push({
      text: f.blocked === 'all' ? `"${f.name}" does not work: a traffic rule blocks that port on the way in.` : `Port ${f.blocked} of "${f.name}" does not work: a traffic rule blocks it on the way in.`,
      section: f.section,
      tab: 'rules',
    });
  }
  return out;
}

/** A forward's ports that really arrive. */
const working = (f: ForwardInfo) => f.blocked !== 'all' && !f.shadowed?.some((sh) => sh.ports === f.external);

/** Several walks as one path: the most open level, everything any of them opens. */
function union(ws: Walk[], dest: End): Path | undefined {
  if (!ws.length) return undefined;
  const top = ws.reduce((a, b) => (openness(b) > openness(a) ? b : a));
  const p = fromWalk(top, dest);
  if (ws.length === 1) return p;
  const texts = new Set<string>();
  const uniq = (list: Why[]) => list.filter((y) => !texts.has(y.text) && texts.add(y.text));
  // The most open walk decides: its reasons lead.
  const order = [top, ...ws.filter((w) => w !== top)];
  p.why = uniq(order.flatMap((w) => w.why));
  p.unsure = uniq(order.flatMap((w) => w.unsure));
  if (top.level === 'some' && top.base === 'block') {
    const all = ws.filter((w) => w.level === 'some' && w.base === 'block');
    p.openings = all.flatMap((w) => w.openings);
    if (all.length > 1) p.label = all.every((w) => w.allows.every((a) => a.byPort)) ? openingsLabel(p.openings) : `${all.reduce((n, w) => n + w.allows.length, 0)} exceptions`;
  }
  return p;
}

function internetIn(m: Model, src: End, dest: End): Path {
  const destZone = dest.zones[0];
  const out = m.ctx.outside;
  const walks = m.uplinks.map((z) => ({ zone: z, w: walk(m, src, z, dest, destZone) }));
  const routed = union(walks.map((x) => x.w), dest);
  const hitsOf = (zone: string) => walks.find((x) => x.zone.name === zone)?.w.hits ?? [];
  const forwards = m.forwards.filter((f) => forwardMatches(f.destIp, dest)).map((f) => withBlocks(f, hitsOf(f.srcZone)));
  // Ports a device opened for itself (UPnP, NAT-PMP): port forwards in all but name.
  const upnpOn = !!dest.network && !!out?.upnp?.networks.includes(dest.network);
  for (const u of out?.upnp?.mappings ?? []) {
    if (!forwardMatches(u.ip, dest)) continue;
    forwards.push({ section: '', name: `UPnP: ${u.name || 'opened on request'}`, proto: u.proto, external: u.external, internal: u.internal, destIp: u.ip, srcZone: m.uplinks[0]?.name ?? 'wan', upnp: true });
  }
  const dmz = m.dmz.find((s) => forwardMatches(str(s.dest_ip) ?? '', dest));
  // (Not "opened for itself": without secure mode a device can ask for a port to another device.)
  const why: Why[] = forwards.flatMap((f) =>
    f.upnp
      ? [{ text: `A device asked for ${f.proto.toUpperCase()} port ${f.external} to be opened to ${dest.place.kind === 'device' ? 'this device' : f.destIp} (UPnP)${f.name.length > 6 && f.name !== 'UPnP: opened on request' ? `, calling it "${f.name.slice(6)}"` : ''}.` }]
      : forwardWhy(f, 'the internet', dest),
  );
  const unsure: Why[] = [...(routed?.unsure ?? [])];
  if (dmz) why.push({ text: 'The DMZ sends every IPv4 port no other forward or router service uses to this device.', section: dmz['.name'], tab: 'forwards' });
  // IPv6 forwards netui cannot pin on a device.
  for (const f of m.forwards.filter((x) => x.destIp.includes(':') && !forwardMatches(x.destIp, dest))) {
    const zone = str(m.ctx.fw[f.section]?.dest);
    if (zone && zone !== destZone?.name) continue;
    if (dest.place.kind === 'device' && dest.ip6?.length) continue;
    unsure.push({ text: `Port forward "${f.name}" opens port ${f.external} on the IPv6 address ${f.destIp}; netui cannot tell whether that is ${dest.place.kind === 'device' ? 'this device' : 'a device here'}.`, section: f.section, tab: 'forwards' });
  }
  // Rules the walk found (IPv6 openings, an explicit accept from the internet).
  const byRule = routed?.level === 'some' || routed?.level === 'all';
  for (const y of routed?.why ?? []) if (y.tab !== 'policies' || routed?.level === 'all') why.push(y);

  const live = forwards.filter(working);
  const openings: Opening[] = live.map((f) => ({ proto: f.proto, ports: f.external }));
  if (routed?.level === 'some') openings.push(...routed.openings);
  const anyone = live.some((f) => !f.srcIp && !f.limited) || (routed?.level === 'some' && routed.openings.some((o) => !o.conditional));

  let level: Level;
  if (dmz || routed?.level === 'all') level = 'all';
  else if (openings.length || routed?.level === 'some') level = 'some';
  else if (routed?.level === 'unknown' || unsure.length) level = 'unknown';
  else level = 'none';
  if (level === 'none') why.push({ text: 'The firewall lets nothing from the internet through: no working port forwards or rules for it.', tab: 'forwards' });
  if (level === 'some' && live.length) why.push({ text: 'Everything else from the internet is dropped by the firewall.', tab: 'policies' });
  // A rule (not a port forward) lets the internet in: that works over IPv6,
  // and over IPv4 only where addresses here are routed from outside.
  if (byRule) why.push({ text: 'Rules open this without a port forward: reachable over IPv6, and over IPv4 only from networks that route to your addresses.' });
  if (upnpOn) why.push({ text: 'Automatic port forwarding (UPnP) is on for this network: its devices can open more ports for themselves at any time.' });
  if (out?.tunnel) why.push({ text: 'A tunnel service runs on this router. What it publishes is set in its own account and reaches devices from the router itself, past the firewall.' });

  const count = level === 'all' ? Infinity : portCount(openings);
  const label =
    level === 'all'
      ? dmz
        ? 'Every port (DMZ)'
        : 'Everything'
      : level === 'some'
        ? openings.length
          ? Number.isFinite(count) && count > 3
            ? `${count} ports`
            : openingsLabel(openings)
          : 'Some services'
        : level === 'unknown'
          ? 'Can’t tell'
          : 'Blocked';
  return {
    level,
    label,
    restricted: level === 'some' && !anyone,
    decided: live.length || dmz ? 'forward' : (routed?.decided ?? 'none'),
    cell: routed?.cell,
    base: level === 'all' ? 'allow' : 'block',
    openings,
    closed: [],
    forwards,
    routed,
    // Only rules, no port forward: over IPv6 (or routed IPv4), not through NAT.
    ruleOnly: byRule && !live.length && !dmz,
    why,
    unsure,
    risky: level === 'none' ? [] : riskyOf(routed?.level === 'some' ? routed.openings : [], live),
    portCount: count,
  };
}

/** A tunnel or overlay network: its devices are routed through the router, not bridged. */
function isRouted(m: Model, network: string): boolean {
  const iface = m.ctx.network?.[network];
  const proto = str(iface?.proto);
  if (proto) return /^(wireguard|openvpn|tailscale|zerotier|openconnect|l2tp|pptp|sstp|gre|vti|xfrm|ipip|6in4|sit)/.test(proto) || (proto === 'none' && /^(tailscale|tun|wg|zt)/.test(str(iface?.device) ?? ''));
  return /^(wg\d*|tailscale\d*|tun\d*|vpn\d*)$/.test(network);
}

/** The path from one place to another. */
export function pathBetween(from: Place, to: Place, ctx: AccessContext): Path {
  const m = model(ctx);
  const src = resolve(m, from);
  const dest = resolve(m, to);
  const out = ctx.outside;

  if (from.kind === 'router') {
    return blank('unknown', 'Not shown', 'none', [{ text: 'What the router itself may reach is not on this map: its own traffic follows the output rules.' }]);
  }
  if (from.kind === 'device' && !src.network) {
    return blank('unknown', 'Can’t tell', 'none', [{ text: `${src.label} is not connected, so netui cannot tell which network it is on.` }]);
  }
  if (to.kind === 'device' && !dest.ip) {
    return blank('unknown', 'Can’t tell', 'none', [{ text: `${dest.label} has no address right now.` }]);
  }
  // Placed by its address, but on a WiFi that belongs to another network: netui cannot say where it is.
  for (const e of [src, dest]) {
    const ssid = e.client?.wireless?.ssid;
    const nets = ssid ? m.wifi.filter((i) => i.ssid === ssid).flatMap((i) => i.networks) : [];
    if (e.network && nets.length && !nets.includes(e.network)) {
      return blank('unknown', 'Can’t tell', 'none', [
        { text: `${e.label} has an address on ${networkLabel(e.network)} but is on the WiFi ${ssid}, which belongs to ${joinNames(nets.map(networkLabel))}: netui cannot tell which network's rules apply to it.` },
      ]);
    }
  }
  // A device with an address on the other network as well is on that network too.
  const leg = (c: Client | undefined, network: string | undefined) => !!network && !!c?.otherAddresses?.some((o) => o.network === network);
  if (src.network && dest.network && src.network !== dest.network && (leg(dest.client, src.network) || leg(src.client, dest.network))) {
    const both = leg(dest.client, src.network) ? dest : src;
    return blank('same', 'Same network', 'same', [
      { text: `${both.label} also has an address on ${networkLabel(both === dest ? src.network : dest.network)}: there the two reach each other directly, without passing the router's firewall.` },
    ]);
  }
  const sameNetwork = !!src.network && src.network === dest.network;
  if (sameNetwork && !isRouted(m, src.network!)) {
    const apart = src.client && dest.client ? keptApart(m, src.client, dest.client) : undefined;
    if (apart) return blank('none', 'Kept apart', 'same', [{ text: `Both are on ${networkLabel(src.network!)}. ${apart}` }]);
    return blank('same', 'Same network', 'same', [
      { text: `Both are on ${networkLabel(src.network!)}. Devices on one network reach each other directly, without passing the router's firewall.` },
    ]);
  }

  let p: Path;
  if (from.kind === 'internet') {
    if (to.kind === 'router') {
      p = union(m.uplinks.map((z) => walk(m, src, z, dest, undefined)), dest) ?? blank('none', 'Blocked', 'none');
      const rf = m.routerForwards;
      if (rf.length) {
        p = {
          ...p,
          level: p.level === 'all' ? 'all' : 'some',
          forwards: rf,
          openings: [...p.openings, ...rf.map((f) => ({ proto: f.proto, ports: f.external }))],
          why: [...rf.map((f) => ({ text: `${fwdName(f)} sends port ${f.external} to the router itself${f.internal && f.internal !== f.external ? `, port ${f.internal}` : ''}.`, section: f.section, tab: 'forwards' as const })), ...p.why],
        };
        if (p.level === 'some') p.label = openingsLabel(p.openings);
      }
      if (out?.tunnel) p.why.push({ text: 'A tunnel service runs on this router: what it publishes is set in its own account and is not on this map.' });
      p.risky = p.level === 'none' ? [] : riskyOf(p.openings, p.forwards);
      p.portCount = p.level === 'all' ? Infinity : portCount(p.openings);
    } else {
      p = internetIn(m, src, dest);
    }
  } else if (to.kind === 'internet') {
    const ws = m.uplinks.map((z) => ({ zone: z, p: fromWalk(walk(m, src, src.zones[0], dest, z), dest) }));
    const w = ws.reduce<(typeof ws)[number] | undefined>((a, b) => (!a || openness(b.p) > openness(a.p) ? b : a), undefined);
    p = w?.p ?? blank('none', 'Blocked', 'none', [{ text: 'This router has no internet zone.' }]);
    if (w && w.zone.name !== 'wan' && w.p.level !== 'none' && m.uplinks.length > 1) {
      p.why = [{ text: `Through ${networkLabel(w.zone.networks[0] ?? w.zone.name)}: when that connection is down, what the other internet zones allow applies.` }, ...p.why];
    }
    // Ports a forward takes from this network wherever they were headed.
    for (const f of [...m.localRedirects, ...m.localForwards].filter((x) => x.srcZone === src.zones[0]?.name && !x.loopback && !ctx.fw[x.section]?.src_dip)) {
      p.why.push({
        text: `${fwdName(f)}: ${f.external ? `port ${f.external}` : 'every port'} to any address goes to ${f.destIp && !ctx.subnets.some((n) => n.gateway === f.destIp) ? f.destIp : 'this router'} instead.`,
        ...(f.injected ? {} : { section: f.section, tab: 'forwards' as const }),
      });
    }
    if (src.network && out?.portal?.includes(src.network)) p.why.push({ text: `${networkLabel(src.network)} has a sign-in portal: its devices reach the internet only after signing in.` });
  } else if (to.kind === 'router') {
    p = fromWalk(walk(m, src, src.zones[0], dest, undefined), dest);
    // A forward from this zone to the router itself is accepted whatever the policy says.
    const local = m.localRedirects.filter((f) => f.srcZone === src.zones[0]?.name);
    if (local.length && p.base === 'block') {
      p.why.push(...local.map((f) => ({ text: `${fwdName(f)}: port ${f.external} to any address is answered by this router${f.internal && f.internal !== f.external ? `, on port ${f.internal}` : ''}.`, section: f.section, tab: 'forwards' as const })));
      p.openings = [...p.openings, ...local.map((f) => ({ proto: f.proto, ports: f.internal || f.external }))];
      p.level = 'some';
      p.label = p.openings.every((o) => o.ports && !o.conditional) ? openingsLabel(p.openings) : `${p.openings.length} exceptions`;
    }
    if (src.network && out?.portal?.includes(src.network)) p.why.push({ text: `${networkLabel(src.network)} has a sign-in portal, which limits what its devices reach on the router until they sign in.` });
  } else {
    // (Two devices on one tunnel network land here too: routed, so the zone's own forward policy decides.)
    const w = walk(m, src, src.zones[0], dest, dest.zones[0]);
    p = fromWalk(w, dest);
    if (sameNetwork) p.why.unshift({ text: `${networkLabel(src.network!)} is a tunnel: its devices reach each other through the router, where the firewall decides.` });
    // A port forward from the source's own zone reaches the device whatever
    // the policy between the two networks says.
    const local = m.localForwards
      .filter((f) => f.srcZone === src.zones[0]?.name && forwardMatches(f.destIp, dest))
      .filter((f) => !f.srcIp || f.loopback || addrMatch(f.srcIp.split(' '), src) !== 'none')
      .map((f) => withBlocks(f, w.hits));
    if (local.length && !sameNetwork) {
      p.forwards = local;
      p.why = [
        ...local.flatMap((f) =>
          f.loopback
            ? [{ text: `${fwdName(f)} also works from here through the router's internet address (NAT loopback): port ${f.external}.`, section: f.section, tab: 'forwards' as const }]
            : forwardWhy(f, src.label, dest),
        ),
        ...p.why,
      ];
      const live = local.filter(working);
      if (live.length && (p.level === 'none' || p.level === 'unknown')) {
        p.level = 'some';
        p.label = `${openingsLabel(live.map((f) => ({ proto: f.proto, ports: f.external })))} forwarded`;
      }
    }
  }
  // A pause (People) rejects everything a device sends or receives through
  // the router, ahead of the firewall's own rules.
  for (const e of [src, dest]) {
    const why = e.mac ? out?.paused?.[e.mac] : undefined;
    if (!why || to.kind === 'router') continue;
    p = { ...p, held: why, why: [{ text: why }, ...p.why] };
    if (p.level !== 'none') {
      p.level = 'none';
      p.label = 'Paused';
    }
  }
  const bed = [src, dest].map((e) => (e.mac ? out?.bedtime?.[e.mac] : undefined)).find(Boolean);
  if (bed && to.kind !== 'router' && !p.held) p.why.push({ text: bed });
  if (m.unread.length && p.level !== 'same') p = { ...p, unsure: [...p.unsure, ...m.unread] };
  return p;
}

// ---------------------------------------------------------------------------
// Views: one device or one network, everything in and out

export interface Row {
  place: Place;
  title: string;
  /** "9 devices", "Same network", ... */
  sub?: string;
  path: Path;
  /** The focus's own network: devices next to it, not a network of its own. */
  peers?: boolean;
}

export interface FocusView {
  place: Place;
  title: string;
  network?: string;
  /** Reaching the focus. */
  incoming: Row[];
  /** What the focus reaches. */
  outgoing: Row[];
  summary: Summary;
}

export interface Summary {
  /** One sentence. */
  title: string;
  detail: string;
  facts: { tone: 'warn' | 'neutral' | 'ok'; text: string }[];
}

function devicesOn(ctx: AccessContext, network: string): Client[] {
  return ctx.clients.filter((c) => c.network === network);
}

function countText(n: number): string {
  return `${n} device${n === 1 ? '' : 's'}`;
}

function networkRow(m: Model, network: string, path: Path): Row {
  // A tunnel's devices are elsewhere: counting the ones seen here would mislead.
  return { place: net(network), title: networkLabel(network), sub: isRouted(m, network) ? 'Remote devices (a tunnel)' : countText(devicesOn(m.ctx, network).length), path };
}

/** Zones that match by device or subnet only: traffic sources netui cannot place on a network. */
function unplacedZones(m: Model): Zone[] {
  return m.zones.filter((z) => !z.internet && z.networks.length === 0);
}

export function focusView(place: Place, ctx: AccessContext): FocusView {
  const m = model(ctx);
  const self = resolve(m, place);
  const nets = localNetworks(ctx);
  const others = nets.filter((n) => n !== self.network);
  const incoming: Row[] = [];
  const outgoing: Row[] = [];

  if (place.kind === 'device' || place.kind === 'network') {
    // Devices on the same network as the focus: past the firewall, both ways.
    const peers = self.network ? devicesOn(ctx, self.network).filter((c) => place.kind !== 'device' || c.mac !== place.mac) : [];
    const routed = !!self.network && isRouted(m, self.network);
    const peerRow = (): Row | undefined => {
      if (!self.network || (!peers.length && !routed)) return undefined;
      const name = networkLabel(self.network);
      const first = peers[0] ? displayName(peers[0]) : '';
      const why: Why[] = [{ text: `Devices on ${name} talk to each other directly, without passing the router's firewall.` }];
      let path: Path;
      if (routed) {
        // A tunnel: its devices meet at the router, where the zone decides.
        path = pathBetween(net(self.network), net(self.network), ctx);
      } else if (place.kind === 'device' && self.client) {
        const apart = peers.map((p) => ({ p, why: keptApart(m, self.client!, p) })).filter((x) => x.why);
        if (!apart.length) path = blank('same', 'Not filtered', 'same', why);
        else {
          const reach = peers.length - apart.length;
          const who = apart.length === 1 ? displayName(apart[0]!.p) : reach ? `${apart.length} of them` : `the other ${apart.length}`;
          why.push({ text: `${apart[0]!.why} ${self.label} and ${who} can't reach each other${reach ? `; the other ${reach} can` : ''}.` });
          path = reach
            ? blank('some', `${reach} of ${peers.length} devices`, 'same', why)
            : blank('none', 'Kept apart', 'same', why);
        }
        if ([self.client, ...peers].some((c) => c.wireless?.ap?.monitor)) {
          why.push({ text: 'Some of them are on an access point netui only monitors: its own WiFi isolation setting is not known here.' });
        }
      } else {
        const note = isolationNote(m, self.network);
        path = note ? blank('some', 'Partly', 'same', [...why, { text: note }]) : blank('same', 'Not filtered', 'same', why);
      }
      if (!routed) path.why.push({ text: 'To keep a device apart from the others, give it a network of its own.' });
      return {
        place: net(self.network),
        title: place.kind === 'device' ? `Other ${name} devices` : 'Each other',
        sub: routed
          ? 'Through the router (a tunnel)'
          : place.kind === 'device'
            ? peers.length === 1
              ? first
              : `${first} and ${peers.length - 1} other${peers.length === 2 ? '' : 's'}`
            : `${countText(peers.length)} on ${name}`,
        path,
        peers: true,
      };
    };
    const zones = unplacedZones(m).map((z): Place => ({ kind: 'zone', zone: z.name }));
    const zoneRow = (p: Place, path: Path): Row => ({ place: p, title: `Zone ${(p as { zone: string }).zone}`, sub: 'Not one of your networks', path });
    incoming.push({ place: INTERNET, title: 'Internet', sub: 'Anyone', path: pathBetween(INTERNET, place, ctx) });
    const inPeer = place.kind === 'device' ? peerRow() : undefined;
    if (inPeer) incoming.push(inPeer);
    for (const n of others) incoming.push(networkRow(m, n, pathBetween(net(n), place, ctx)));
    for (const z of zones) incoming.push(zoneRow(z, pathBetween(z, place, ctx)));
    outgoing.push({ place: INTERNET, title: 'Internet', path: pathBetween(place, INTERNET, ctx) });
    outgoing.push({ place: THE_ROUTER, title: 'This router', path: pathBetween(place, THE_ROUTER, ctx) });
    const outPeer = peerRow();
    if (outPeer) outgoing.push(outPeer);
    for (const n of others) outgoing.push(networkRow(m, n, pathBetween(place, net(n), ctx)));
    for (const z of zones) outgoing.push(zoneRow(z, pathBetween(place, z, ctx)));
  }

  const title =
    place.kind === 'device' ? self.label : place.kind === 'network' ? networkLabel(place.network) : place.kind === 'router' ? 'This router' : 'Internet';
  return { place, title, network: self.network, incoming, outgoing, summary: summarize(m, place, self, incoming, outgoing) };
}

function summarize(m: Model, place: Place, self: End, incoming: Row[], outgoing: Row[]): Summary {
  const out = m.ctx.outside;
  const inet = incoming.find((r) => r.place.kind === 'internet')?.path;
  const facts: Summary['facts'] = [];
  const upnpOn = !!self.network && !!out?.upnp?.networks.includes(self.network);
  const paused = self.mac ? out?.paused?.[self.mac] : undefined;
  let first: string;
  if (paused) first = 'Paused: nothing passes the router right now';
  else if (!inet || inet.level === 'none') first = upnpOn || out?.tunnel ? 'No ports forwarded from the internet' : 'Closed to the internet';
  else if (inet.level === 'all') first = 'Open to the internet on every port';
  else if (inet.level === 'unknown') first = 'Internet access not checked';
  else if (inet.ruleOnly) first = `No port forwards; a rule opens ${inet.label} over IPv6`;
  else {
    const n = inet.portCount ?? 0;
    first = `Open to the internet on ${Number.isFinite(n) ? `${n} port${n === 1 ? '' : 's'}` : inet.label.toLowerCase()}`;
  }
  if (paused) facts.push({ tone: 'warn', text: 'Paused (People)' });
  if (inet && !inet.held && (inet.level === 'some' || inet.level === 'all')) {
    facts.push(
      inet.ruleOnly && inet.level === 'some'
        ? { tone: 'neutral', text: `Rule opens ${inet.label} from the internet (IPv6)` }
        : { tone: 'warn', text: inet.level === 'all' ? 'Open to the internet · every port' : `Open to the internet · ${inet.label}` },
    );
  }
  for (const r of inet?.held ? [] : (inet?.risky ?? [])) facts.push({ tone: 'warn', text: `${r} open to anyone` });
  if (upnpOn) facts.push({ tone: 'neutral', text: 'UPnP on: devices here can open ports themselves' });
  if (out?.tunnel) facts.push({ tone: 'neutral', text: 'Tunnel service running: not on this map' });

  const locals = outgoing.filter((r) => (r.place.kind === 'network' || r.place.kind === 'zone') && !r.peers);
  const reach = locals.filter((r) => r.path.level === 'all' || r.path.level === 'some' || r.path.level === 'same');
  const blocked = locals.filter((r) => r.path.level === 'none');
  const unsure = locals.length - reach.length - blocked.length;
  let second: string;
  if (!locals.length) second = '';
  else if (blocked.length === locals.length) second = locals.length === 1 ? `can’t reach ${locals[0]!.title}` : 'can’t reach your other networks';
  else if (reach.length === locals.length) second = locals.length === 1 ? `reaches ${locals[0]!.title}` : 'reaches all your other networks';
  else if (!reach.length) second = `${blocked.length} other network${blocked.length === 1 ? '' : 's'} blocked, ${unsure} not checked`;
  else second = `reaches ${reach.length} of ${locals.length} other networks`;
  if (locals.length && blocked.length === locals.length && !paused) facts.push({ tone: 'neutral', text: `Can’t reach ${locals.length === 1 ? locals[0]!.title : `${locals.length} networks`}` });
  const router = outgoing.find((r) => r.place.kind === 'router')?.path;
  if (router) facts.push({ tone: 'neutral', text: router.level === 'all' ? 'Router: everything it offers, settings included' : router.level === 'none' ? 'Router: nothing through the firewall' : `Router: ${router.label}` });
  const notChecked = new Set([...incoming, ...outgoing].filter((r) => r.path.level === 'unknown').map((r) => placeKey(r.place) + r.title)).size;
  if (notChecked) facts.push({ tone: 'neutral', text: `${notChecked} path${notChecked === 1 ? '' : 's'} not checked` });
  if (m.unread.length) facts.push({ tone: 'neutral', text: 'Other rules loaded: not verified' });

  const it = place.kind === 'device' ? 'it' : 'its devices';
  const inLocal = incoming.filter((r) => (r.place.kind === 'network' || r.place.kind === 'zone') && !r.peers);
  const reachers = inLocal.filter((r) => r.path.level === 'all' || r.path.level === 'some' || r.path.level === 'same');
  const inUnknown = inLocal.filter((r) => r.path.level === 'unknown').length;
  const detail = [
    paused,
    reachers.length
      ? `${joinNames(reachers.map((r) => r.title))} can reach ${it}.`
      : inLocal.length && !inUnknown
        ? `None of your other networks can start connections to ${it}.`
        : '',
    inUnknown ? `${inUnknown} other network${inUnknown === 1 ? ' is' : 's are'} not checked.` : '',
    locals.length && blocked.length === locals.length && !paused
      ? router?.level === 'all'
        ? `${place.kind === 'device' ? 'It' : 'Its devices'} cannot start connections to your other networks, but can use everything on the router, its settings page included.`
        : `${place.kind === 'device' ? 'It' : 'Its devices'} cannot start connections to your other networks.`
      : '',
  ]
    .filter(Boolean)
    .join(' ');
  return { title: second ? `${first}, ${second}` : first, detail, facts };
}

function joinNames(xs: string[]): string {
  return xs.length <= 2 ? xs.join(' and ') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`;
}

// ---------------------------------------------------------------------------
// What the map cannot see

/** Standing caveats, with the ones this router's setup makes real first. */
export function accessCaveats(ctx: AccessContext): string[] {
  const m = model(ctx);
  const out = ctx.outside;
  const notes: string[] = [];
  for (const u of m.unread) notes.push(u.text);
  if (out?.tunnel) notes.push('A tunnel service runs on this router. It can publish any device it can reach, from an account outside the router: none of that is on the map.');
  if (out?.upnp) notes.push(`Automatic port forwarding (UPnP) is on for ${joinNames(out.upnp.networks.map(networkLabel))}. Ports open right now are counted; a device can open more at any time.`);
  if (m.zones.some((z) => z.name === 'tailscale' || z.section === 'netui_tailscale_zone')) {
    notes.push('Tailscale: what its remote devices may reach also depends on the routes and access rules set in the Tailscale account, and it can publish devices itself (Serve, Funnel).');
  }
  if (ctx.extras === null) {
    notes.push('Rules other programs add to the firewall could not be read here (the router needs the netui version that matches this page).');
  }
  const injectedFrom = [...new Set([...(ctx.extras?.rules ?? []), ...(ctx.extras?.redirects ?? [])].map((x) => x.source))];
  if (injectedFrom.length) notes.push(`Rules and redirects ${joinNames(injectedFrom)} add${injectedFrom.length === 1 ? 's' : ''} to the firewall are counted on the map; they are changed in ${injectedFrom.length === 1 ? 'that program' : 'those programs'}, not here.`);
  const tables = (ctx.extras?.tables ?? []).filter((t) => t.rules > 0);
  if (tables.length) {
    notes.push(`Other programs keep their own firewall tables (${tables.map((t) => `${t.family} ${t.name}`).join(', ')}). Those can stop more traffic or mark it, but nothing they accept gets past this firewall; only a redirect there could open a path, and the map says so when one exists.`);
  }
  if (unplacedZones(m).length) notes.push(`Zones that match by device or address (${unplacedZones(m).map((z) => z.name).join(', ')}) are listed as "Zone …": netui does not know which devices are behind them.`);
  notes.push(
    ...(ctx.extras ? [] : ['Rules added outside the firewall configuration: files in /etc/nftables.d, and rules other packages add for themselves (ad blocking and encrypted DNS redirect or block DNS ports, for example).']),
    'Services on the router that pass traffic on: a proxy, a VPN, DNS (a device that may only use DNS on the router still gets its lookups answered from the internet).',
    'IPv6 follows the same zones and rules, but port forwards and address-based rules are for one address family only; the map says so where it matters.',
    'Devices with a leg in two networks, and ports that carry several networks at once (a device there can join any of them).',
    'ICMP (ping) and other protocols without ports are not counted.',
    'The WAN side is taken to be the internet: behind another router or carrier-grade NAT, "open to the internet" reaches only as far as that network.',
  );
  return notes;
}

// ---------------------------------------------------------------------------
// The grid: every network against every other

export interface GridAxis {
  key: string;
  place: Place;
  label: string;
  /** Networks folded into this one because their row and column read the same. */
  members?: string[];
}

export interface Grid {
  rows: GridAxis[];
  cols: GridAxis[];
  cell(row: GridAxis, col: GridAxis): Path;
  /** How many networks were folded away. */
  folded: number;
}

const cellSig = (p: Path) => `${p.level}|${p.label}`;

/**
 * Rows: local networks, then the internet. Columns: the internet, this
 * router, local networks. With more than `foldAbove` networks, networks
 * whose row and column read the same in every cell, and the same between
 * each other, fold into one entry (unless listed in `unfold`).
 */
export function accessGrid(ctx: AccessContext, opts: { foldAbove?: number; unfold?: string[] } = {}): Grid {
  const nets = localNetworks(ctx);
  const cache = new Map<string, Path>();
  const path = (a: Place, b: Place) => {
    const k = `${placeKey(a)}>${placeKey(b)}`;
    let p = cache.get(k);
    if (!p) cache.set(k, (p = pathBetween(a, b, ctx)));
    return p;
  };

  let groups: string[][] = nets.map((n) => [n]);
  const foldAbove = opts.foldAbove ?? 8;
  if (nets.length > foldAbove) {
    const others = (n: string) => [INTERNET, THE_ROUTER, ...nets.map(net)].filter((p) => !(p.kind === 'network' && p.network === n));
    const sig = (n: string, skip: Set<string>) =>
      others(n)
        .filter((p) => p.kind !== 'network' || !skip.has(p.network))
        .map((p) => `${cellSig(path(net(n), p))}/${p.kind === 'router' ? '' : cellSig(path(p, net(n)))}`)
        .join(';');
    groups = [];
    const used = new Set<string>();
    for (const n of nets) {
      if (used.has(n)) continue;
      const group = [n];
      used.add(n);
      if (!opts.unfold?.includes(n)) {
        for (const o of nets) {
          if (used.has(o) || opts.unfold?.includes(o)) continue;
          const skip = new Set([...group, o]);
          if (sig(n, skip) !== sig(o, skip)) continue;
          // Within the group, every pair must read the same both ways.
          const inner = cellSig(path(net(n), net(o)));
          if (group.some((g) => cellSig(path(net(g), net(o))) !== inner || cellSig(path(net(o), net(g))) !== inner)) continue;
          group.push(o);
          used.add(o);
        }
      }
      groups.push(group);
    }
  }

  const axis = (g: string[]): GridAxis => ({
    key: `network:${g[0]}`,
    place: net(g[0]!),
    label: networkLabel(g[0]!),
    members: g.length > 1 ? g : undefined,
  });
  const locals = groups.map(axis);
  const inet: GridAxis = { key: 'internet', place: INTERNET, label: 'Internet' };
  const router: GridAxis = { key: 'router', place: THE_ROUTER, label: 'This router' };
  return {
    rows: [...locals, inet],
    cols: [inet, router, ...locals],
    folded: nets.length - groups.length,
    cell(row, col) {
      if (row.key === col.key) {
        if (row.place.kind === 'internet') return blank('same', '—', 'same');
        if (row.members) {
          const inner = path(net(row.members[0]!), net(row.members[1]!));
          return { ...inner, label: inner.level === 'none' ? 'Kept apart' : inner.label };
        }
        if (row.place.kind === 'network' && isRouted(model(ctx), row.place.network)) return path(row.place, row.place);
        const note = row.place.kind === 'network' ? isolationNote(model(ctx), row.place.network) : undefined;
        return note ? blank('same', 'WiFi kept apart', 'same', [{ text: note }]) : blank('same', 'Same network', 'same');
      }
      return path(row.place, col.place);
    },
  };
}

// ---------------------------------------------------------------------------
// What a network is for, and whether the firewall agrees

export type Purpose = 'trusted' | 'servers' | 'guests' | 'work' | 'kids' | 'smart' | 'local' | 'remote';

export const PURPOSES: { value: Purpose; label: string; hint: string }[] = [
  { value: 'trusted', label: 'Trusted', hint: 'Reaches everything, router settings included' },
  { value: 'servers', label: 'Isolated servers', hint: 'Reachable from trusted networks and chosen internet ports; can’t reach them' },
  { value: 'guests', label: 'Guests', hint: 'Internet only' },
  { value: 'work', label: 'Work', hint: 'Internet only, and closed both ways: your other networks can’t reach it either' },
  { value: 'kids', label: 'Kids', hint: 'Internet through the family content filter; no other networks' },
  { value: 'smart', label: 'Smart home', hint: 'Trusted networks can control them; they can’t reach back' },
  { value: 'local', label: 'No internet', hint: 'For cameras and other devices that should work inside the house only; trusted networks can reach them' },
  { value: 'remote', label: 'Remote access', hint: 'Devices that come in through your VPN server: they reach your trusted networks' },
];

/** Whether a network is a tunnel (a VPN server's, say): only those can be for remote access. */
export function isTunnel(network: string, ctx: AccessContext): boolean {
  return isRouted(model(ctx), network);
}

/** Networks someone marked as trusted. */
function trustedNetworks(ctx: AccessContext, purposes: Record<string, Purpose | undefined>): string[] {
  // Only what someone chose: nothing about a network's purpose is assumed from its name.
  return localNetworks(ctx).filter((n) => Object.hasOwn(purposes, n) && purposes[n] === 'trusted');
}

export interface Check {
  id: string;
  status: 'ok' | 'warn' | 'info';
  title: string;
  detail: string;
  /** "Should be X, is Y". */
  expected?: { should: string; is: string };
  fix?: { label: string; ops: UciOp[]; disruptive?: boolean };
  /** Where to change it when there is no one-click fix. */
  tab?: Why['tab'] | 'filtering';
}

const NOT_REACHABLE: Level[] = ['none'];

/**
 * A fix changes a zone's policy or a forwarding between two zones. It is
 * offered only when that is exactly what its label says: each zone involved
 * holds one network (else the change would reach the zone's other networks
 * too), and never within one zone (its forward policy cuts both ways).
 */
function fixable(p: Path, ctx: AccessContext): p is Path & { cell: PolicyCell } {
  if (p.decided !== 'policy' || !p.cell || p.cell.locked || p.cell.via === 'zone-forward' || p.cell.via === 'default') return false;
  const m = model(ctx);
  const solo = (zone: string) => zone === ROUTER || (m.zones.find((z) => z.name === zone)?.networks.length ?? 0) <= 1 || !!m.zones.find((z) => z.name === zone)?.internet;
  if (!solo(p.cell.src) || !solo(p.cell.dest)) return false;
  // Closing the router to a zone can cut this browser off: only when netui
  // knows which zone it is on (Policies asks first in the other cases).
  if (p.cell.dest === ROUTER && ctx.uiZone === undefined) return false;
  return true;
}

function blockFix(p: Path, ctx: AccessContext, label: string): Check['fix'] | undefined {
  if (!fixable(p, ctx)) return undefined;
  const ops = cellOps(p.cell, 'block', ctx.fw);
  return ops.length ? { label, ops, disruptive: true } : undefined;
}

function allowFix(p: Path, ctx: AccessContext, label: string): Check['fix'] | undefined {
  if (!fixable(p, ctx)) return undefined;
  const ops = cellOps(p.cell, 'allow', ctx.fw);
  return ops.length ? { label, ops } : undefined;
}

/** The same op twice (two networks' fixes touching one forwarding) would fail on the second. */
function dedupe(ops: UciOp[]): UciOp[] {
  const seen = new Set<string>();
  return ops.filter((o) => {
    const k = JSON.stringify(o);
    return !seen.has(k) && seen.add(k);
  });
}

/** Why a path could not be fixed in one click. */
function noFixText(p: Path, from: string, to: string): string {
  if (p.decided === 'rule') {
    const r = p.why.find((w) => w.tab === 'rules');
    return r ? `${r.text} Change it under Traffic Rules.` : 'A traffic rule decides this.';
  }
  if (p.cell?.via === 'zone-forward') return `${from} and ${to} share a firewall zone. Give ${from} a zone of its own to keep them apart.`;
  if (p.cell?.locked) return p.cell.locked;
  if (p.cell) return 'Change it under Policies: the firewall zones involved hold more than this network, or the change could cut this browser off, and Policies shows exactly what it affects.';
  return '';
}

export function isolationChecks(
  network: string,
  purpose: Purpose,
  ctx: AccessContext,
  opts: { purposes?: Record<string, Purpose | undefined> } = {},
): Check[] {
  const me = net(network);
  const name = networkLabel(network);
  const others = localNetworks(ctx).filter((n) => n !== network);
  const trusted = trustedNetworks(ctx, opts.purposes ?? {}).filter((n) => n !== network);
  const untrusted = others.filter((n) => !trusted.includes(n));
  const checks: Check[] = [];
  const fw = ctx.fw;

  const inet = pathBetween(INTERNET, me, ctx);
  const out = pathBetween(me, INTERNET, ctx);
  const router = pathBetween(me, THE_ROUTER, ctx);

  // Reaching other networks.
  const reachOut = (targets: string[], id: string, title: string) => {
    if (!targets.length) return;
    const paths = targets.map((n) => ({ n, p: pathBetween(me, net(n), ctx) }));
    const open = paths.filter((x) => x.p.level === 'all');
    const partly = paths.filter((x) => x.p.level === 'some');
    const unknown = paths.filter((x) => x.p.level === 'unknown');
    if (open.length) {
      const x = open[0]!;
      const fixes = open.map((o) => blockFix(o.p, ctx, '')).filter((f): f is NonNullable<Check['fix']> => !!f);
      checks.push({
        id,
        status: 'warn',
        title: `${name} can start connections to ${joinNames(open.map((o) => networkLabel(o.n)))}`,
        detail:
          fixes.length === open.length
            ? `A device on ${name} that was taken over could reach everything there.`
            : `A device on ${name} that was taken over could reach everything there. ${noFixText(x.p, name, networkLabel(x.n))}`,
        expected: { should: 'Blocked', is: 'Everything' },
        fix:
          fixes.length === open.length
            ? { label: `Block ${name} → ${open.length === 1 ? networkLabel(x.n) : `${open.length} Networks`}`, ops: dedupe(fixes.flatMap((f) => f.ops)), disruptive: true }
            : undefined,
        tab: x.p.decided === 'rule' ? 'rules' : 'policies',
      });
    } else {
      const ex = partly.map((x) => `${networkLabel(x.n)}: ${x.p.label}`);
      checks.push({
        id,
        // An exception is an opening: stated, not passed.
        status: unknown.length || ex.length ? 'info' : 'ok',
        title: ex.length ? title.replace(/ can't (start connections to|reach) /, (_, v: string) => ` can ${v === 'reach' ? 'reach' : 'start connections to'} part of `) : title,
        detail: [
          ex.length ? `Blocked except what you allowed: ${ex.join('; ')}.` : `Blocked by ${name}'s firewall policy.`,
          unknown.length ? `Not checked for ${joinNames(unknown.map((u) => networkLabel(u.n)))}: it depends on rules netui can't read.` : '',
        ]
          .filter(Boolean)
          .join(' '),
        tab: ex.length ? 'rules' : undefined,
      });
    }
  };

  const routerCheck = () => {
    if (router.level === 'all') {
      checks.push({
        id: 'router',
        status: 'warn',
        title: `${name} can open this router's settings page and SSH`,
        detail: `${name} may use everything on the router. A device that was taken over could try to sign in to the router, and from there reach everything.`,
        expected: { should: 'DNS, DHCP', is: 'Everything' },
        fix: blockFix(router, ctx, 'Allow Only DNS and DHCP'),
        tab: 'policies',
      });
      if (!checks.at(-1)!.fix) checks.at(-1)!.detail += ` ${noFixText(router, name, 'the router')}`;
    } else {
      // Addresses and names (DHCP, DNS) and the clock are what a network needs from its router; anything else is a door.
      const basic = router.level === 'none' || (router.openings.length > 0 && router.openings.every((o) => o.ports && ranges(o.ports).every(([a, b]) => [53, 67, 68, 123, 546, 547].includes(a) && [53, 67, 68, 123, 546, 547].includes(b))));
      checks.push(
        basic
          ? {
              id: 'router',
              status: 'ok',
              title: `${name} can't open this router's settings`,
              detail: router.level === 'none' ? 'The firewall opens nothing on the router to it, not even DNS.' : `The firewall lets it use ${router.label} on the router, nothing else.`,
            }
          : {
              id: 'router',
              status: router.level === 'unknown' ? 'info' : 'warn',
              title: router.level === 'unknown' ? `What ${name} may use on this router: not checked` : `${name} can use more than DNS and DHCP on this router`,
              detail: router.level === 'unknown' ? router.unsure.map((u) => u.text).join(' ') : `The firewall lets it use ${router.label} on the router. If that includes the settings page or SSH, a device that was taken over could try to sign in.`,
              expected: router.level === 'unknown' ? undefined : { should: 'DNS, DHCP', is: router.label },
              tab: 'rules',
            },
      );
    }
  };

  const inetInCheck = (allowForwards: boolean) => {
    if (inet.level === 'none') {
      const out = ctx.outside;
      const upnp = !!out?.upnp?.networks.includes(network);
      checks.push({
        id: 'inbound',
        status: upnp || out?.tunnel ? 'info' : 'ok',
        title: 'No port forwards or rules open it to the internet',
        detail: [
          'The firewall lets nothing from the internet start a connection to it.',
          upnp ? 'Automatic port forwarding (UPnP) is on for this network, though: its devices can open ports for themselves.' : '',
          out?.tunnel ? 'A tunnel service on this router can publish devices past the firewall; what it publishes is set in its own account.' : '',
        ]
          .filter(Boolean)
          .join(' '),
      });
      return;
    }
    if (inet.level === 'unknown') {
      checks.push({ id: 'inbound', status: 'info', title: 'From the internet: not checked', detail: inet.unsure.map((u) => u.text).join(' ') });
      return;
    }
    const risky = inet.risky.length ? ` ${joinNames(inet.risky)} ${inet.risky.length === 1 ? 'is' : 'are'} open to anyone; these are what scanners try first.` : '';
    if (inet.level === 'all') {
      checks.push({
        id: 'inbound',
        status: 'warn',
        title: 'The internet can reach every port',
        // What opens everything: the DMZ, else the policy or rule that lets the internet in.
        detail: `${(inet.why.find((y) => y.text.startsWith('The DMZ')) ?? inet.routed?.why.find((y) => y.tab === 'policies') ?? inet.routed?.why[0] ?? inet.why[0])?.text ?? ''} Forward only the ports a service needs.`,
        expected: { should: allowForwards ? 'Forwarded ports' : 'Nothing', is: 'Everything' },
        tab: 'forwards',
      });
      return;
    }
    const devices = new Set(inet.forwards.filter((f) => !f.blocked).map((f) => f.destIp)).size;
    if (inet.ruleOnly) {
      // No port forward: a firewall rule (often OpenWrt's stock one for VPN
      // passthrough) opens it, which works over IPv6 only.
      checks.push({
        id: 'inbound',
        status: 'info',
        title: `No port forwards; a firewall rule opens ${inet.label} from the internet`,
        detail: `${inet.why.find((w) => w.tab === 'rules')?.text ?? ''} That reaches devices over IPv6 (or from networks that route to your addresses), not through a port forward. Remove the rule under Traffic Rules if nothing here needs it.`,
        tab: 'rules',
      });
      return;
    }
    const upnp = inet.forwards.filter((f) => f.upnp).length;
    checks.push({
      id: 'inbound',
      status: allowForwards && !inet.risky.length ? 'ok' : 'warn',
      title: allowForwards ? 'From the internet, only what you opened gets in' : `The internet can reach ${name}`,
      detail: `${inet.label} to ${devices || 'some'} device${devices === 1 ? '' : 's'}${upnp ? `, ${upnp} of them opened on a device's request (UPnP)` : ''}.${risky}${allowForwards ? '' : ` A ${PURPOSES.find((p) => p.value === purpose)!.label.toLowerCase()} network should not be reachable from outside.`}`,
      expected: allowForwards ? undefined : { should: 'Nothing', is: inet.label },
      tab: 'forwards',
    });
  };

  const internetOut = () =>
    checks.push(
      out.level === 'none'
        ? { id: 'internet', status: 'warn', title: `${name} can't reach the internet`, detail: out.why.map((w) => w.text).join(' '), fix: allowFix(out, ctx, 'Allow Internet'), tab: 'policies' }
        : { id: 'internet', status: 'ok', title: `${name} reaches the internet`, detail: out.why[0]?.text ?? '' },
    );

  switch (purpose) {
    case 'trusted':
      checks.push(
        out.level === 'all' || out.level === 'some'
          ? { id: 'internet', status: 'ok', title: `${name} reaches the internet`, detail: out.why[0]?.text ?? '' }
          : {
              id: 'internet',
              status: 'warn',
              title: `${name} can't reach the internet`,
              detail: out.why.map((w) => w.text).join(' '),
              fix: allowFix(out, ctx, 'Allow Internet'),
              tab: 'policies',
            },
      );
      inetInCheck(true);
      break;
    case 'servers':
      reachOut(trusted, 'trusted', `${name} can't start connections to ${trusted.length ? joinNames(trusted.map(networkLabel)) : 'your trusted networks'}`);
      reachOut(untrusted, 'others', `${name} can't reach ${joinNames(untrusted.map(networkLabel))}`);
      routerCheck();
      inetInCheck(true);
      for (const t of trusted) {
        const p = pathBetween(net(t), me, ctx);
        checks.push(
          NOT_REACHABLE.includes(p.level)
            ? {
                id: `manage-${t}`,
                status: 'warn',
                title: `${networkLabel(t)} can't manage the servers`,
                detail: `Nothing on ${networkLabel(t)} can reach ${name}, so you can't open the servers' pages or SSH from there.`,
                fix: allowFix(p, ctx, `Allow ${networkLabel(t)} → ${name}`),
                tab: 'policies',
              }
            : { id: `manage-${t}`, status: 'ok', title: `${networkLabel(t)} can manage the servers`, detail: `${networkLabel(t)} → ${name}: ${p.label}.` },
        );
      }
      break;
    case 'guests':
      reachOut(others, 'others', `${name} can't reach your other networks`);
      routerCheck();
      inetInCheck(false);
      internetOut();
      break;
    case 'smart':
      reachOut(trusted, 'trusted', `${name} can't start connections to ${trusted.length ? joinNames(trusted.map(networkLabel)) : 'your trusted networks'}`);
      reachOut(untrusted, 'others', `${name} can't reach ${joinNames(untrusted.map(networkLabel))}`);
      routerCheck();
      inetInCheck(false);
      for (const t of trusted) {
        const p = pathBetween(net(t), me, ctx);
        if (p.level === 'none') {
          checks.push({
            id: `manage-${t}`,
            status: 'info',
            title: `${networkLabel(t)} can't reach ${name}`,
            detail: `Phones and computers on ${networkLabel(t)} can't control the devices directly; apps that go through the internet still work.`,
            fix: allowFix(p, ctx, `Allow ${networkLabel(t)} → ${name}`),
          });
        }
      }
      break;
    case 'work': {
      reachOut(others, 'others', `${name} can't reach your other networks`);
      // And the other way: nothing at home reaches the work devices.
      const from = others.map((n) => ({ n, p: pathBetween(net(n), me, ctx) }));
      const inbound = from.filter((x) => x.p.level !== 'none' && x.p.level !== 'unknown');
      const unsureIn = from.filter((x) => x.p.level === 'unknown');
      const notChecked = unsureIn.length ? ` Not checked for ${joinNames(unsureIn.map((x) => networkLabel(x.n)))}: it depends on rules netui can't read.` : '';
      if (others.length) {
        const fixes = inbound.map((x) => blockFix(x.p, ctx, '')).filter((f): f is NonNullable<Check['fix']> => !!f);
        checks.push(
          inbound.length
            ? {
                id: 'inbound-local',
                status: 'warn',
                title: `${joinNames(inbound.map((x) => networkLabel(x.n)))} can reach ${name}`,
                detail: `${inbound.map((x) => `${networkLabel(x.n)}: ${x.p.label}`).join('; ')}. A work network is usually meant to be out of reach of everything else at home.${fixes.length === inbound.length ? '' : ` ${noFixText(inbound[0]!.p, networkLabel(inbound[0]!.n), name)}`}${notChecked}`,
                expected: { should: 'Blocked', is: inbound[0]!.p.label },
                fix: fixes.length === inbound.length ? { label: `Block ${inbound.length === 1 ? networkLabel(inbound[0]!.n) : `${inbound.length} Networks`} → ${name}`, ops: dedupe(fixes.flatMap((f) => f.ops)), disruptive: true } : undefined,
                tab: inbound[0]!.p.decided === 'rule' ? 'rules' : 'policies',
              }
            : {
                id: 'inbound-local',
                status: unsureIn.length ? 'info' : 'ok',
                title: `None of your other networks can reach ${name}`,
                detail: `The firewall lets none of them start a connection to it.${notChecked}`,
              },
        );
      }
      routerCheck();
      inetInCheck(false);
      internetOut();
      break;
    }
    case 'kids': {
      const f = ctx.dhcp ? normalizeFilters([network], ctx.dhcp, fw, ctx.network, ctx.forcers)[0] : undefined;
      if (!f) checks.push({ id: 'filter', status: 'info', title: 'Content filter: not checked', detail: 'netui could not read the DHCP settings that hold it.' });
      else if (f.level !== 'none' && f.bypass.length) {
        checks.push({
          id: 'filter',
          status: 'warn',
          title: `${f.bypass.join(' and ').replace(/^./, (c) => c.toUpperCase())} ${f.bypass.length > 1 ? 'send' : 'sends'} ${name}’s DNS to the router`,
          detail: 'Every lookup, the filter’s own too, is answered by the router without the filter. Use Repair under Ad Blocking & Filtering: it turns that forcing off.',
          tab: 'filtering',
        });
      } else if (f.level !== 'none' && f.uncovered.length) {
        // A way out added since (a VPN service, a second uplink): the block on other DNS servers is not there.
        const ways = f.uncovered.map((z) => networkLabel(zoneList(fw, ctx.network).find((x) => x.name === z)?.networks[0] ?? z));
        checks.push({
          id: 'filter',
          status: 'warn',
          title: 'The content filter does not cover every way out',
          detail: `DNS to any other server still passes through ${joinNames(ways)}. Use Repair under Ad Blocking & Filtering.`,
          tab: 'filtering',
        });
      } else if (f.incomplete) checks.push({ id: 'filter', status: 'warn', title: 'The content filter is only half set', detail: 'Its DNS servers and its firewall rule disagree: set it again under Ad Blocking & Filtering.', tab: 'filtering' });
      else if (f.level === 'none') {
        checks.push({
          id: 'filter',
          status: 'warn',
          title: `${name} has no content filter`,
          detail: `Its devices look names up unfiltered. Choose Family for ${name} under Ad Blocking & Filtering: netui then hands out filtering DNS servers and blocks plain DNS to any other.`,
          expected: { should: 'Family', is: 'None' },
          tab: 'filtering',
        });
      } else {
        // Through a VPN tunnel the provider may answer DNS itself: netui cannot tell.
        const tunnel = f.tunnels.length
          ? ` Through ${joinNames(f.tunnels)}, the provider may answer DNS itself, without the filter: add ${RESOLVERS[f.level].v4.join(' and ')} to the VPN’s Skip the VPN list to keep it there.`
          : '';
        checks.push({
          id: 'filter',
          status: f.level === 'family' && !tunnel ? 'ok' : 'info',
          title: f.level === 'family' ? `${name} uses the family filter, and plain DNS to other servers is blocked` : `${name} blocks malware sites only`,
          detail: (f.level === 'family' ? 'Devices get the filtering DNS servers, and the firewall refuses DNS to any other server.' : 'Adult sites are not filtered: choose Family under Ad Blocking & Filtering for that.') + tunnel,
          tab: f.level === 'family' ? undefined : 'filtering',
        });
      }
      checks.push({
        id: 'filter-limits',
        status: 'info',
        title: 'What a DNS filter cannot stop',
        detail: 'An app or browser with its own encrypted DNS, or a VPN on the device, goes around any DNS filter. Pausing and bedtimes are under People.',
      });
      reachOut(others, 'others', `${name} can't reach your other networks`);
      routerCheck();
      inetInCheck(false);
      internetOut();
      break;
    }
    case 'remote': {
      // What someone signed in to the VPN gets: stated, and checked where the purpose is clear.
      for (const t of trusted) {
        const p = pathBetween(me, net(t), ctx);
        checks.push(
          p.level === 'none'
            ? { id: `reach-${t}`, status: 'warn', title: `Remote devices can't reach ${networkLabel(t)}`, detail: p.why.map((w) => w.text).join(' '), fix: allowFix(p, ctx, `Allow ${name} → ${networkLabel(t)}`), tab: 'policies' }
            : { id: `reach-${t}`, status: p.level === 'unknown' ? 'info' : 'ok', title: `Remote devices reach ${networkLabel(t)}`, detail: `${name} → ${networkLabel(t)}: ${p.label}.` },
        );
      }
      if (others.length && !trusted.length) {
        checks.push({ id: 'no-trusted', status: 'info', title: 'No other network is marked Trusted', detail: `Choose Trusted for the networks remote devices are meant to reach, and netui checks that they can.` });
      }
      const also = untrusted.map((n) => ({ n, p: pathBetween(me, net(n), ctx) })).filter((x) => x.p.level !== 'none');
      if (untrusted.length) {
        checks.push(
          also.length
            ? { id: 'others', status: 'info', title: `Remote devices also reach ${joinNames(also.map((x) => networkLabel(x.n)))}`, detail: `${also.map((x) => `${networkLabel(x.n)}: ${x.p.label}`).join('; ')}. Fine if you meant it; otherwise close it under Policies.`, tab: 'policies' }
            : { id: 'others', status: 'ok', title: 'Remote devices reach nothing beyond that', detail: `Blocked for ${joinNames(untrusted.map(networkLabel))}.` },
        );
      }
      const peers = pathBetween(me, me, ctx);
      checks.push({
        id: 'peers-remote',
        status: 'info',
        title: peers.level === 'none' ? 'Remote devices cannot reach each other' : 'Remote devices can reach each other',
        detail: peers.level === 'none' ? 'Each one reaches your networks, not the other remote devices.' : `Through the router: ${peers.label}. Set the zone's forwarding within itself to Block under Policies if they should be kept apart.`,
      });
      checks.push({
        id: 'router',
        status: 'info',
        title: router.level === 'all' ? `Remote devices can open this router's settings` : `Remote devices get ${router.level === 'none' ? 'nothing' : router.label} on the router`,
        detail: router.level === 'all' ? 'Handy for managing the router from away; it also means a lost phone or laptop with the VPN on can try to sign in.' : 'The firewall keeps the rest of the router closed to them.',
      });
      checks.push({
        id: 'internet',
        status: 'info',
        title: out.level === 'none' ? 'Remote devices cannot use your internet connection' : 'Remote devices can go out through your internet connection',
        detail: out.level === 'none' ? 'They reach your networks only.' : 'With the VPN set to send everything through it, their browsing leaves from your home address.',
      });
      break;
    }
    case 'local':
      checks.push(
        out.level === 'none'
          ? {
              id: 'internet',
              status: 'ok',
              title: `${name} can't start connections to the internet`,
              detail: `The firewall lets nothing from ${name} out.${router.level !== 'none' ? ' Lookups still leave through the router (DNS), which a determined device could use to pass small amounts of data.' : ''}`,
            }
          : {
              id: 'internet',
              status: 'warn',
              title: `${name} can reach the internet`,
              detail: `Devices that reach the internet can send out what they see and hear. ${out.why[0]?.text ?? ''}`,
              expected: { should: 'Blocked', is: out.label },
              fix: blockFix(out, ctx, 'Block Internet'),
              tab: 'policies',
            },
      );
      reachOut(others, 'others', `${name} can't reach your other networks`);
      routerCheck();
      inetInCheck(false);
      for (const t of trusted) {
        const p = pathBetween(net(t), me, ctx);
        checks.push(
          p.level === 'none'
            ? { id: `manage-${t}`, status: 'warn', title: `${networkLabel(t)} can't reach ${name}`, detail: `Without internet, these devices are only useful from a network that reaches them.`, fix: allowFix(p, ctx, `Allow ${networkLabel(t)} → ${name}`), tab: 'policies' }
            : { id: `manage-${t}`, status: 'ok', title: `${networkLabel(t)} can reach ${name}`, detail: `${networkLabel(t)} → ${name}: ${p.label}.` },
        );
      }
      break;
  }

  // IPv6 and unread rules.
  const unsure = [...new Map([...inet.unsure, ...out.unsure, ...router.unsure].map((u) => [u.text, u])).values()];
  const held = Object.keys(ctx.outside?.paused ?? {}).filter((mac) => ctx.clients.some((c) => c.mac === mac && c.network === network));
  if (held.length) {
    checks.push({ id: 'paused', status: 'info', title: `${held.length} device${held.length === 1 ? ' is' : 's are'} paused right now`, detail: 'A pause (People) stops everything those devices send or receive through the router, whatever the checks above say.' });
  }
  if (ctx.outside?.portal?.includes(network)) {
    checks.push({ id: 'portal', status: 'info', title: `${name} has a sign-in portal`, detail: 'Its devices reach the internet only after signing in; until then the portal blocks them, whatever the firewall allows.' });
  }
  if (unsure.length) {
    checks.push({ id: 'unsure', status: 'info', title: 'Some rules were not checked', detail: unsure.map((u) => u.text).join(' ') });
  }
  // Whether the networks it is managed from can reach it is only checked for
  // networks someone marked as trusted.
  if ((purpose === 'servers' || purpose === 'smart' || purpose === 'local') && others.length && !trusted.length) {
    checks.push({
      id: 'no-trusted',
      status: 'info',
      title: 'No other network is marked Trusted',
      detail: `Choose Trusted for the network you manage ${name} from, and netui also checks that it can reach ${name}.`,
    });
  }
  // With rules netui cannot read, nothing here is verified: no check passes.
  const m = model(ctx);
  if (m.unread.length) {
    for (const c of checks) {
      if (c.status !== 'ok') continue;
      c.status = 'info';
      c.detail += ' Not verified: the firewall also loads rules netui does not read.';
    }
  }
  if (purpose !== 'trusted' && purpose !== 'remote') {
    checks.push({
      id: 'peers',
      status: 'info',
      title: isolationNote(model(ctx), network) ? `Devices on ${name} can partly reach each other` : `Devices on ${name} can reach each other`,
      detail: [
        'Devices on one network talk directly, past the firewall. Give a device its own network if it must be kept apart from the others.',
        isolationNote(model(ctx), network),
      ]
        .filter(Boolean)
        .join(' '),
    });
  }
  return checks;
}

// ---------------------------------------------------------------------------
// Port forwards to a place, grouped by service

export interface ForwardGroup {
  service: string;
  forwards: ForwardInfo[];
  ports: string;
  count: number;
  risky: boolean;
}

export function forwardGroups(forwards: ForwardInfo[]): ForwardGroup[] {
  const groups = new Map<string, ForwardInfo[]>();
  for (const f of forwards) {
    const first = f.external.split(/[\s,]+/)[0] ?? '';
    const s = (serviceOf(f.external) ?? serviceOf(first.split(/[-:]/)[0] ?? '') ?? 'Other').replace(/ \(\d+\)$/, '');
    const g = groups.get(s);
    if (g) g.push(f);
    else groups.set(s, [f]);
  }
  return [...groups.entries()]
    .map(([service, fs]) => {
      const openings = fs.map((f) => ({ proto: f.proto, ports: f.external }));
      const specs = [...new Set(fs.map((f) => f.external))];
      return {
        service,
        forwards: fs,
        ports: specs.length > 4 ? `${specs.slice(0, 3).join(', ')}, …` : specs.join(', '),
        count: portCount(openings),
        risky: RISKY.has(service) && fs.some((f) => !f.srcIp),
      };
    })
    .sort((a, b) => (a.service === 'Other' ? 1 : b.service === 'Other' ? -1 : b.count - a.count));
}
