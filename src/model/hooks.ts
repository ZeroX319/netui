import { useEffect, useMemo, useState } from 'preact/hooks';
import { useQueries } from '@tanstack/react-query';
import type { BoardJson, ManagedDevice } from '../api/types';
import {
  firstError,
  useBoardJson,
  useBridgeHosts,
  useDevices,
  useSwitchState,
  useHostHints,
  useInterfaces,
  useLeases,
  useManagedDevices,
  useNeighbors,
  deviceBridges,
  fetchDeviceRadios,
  deviceKeys,
  useUci,
  useWifiState,
} from '../api/queries';
import { hasRepeater, mergeClients, type ApBridge } from './clients';
import { normalizeWan, wanExposure } from './internet';
import { normalizeBlockRules } from './firewall';
import { normalizeLimits } from './speedLimit';
import { localSubnets, normalizeNetworks, routerMacs } from './network';
import { normalizeSwitch } from './ports';
import { normalizeWifi } from './wifi';

// Query + normalizer pairs shared by several features. Each is a thin memo
// over the TanStack queries, so mounting the same hook twice costs nothing.

export function useWifiModel(opts: { assoc?: boolean } = {}) {
  const wireless = useUci('wireless');
  const live = useWifiState({ assoc: opts.assoc });
  const model = useMemo(
    () => (wireless.data ? normalizeWifi(wireless.data, live.devices) : undefined),
    // live.devices is rebuilt each render; key it on content.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [wireless.data, JSON.stringify(live.devices)],
  );
  return { model, wireless, live };
}

export function useNetworks() {
  const network = useUci('network');
  const dhcp = useUci('dhcp');
  const firewall = useUci('firewall');
  const ifaces = useInterfaces();
  const networks = useMemo(
    () => (network.data && dhcp.data ? normalizeNetworks(network.data, dhcp.data, firewall.data, ifaces.data) : undefined),
    [network.data, dhcp.data, firewall.data, ifaces.data],
  );
  const subnets = useMemo(
    () => (network.data ? localSubnets(network.data, firewall.data, ifaces.data) : []),
    [network.data, firewall.data, ifaces.data],
  );
  return { networks, subnets, network, dhcp, firewall, ifaces, error: firstError(network, dhcp, firewall, ifaces) };
}

