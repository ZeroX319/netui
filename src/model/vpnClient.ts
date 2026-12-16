// The router as a WireGuard client of a VPN service, set up from the
// provider's .conf file. Checked by hand on the DL-WRX36 against a test server
// before this was written, and against a provider's servers for v0.5:
//
//   network.vpnclient              proto wireguard, private_key, addresses,
//                                  netui_dns (the file's DNS), dns (= netui_dns,
//                                  all devices only), mtu (if the file has one).
//                                  An AmneziaWG file (Jc, S1, H1, ... in its
//                                  [Interface]) makes it proto amneziawg with
//                                  those options as awg_jc, awg_s1, awg_h1, ...
//   network.netui_vpnclient_peer   wireguard_vpnclient (amneziawg_vpnclient for
//                                  an AmneziaWG file): public_key,
//                                  preshared_key, endpoint_host/port,
//                                  allowed_ips 0.0.0.0/0 (+ ::/0),
//                                  route_allowed_ips 0, persistent_keepalive
//   firewall.netui_vpnclient_zone  masq + mtu_fix, input REJECT; masq6 with a
//                                  tunnel that carries IPv6 (the provider gives
//                                  one address: LAN devices' IPv6 leaves with it)
//   firewall.netui_vpnclient_lan   forwarding lan -> vpnclient
//
// Routing is by policy in both modes, as wg-quick does it. The tunnel's
// default route lives in table CLIENT_TABLE (netui_vpnclient_route), so the main table
// keeps the WAN's and "skip the VPN" is just "use main":
//
//   5300 skip rules: dest <address> lookup main (netui_vpnclient_skip<n>), and
//        fwmark SKIP_MARK lookup main (netui_vpnclient_skipmark) for sites
//   5310 lookup main suppress_prefixlength 0 (netui_vpnclient_main): every
//        route in main but its default wins, so LAN subnets, other networks
//        and the host route wireguard.sh adds to the server stay local
//   5320 into the tunnel: all devices = in lan + in loopback (the router's own
//        traffic, DNS to the provider's servers included; netui_vpnclient_all,
//        netui_vpnclient_self); chosen devices = src <ip>/32 (netui_vpnclient_dev<n>)
//
// "All devices" is the LAN network: only lan forwards to the VPN zone, so
// before v0.5 (route_allowed_ips 1 put the tunnel's default route in main) the
// other networks (guest, IoT) were routed into the tunnel and refused there.
// That layout is still read as "all devices" and converted on the next edit.
// With a tunnel that carries IPv6, all devices get the same rules as rule6/
// route6 (not tried on the bench: no provider there hands out IPv6).
//
// Sites: dnsmasq-full adds the addresses it answers for the listed domains to
// the nft sets netui_vpnskip4/6 (dhcp ipset netui_vpnclient_skip; its init
// script reads the family from the name's last digit), and fw4 MARK rules
// (netui_vpnclient_mark4/6) mark LAN traffic to them in mangle_prerouting
// (fw4 picks that chain for src <zone> + dest '*'). The stock dnsmasq ignores
// the ipset section (no nftset); the UI offers the dnsfull add-on.
//
// Chosen sites (mode 'sites'): only the listed sites and addresses go through
// the VPN, the reverse of the skip list (which this mode does not use). Listed
// addresses get rules in lan, dest <address> lookup 1051 (netui_vpnclient_site<n>);
// sites fill the nft sets netui_vpnsites4/6 (dhcp ipset netui_vpnclient_sites),
// whose members fw4 marks with VPN_MARK (netui_vpnclient_vmark4/6), and one
// rule sends the mark into the tunnel (netui_vpnclient_sitemark). The sites'
// DNS goes to the provider's servers (dnsmasq server=/<site>/<dns>, those
// addresses routed into the tunnel by netui_vpnclient_dns<n>), so the lookups
// stay off the normal connection and match the exit location. Without IPv6 in
// the tunnel, the listed sites' IPv6 is refused (netui_vpnclient_no6a/no6s) so
// devices use IPv4 and the VPN. The kill switch refuses the listed addresses
// and sites towards the WAN (netui_vpnclient_kill, netui_vpnclient_kills4/6).
// Everything bound for the tunnel also gets MWAN3_DEFAULT (vmark4/6, vmarka,
// and dnsmark for the router's own lookups), or multi-WAN sends it to a WAN;
// switched off with the service, so mwan3 has it back.
//
// Kill switch: firewall.netui_vpnclient_kill rejects lan -> wan (all devices,
// or the chosen devices by MAC, which covers their IPv6 too): when the tunnel
// is down the traffic falls back to the WAN and is refused there. Skipped
// addresses and sites are let through first (netui_vpnclient_pass,
// netui_vpnclient_pass4/6): fw4 keeps the config's rule order, so the kill
// rule is added again after them when it would come first.
//
// netifd only sets a WireGuard interface up again for proto option changes,
// so converting the old layout also flips mtu (restartOps, as for the server).
// netifd loads protocol handlers when it starts: right after installing
// WireGuard the interface stays at proto "none" until the network restarts.

import type { InterfaceDump, UciConfig, UciValue, WgInstances } from '../api/types';
import { bool, diffSection, list, sectionsOfType, str, type UciOp } from '../api/uci';
import { inSubnet, isIPv4, parseCidr } from '../lib/ip';
import { isHostname, isIPv6 } from './dns';
import { wanZoneName } from './network';
import { isWgProto, normalizePeerLive, restartOps, type PeerLive } from './vpn';
import { FILTER_PREFIX } from './contentFilter';

import { CLIENT_IFACE, CLIENT_TABLE, clientSection } from './vpnClientNames';

export { CLIENT_IFACE, CLIENT_TABLE, clientSection };
// After Tailscale's rules (5210-5270: its table 52 holds the tailnet's
// routes, which would otherwise go into the tunnel), well before main (32766).
// mwan3's (1001+, 2001+) still come first: traffic for the tunnel also gets
// MWAN3_DEFAULT (netui_vpnclient_mwan4/6, minus what skips the VPN, and
// netui_vpnclient_dnsmark for the router's lookups to the provider's DNS), so
// with multi-WAN mwan3 leaves it to these. The tunnel itself stays mwan3's:
// it fails over with the WANs.
const PRIO_SKIP = '5300';
const PRIO_MAIN = '5310';
const PRIO_VPN = '5320';
/** Marks traffic to a skipped site. Clear of mwan3's mask (0x0f00, stock 0x3f00) and Tailscale's 0xff0000. */
export const SKIP_MARK = '0x1000000/0x1000000';
/**
 * mwan3's "use the main routing table" mark (all bits of the mmx_mask netui
 * sets with WAN2, model/multiwan MMX_MASK). With multi-WAN, mwan3 marks every
 * connection for a WAN, and its rules come before the VPN's: traffic for the
 * tunnel carries this too, so mwan3 leaves it to them. Under the stock mask
 * (0x3f00, multi-WAN set up elsewhere) it reads as an interface mwan3 has no
 * rules for, which leaves it to the VPN as well. Unused without mwan3.
 */
