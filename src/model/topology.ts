// Topology: the tree Internet -> Gateway -> ports / radios / access points ->
// clients, as plain layout data. Wired clients hang off the wired side grouped
// by network, with the bridge port they were heard on; a device on an adopted
// access point's port hangs off that access point (clientsOfAp).

import type { Client } from './clients';
import type { SystemSummary, Uplink } from './network';
import { networkLabel } from './network';
import type { Switch, SwitchPort } from './ports';
import type { WifiModel } from './wifi';
import { byName, isPresent, radioLanes, topoClient, type TopoClient, type TopoRadio } from './topologyRadios';

export { channelWidth, deviceCount, isPresent, type TopoClient, type TopoRadio } from './topologyRadios';

export interface TopoPort {
  name: string;
  /** "WAN" for the uplink port, else the netdev name. */
  label: string;
  role: SwitchPort['role'];
  carrier: boolean;
  speed?: number;
  /** Network device whose counters are its traffic (see SwitchPort.counters). */
  counters?: string;
}

export interface Topology {
  internet: { online: boolean; viaLan: boolean; iface?: string; address?: string; gateway?: string; proto?: string };
  gateway: { name?: string; model?: string; firmware?: string; uptime?: number };
  ports: TopoPort[];
  /** Wired clients by network. */
  wired: { network: string; label: string; clients: TopoClient[] }[];
  radios: TopoRadio[];
  /** Associated to a radio the WiFi model does not know about. */
  otherWireless: TopoClient[];
}

export interface TopologyInput {
  system?: SystemSummary;
  uplink?: Uplink;
  /** The uplink is a LAN another router gives a gateway (this router is an access point). */
  viaLan?: boolean;
  sw?: Switch;
  wifi?: WifiModel;
  clients: Client[];
}

/** Devices on an adopted access point: on its WiFi or heard on one of its ports. */
export function clientsOfAp(clients: Client[], mac: string): TopoClient[] {
  const present = clients.filter(isPresent);
  return present
    .filter((c) => c.wireless?.ap?.mac === mac || (!c.wireless && c.wired?.ap?.mac === mac))
    .map((c) => topoClient(c, present))
    .sort(byName);
}

export function buildTopology({ system, uplink, viaLan = false, sw, wifi, clients }: TopologyInput): Topology {
  const present = clients.filter(isPresent);

  const { radios, otherWireless } = radioLanes(wifi, present);

  const groups = new Map<string, TopoClient[]>();
  // Wired devices on an access point's ports hang off that access point;
  // devices behind a repeater hang off the repeater.
  for (const c of present.filter((x) => !x.wireless && !x.wired?.ap && !x.via)) {
    const key = c.network ?? '';
    groups.set(key, [...(groups.get(key) ?? []), topoClient(c, present)]);
  }
  const wired = [...groups]
    .map(([network, cs]) => ({ network, label: network ? networkLabel(network) : 'Other', clients: cs.sort(byName) }))
    // Named networks first ("lan" before "iot"), unknown last.
    .sort((a, b) =>
      a.network === '' ? 1 : b.network === '' ? -1 : a.network === 'lan' ? -1 : b.network === 'lan' ? 1 : a.label.localeCompare(b.label),
    );

  const ports: TopoPort[] = (sw?.ports ?? [])
    .map((p) => ({
      name: p.name,
      label: p.role === 'wan' ? 'WAN' : p.name,
      role: p.role,
      carrier: p.carrier,
      speed: p.speed,
      ...(p.counters ? { counters: p.counters } : {}),
    }))
    .sort((a, b) => (a.role === 'wan' ? -1 : b.role === 'wan' ? 1 : 0));

  return {
    internet: {
      // Static WANs stay up without a cable; trust the port's link too. An
      // access point's WAN port is unused, so its link says nothing.
      online: !!uplink?.up && !!uplink.gateway && (viaLan || sw?.ports.find((p) => p.role === 'wan')?.carrier !== false),
      viaLan,
      iface: uplink?.name,
      address: uplink?.address,
      gateway: uplink?.gateway,
      proto: uplink?.proto,
    },
    gateway: { name: system?.hostname, model: system?.model, firmware: system?.version, uptime: system?.uptime },
    ports,
    wired,
    radios,
    otherWireless,
  };
}
