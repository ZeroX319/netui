// How this router reaches the internet right now, said once for the
// Dashboard's headline and path and the header's status pill: the internet
// connection itself, and what changes the answer on top of it.
//
//   - The VPN service: with "all devices" every device's traffic leaves
//     through the tunnel, so the tunnel being up is what "online" means; with
//     its kill switch on, a dropped tunnel cuts every device off even though
//     the internet connection is fine. "Chosen devices" and "chosen sites"
//     leave the rest on the internet connection.
//   - Multi-WAN: failing over to the second connection, or one of two
//     balanced connections down, still means online, but not as usual.
//   - An access point gets its internet through its LAN (lanUplink).

import { useEffect, useMemo, useState } from 'preact/hooks';
import { useAwgInstances, useDevices, useInterfaces, useUci, useWgInstances } from '../api/queries';
import { usePackages } from '../api/packages';
import type { InterfaceDump, UciConfig } from '../api/types';
import { readMultiWan, wan2State, type MultiWan, type Wan2State } from './multiwan';
import { findUplink, lanUplink, networkLabel, uplinkOnline, wanNetworks, type Uplink } from './network';
import type { VpnClient } from './vpnClient';

/** What of the VPN service matters here. */
export interface VpnSummary {
  mode: 'all' | 'some' | 'sites';
  /** undefined: its live state could not be read. */
  connected?: boolean;
  killSwitch: boolean;
  /** Chosen devices or sites, for those modes. */
  count: number;
}

export interface WayOutInput {
  /** The interfaces dump has been read. */
  known: boolean;
  /** The connection the router routes through (findUplink, or the LAN for an access point). */
  uplink?: Uplink;
  /** That connection carries traffic (link up, default route). */
  online: boolean;
  viaLan: boolean;
  vpn?: VpnSummary;
  /** Multi-WAN, when set up: the mode, and each connection's state. */
  multiwan?: { mode: MultiWan['mode']; wan1: boolean; wan2: Wan2State };
}

export interface WayOut {
  /** Devices can reach the internet. */
  online: boolean;
  /** ok: as usual; warn: online, but not as usual; bad: no internet. */
  tone: 'ok' | 'warn' | 'bad';
  /** The headline, without the device count. */
  say: string;
  /** Lines under the address. */
  notes: string[];
  /** The header pill. */
  pill: string;
  /** The VPN service as a stop on the way out (all devices go through it). */
  vpnNode?: { up: boolean | undefined };
}

const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;

export function wayOut(i: WayOutInput): WayOut {
  if (!i.known) return { online: false, tone: 'ok', say: 'Checking the connection…', notes: [], pill: 'Internet' };
  const label = i.uplink ? networkLabel(i.uplink.name) : 'WAN';
  const notes: string[] = [];
  let online = i.online;
  let tone: WayOut['tone'] = online ? 'ok' : 'bad';
  let say = online ? (i.viaLan ? `Online through ${label}` : 'Your internet is up') : 'Your internet is down';
  let pill = online ? 'Internet' : 'Offline';

  // Multi-WAN: which connection carries it.
  const mw = i.multiwan;
  if (mw && !i.viaLan) {
    const wan2Up = mw.wan2 === 'online';
    online = mw.wan1 || wan2Up;
    if (!online) {
      tone = 'bad';
      say = 'Your internet is down: both connections are offline';
      pill = 'Offline';
    } else if (mw.mode === 'balance') {
      if (mw.wan1 && wan2Up) say = 'Your internet is up, on both connections';
      else {
        tone = 'warn';
        say = `Your internet is up, on ${mw.wan1 ? 'WAN' : 'WAN2'} only`;
        notes.push(`${mw.wan1 ? 'WAN2' : 'WAN'} is offline: everything uses the other connection.`);
      }
    } else if (!mw.wan1) {
      tone = 'warn';
      say = 'Your internet is up, on the backup connection';
      pill = 'Internet (backup)';
      notes.push('WAN is offline: WAN2 carries everything until it is back.');
    } else if (mw.mode === 'failover') {
      notes.push(
        mw.wan2 === 'standby'
          ? 'WAN2 is on standby, ready if WAN goes down.'
          : wan2Up
            ? 'WAN2 is ready if WAN goes down.'
            : 'WAN2, the backup, is offline: there is no fallback right now.',
      );
      if (!wan2Up && mw.wan2 !== 'standby') tone = 'warn';
    }
  }

  // The VPN service.
  const v = i.vpn;
  let vpnNode: WayOut['vpnNode'];
  if (v && v.mode === 'all') {
    vpnNode = { up: v.connected };
    if (online && v.connected === false) {
      if (v.killSwitch) {
        online = false;
        tone = 'bad';
        say = 'The VPN service is down: devices are cut off';
        pill = 'Offline (VPN down)';
        notes.push('The kill switch keeps every device off the internet until the VPN reconnects.');
      } else {
        tone = 'warn';
        say = 'The VPN service is down: traffic goes straight to the internet';
        pill = 'Internet (VPN down)';
      }
    } else if (online) {
      say = `${say}, through the VPN service`;
      if (v.connected === undefined) notes.push('Whether the VPN is connected could not be read.');
    }
  } else if (v && online) {
    const what = v.mode === 'some' ? n(v.count, 'device goes', 'devices go') : n(v.count, 'site goes', 'sites go');
    const one = v.count === 1;
    const them = v.mode === 'some' ? `the ${n(v.count, 'device', 'devices')} it carries` : `the ${n(v.count, 'site', 'sites')} it carries`;
    notes.push(
      v.connected === false
        ? `The VPN service is down: ${them} ${v.killSwitch ? (one ? 'is cut off' : 'are cut off') : one ? 'goes straight to the internet' : 'go straight to the internet'}.`
        : `${what} through the VPN service${v.connected === undefined ? '' : ' (connected)'}; everything else goes straight out.`,
    );
    if (v.connected === false) tone = tone === 'bad' ? 'bad' : 'warn';
  }

  return { online, tone, say, notes, pill, vpnNode };
}