export const MWAN3_DEFAULT = '0x0f00/0x0f00';
export const SKIP_SET4 = 'netui_vpnskip4';
export const SKIP_SET6 = 'netui_vpnskip6';
/** Marks traffic to a chosen site (mode 'sites'). Clear of SKIP_MARK, mwan3's and Tailscale's. */
export const VPN_MARK = '0x10000000/0x10000000';
/** VPN_MARK and MWAN3_DEFAULT together, for the chosen sites. */
const SITE_MARK = '0x10000f00/0x10000f00';
export const SITES_SET4 = 'netui_vpnsites4';
export const SITES_SET6 = 'netui_vpnsites6';
/** More would make a long firewall and routing table for little gain. */
export const MAX_SKIP = 64;

/** Sections netui made besides the interface, its peer, the zone and the forwarding. */
const MANAGED = /^netui_vpnclient_/;
const FIXED = new Set([clientSection.peer, clientSection.zone, clientSection.lan]);

// ---------------------------------------------------------------------------
// The provider's file

export interface WgConf {
  privateKey: string;
  addresses: string[];
  dns: string[];
  mtu?: string;
  publicKey: string;
  presharedKey?: string;
  endpointHost: string;
  endpointPort: string;
  keepalive?: string;
  /** The file routes IPv6 too (::/0 and an IPv6 address). */
  ipv6: boolean;
  /**
   * AmneziaWG obfuscation options as UCI writes them (awg_jc, awg_h1, ...),
   * from the file's Jc, Jmin, Jmax, S1-S4, H1-H4, I1-I5 lines. Present only in
   * AmneziaWG files: they make the interface proto amneziawg.
   */
  awg?: Record<string, string>;
}

const isKey = (v: string | undefined) => !!v && /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw480]=$/.test(v);

/**
 * AmneziaWG's [Interface] options (lowercased as parsed) and the UCI options
 * netifd's proto/amneziawg.sh reads. Values pass through as written: H1-H4 may
 * be ranges ("N-M"), I1-I5 CPS descriptions with spaces and angle brackets.
 */
const AWG_OPTIONS: Record<string, string> = {
  jc: 'awg_jc',
  jmin: 'awg_jmin',
  jmax: 'awg_jmax',
  s1: 'awg_s1',
  s2: 'awg_s2',
  s3: 'awg_s3',
  s4: 'awg_s4',
  h1: 'awg_h1',
  h2: 'awg_h2',
  h3: 'awg_h3',
  h4: 'awg_h4',
  i1: 'awg_i1',
  i2: 'awg_i2',
  i3: 'awg_i3',
  i4: 'awg_i4',
  i5: 'awg_i5',
  headerprotectionkey: 'awg_header_protection_key',
};

/**
 * Read a WireGuard .conf as providers hand them out: one [Interface], one
 * [Peer], all traffic. AmneziaWG files (the Amnezia app's) carry obfuscation
 * options in [Interface]; they are kept, and make the setup AmneziaWG.
 */
export function parseWgConf(text: string): WgConf | { error: string } {
  const sections: Record<string, string>[] = [];
  let names: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s*[#;].*$/, '').trim();
    if (!line) continue;
    const head = /^\[(\w+)\]$/.exec(line);
    if (head) {
      names = [...names, head[1]!.toLowerCase()];
      sections.push({});
      continue;
    }
    const kv = /^(\w+)\s*=\s*(.*)$/.exec(line);
    if (!kv || !sections.length)
      return { error: `Not a WireGuard configuration file (at "${raw.trim().slice(0, 40)}").` };
    const cur = sections[sections.length - 1]!;
    const key = kv[1]!.toLowerCase();
    cur[key] = cur[key] ? `${cur[key]}, ${kv[2]}` : kv[2]!;
  }
  const iface = sections[names.indexOf('interface')];
  const peers = sections.filter((_, i) => names[i] === 'peer');
  if (!iface || peers.length === 0)
    return { error: 'Not a WireGuard configuration file: it needs an [Interface] and a [Peer] section.' };
  if (peers.length > 1) return { error: 'This file has more than one [Peer]. Use a file for a single server.' };
  const peer = peers[0]!;
  const split = (v?: string) =>
    (v ?? '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
  const addresses = split(iface.address);
  const allowed = split(peer.allowedips);
  const ep = /^(?:\[([^\]]+)\]|([^:\s]+)):(\d{1,5})$/.exec(peer.endpoint?.trim() ?? '');
  // Some providers' files leave the key for you to fill in ("<insert your private key here>").
  if (!isKey(iface.privatekey) && /[<>]|insert|your/i.test(iface.privatekey ?? ''))
    return {
      error:
        'This file has no private key yet, only a placeholder. Your provider shows the private key when you create a key pair on its website: paste it into the PrivateKey line.',
    };
  if (!isKey(iface.privatekey)) return { error: 'The [Interface] PrivateKey is missing or not a WireGuard key.' };
  if (!isKey(peer.publickey)) return { error: 'The [Peer] PublicKey is missing or not a WireGuard key.' };
  if (peer.presharedkey && !isKey(peer.presharedkey)) return { error: 'The PresharedKey is not a WireGuard key.' };
  if (!addresses.some((a) => parseCidr(a))) return { error: 'The [Interface] has no IPv4 Address.' };
  if (!ep || Number(ep[3]) > 65535) return { error: 'The [Peer] Endpoint must be host:port.' };
  if (!allowed.includes('0.0.0.0/0')) {
    return { error: 'This file does not send all traffic through the VPN (AllowedIPs has no 0.0.0.0/0).' };
  }
  const awg: Record<string, string> = {};
  for (const [key, option] of Object.entries(AWG_OPTIONS)) {
    const v = iface[key]?.trim();
    if (v) awg[option] = v;
  }
  return {
    privateKey: iface.privatekey!,
    addresses,
    dns: split(iface.dns),
    mtu: iface.mtu && /^\d{3,4}$/.test(iface.mtu) ? iface.mtu : undefined,
    publicKey: peer.publickey!,
    presharedKey: peer.presharedkey || undefined,
    endpointHost: ep[1] ?? ep[2]!,
    endpointPort: ep[3]!,
    keepalive:
      peer.persistentkeepalive && /^\d+$/.test(peer.persistentkeepalive) ? peer.persistentkeepalive : undefined,
    ipv6: allowed.includes('::/0') && addresses.some((a) => a.includes(':')),
    ...(Object.keys(awg).length ? { awg } : {}),
  };
}

