// The gateway's ports on an older switch chip (swconfig): see model/ports.ts.
// Its own chunk: only a router with such a chip loads it (useSwitch).

import type { BoardJson, BoardSwitch, BridgeHost, SwitchState, UciConfig, UciSection } from '../api/types';
import { list, sectionsOfType, str } from '../api/uci';
import { wanNetworks } from './network';
import { profileOf, type Switch, type SwitchPort, type Vlan } from './ports';

const naturalSort = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

/**
 * `sw` (normalizeSwitch) with the chip's front ports in place of the network
 * devices it found (eth0, eth0.1, eth0.2), and the chip's CPU port.
 */
export function chipSwitch(sw: Switch, network: UciConfig, firewall: UciConfig | undefined, board: BoardJson | undefined, live: SwitchState | undefined): Switch {
  const swSection = sectionsOfType(network, 'switch')[0];
  if (!swSection) return sw;
  const wanDevs = new Map<string, string[]>();
  for (const i of sectionsOfType(network, 'interface').filter((x) => wanNetworks(firewall, network).has(x['.name']))) {
    const dev = str(i.device) ?? '';
    wanDevs.set(dev, [...(wanDevs.get(dev) ?? []), i['.name']]);
  }
  const bridgePorts = sw.section ? list(network[sw.section]?.ports) : [];
  const chip = switchChipPorts(network, swSection, board, live, bridgePorts, sw.vlans, wanDevs);
  return { ...sw, ports: chip.ports, unsupported: 'swconfig', ...(chip.chip && { chip: chip.chip }) };
}

/**
 * The front ports of an older switch chip (`config switch`): board.json's
 * ports with a role, named as on the case (lan1..lan4, wan), each in the
 * networks its switch VLAN's device (eth0.<vid>) carries. Some chips have two
 * CPU ports (TL-WR1043ND v2: eth1 for the LAN VLAN, eth0 for the WAN's): each
 * VLAN reaches the router on the CPU port that is in it. A layout board.json
 * does not describe (no CPU port) has no ports netui can show.
 */
function switchChipPorts(
  network: UciConfig,
  swSection: UciSection,
  board: BoardJson | undefined,
  live: SwitchState | undefined,
  bridgePorts: string[],
  vlans: Vlan[],
  wanDevs: Map<string, string[]>,
): { ports: SwitchPort[]; chip?: Switch['chip'] } {
  const name = str(swSection.name) ?? '';
  const layout = board?.switch?.[name] as BoardSwitch | undefined;
  const cpus = (layout?.ports ?? []).filter((p) => p.device).map((p) => ({ num: p.num, device: p.device! }));
  if (!layout || !cpus.length) return { ports: [] };
  const cpuOf = new Map(cpus.map((c) => [c.num, c.device]));
  // Each switch VLAN's front ports, and the device it reaches the router on:
  // <cpu>.<vid> where its CPU port is tagged, that port's device where not.
  const svlans = sectionsOfType(network, 'switch_vlan')
    .filter((s) => str(s.device) === name)
    .map((s) => {
      const vid = str(s.vid) ?? str(s.vlan) ?? '';
      const tokens = list(s.ports).map((t) => ({ num: parseInt(t, 10), tagged: t.endsWith('t') }));
      const cpu = tokens.find((t) => cpuOf.has(t.num));
      const device = cpu ? cpuOf.get(cpu.num)! : undefined;
      return {
        dev: device && (cpu!.tagged ? `${device}.${vid}` : device),
        untaggedCpu: !!cpu && !cpu.tagged,
        ports: tokens.filter((x) => !cpuOf.has(x.num)),
      };
    });
  const state = live?.name === name ? live : undefined;
  const ports = layout.ports
    .filter((p) => p.role)
    .map((p): SwitchPort => {
      const mine = svlans.filter((v) => v.ports.some((x) => x.num === p.num));
      const native = mine.find((v) => v.ports.some((x) => x.num === p.num && !x.tagged));
      const lanDev = mine.map((v) => v.dev).find((d): d is string => !!d && bridgePorts.includes(d));
      const wan = mine.flatMap((v) => (v.dev && wanDevs.get(v.dev)) || []);
      const role = lanDev ? 'lan' : wan.length ? 'wan' : 'unused';
      const { profile, irregular } = lanDev ? profileOf(native?.dev ?? lanDev, vlans) : { profile: { tagged: [] }, irregular: false };
      const link = state?.ports?.find((x) => x.num === p.num);
      // Alone in its VLAN and in no other: that VLAN device's counters are its own.
      const counters = mine.length === 1 && native?.dev && native.ports.length === 1 && !native.untaggedCpu ? native.dev : undefined;
      return {
        name: p.role === 'lan' && p.index ? `lan${p.index}` : p.role!,
        num: p.num,
        carrier: !!link?.up,
        ...(link?.speed ? { speed: link.speed } : {}),
        ...(link?.duplex ? { duplex: link.duplex } : {}),
        role,
        ...(role === 'wan' ? { wanLabel: wan.includes('wanb') ? 'WAN2' : 'WAN' } : {}),
        profile,
        irregular,
        ...(counters ? { counters } : {}),
      };
    })
    .sort((a, b) => naturalSort(a.name, b.name));
  return { ports, chip: { name, cpus } };
}

/**
 * Where an older switch chip learned each device: MAC -> front port name,
 * from its address table (ar8xxx chips; others list none). The bridge sees
 * every device behind the chip on the CPU port's VLAN device (eth0.1).
 */
export function switchHostPorts(sw: Switch | undefined, live: SwitchState | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!sw?.chip || live?.name !== sw.chip.name) return out;
  const byNum = new Map(sw.ports.filter((p) => p.num !== undefined).map((p) => [p.num!, p.name]));
  for (const h of live.hosts ?? []) {
    const port = sw.chip.cpus.some((c) => c.num === h.port) ? undefined : byNum.get(h.port);
    if (port && !out.has(h.mac)) out.set(h.mac, port);
  }
  return out;
}

/**
 * The bridge table with each device behind an older switch chip moved from
 * the CPU port's VLAN device (eth0.1) to the front port the chip learned it
 * on, so it hangs under that port like on any other router. A chip with an
 * address table (it always lists the router itself) forgets a device the
 * moment its port loses its link, while the bridge keeps it for minutes: one
 * the chip no longer has is gone, as on a port without a link elsewhere.
 */
export function onSwitchPorts(hosts: BridgeHost[] | undefined, sw: Switch | undefined, live: SwitchState | undefined): BridgeHost[] | undefined {
  if (!hosts || !sw?.chip || live?.name !== sw.chip.name) return hosts;
  const onPort = switchHostPorts(sw, live);
  const hasTable = (live.hosts?.length ?? 0) > 0;
  if (!hasTable) return hosts;
  const onCpu = (port: string) => sw.chip!.cpus.some((c) => port === c.device || port.startsWith(`${c.device}.`));
  const out: BridgeHost[] = [];
  for (const h of hosts) {
    if (!onCpu(h.port)) out.push(h);
    else {
      const port = onPort.get(h.mac.toLowerCase());
      if (port) out.push({ ...h, port });
    }
  }
  return out;
}
