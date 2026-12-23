// View models for the Devices page: the gateway plus adopted access points.

import type { ManagedDevice, PendingDevice, UciConfig } from '../api/types';
import type { DeviceRadio } from '../api/queries';
import { diffSection, list, sectionsOfType, str, type UciOp } from '../api/uci';
import type { Band, Radio } from './wifi';

/** "OpenWrt 25.12.6 r33311-981c978eff" -> "25.12.6"; snapshots keep their revision. */
export function firmwareVersion(release: string | undefined): string | undefined {
  if (!release) return undefined;
  const m = /OpenWrt\s+(\S+)(?:\s+(r\S+))?/.exec(release);
  if (!m) return release;
  return m[1] === 'SNAPSHOT' && m[2] ? `SNAPSHOT ${m[2]}` : m[1];
}

/**
 * netui-agent `agent` ("0.4.9-r1") is `min` ("0.4.9") or newer. Unknown
 * versions (no agent, a development build without numbers) count as older.
 */
export function agentAtLeast(agent: string | null | undefined, min: string): boolean {
  const have = /^(\d+)\.(\d+)\.(\d+)/.exec(agent ?? '');
  if (!have) return false;
  const want = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const d = Number(have[i + 1]) - (want[i] ?? 0);
    if (d) return d > 0;
  }
  return true;
}

/** netui-agent that keeps the settings from before adoption (netui.agent backup/restore). */
export const AGENT_RESTORE = '0.4.9';

/**
 * netui-agent whose web certificate newer OpenWrt releases on the gateway
 * accept: their TLS library takes an address in a URL only for a
 * certificate's IP entry, which older agents did not write.
 */
export const AGENT_NAMES = '0.7.0';

/** netui-agent that takes the gateway's SSH key over the relay (netui.agent ssh_key). */
export const AGENT_SSH = '0.7.3';

/**
 * Access points known to run a netui-agent older than `min`: online (an
 * offline one reports no version), and not just updated (the list shows the
 * new version a moment after the update ends).
 */
export function olderAgents(devices: ManagedDevice[], min: string): ManagedDevice[] {
  return devices.filter(
    (d) =>
      d.online &&
      /^\d+\.\d+\.\d+/.test(d.agent ?? '') &&
      !agentAtLeast(d.agent, min) &&
      !(d.update?.state === 'done' && agentAtLeast(d.update.version, min)),
  );
}

/** Online devices first, then by name. */
export function sortDevices(devices: ManagedDevice[]): ManagedDevice[] {
  return [...devices].sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
}

/** A name to offer when adopting: the hostname unless it is OpenWrt's default. */
export function suggestedName(p: PendingDevice): string {
  if (p.hostname && p.hostname !== 'OpenWrt') return p.hostname;
  return p.model ? `${p.model} AP` : 'Access point';
}

/** Matches the gateway plugin's rule for the hostname it gives the device. */
export function hostnameFor(name: string): string {
  const h = name.trim().replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  return (h || 'netui-ap').slice(0, 63);
}

// ---------------------------------------------------------------------------
// An access point's radios, for per-device radio settings.

/** What a radio carries: client WiFi, the mesh backhaul, both, or nothing. */
export type RadioRole = 'wifi' | 'mesh' | 'both' | 'off';

export interface ApRadio extends Radio {
  role: RadioRole;
  /** Live channel and clients of the interfaces on this radio. */
  liveChannel?: number;
  clients: number;
}

const BAND_LABEL: Record<string, string> = { '2g': '2.4 GHz', '5g': '5 GHz', '6g': '6 GHz', '60g': '60 GHz' };
const bandOfMhz = (mhz: number | undefined): Band | undefined =>
  !mhz ? undefined : mhz < 3000 ? '2g' : mhz < 5925 ? '5g' : '6g';

/**
 * The access point's radios from its own wireless config, each with its role
 * and the live state of the interfaces on it (matched by band and role: sync
 * puts client WiFi on one radio per band and the mesh on the backhaul radio).
 */