/** A lazy model chunk, loaded the first time it is needed. */
function useLazyModule<T>(need: boolean, load: () => Promise<T>): T | undefined {
  const [mod, setMod] = useState<T>();
  useEffect(() => {
    if (need && !mod) void load().then(setMod);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [need, mod]);
  return need ? mod : undefined;
}

/** model/switchChip, loaded only on a router whose board.json has a switch chip. */
const useChipModule = (board: BoardJson | undefined) => useLazyModule(!!board?.switch, () => import('./switchChip'));

/** Ports and VLANs on the LAN bridge. Link state refreshes every 10 s. */
export function useSwitch() {
  const network = useUci('network');
  const firewall = useUci('firewall');
  const devices = useDevices(10_000);
  const board = useBoardJson();
  // An older switch chip: its front ports' links come from the chip.
  const chip = useSwitchState(board.data);
  const chipModule = useChipModule(board.data);
  // board.json only refines the port list: wait for it, but carry on without
  // it if it fails (no luci-rpc).
  const ready = network.data && !board.isPending && (!board.data?.switch || chipModule);
  const sw = useMemo(() => {
    if (!ready) return undefined;
    const base = normalizeSwitch(network.data!, firewall.data, devices.data, board.data);
    return chipModule ? chipModule.chipSwitch(base, network.data!, firewall.data, board.data, chip.data) : base;
  }, [ready, network.data, firewall.data, devices.data, board.data, chip.data, chipModule]);
  return { sw, chip: chip.data, network, firewall, devices, error: firstError(network, firewall, devices) };
}

/**
 * Only on a router with an older switch chip: its front ports and address
 * table, for placing wired devices. Elsewhere nothing is read or polled.
 */
function useSwitchChip() {
  const board = useBoardJson();
  const chip = useSwitchState(board.data);
  const chipModule = useChipModule(board.data);
  const network = useUci('network', !!board.data?.switch);
  const firewall = useUci('firewall', !!board.data?.switch);
  const sw = useMemo(
    () =>
      chipModule && network.data && chip.data
        ? chipModule.chipSwitch(normalizeSwitch(network.data, firewall.data, undefined, board.data), network.data, firewall.data, board.data, chip.data)
        : undefined,
    [chipModule, board.data, network.data, firewall.data, chip.data],
  );
  return { sw, chip: chip.data, onSwitchPorts: chipModule?.onSwitchPorts };
}

export function useClients() {
  const leases = useLeases();
  const hints = useHostHints();
  const neigh = useNeighbors();
  const devices = useDevices(false);
  const { subnets, dhcp, firewall } = useNetworks();
  const { model: wifi, wireless, live } = useWifiModel({ assoc: true });
  const bridge = useBridgeHosts();
  const { sw, chip, onSwitchPorts } = useSwitchChip();

  const blocks = useMemo(() => (firewall.data ? normalizeBlockRules(firewall.data) : undefined), [firewall.data]);
  const limits = useMemo(() => (firewall.data ? normalizeLimits(firewall.data) : undefined), [firewall.data]);
  // Adopted access points take a DHCP lease like anything else; they are
  // infrastructure, not clients.
  const managed = useManagedDevices();
  const apAssoc = useApAssoc(managed.data);
  const apBridges = useApBridges(managed.data);
  const infra = useMemo(() => new Set((managed.data ?? []).map((d) => d.mac)), [managed.data]);
  // Which bridge ports are radios: needed before the bridge table can be
  // read (an access point interface's entries outlive the station's visit).
  const wifiKey = live.isPending ? undefined : live.devices.map((d) => `${d.ifname}:${d.info?.mode ?? ''}`).join();
  const wifiPorts = useMemo(() => {
    if (wifiKey === undefined) return undefined;
    const ap = new Set<string>();
    const mesh = new Set<string>();
    for (const d of live.devices) {
      if (d.info?.mode === 'Mesh Point') mesh.add(d.ifname);
      else if (!d.info?.mode || d.info.mode === 'Master') ap.add(d.ifname);
    }
    return { ap, mesh };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wifiKey]);
  // Behind an older switch chip the bridge hears every wired device on the CPU
  // port's VLAN device (eth0.1); the chip's address table names its front port.
  const bridgeHosts = useMemo(
    () => (onSwitchPorts ? onSwitchPorts(bridge.data, sw, chip) : bridge.data),
    [onSwitchPorts, bridge.data, sw, chip],
  );
  // Ports without a link: network devices, and an older switch chip's front ports.
  const noLink = useMemo(() => {
    if (!devices.data) return undefined;
    const out = new Set(Object.keys(devices.data).filter((d) => devices.data![d]!.carrier === false));
    if (sw?.chip && chip) for (const p of sw.ports) if (!p.carrier) out.add(p.name);
    return out;
  }, [devices.data, sw, chip]);
  const ownMacs = useMemo(() => (devices.data ? routerMacs(devices.data) : undefined), [devices.data]);
  const merged = useMemo(
    () =>
      mergeClients({
        leases: leases.data,
        hints: hints.data,
        dhcp: dhcp.data,
        assoc: [...(wifi?.assoc ?? []), ...apAssoc],
        blocks,
        limits,
        routerMacs: ownMacs,
        subnets,
        bridge: wifiPorts && bridgeHosts,
        wifiPorts,
        aps: apBridges,
        noLink,
      }),
    [leases.data, hints.data, dhcp.data, wifi, blocks, limits, ownMacs, subnets, apAssoc, bridgeHosts, wifiPorts, apBridges, noLink],
  );
  // A repeater that puts the devices behind it under its own MAC (issue #29).
  const repeaters = useLazyModule(
    useMemo(() => hasRepeater(leases.data, neigh.data), [leases.data, neigh.data]),
    () => import('./repeater'),
  );
  const placed = useMemo(
    () =>
      repeaters
        ? repeaters.placeRepeaters(merged, {
            leases: leases.data,
            neigh: neigh.data,
            routerMacs: ownMacs,
            subnets,
          })
        : merged,
    [repeaters, merged, leases.data, neigh.data, ownMacs, subnets],
  );
  const clients = useMemo(() => (infra.size ? placed.filter((c) => !infra.has(c.mac)) : placed), [placed, infra]);
  return {
    clients,
    subnets,
    wifi,
    dhcp,
    firewall,
    isPending: leases.isPending || dhcp.isPending,
    // No radios is not an error for the client list.
    error: firstError(leases, dhcp, firewall),
    wirelessError: wireless.error,
  };
}

// ---------------------------------------------------------------------------
// Events (system log), with names resolved from the merged client list.
// (Imports kept with this section so parallel edits to the header don't collide.)

import { useLog, useSystemInfo } from '../api/queries';
import { clockSkew, parseEvents, wifiIfnames } from './events';
import { wanNetworks } from './network';

export function useEvents(refetchInterval?: number | false) {
  const log = useLog(refetchInterval);
  const info = useSystemInfo();
  const { clients, wifi, firewall } = useClients();
  const { live } = useWifiModel({ assoc: true });
  const { sw } = useSwitch();
  const events = useMemo(
    () =>
      parseEvents(log.data ?? [], {
        clients,
        wifi: wifiIfnames(wifi, live.devices),
        wanNetworks: wanNetworks(firewall.data),
        ports: sw ? Object.fromEntries(sw.ports.map((p) => [p.name, p.role])) : undefined,
      }),
    // live.devices is rebuilt each render; key it on content.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [log.data, clients, wifi, firewall.data, sw, JSON.stringify(live.devices)],
  );
  // Recomputed per system.info poll; stable between them.
  const skew = useMemo(
    () => clockSkew(log.data ?? [], info.data, info.dataUpdatedAt),
    [log.data, info.data, info.dataUpdatedAt],
  );
  return { events, skew, log };
}

// --- Clients / Insights -----------------------------------------------------

import { useEffect as useEffectCI, useState as useStateCI } from 'preact/hooks';
import { portRate, stationRate, useConntrack, useDevices as useDevicesCI } from '../api/queries';
import { POLL_INTERVAL_MS } from '../lib/throughput';
import { clientAddresses, isOffline, withRadioInfo, type Client } from './clients';
import { localPredicate, traffic } from './traffic';

/** What a client is moving now, bytes/s. */
export interface ClientRate {
  /** Download and upload, from the WiFi station counters. */
  down?: number | null;
  up?: number | null;
  /** Both directions together; null until two readings exist. */
  both: number | null;
}

/**
 * A client's current throughput, the same figure everywhere (Client
 * Devices, Insights, Topology): on WiFi from the station's counters, which see
 * every frame (connection counters miss offloaded flows and can stay at
 * zero); wired and alone on one of this router's ports, from that port's
 * counters (same reason); otherwise from its connections. A device that is
 * gone has none.
 */
export function clientRate(c: Client): ClientRate | undefined {
  if (isOffline(c)) return undefined;
  const st = c.wireless && stationRate(c.linkMac ?? c.mac);
  if (st && (st.down != null || st.up != null)) return { down: st.down, up: st.up, both: (st.down ?? 0) + (st.up ?? 0) };
  const port = !c.wireless && c.wired?.alone && !c.wired.ap ? portRate(c.wired.port) : undefined;
  // From the port's view tx is what goes to the device: its download.
  if (port && (port.rx != null || port.tx != null)) return { down: port.tx, up: port.rx, both: (port.tx ?? 0) + (port.rx ?? 0) };
  const t = traffic.host(clientAddresses(c));
  return t && { both: t.rate };
}

/**
 * useClients() plus live detail: radio channel/width per station, and
 * per-client traffic from the connection table (polled every 5 s while
 * mounted, unless `traffic` is false). Clients with live connections get
 * `active`, which keeps them out of the Offline filter.
 */
export function useClientDetails(opts: { traffic?: boolean } = {}) {
  const base = useClients();
  const live = useWifiState({ assoc: true });
  const ifaces = useInterfaces();
  const ct = useConntrack(opts.traffic ?? true);
  // Port counters every 3 s: the rate of a device alone on a port (clientRate).
  useDevicesCI(POLL_INTERVAL_MS);
  const [, bump] = useStateCI(0);

  const isLocal = useMemo(() => {
    const ifs = ifaces.data?.interface ?? [];
    return localPredicate({
      subnets: base.subnets,
      prefixes6: ifs.flatMap((i) => i['ipv6-prefix-assignment'] ?? []),
      router: ifs.flatMap((i) => [
        ...(i['ipv4-address'] ?? []).map((a) => a.address),
        ...(i['ipv6-prefix-assignment'] ?? []).flatMap((p) => p['local-address']?.address ?? []),
      ]),
      known: base.clients.flatMap((c) => c.ip6 ?? []),
    });
  }, [base.subnets, base.clients, ifaces.data]);

  useEffectCI(() => {
    if (!ct.data) return;
    traffic.add(ct.data.entries, ct.dataUpdatedAt, isLocal);
    bump((n) => n + 1);
    // Sample once per poll; isLocal changing alone must not re-add.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ct.dataUpdatedAt]);

  const infoKey = live.devices.map((d) => `${d.ifname}:${d.info?.channel}:${d.info?.htmode}`).join();
  const clients = useMemo(() => {
    const busy = new Set(traffic.conns.map((c) => c.local));
    return withRadioInfo(base.clients, live.devices).map((c) =>
      clientAddresses(c).some((ip) => busy.has(ip)) ? { ...c, active: true } : c,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base.clients, infoKey, traffic.version]);

  return { ...base, clients, live: live.devices, conntrack: ct, traffic };
}

const BAND_OF_MHZ = (mhz: number | undefined) =>
  !mhz ? undefined : mhz < 3000 ? '2.4 GHz' : mhz < 5925 ? '5 GHz' : '6 GHz';

/**
 * Stations on adopted access points, as client-merge input: each entry names
 * the access point and carries its radio's channel and width. Shares the
 * Devices page's cache of each device's radios.
 */
export function useApAssoc(devices: ManagedDevice[] | undefined) {
  const online = (devices ?? []).filter((d) => d.online);
  const radios = useQueries({
    queries: online.map((d) => ({
      queryKey: deviceKeys.radios(d.mac),
      queryFn: () => fetchDeviceRadios(d.mac),
      refetchInterval: 10_000,
    })),
  });
  const stamp = radios.map((q) => q.dataUpdatedAt).join();
  return useMemo(
    () =>
      online.flatMap((d, i) =>
        (radios[i]?.data ?? [])
          .filter((r) => !r.mesh && r.stations.length)
          .map((r) => ({
            ifname: r.ifname,
            ssid: r.info.ssid,
            band: BAND_OF_MHZ(r.info.frequency),
            stations: r.stations,
            ap: { mac: d.mac, name: d.name, ...(d.monitor ? { monitor: true } : {}) },
            channel: r.info.channel,
            htmode: r.info.htmode,
          })),
      ),
    // radios is rebuilt each render; the update stamps identify the data.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [stamp, online.map((d) => `${d.mac}:${d.name}`).join()],
  );
}

/**
 * Every adopted access point with its own bridge table where it reported one
 * (read with its radios, see deviceBridges): what tells a device on an access
 * point's WiFi from one on its ports, and one that left from one still there.
 */
export function useApBridges(devices: ManagedDevice[] | undefined): ApBridge[] {
  const all = devices ?? [];
  const radios = useQueries({
    queries: all.map((d) => ({
      queryKey: deviceKeys.radios(d.mac),
      queryFn: () => fetchDeviceRadios(d.mac),
      enabled: d.online,
      refetchInterval: 10_000,
    })),
  });
  const stamp = radios.map((q) => `${q.dataUpdatedAt}:${q.isError}`).join();
  return useMemo(
    () =>
      all.map((d, i) => ({
        mac: d.mac,
        name: d.name,
        bridge: d.online && radios[i]?.data && !radios[i]?.isError ? deviceBridges.get(d.mac) : undefined,
      })),
    // radios is rebuilt each render; the stamps identify the data.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [stamp, all.map((d) => `${d.mac}:${d.name}:${d.online}`).join()],
  );
}

/**
 * Which adopted access points broadcast each SSID right now (their live
 * radios, not their config): { ssid: [access point names] }, and whether
 * that is known for every online access point (not while loading, after a
 * failed relay, or for a read-only login, which cannot relay). Shares the
 * Devices page's cache of each device's radios.
 */
export function useApBroadcasts(devices: ManagedDevice[] | undefined): { ssids: Map<string, string[]>; known: boolean } {
  const online = (devices ?? []).filter((d) => d.online);
  const radios = useQueries({
    queries: online.map((d) => ({
      queryKey: deviceKeys.radios(d.mac),
      queryFn: () => fetchDeviceRadios(d.mac),
      refetchInterval: 10_000,
    })),
  });
  const stamp = radios.map((q) => `${q.dataUpdatedAt}:${q.isError}`).join();
  return useMemo(() => {
    const out = new Map<string, string[]>();
    const known = !!devices && radios.every((q) => q.data && !q.isError);
    online.forEach((d, i) => {
      for (const r of radios[i]?.data ?? []) {
        const ssid = r.info.ssid;
        if (r.mesh || !ssid || (r.info.mode && r.info.mode !== 'Master')) continue;
        const names = out.get(ssid) ?? [];
        if (!names.includes(d.name)) out.set(ssid, [...names, d.name]);
      }
    });
    return { ssids: out, known };
    // radios is rebuilt each render; the update stamps identify the data.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stamp, online.map((d) => `${d.mac}:${d.name}`).join()]);
}

/** How the internet sees the primary WAN (public, carrier-grade NAT or behind another router). */
export function useWanExposure() {
  const network = useUci('network');
  const firewall = useUci('firewall');
  const ifaces = useInterfaces();
  return useMemo(
    () => wanExposure(network.data && normalizeWan(network.data, firewall.data), ifaces.data),
    [network.data, firewall.data, ifaces.data],
  );
}
