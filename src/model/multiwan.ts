// A second WAN (WAN2) with mwan3: failover or load balancing.
//
// netui uses mwan3's stock layout as installed (recorded in
// test/fixtures/ubus/bench-v2/gateway.uci.get.mwan3.json): interfaces `wan`
// and `wanb`, policies `wan_wanb` (wan first, wanb when it fails) and
// `balanced`, and the rules `default_rule_v4` and `https` choosing between
// them. WAN2 is the network interface `wanb`, in the firewall's wan zone, on
// one of three sources:
//   port: a port taken out of the LAN bridge
//   wifi: a radio joining another WiFi network as a client (repeater); the
//         wifi-iface `wanb_sta` (mode sta) attaches it to `wanb`
//   usb:  a phone or hotspot tethered over USB; a hotplug script renames the
//         USB network device to `usbwan`, which `wanb` uses
// Anything else in mwan3 is a custom setup and stays LuCI's.

import type { UciConfig } from '../api/types';
import { bool, diffSection, list, sectionsOfType, str, type UciOp } from '../api/uci';
import { currentPlan, switchOps, vlanOf, type Switch } from './ports';
import { isDeviceRule } from './wanRules';
import { dropSqmWan2 } from './sqm';

export const WAN1 = 'wan';
export const WAN2 = 'wanb';
/** wifi-iface for the repeater (WiFi as WAN2). */
export const STA = 'wanb_sta';
/** The repeater's device (wifi-iface ifname). */
export const STA_DEVICE = 'wanb-sta';
/** Device name /etc/hotplug.d/net/30-netui-usbwan gives a tethered phone or hotspot. */
export const USB_DEVICE = 'usbwan';

export type Wan2Source = 'port' | 'wifi' | 'usb';
/** WiFi client security; matches wpa_supplicant's encryption values. */
export type StaSecurity = 'none' | 'owe' | 'psk2' | 'sae' | 'sae-mixed';

export type MultiWanMode = 'failover' | 'balance';

export const POLICY: Record<MultiWanMode, string> = { failover: 'wan_wanb', balance: 'balanced' };
/**
 * mwan3's mark mask, set by netui with WAN2. Whenever mwan3 stops (every
 * restart, so every multi-WAN apply), it flushes every routing table up to
 * its interface limit: with the stock 0x3F00 that is tables 1-60, which holds
 * Tailscale's table 52 (and an older VPN service's 51): their routes were
 * gone until they restarted (seen on the bench gateway). Four bits allow 12
 * interfaces (netui uses four: wan, wan6, wanb, wanb6) and flush tables 1-12
 * only. All bits set is mwan3's "use the main table" mark (vpnClient).
 */
export const MMX_MASK = '0x0f00';
/**
 * When a WAN goes down, mwan3 forgets the connections that were using it, so
 * they start again on the other WAN. Without it, a connection kept open (a
 * DNS server's DNS-over-HTTPS to its upstream, seen on a test router) stays on
 * the dead WAN, and DNS is down until it times out.
 */
export const FLUSH_CONNTRACK = ['ifdown', 'disconnected'];

/** The rules netui points at the chosen policy (https through ipv6RuleOps). */
export const RULES = ['default_rule_v4'];

/**
 * IPv6 runs over WAN1 only, with the normal routing. mwan3's stock IPv6
 * interfaces (wan6, wanb6) are off, and a policy without a working member
 * marks traffic unreachable: the stock default_rule_v6 (and https, which has
 * no family) would cut off every device's IPv6 (seen on a test router: !N from
 * the router). So default_rule_v6 uses mwan3's "default" (the main table) and
 * https is IPv4 only. Left alone when wan6 is on in mwan3 (set up in LuCI).
 */
export function ipv6RuleOps(mwan3: UciConfig, policy?: string): UciOp[] {
  const v6 = str(mwan3.wan6?.enabled) === '1';
  const https: Record<string, string> = { ...(policy ? { use_policy: policy } : {}), ...(v6 ? {} : { family: 'ipv4' }) };
  return [
    ...(mwan3.https && Object.keys(https).length ? diffSection('mwan3', 'https', mwan3.https, https) : []),
    ...(!v6 && mwan3.default_rule_v6 ? diffSection('mwan3', 'default_rule_v6', mwan3.default_rule_v6, { use_policy: 'default' }) : []),
  ];
}

export interface MultiWan {
  /** mwan3's stock interfaces, policies and default rule are all there. */
  supported: boolean;
  /** WAN2 exists in network and is enabled in mwan3. */
  enabled: boolean;
  source: Wan2Source;
  port?: string;
  /** Repeater: radio (wifi-device), network and security. */
  radio?: string;
  ssid?: string;
  security: StaSecurity;
  key?: string;
  proto: 'dhcp' | 'static';
  address?: string;
  prefix?: number;
  gateway?: string;
  dns: string[];
  mode: MultiWanMode | 'custom';
  /** Repeater on standby, connected only while WAN1 is down (netui_standby; the router's iface hotplug script). */
  standby: boolean;
}

/** WAN2 right now, standby included. */
export type Wan2State = 'online' | 'standby' | 'checking' | 'waking' | 'connecting' | 'offline';

export const WAN2_STATE: Record<Wan2State, { label: string; tone: 'ok' | 'warn' | 'neutral' | 'bad' }> = {
  online: { label: 'Online', tone: 'ok' },
  standby: { label: 'Standby', tone: 'neutral' },
  checking: { label: 'Checking', tone: 'warn' },
  waking: { label: 'Waking up', tone: 'warn' },
  connecting: { label: 'Connecting', tone: 'warn' },
  offline: { label: 'Offline', tone: 'bad' },
};