export function apRadios(wireless: UciConfig, live: DeviceRadio[] | undefined): ApRadio[] {
  const ifaces = sectionsOfType(wireless, 'wifi-iface').filter((s) => str(s.disabled) !== '1');
  return sectionsOfType(wireless, 'wifi-device').map((s) => {
    const section = s['.name'];
    const band = str(s.band) as Band | undefined;
    const on = ifaces.filter((i) => str(i.device) === section);
    const wifi = on.some((i) => str(i.mode) === 'ap');
    const mesh = on.some((i) => str(i.mode) === 'mesh');
    const role: RadioRole = str(s.disabled) === '1' || (!wifi && !mesh) ? 'off' : wifi && mesh ? 'both' : wifi ? 'wifi' : 'mesh';
    const mine = (live ?? []).filter((r) => bandOfMhz(r.info.frequency) === band && (r.mesh ? mesh : wifi));
    const txpower = str(s.txpower);
    return {
      section,
      band,
      bandLabel: (band && BAND_LABEL[band]) ?? section,
      enabled: str(s.disabled) !== '1',
      channel: str(s.channel) ?? 'auto',
      htmode: str(s.htmode),
      txpower: txpower ? Number(txpower) : undefined,
      country: str(s.country),
      role,
      liveChannel: mine[0]?.info.channel,
      clients: mine.reduce((n, r) => n + r.clients, 0),
    };
  });
}

export const ROLE_LABEL: Record<RadioRole, string> = {
  wifi: 'WiFi',
  mesh: 'Mesh backhaul',
  both: 'WiFi + mesh',
  off: 'Off',
};

// ---------------------------------------------------------------------------
// An access point's address

export type ApAddressKind =
  /** A DHCP reservation on this router keeps it. */
  | { kind: 'reserved'; ip: string }
  /** Set on the access point itself. */
  | { kind: 'fixed'; ip?: string }
  /** From this router's DHCP, free to change. */
  | { kind: 'automatic' };

/** How an access point gets its address: this router's dhcp config, and the AP's own network config. */
export function apAddressKind(mac: string, dhcp: UciConfig | undefined, apNetwork: UciConfig | undefined): ApAddressKind {
  const lan = apNetwork?.lan;
  if (str(lan?.proto) === 'static') {
    const ip = list(lan?.ipaddr)[0]?.split('/')[0];
    return { kind: 'fixed', ip };
  }
  const host = reservationFor(mac, dhcp);
  const ip = host && str(host.ip);
  return ip ? { kind: 'reserved', ip } : { kind: 'automatic' };
}

function reservationFor(mac: string, dhcp: UciConfig | undefined) {
  const want = mac.toLowerCase();
  return dhcp ? sectionsOfType(dhcp, 'host').find((h) => list(h.mac).some((m) => m.toLowerCase() === want)) : undefined;
}

/**
 * Ops reserving `ip` for the access point in this router's DHCP, named like
 * its hostname (the reservation's name is its DNS name: <name>.lan). An
 * existing reservation for its MAC gets the address; one for another device
 * at that address is an error (thrown).
 */
export function reserveApOps(mac: string, ip: string, name: string, dhcp: UciConfig): UciOp[] {
  const taken = sectionsOfType(dhcp, 'host').find((h) => str(h.ip) === ip && !list(h.mac).some((m) => m.toLowerCase() === mac.toLowerCase()));
  if (taken) throw new Error(`${ip} is already reserved for ${str(taken.name) ?? list(taken.mac)[0] ?? 'another device'}.`);
  const host = reservationFor(mac, dhcp);
  if (host) return diffSection('dhcp', host['.name'], host, { ip, ...(str(host.name) ? {} : { name: hostnameFor(name) }) });
  return [{ op: 'add', config: 'dhcp', type: 'host', values: { mac: [mac.toUpperCase()], name: hostnameFor(name), ip } }];
}