// ---------------------------------------------------------------------------
// Addresses and sites that skip the VPN

export type SkipEntry = { kind: 'ip4' | 'ip6'; value: string } | { kind: 'site'; value: string };

/**
 * One entry of the "skip the VPN" list: an IPv4/IPv6 address or network, or a
 * site's domain (its subdomains come with it). A pasted link is reduced to its
 * host name.
 */
export function parseSkip(raw: string): SkipEntry | null {
  let v = raw.trim().toLowerCase();
  const link = /^[a-z][a-z0-9+.-]*:\/\//.exec(v);
  if (link) v = v.slice(link[0].length).replace(/[/?#].*$/, '');
  // An address with a port ("203.0.113.7:443", "[2001:db8::1]:443"): the port is no part of it.
  v = v.replace(/^\[([0-9a-f:]+)\](?::\d+)?$/, '$1').replace(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/, '$1');
  if (!v) return null;
  const [addr, prefix, extra] = v.split('/');
  if (isIPv4(addr!) || isIPv6(addr!)) {
    if (extra !== undefined || (prefix !== undefined && !/^\d{1,3}$/.test(prefix))) return null;
    const n = prefix === undefined ? undefined : Number(prefix);
    if (isIPv4(addr!) && (n === undefined || (n >= 1 && n <= 32))) return { kind: 'ip4', value: v };
    if (isIPv6(addr!) && (n === undefined || (n >= 1 && n <= 128))) return { kind: 'ip6', value: v };
    return null;
  }
  // A site with a path ("example.com/login").
  v = addr!.replace(/[?#].*$/, '');
  v = v.replace(/^\*?\./, '').replace(/\.$/, '');
  // A port typed with the host ("example.com:443") is not part of a domain.
  v = v.replace(/:\d+$/, '');
  // All digits and dots is a mistyped address, never a site.
  return v.includes('.') && isHostname(v) && !/^[\d.]+$/.test(v) ? { kind: 'site', value: v } : null;
}

/** What is wrong with the list, if anything. */
export function skipError(entries: string[]): string | undefined {
  const bad = entries.find((e) => !parseSkip(e));
  if (bad !== undefined) return `"${bad}" is not an address, a network like 203.0.113.0/24, or a site like example.com.`;
  if (entries.length > MAX_SKIP) return `At most ${MAX_SKIP} entries.`;
  return undefined;
}

/** An address as a network: netifd's rule `dest` needs the prefix. */
const withPrefix = (e: SkipEntry) =>
  e.kind === 'site' || e.value.includes('/') ? e.value : `${e.value}/${e.kind === 'ip6' ? 128 : 32}`;

/** The list as it will be written: parsed, without duplicates. */
function skipEntries(entries: string[]): SkipEntry[] {
  const seen = new Set<string>();
  const out: SkipEntry[] = [];
  for (const e of entries) {
    const p = parseSkip(e);
    if (p && !seen.has(p.value)) {
      seen.add(p.value);
      out.push(p);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// What is on the router

export type ClientMode = 'all' | 'some' | 'sites';

export interface VpnClient {
  enabled: boolean;
  up: boolean;
  /** AmneziaWG (proto amneziawg): WireGuard with obfuscation, from an Amnezia file. */
  amnezia: boolean;
  endpoint: string;
  address?: string;
  mode: ClientMode;
  /** Chosen devices' IPv4 addresses (mode 'some'). */
  devices: string[];
  /** Their MACs as stored with them (the client list may not know a device that is away). */
  deviceMacs: Record<string, string>;
  /** Configured; its rule is switched off with the service. */
  killSwitch: boolean;
  /** Addresses, networks and sites that go out directly. */
  skip: string[];
  /** Addresses, networks and sites that go through the VPN (mode 'sites'). */
  sites: string[];
  /** The provider's DNS servers (from its file). */
  dns: string[];
  /** The tunnel carries IPv6 (the provider's file routes ::/0). */
  ipv6: boolean;
  /**
   * Where the VPN devices' IPv6 goes, from the rules on the router: into the
   * tunnel, refused, or around the VPN (a setup from before v0.5 until it is
   * applied again). 'partly': an IPv6 tunnel without IPv6 masquerading (also
   * from before v0.5): only the router's own IPv6 gets through.
   */
  ipv6Route: 'tunnel' | 'blocked' | 'direct' | 'partly';
  live?: PeerLive;
}

export function normalizeVpnClient(
  network: UciConfig,
  firewall: UciConfig | undefined,
  dump: InterfaceDump | undefined,
  wg: WgInstances | undefined,
  nowS: number,
  dhcp?: UciConfig,
): VpnClient | undefined {
  const s = network[CLIENT_IFACE];
  const peer = network[clientSection.peer];
  const proto = str(s?.proto);
  if (!s || !isWgProto(proto) || !peer) return undefined;
  const status = wg?.[CLIENT_IFACE]?.peers.find((p) => p.public_key === str(peer.public_key));
  const kill = firewall?.[clientSection.kill];
  const host = str(peer.endpoint_host) ?? '';
  const rules = [...sectionsOfType(network, 'rule'), ...sectionsOfType(network, 'rule6')];
  return {
    enabled: !bool(s.disabled, false),
    up: dump?.interface.find((i) => i.interface === CLIENT_IFACE)?.up ?? false,
    amnezia: proto === 'amneziawg',
    endpoint: host.includes(':') ? `[${host}]:${str(peer.endpoint_port)}` : `${host}:${str(peer.endpoint_port)}`,
    address: list(s.addresses)
      .find((a) => parseCidr(a))
      ?.split('/')[0],
    // Before v0.5 all devices meant route_allowed_ips; now a rule.
    mode:
      bool(peer.route_allowed_ips, false) || network.netui_vpnclient_all
        ? 'all'
        : Object.keys(network).some((n) => SITE_RULE.test(n) || n === 'netui_vpnclient_sitemark')
          ? 'sites'
          : 'some',
    devices: sectionsOfType(network, 'rule')
      .filter((r) => r['.name'].startsWith('netui_vpnclient_dev'))
      .map((r) => (str(r.src) ?? '').replace(/\/32$/, ''))
      .filter(Boolean),
    deviceMacs: Object.fromEntries(
      sectionsOfType(network, 'rule')
        .filter((r) => r['.name'].startsWith('netui_vpnclient_dev') && str(r.netui_mac))
        .map((r) => [(str(r.src) ?? '').replace(/\/32$/, ''), str(r.netui_mac)!]),
    ),
    killSwitch: !!(kill || firewall?.netui_vpnclient_kills4),
    skip: [
      ...rules
        .filter((r) => /^netui_vpnclient_skip\d+$/.test(r['.name']))
        .sort((a, b) => skipIndex(a['.name']) - skipIndex(b['.name']))
        // As typed: a single address without the prefix netui added.
        .map((r) => (str(r.dest) ?? '').replace(r['.type'] === 'rule6' ? /\/128$/ : /\/32$/, ''))
        .filter(Boolean),
      ...list(dhcp?.[clientSection.sites]?.domain),
    ],
    sites: [
      ...rules
        .filter((r) => SITE_RULE.test(r['.name']))
        .sort((a, b) => skipIndex(a['.name']) - skipIndex(b['.name']))
        .map((r) => (str(r.dest) ?? '').replace(r['.type'] === 'rule6' ? /\/128$/ : /\/32$/, ''))
        .filter(Boolean),
      ...list(dhcp?.[clientSection.vpnSites]?.domain),
    ],
    dns: list(s.netui_dns),
    ipv6: list(peer.allowed_ips).includes('::/0'),
    ipv6Route: ipv6Route(network, firewall, bool(peer.route_allowed_ips, false), list(peer.allowed_ips).includes('::/0')),
    live: status && normalizePeerLive(status, nowS),
  };
}

const skipIndex = (name: string) => Number(/\d+$/.exec(name)?.[0] ?? 0);
const SITE_RULE = /^netui_vpnclient_site\d+$/;

function ipv6Route(
  network: UciConfig,
  firewall: UciConfig | undefined,
  legacy: boolean,
  tunnelHasIPv6: boolean,
): VpnClient['ipv6Route'] {
  const all6 = network.netui_vpnclient_all6;
  const masq6 = str(firewall?.[clientSection.zone]?.masq6) === '1';
  if (all6 && str(all6.action) === 'unreachable') return 'blocked';
  // Before v0.5 all devices meant the tunnel's routes in main, IPv6 too.
  if (all6 || (legacy && tunnelHasIPv6)) return masq6 ? 'tunnel' : 'partly';
  const nov6 = firewall?.netui_vpnclient_nov6;
  return nov6 && str(nov6.enabled) !== '0' ? 'blocked' : 'direct';
}

/**
 * Chosen sites (mode 'sites') are looked up through the provider's IPv4 DNS
 * servers while the service is on (vpnDnsOps): addresses only the tunnel reaches.
 */
export const usesVpnDns = (dns: string[]) => dns.some(isIPv4);

/** What happens to the VPN's traffic while the tunnel is down (the card's "If the VPN is down"). */
export function whenDown(c: VpnClient): string {
  if (c.mode !== 'sites') {
    if (!c.enabled) return 'Switched off: they go out directly';
    return c.killSwitch ? 'Their internet is blocked' : 'They go out directly';
  }
  if (!c.enabled) return 'Switched off: everything goes out directly';
  // Only the chosen sites and addresses: the rest never used the VPN.
  if (c.killSwitch) return 'The chosen sites and addresses are blocked; everything else works as usual';
  // Their lookups still go to the provider's DNS, which only the tunnel reaches.
  const entries = skipEntries(c.sites);
  if (usesVpnDns(c.dns) && entries.some((e) => e.kind === 'site')) {
    const addrs = entries.some((e) => e.kind !== 'site');
    return `${addrs ? 'The chosen addresses go out directly. ' : ''}The chosen sites may not load until it is back: they are looked up through the VPN`;
  }
  return 'The chosen sites and addresses go out directly';
}

/** The kill switch as the drawer offers it: in mode 'sites' it covers only the chosen sites and addresses. */
export function killSwitchText(mode: ClientMode): { label: string; hint: string } {
  return mode === 'sites'
    ? {
        label: 'Block the chosen sites if the VPN is down',
        hint: 'The chosen sites and addresses stop working while it is down, instead of going out directly. Everything else keeps working.',
      }
    : {
        label: 'Block the internet if the VPN is down',
        hint: 'Devices that use the VPN lose internet access while it is down, instead of going out directly.',
      };
}

// ---------------------------------------------------------------------------
// Changes

export interface ClientDraft {
  enabled: boolean;
  mode: ClientMode;
  /** Chosen devices (mode 'some'). The MAC lets the kill switch cover IPv6. */
  devices: { ip: string; mac?: string }[];
  killSwitch: boolean;
  /** Addresses, networks and sites that go out directly (see parseSkip). */
  skip: string[];
  /** Addresses, networks and sites that go through the VPN (mode 'sites'; see parseSkip). */
  sites: string[];
}

export function clientDraft(c: VpnClient, macOf: (ip: string) => string | undefined): ClientDraft {
  return {
    enabled: c.enabled,
    mode: c.mode,
    // A device the client list does not know now (away, lease expired) keeps the MAC stored with it.
    devices: c.devices.map((ip) => ({ ip, mac: macOf(ip) ?? c.deviceMacs[ip] })),
    killSwitch: c.killSwitch,
    skip: c.skip,
    sites: c.sites,
  };
}

export function validateClient(d: ClientDraft): string | undefined {
  if (d.mode === 'some' && d.devices.length === 0) return 'Choose at least one device.';
  if (d.mode === 'sites') return d.sites.length ? skipError(d.sites) : 'List at least one site or address.';
  return skipError(d.skip);
}

/**
 * Whether an address is on the LAN network: only it forwards to the VPN, so a
 * device on another network (guest, IoT) chosen for the VPN would lose its
 * internet.
 */
export function onLan(network: UciConfig, ip: string): boolean {
  const lan = network.lan;
  const net = parseCidr(list(lan?.ipaddr)[0] ?? str(lan?.ipaddr) ?? '', str(lan?.netmask));
  return !!net && inSubnet(ip, net.address, net.prefix);
}

/**
 * What answers connections from the internet: port forwards and this router's
 * own VPN servers. With all devices on the VPN their replies leave through it
 * (the provider drops them), as with every version so far.
 */
export function reachedFromOutside(network: UciConfig, firewall: UciConfig): { forwards: number; servers: string[] } {
  const forwards = sectionsOfType(firewall, 'redirect').filter(
    (x) => (str(x.target) ?? 'DNAT') === 'DNAT' && str(x.enabled) !== '0',
  ).length;
  const servers = sectionsOfType(network, 'interface')
    .filter((x) => isWgProto(str(x.proto)) && x['.name'] !== CLIENT_IFACE && str(x.listen_port) && str(x.disabled) !== '1')
    .map((x) => x['.name']);
  return { forwards, servers };
}

/** The draft's list (skip, or chosen sites) has sites, which needs the full dnsmasq build. */
export const skipsSites = (d: { mode: ClientMode; skip: string[]; sites: string[] }) =>
  skipEntries(d.mode === 'sites' ? d.sites : d.skip).some((e) => e.kind === 'site');

function lanZone(firewall: UciConfig): string {
  const z = sectionsOfType(firewall, 'zone').find((x) => list(x.network).includes('lan'));
  return (z && str(z.name)) ?? 'lan';
}

type Config = 'network' | 'firewall' | 'dhcp';
interface Ctx {
  network: UciConfig;
  firewall: UciConfig;
  dhcp: UciConfig;
}
interface Want {
  config: Config;
  type: string;
  values: Record<string, UciValue>;
  /** Must come after these sections in the config (fw4 keeps rule order). */
  after?: string[];
}
type Wanted = Record<string, Want>;

/** Routing, skip and kill switch sections for the draft (everything but the interface, peer, zone and forwarding). */
function modeSections(d: ClientDraft, ipv6: boolean, firewall: UciConfig, dns: string[]): Wanted {
  const out: Wanted = {};
  const net = (name: string, type: string, values: Record<string, UciValue>) => {
    out[name] = { config: 'network', type, values };
  };
  const fw = (name: string, type: string, values: Record<string, UciValue>) => {
    out[name] = { config: 'firewall', type, values };
  };
  // IPv6 goes through the tunnel only for all devices: chosen devices are
  // matched by their IPv4 address. Otherwise it is refused while the service
  // is on, so it never goes around the VPN (devices fall back to IPv4).
  if (d.mode === 'sites') return sitesSections(d, ipv6, firewall, dns);
  const v6 = ipv6 && d.mode === 'all';
  const all = d.mode === 'all';
  const entries = skipEntries(d.skip);
  // Every address gets its rule, IPv6 ones too when the tunnel has no IPv6
  // (harmless there, and the list reads back as typed).
  const addrs = entries.filter((e) => e.kind !== 'site');
  const sites = entries.filter((e) => e.kind === 'site').map((e) => e.value);
  const lan = lanZone(firewall);
  const wan = wanZoneName(firewall);

  addrs.forEach((e, i) => {
    net(`netui_vpnclient_skip${i}`, e.kind === 'ip6' ? 'rule6' : 'rule', {
      // netifd drops a bare address and keeps the rule without `dest`, which
      // then sends everything around the VPN (seen on the bench): always a prefix.
      dest: withPrefix(e),
      lookup: 'main',
      priority: PRIO_SKIP,
    });
  });
  if (sites.length) {
    net('netui_vpnclient_skipmark', 'rule', { mark: SKIP_MARK, lookup: 'main', priority: PRIO_SKIP });
    if (all) net('netui_vpnclient_skipmark6', 'rule6', { mark: SKIP_MARK, lookup: 'main', priority: PRIO_SKIP });
  }
  net(clientSection.route, 'route', { interface: CLIENT_IFACE, target: '0.0.0.0/0', table: CLIENT_TABLE });
  net('netui_vpnclient_main', 'rule', { lookup: 'main', suppress_prefixlength: '0', priority: PRIO_MAIN });
  if (v6) net('netui_vpnclient_route6', 'route6', { interface: CLIENT_IFACE, target: '::/0', table: CLIENT_TABLE });
  if (all) {
    net('netui_vpnclient_all', 'rule', { in: 'lan', lookup: CLIENT_TABLE, priority: PRIO_VPN });
    net('netui_vpnclient_self', 'rule', { in: 'loopback', lookup: CLIENT_TABLE, priority: PRIO_VPN });
    // Local and link-local IPv6 stays reachable either way.
    net('netui_vpnclient_main6', 'rule6', { lookup: 'main', suppress_prefixlength: '0', priority: PRIO_MAIN });
    // Into the tunnel, or nowhere: a tunnel without IPv6 would leave it going
    // out directly (seen on the 24.10 bench router, its own IPv6 included).
    const into: Record<string, UciValue> = v6 ? { lookup: CLIENT_TABLE } : { action: 'unreachable' };
    if (v6 || d.enabled) {
      net('netui_vpnclient_all6', 'rule6', { in: 'lan', ...into, priority: PRIO_VPN });
      net('netui_vpnclient_self6', 'rule6', { in: 'loopback', ...into, priority: PRIO_VPN });
    }
  } else {
    d.devices.forEach((x, i) => {
      // netui_mac: kept with the rule (netifd ignores it) for the kill switch and the IPv6 block, by MAC.
      net(clientSection.device(i), 'rule', {
        src: `${x.ip}/32`,
        lookup: CLIENT_TABLE,
        priority: PRIO_VPN,
        ...(x.mac ? { netui_mac: x.mac } : {}),
      });
    });
  }

  if (sites.length) {
    // dnsmasq leaves an answer out of a set that does not exist: both always.
    fw('netui_vpnclient_set4', 'ipset', { name: SKIP_SET4, family: 'ipv4', match: ['dest_ip'] });
    fw('netui_vpnclient_set6', 'ipset', { name: SKIP_SET6, family: 'ipv6', match: ['dest_ip'] });
    // Each rule says what it covers: Traffic Rules lists them side by side.
    const mark = (set: string, family: string) => ({
      name: `netui: skip the VPN: mark sites (${family})`,
      src: lan,
      dest: '*',
      ipset: set,
      proto: 'all',
      target: 'MARK',
      set_mark: SKIP_MARK,
    });
    fw('netui_vpnclient_mark4', 'rule', mark(SKIP_SET4, 'IPv4'));
    if (all) fw('netui_vpnclient_mark6', 'rule', mark(SKIP_SET6, 'IPv6'));
    out[clientSection.sites] = {
      config: 'dhcp',
      type: 'ipset',
      values: { name: [SKIP_SET4, SKIP_SET6], domain: sites },
    };
  }

  // Chosen devices by MAC (also their IPv6); without a known MAC by address (IPv4 only).
  const macs = d.devices.map((x) => x.mac).filter((m): m is string => !!m);
  const chosen = (values: Record<string, UciValue>) => {
    if (d.mode !== 'some') return values;
    if (macs.length === d.devices.length) return { ...values, src_mac: macs };
    return { ...values, src_ip: d.devices.map((x) => x.ip) };
  };
  // Chosen devices' IPv6 to the internet (never in the tunnel) while it is on.
  const blockV6 = d.mode === 'some' && macs.length > 0;
  const pass: string[] = [];
  if (d.killSwitch || blockV6) {
    const accept = (name: string, what: string, values: Record<string, UciValue>) => {
      fw(name, 'rule', { name: `netui: skip the VPN: ${what}`, src: lan, dest: wan, proto: 'all', target: 'ACCEPT', ...values });
      pass.push(name);
    };
    // Every address listed, IPv6 too: the refusing rules below would refuse it.
    const listed = entries.filter((e) => e.kind !== 'site').map((e) => e.value);
    if (listed.length) accept('netui_vpnclient_pass', 'addresses', { dest_ip: listed });
    if (sites.length) {
      accept('netui_vpnclient_pass4', 'sites (IPv4)', { ipset: SKIP_SET4 });
      accept('netui_vpnclient_pass6', 'sites (IPv6)', { ipset: SKIP_SET6 });
    }
  }
  if (blockV6) {
    const values: Record<string, UciValue> = {
      name: 'netui: VPN blocks IPv6',
      src: lan,
      dest: wan,
      family: 'ipv6',
      proto: 'all',
      target: 'REJECT',
      src_mac: macs,
    };
    if (!d.enabled) values.enabled = '0';
    out['netui_vpnclient_nov6'] = { config: 'firewall', type: 'rule', values, after: pass };
  }

  if (d.killSwitch) {
    const values: Record<string, UciValue> = {
      name: 'netui: VPN kill switch',
      src: lan,
      dest: wan,
      proto: 'all',
      target: 'REJECT',
    };
    Object.assign(values, chosen({}));
    if (!d.enabled) values.enabled = '0';
    out[clientSection.kill] = { config: 'firewall', type: 'rule', values, after: pass };
  }

  // Multi-WAN: past mwan3, except what skips the VPN (that keeps its failover).
  const off: Record<string, UciValue> = d.enabled ? {} : { enabled: '0' };
  const past = (name: string, family: 'ipv4' | 'ipv6', set: string) => {
    const skipped = addrs.filter((e) => (e.kind === 'ip6') === (family === 'ipv6')).map((e) => `!${withPrefix(e)}`);
    fw(name, 'rule', {
      name: 'netui: VPN past multi-WAN',
      ...chosen({ src: lan, dest: '*' }),
      family,
      proto: 'all',
      ...(sites.length ? { ipset: `!${set}` } : {}),
      ...(skipped.length ? { dest_ip: skipped } : {}),
      target: 'MARK',
      set_mark: MWAN3_DEFAULT,
      ...off,
    });
  };
  past('netui_vpnclient_mwan4', 'ipv4', SKIP_SET4);
  if (v6) past('netui_vpnclient_mwan6', 'ipv6', SKIP_SET6);
  // The router's lookups to the provider's DNS (all devices: its DNS then). No src, no dest: mangle_output.
  const vpnDns = dns.filter((ip) => isIPv4(ip) || (v6 && isIPv6(ip)));
  if (all && vpnDns.length)
    fw('netui_vpnclient_dnsmark', 'rule', {
      name: 'netui: VPN DNS past multi-WAN',
      dest_ip: vpnDns,
      proto: 'all',
      target: 'MARK',
      set_mark: MWAN3_DEFAULT,
      ...off,
    });
  return out;
}

/** Mode 'sites': only the listed addresses and sites go into the tunnel. */
function sitesSections(d: ClientDraft, ipv6: boolean, firewall: UciConfig, dns: string[]): Wanted {
  const out: Wanted = {};
  const net = (name: string, type: string, values: Record<string, UciValue>) => {
    out[name] = { config: 'network', type, values };
  };
  const fw = (name: string, type: string, values: Record<string, UciValue>) => {
    out[name] = { config: 'firewall', type, values };
  };
  const off: Record<string, UciValue> = d.enabled ? {} : { enabled: '0' };
  const entries = skipEntries(d.sites);
  const addrs = entries.filter((e) => e.kind !== 'site');
  const addr6 = addrs.filter((e) => e.kind === 'ip6').map((e) => e.value);
  const sites = entries.filter((e) => e.kind === 'site').map((e) => e.value);
  const lan = lanZone(firewall);
  const wan = wanZoneName(firewall);

  net(clientSection.route, 'route', { interface: CLIENT_IFACE, target: '0.0.0.0/0', table: CLIENT_TABLE });
  net('netui_vpnclient_main', 'rule', { lookup: 'main', suppress_prefixlength: '0', priority: PRIO_MAIN });
  if (ipv6) {
    net('netui_vpnclient_route6', 'route6', { interface: CLIENT_IFACE, target: '::/0', table: CLIENT_TABLE });
    net('netui_vpnclient_main6', 'rule6', { lookup: 'main', suppress_prefixlength: '0', priority: PRIO_MAIN });
  }
  addrs.forEach((e, i) => {
    net(`netui_vpnclient_site${i}`, e.kind === 'ip6' ? 'rule6' : 'rule', {
      in: 'lan',
      dest: withPrefix(e),
      lookup: CLIENT_TABLE,
      priority: PRIO_VPN,
    });
  });
  if (sites.length) {
    net('netui_vpnclient_sitemark', 'rule', { mark: VPN_MARK, lookup: CLIENT_TABLE, priority: PRIO_VPN });
    if (ipv6) net('netui_vpnclient_sitemark6', 'rule6', { mark: VPN_MARK, lookup: CLIENT_TABLE, priority: PRIO_VPN });
    // dnsmasq leaves an answer out of a set that does not exist: both always.
    fw('netui_vpnclient_vset4', 'ipset', { name: SITES_SET4, family: 'ipv4', match: ['dest_ip'] });
    fw('netui_vpnclient_vset6', 'ipset', { name: SITES_SET6, family: 'ipv6', match: ['dest_ip'] });
    const mark = (set: string) => ({
      name: 'netui: VPN for chosen sites',
      src: lan,
      dest: '*',
      ipset: set,
      proto: 'all',
      target: 'MARK',
      set_mark: SITE_MARK,
      ...off,
    });
    fw('netui_vpnclient_vmark4', 'rule', mark(SITES_SET4));
    if (ipv6) fw('netui_vpnclient_vmark6', 'rule', mark(SITES_SET6));
    out[clientSection.vpnSites] = {
      config: 'dhcp',
      type: 'ipset',
      values: { name: [SITES_SET4, SITES_SET6], domain: sites },
    };
    // The sites' lookups go to the provider's DNS (vpnDnsOps): its addresses into the tunnel, the router's own too.
    dns.filter(isIPv4).forEach((ip, i) => {
      net(`netui_vpnclient_dns${i}`, 'rule', { dest: `${ip}/32`, lookup: CLIENT_TABLE, priority: PRIO_VPN });
    });
    // No src and no dest: fw4 puts it in mangle_output, the router's own traffic.
    const dns4 = dns.filter(isIPv4);
    if (dns4.length)
      fw('netui_vpnclient_dnsmark', 'rule', {
        name: 'netui: VPN DNS past multi-WAN',
        dest_ip: dns4,
        proto: 'all',
        target: 'MARK',
        set_mark: MWAN3_DEFAULT,
        ...off,
      });
  }
  if (addrs.length)
    fw('netui_vpnclient_vmarka', 'rule', {
      name: 'netui: VPN for chosen addresses past multi-WAN',
      src: lan,
      dest: '*',
      dest_ip: addrs.map(withPrefix),
      proto: 'all',
      target: 'MARK',
      set_mark: MWAN3_DEFAULT,
      ...off,
    });

  // Without IPv6 in the tunnel, the listed sites' IPv6 would go around it: refused, so devices use IPv4.
  const refuse = (name: string, values: Record<string, UciValue>) =>
    fw(name, 'rule', {
      name: 'netui: VPN sites over IPv4',
      src: lan,
      dest: wan,
      family: 'ipv6',
      proto: 'all',
      target: 'REJECT',
      ...values,
      ...off,
    });
  if (!ipv6 && addr6.length) refuse('netui_vpnclient_no6a', { dest_ip: addr6 });
  if (!ipv6 && sites.length) refuse('netui_vpnclient_no6s', { ipset: SITES_SET6 });

  if (d.killSwitch) {
    const kill = (name: string, values: Record<string, UciValue>) =>
      fw(name, 'rule', { name: 'netui: VPN kill switch', src: lan, dest: wan, proto: 'all', target: 'REJECT', ...values, ...off });
    if (addrs.length) kill(clientSection.kill, { dest_ip: addrs.map((e) => e.value) });
    if (sites.length) kill('netui_vpnclient_kills4', { ipset: SITES_SET4 });
    if (sites.length && ipv6) kill('netui_vpnclient_kills6', { ipset: SITES_SET6 });
  }
  return out;
}

/** The provider's IPv4 DNS servers, for the chosen sites' lookups. */
const dns4 = (dns: string[]) => dns.filter(isIPv4);

/**
 * dnsmasq's `server=/<site>/<dns>` entries for the chosen sites while the
 * service is on: netui's are the ones that name one of `ours` (the provider's
 * DNS servers, from before and after the change).
 */
function vpnDnsOps(dhcp: UciConfig, ours: string[], wanted: string[]): UciOp[] {
  const s = sectionsOfType(dhcp, 'dnsmasq')[0];
  if (!s) return [];
  const before = list(s.server);
  const own = new Set(ours);
  const keep = before.filter((e) => {
    const m = /^\/[^/]+\/(.+)$/.exec(e);
    return !(m && own.has(m[1]!));
  });
  const after = [...keep, ...wanted];
  if (after.length === before.length && after.every((e, i) => e === before[i])) return [];
  return after.length
    ? [{ op: 'set', config: 'dhcp', section: s['.name'], values: { server: after } }]
    : [{ op: 'unset', config: 'dhcp', section: s['.name'], options: ['server'] }];
}

/** The entries for a draft: each chosen site to each of the provider's IPv4 DNS servers. */
function wantedDns(d: ClientDraft, dns: string[]): string[] {
  if (d.mode !== 'sites' || !d.enabled) return [];
  const sites = skipEntries(d.sites).filter((e) => e.kind === 'site');
  return sites.flatMap((e) => dns4(dns).map((ip) => `/${e.value}/${ip}`));
}

/** The managed sections on the router now. */
function currentModeSections(ctx: Ctx): { config: Config; name: string }[] {
  const of = (config: Config, c: UciConfig | undefined) =>
    Object.keys(c ?? {})
      .filter((n) => MANAGED.test(n) && !FIXED.has(n))
      .map((name) => ({ config, name }));
  return [...of('network', ctx.network), ...of('firewall', ctx.firewall), ...of('dhcp', ctx.dhcp)];
}

/** Bring the router's sections in line with `wanted`: add, change (every option), move or delete. */
function sync(wanted: Wanted, current: { config: Config; name: string }[], ctx: Ctx): UciOp[] {
  const ops: UciOp[] = current
    .filter((c) => !wanted[c.name])
    .map((c): UciOp => ({ op: 'delete', config: c.config, section: c.name }));
  for (const [name, w] of Object.entries(wanted)) {
    const conf = ctx[w.config];
    const before = conf[name];
    // A section that has to follow one that is new, or that comes later now.
    const misplaced =
      !!before && (w.after ?? []).some((a) => !conf[a] || Number(conf[a]!['.index']) > Number(before['.index']));
    if (!before || before['.type'] !== w.type || misplaced) {
      if (before) ops.push({ op: 'delete', config: w.config, section: name });
      ops.push({ op: 'add', config: w.config, type: w.type, name, values: w.values });
      continue;
    }
    const keys = Object.keys(before).filter((k) => !k.startsWith('.'));
    ops.push(
      ...diffSection(w.config, name, before, { ...Object.fromEntries(keys.map((k) => [k, undefined])), ...w.values }),
    );
  }
  return ops;
}

export function createClientOps(conf: WgConf, d: ClientDraft, ctx: Ctx): UciOp[] {
  // An AmneziaWG file's obfuscation options need netifd's amneziawg handler
  // (the amneziawg add-on); its peer sections are typed amneziawg_<iface>.
  const proto = conf.awg ? 'amneziawg' : 'wireguard';
  const iface: Record<string, UciValue> = {
    proto,
    private_key: conf.privateKey,
    addresses: conf.addresses,
    ...conf.awg,
  };
  if (conf.dns.length) {
    iface.netui_dns = conf.dns;
    if (d.mode === 'all') iface.dns = conf.dns;
  }
  if (conf.mtu) iface.mtu = conf.mtu;
  if (!d.enabled) iface.disabled = '1';
  const peer: Record<string, UciValue> = {
    description: 'VPN service',
    public_key: conf.publicKey,
    endpoint_host: conf.endpointHost,
    endpoint_port: conf.endpointPort,
    allowed_ips: conf.ipv6 ? ['0.0.0.0/0', '::/0'] : ['0.0.0.0/0'],
    route_allowed_ips: '0',
    persistent_keepalive: conf.keepalive ?? '25',
  };
  if (conf.presharedKey) peer.preshared_key = conf.presharedKey;
  const add = (config: Config, name: string, type: string, values: Record<string, UciValue>): UciOp => ({
    op: 'add',
    config,
    type,
    name,
    values,
  });
  const oldDns = list(ctx.network[CLIENT_IFACE]?.netui_dns);
  return [
    // Replacing an earlier setup: start from nothing.
    ...deleteSections(ctx),
    add('network', CLIENT_IFACE, 'interface', iface),
    add('network', clientSection.peer, `${proto}_${CLIENT_IFACE}`, peer),
    add('firewall', clientSection.zone, 'zone', {
      name: CLIENT_IFACE,
      network: [CLIENT_IFACE],
      input: 'REJECT',
      output: 'ACCEPT',
      forward: 'REJECT',
      masq: '1',
      // The provider gives the router one IPv6 address: LAN devices' IPv6 must leave with it.
      ...(conf.ipv6 ? { masq6: '1' } : {}),
      mtu_fix: '1',
    }),
    add('firewall', clientSection.lan, 'forwarding', { src: lanZone(ctx.firewall), dest: CLIENT_IFACE }),
    ...Object.entries(modeSections(d, conf.ipv6, ctx.firewall, conf.dns)).map(([name, w]) =>
      add(w.config, name, w.type, w.values),
    ),
    ...vpnDnsOps(ctx.dhcp, dns4([...oldDns, ...conf.dns]), wantedDns(d, conf.dns)),
  ];
}

/** Mode, devices, skip list, kill switch and on/off for an existing setup. */
export function editClientOps(c: VpnClient, d: ClientDraft, ctx: Ctx): UciOp[] {
  const s = ctx.network[CLIENT_IFACE];
  const dns = list(s?.netui_dns);
  const ops = sync(modeSections(d, c.ipv6, ctx.firewall, dns), currentModeSections(ctx), ctx);
  ops.push(...vpnDnsOps(ctx.dhcp, dns4(dns), wantedDns(d, dns)));
  const peer = ctx.network[clientSection.peer];
  // Set up by an earlier version without IPv6 masquerading: LAN devices' IPv6 would be dropped.
  const zone = ctx.firewall[clientSection.zone];
  if (c.ipv6 && zone && str(zone.masq6) !== '1')
    ops.push({ op: 'set', config: 'firewall', section: clientSection.zone, values: { masq6: '1' } });
  if (d.enabled !== c.enabled) {
    ops.push(
      d.enabled
        ? { op: 'unset', config: 'network', section: CLIENT_IFACE, options: ['disabled'] }
        : { op: 'set', config: 'network', section: CLIENT_IFACE, values: { disabled: '1' } },
    );
  }
  // The layout before v0.5: the tunnel's default route in main.
  if (bool(peer?.route_allowed_ips, false)) {
    ops.push({ op: 'set', config: 'network', section: clientSection.peer, values: { route_allowed_ips: '0' } });
    ops.push(...restartOps(CLIENT_IFACE, ctx.network));
  }
  if (d.mode !== c.mode) {
    // The provider's DNS is only reachable through the tunnel: all devices only.
    if (d.mode === 'all' && dns.length)
      ops.push({ op: 'set', config: 'network', section: CLIENT_IFACE, values: { dns } });
    if (d.mode !== 'all' && s?.dns)
      ops.push({ op: 'unset', config: 'network', section: CLIENT_IFACE, options: ['dns'] });
  }
  return ops;
}

export function deleteClientOps(ctx: Ctx): UciOp[] {
  return [...deleteSections(ctx), ...vpnDnsOps(ctx.dhcp, dns4(list(ctx.network[CLIENT_IFACE]?.netui_dns)), [])];
}

/** Every section of the setup (not dnsmasq's server entries: vpnDnsOps). */
function deleteSections(ctx: Ctx): UciOp[] {
  return [
    ...[CLIENT_IFACE, clientSection.peer]
      .filter((n) => ctx.network[n])
      .map((n): UciOp => ({ op: 'delete', config: 'network', section: n })),
    ...currentModeSections(ctx).map((c): UciOp => ({ op: 'delete', config: c.config, section: c.name })),
    ...[clientSection.zone, clientSection.lan]
      .filter((n) => ctx.firewall[n])
      .map((n): UciOp => ({ op: 'delete', config: 'firewall', section: n })),
    // Content Filtering's rules for this way out: they would name a zone that is gone.
    ...sectionsOfType(ctx.firewall, 'rule')
      .filter((r) => (str(r.name) ?? '').startsWith(FILTER_PREFIX) && str(r.dest) === (str(ctx.firewall[clientSection.zone]?.name) ?? CLIENT_IFACE))
      .map((r): UciOp => ({ op: 'delete', config: 'firewall', section: r['.name'] })),
  ];
}