/**
 * A standby repeater is idle while WAN1 works (the router takes its link down
 * then, without a config change), `waking` while it joins its network
 * because WAN1 went down. `linkUp` (the repeater's link, when known): up while
 * WAN1 works means it is still being checked, or failed the check, before
 * going idle.
 */
export const standbyIdle = (m: Pick<MultiWan, 'standby'>, online: boolean, wan1Online: boolean, linkUp?: boolean) =>
  m.standby && wan1Online && !online && linkUp !== true;

export function wan2State(
  m: Pick<MultiWan, 'standby'>,
  online: boolean,
  pending: boolean | undefined,
  wan1Online: boolean,
  linkUp?: boolean,
): Wan2State {
  if (online) return 'online';
  if (standbyIdle(m, online, wan1Online, linkUp)) return 'standby';
  if (m.standby) return wan1Online ? 'checking' : 'waking';
  return pending ? 'connecting' : 'offline';
}

function wan2Source(network: UciConfig, wireless: UciConfig | undefined): Wan2Source {
  if (wireless?.[STA]) return 'wifi';
  return str(network[WAN2]?.device) === USB_DEVICE ? 'usb' : 'port';
}

const STA_SECURITY: StaSecurity[] = ['none', 'owe', 'psk2', 'sae', 'sae-mixed'];

export function readMultiWan(network: UciConfig, mwan3: UciConfig, wireless?: UciConfig): MultiWan {
  const rule = mwan3.default_rule_v4;
  const supported =
    !!mwan3[WAN1] && !!mwan3[WAN2] && !!mwan3.balanced && !!mwan3.wan_wanb && !!rule && str(rule['.type']) === 'rule';
  const policy = str(rule?.use_policy);
  const s = network[WAN2];
  const [address, prefix] = (str(s?.ipaddr) ?? '').split('/');
  const source = wan2Source(network, wireless);
  const sta = wireless?.[STA];
  const security = str(sta?.encryption) as StaSecurity | undefined;
  return {
    supported,
    enabled: !!s && bool(mwan3[WAN2]?.enabled, false),
    source,
    port: source === 'port' ? str(s?.device) : undefined,
    radio: str(sta?.device),
    ssid: str(sta?.ssid),
    security: security && STA_SECURITY.includes(security) ? security : sta ? 'psk2' : 'none',
    key: str(sta?.key),
    proto: str(s?.proto) === 'static' ? 'static' : 'dhcp',
    address: address || undefined,
    prefix: prefix ? Number(prefix) : str(s?.netmask) ? undefined : address ? 24 : undefined,
    gateway: str(s?.gateway),
    dns: list(s?.dns),
    mode: policy === POLICY.balance ? 'balance' : policy === POLICY.failover ? 'failover' : 'custom',
    standby: str(sta?.netui_standby) === '1',
  };
}

/** The zone WAN2 joins: the one called wan, else the one WAN1 is in (a renamed internet zone). */
export function wanZone(firewall: UciConfig) {
  const zones = sectionsOfType(firewall, 'zone');
  return zones.find((z) => str(z.name) === 'wan') ?? zones.find((z) => list(z.network).includes(WAN1));
}

/** Remove WAN2: its port goes back to the LAN, mwan3 stops tracking it. */
export function removeMultiWanOps(ctx: {
  network: UciConfig;
  firewall: UciConfig;
  mwan3: UciConfig;
  sw: Switch;
  wireless?: UciConfig;
  sqm?: UciConfig;
}): UciOp[] {
  const { network, firewall, mwan3, sw, wireless, sqm } = ctx;
  const ops: UciOp[] = [];
  ops.push(...dropSqmWan2(sqm));
  if (wireless?.[STA]) ops.push({ op: 'delete', config: 'wireless', section: STA });
  const port = str(network[WAN2]?.device);
  if (port && sw.ports.some((x) => x.name === port)) {
    const plan = currentPlan(sw);
    plan.profiles[port] = { native: vlanOf(sw, 'lan')?.vid ?? 1, tagged: [] };
    ops.push(...switchOps(sw, plan, network));
  }
  if (network[WAN2]) ops.push({ op: 'delete', config: 'network', section: WAN2 });
  const zone = wanZone(firewall);
  if (zone && list(zone.network).includes(WAN2)) {
    ops.push({ op: 'set', config: 'firewall', section: zone['.name'], values: { network: list(zone.network).filter((n) => n !== WAN2) } });
  }
  ops.push(...diffSection('mwan3', WAN2, mwan3[WAN2], { enabled: '0' }));
  // mwan3 keeps running for WAN1: its IPv6 rules stay on the normal routing.
  ops.push(...ipv6RuleOps(mwan3));
  // Devices pinned to a WAN (model/wanChoice.ts) go back to automatic: a
  // "WAN2 only" device would otherwise have no internet at all.
  for (const r of sectionsOfType(mwan3, 'rule')) if (isDeviceRule(r['.name'])) ops.push({ op: 'delete', config: 'mwan3', section: r['.name'] });
  // And their IPv6 blocks (netui_dev6_, wanChoice.ts) go with them.
  for (const r of sectionsOfType(firewall, 'rule')) if (r['.name'].startsWith('netui_dev6_')) ops.push({ op: 'delete', config: 'firewall', section: r['.name'] });
  return ops;
}