/** The VPN service as wayOut needs it; undefined when it is not set up or switched off. */
export function vpnSummary(c: VpnClient | undefined, wgRead: boolean): VpnSummary | undefined {
  if (!c?.enabled) return undefined;
  return {
    mode: c.mode,
    connected: wgRead ? !!c.live?.connected : undefined,
    killSwitch: c.killSwitch,
    count: c.mode === 'some' ? c.devices.length : c.mode === 'sites' ? c.sites.length : 0,
  };
}

/** Multi-WAN's two connections, when it is set up. */
function multiwanState(network: UciConfig, mwan3: UciConfig, wireless: UciConfig | undefined, dump: InterfaceDump) {
  const m = readMultiWan(network, mwan3, wireless);
  if (!m.supported || !m.enabled) return undefined;
  const up = (name: string) => {
    const x = dump.interface.find((i) => i.interface === name);
    return !!x?.up && !!x.route?.some((r) => r.target === '0.0.0.0' && r.mask === 0);
  };
  const wan1 = up('wan');
  return { mode: m.mode, wan1, wan2: wan2State(m, up('wanb'), false, wan1) };
}

/** wayOut for the page: reads what it needs, loading the VPN service's model only where there is one. */
export function useWayOut(): WayOut & { uplink?: Uplink; viaLan: boolean } {
  const ifaces = useInterfaces();
  const devices = useDevices(10_000);
  const firewall = useUci('firewall');
  const network = useUci('network');
  const hasVpn = !!network.data?.vpnclient;
  const hasMwan = !!network.data?.wanb;
  const mwan3 = useUci('mwan3', hasMwan);
  // Its config outlives the package: only an installed mwan3 switches connections.
  const mwanInstalled = usePackages(undefined, hasMwan).data?.addons.multiwan?.installed;
  const wireless = useUci('wireless', hasMwan);
  const dhcp = useUci('dhcp', hasVpn);
  // The tunnel's handshakes, only where there is a VPN service (the same
  // queries as the VPN page's): WireGuard's and AmneziaWG's, merged by interface.
  const wg = useWgInstances(10_000, hasVpn);
  const awg = useAwgInstances(10_000, hasVpn);
  const live = useMemo(() => ({ ...awg.data, ...wg.data }), [wg.data, awg.data]);
  const [vpnModel, setVpnModel] = useState<typeof import('./vpnClient')>();
  useEffect(() => {
    if (hasVpn && !vpnModel) void import('./vpnClient').then(setVpnModel);
  }, [hasVpn, vpnModel]);

  const dump = ifaces.data;
  const viaLanUplink = dump ? lanUplink(dump, wanNetworks(firewall.data)) : undefined;
  const uplink = viaLanUplink ?? (dump ? findUplink(dump) : undefined);
  const online = uplinkOnline(uplink, devices.data);

  const vpn = useMemo(() => {
    if (!hasVpn || !vpnModel || !network.data) return undefined;
    const c = vpnModel.normalizeVpnClient(network.data, firewall.data, dump, live, Math.floor(Date.now() / 1000), dhcp.data);
    // Only the protocol the tunnel speaks counts as read: WireGuard's object
    // answers {} on a router where the AmneziaWG read failed, and "read, no
    // handshake" would claim the tunnel is down when its state is unknown.
    return vpnSummary(c, c?.amnezia ? !!awg.data : !!wg.data);
  }, [hasVpn, vpnModel, network.data, firewall.data, dump, live, wg.data, awg.data, dhcp.data]);
  const multiwan = useMemo(
    () =>
      hasMwan && mwanInstalled !== false && network.data && mwan3.data && dump ? multiwanState(network.data, mwan3.data, wireless.data, dump) : undefined,
    [hasMwan, mwanInstalled, network.data, mwan3.data, wireless.data, dump],
  );

  return {
    ...wayOut({ known: !!dump, uplink, online, viaLan: !!viaLanUplink, vpn, multiwan }),
    uplink,
    viaLan: !!viaLanUplink,
  };
}
