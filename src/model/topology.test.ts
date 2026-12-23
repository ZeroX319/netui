import { describe, expect, it } from 'vitest';
import type { AssocStation, DhcpLeases, HostHints, InterfaceDump, IwinfoInfo, UciConfig } from '../api/types';
import wrxLeases from '../../test/fixtures/ubus/dl-wrx36/plain/luci-rpc.getDHCPLeases.json';
import wrxHints from '../../test/fixtures/ubus/dl-wrx36/plain/luci-rpc.getHostHints.json';
import wrxInfo0 from '../../test/fixtures/ubus/dl-wrx36/plain/iwinfo.info.phy0-ap0.json';
import wrxInfo1 from '../../test/fixtures/ubus/dl-wrx36/plain/iwinfo.info.phy1-ap0.json';
import wrxBridge from '../../test/fixtures/ubus/dl-wrx36/plain/netui.traffic.bridge.json';
import { bridge as devBridge } from '../../test/fakeReads/clients';
import { fixtures, wrxFixtures } from '../../test/fixtures';
import { mergeClients } from './clients';
import labApDump from '../../test/fixtures/ubus/ap/tl-wdr4300/network.interface.dump.json';
import { findUplink, lanUplink, localSubnets, normalizeSystem, routerMacs } from './network';
import { normalizeSwitch } from './ports';
import { buildTopology, channelWidth, clientsOfAp, isPresent } from './topology';
import type { Client } from './clients';
import { topoVpn, topoWan2 } from './topologyUplinks';
import type { MultiWan } from './multiwan';
import type { Uplink } from './network';
import type { VpnClient } from './vpnClient';
import { normalizeWifi } from './wifi';

const leases: DhcpLeases = wrxLeases;
const hints: HostHints = wrxHints;
const info0: IwinfoInfo = wrxInfo0;
const info1: IwinfoInfo = wrxInfo1;

const PHONE = '3a:7c:12:9e:44:01';

// Shape taken from iwinfo assoclist; see test/fixtures/ubus/README.md.
const station: AssocStation = {
  mac: PHONE.toUpperCase(),
  signal: -61,
  noise: -105,
  inactive: 100,
  connected_time: 300,
  rx: { rate: 400000, packets: 10, bytes: 2000 },
  tx: { rate: 600000, packets: 5, bytes: 1000 },
};

function wrxTopology(stations: AssocStation[] = [], settings: (wireless: UciConfig) => void = () => {}) {
  const wrx = wrxFixtures('plain');
  const network = wrx.uci.network();
  const firewall = wrx.uci.firewall();
  const devices = wrx.deviceStatus();
  const subnets = localSubnets(network, firewall, wrx.ifaceDump());
  const wireless = wrx.uci.wireless();
  settings(wireless);
  const wifi = normalizeWifi(wireless, [
    { ifname: 'phy0-ap0', info: info0, stations },
    { ifname: 'phy1-ap0', info: info1, stations: [] },
  ]);
  const clients = mergeClients({
    leases,
    hints,
    dhcp: wrx.uci.dhcp(),
    assoc: wifi.assoc,
    routerMacs: routerMacs(devices),
    subnets,
    bridge: wrxBridge.hosts,
    wifiPorts: { ap: new Set(['phy0-ap0', 'phy1-ap0']), mesh: new Set() },
  });
  return buildTopology({
    system: normalizeSystem(wrx.systemBoard(), wrx.systemInfo()),
    uplink: findUplink(wrx.ifaceDump()),
    sw: normalizeSwitch(network, firewall, devices, wrx.board()),
    wifi,
    clients,
  });
}

describe('buildTopology on the DL-WRX36', () => {
  it('lays out gateway, ports with WAN first, and both radios', () => {
    const t = wrxTopology();
    expect(t.gateway).toMatchObject({ model: 'Dynalink DL-WRX36' });
    // WAN unplugged: no default route.
    expect(t.internet.online).toBe(false);
    expect(t.ports.map((p) => p.label)).toEqual(['WAN', 'lan1', 'lan2', 'lan3', 'lan4']);
    expect(t.ports.find((p) => p.name === 'lan1')).toMatchObject({ carrier: true, speed: 1000, role: 'lan' });
    expect(t.radios).toEqual([
      expect.objectContaining({ section: 'radio0', band: '5 GHz', channel: '36', width: '80 MHz', ssids: ['netui-test'] }),
      expect.objectContaining({ section: 'radio1', band: '2.4 GHz', channel: '1', width: '20 MHz', ssids: ['netui-test'] }),
    ]);
  });

  it('puts the wired client under LAN with the port it was heard on, and leaves the router itself out', () => {
    const t = wrxTopology();
    expect(t.wired).toEqual([
      {
        network: 'lan',
        label: 'LAN',
        clients: [{ mac: '00:00:5e:00:53:01', name: 'workstation', ip: '192.168.1.137', signal: undefined, ssid: undefined, port: 'lan1' }],
      },
    ]);
  });

  it('hangs wireless clients off their radio with signal, even without an SSID from iwinfo', () => {
    const t = wrxTopology([station]);
    expect(t.radios[0]!.clients).toEqual([expect.objectContaining({ mac: PHONE, signal: -61 })]);
    expect(t.radios[1]!.clients).toEqual([]);
    expect(t.otherWireless).toEqual([]);
    expect(t.wired[0]!.clients.map((c) => c.mac)).not.toContain(PHONE);
  });

  it('calls a radio idle when it is off or nothing is set to run on it, unless a device is still on it', () => {
    const ifacesOf = (w: UciConfig, radio: string) => Object.values(w).filter((s) => s['.type'] === 'wifi-iface' && s.device === radio);
    expect(wrxTopology().radios.map((r) => r.idle)).toEqual([false, false]);
    // Switched off.
    expect(wrxTopology([], (w) => void (w.radio1!.disabled = '1')).radios.map((r) => r.idle)).toEqual([false, true]);
    // On, but its only WiFi network is off (a fresh 25.12 install).
    const networksOff = wrxTopology([], (w) => ifacesOf(w, 'radio0').forEach((s) => (s.disabled = '1')));
    expect(networksOff.radios[0]).toMatchObject({ enabled: true, idle: true, ssids: [] });
    // Carrying only the mesh: in use.
    const meshOnly = wrxTopology([], (w) => ifacesOf(w, 'radio0').forEach((s) => (s.mode = 'mesh')));
    expect(meshOnly.radios[0]).toMatchObject({ idle: false, ssids: [] });
    // Off in the settings (not applied yet) while a phone is still on it.
    const stillServing = wrxTopology([station], (w) => void (w.radio0!.disabled = '1'));
    expect(stillServing.radios[0]).toMatchObject({ enabled: false, idle: false, clients: [expect.objectContaining({ mac: PHONE })] });
  });
});

describe('buildTopology on an access point', () => {
  it('is online through the LAN although the WAN port has no cable', () => {
    const wrx = wrxFixtures('plain');
    const sw = normalizeSwitch(wrx.uci.network(), wrx.uci.firewall(), wrx.deviceStatus(), wrx.board());
    expect(sw.ports.find((p) => p.role === 'wan')?.carrier).toBe(false);
    const uplink = lanUplink(labApDump as InterfaceDump, new Set(['wan', 'wan6']));
    expect(buildTopology({ uplink, viaLan: true, sw, clients: [] }).internet).toMatchObject({
      online: true,
      viaLan: true,
      iface: 'lan',
      address: '192.168.1.174',
      gateway: '192.168.1.1',
    });
    // The same uplink on a gateway still needs the WAN port's link.
    expect(buildTopology({ uplink, sw, clients: [] }).internet.online).toBe(false);
  });
});

describe('buildTopology on the dev container', () => {
  it('works with no radios and an online uplink', () => {
    const devices = fixtures.deviceStatus();
    const network = fixtures.uci.network();
    const firewall = fixtures.uci.firewall();
    const subnets = localSubnets(network, firewall, fixtures.ifaceDump());
    const clients = mergeClients({
      leases: fixtures.leases(),
      hints: fixtures.hints(),
      dhcp: fixtures.uci.dhcp(),
      routerMacs: routerMacs(devices),
      subnets,
      bridge: devBridge.hosts,
      wifiPorts: { ap: new Set(), mesh: new Set() },
    });
    const t = buildTopology({
      system: normalizeSystem(fixtures.systemBoard(), fixtures.systemInfo()),
      uplink: findUplink(fixtures.ifaceDump()),
      sw: normalizeSwitch(network, firewall, devices, fixtures.board()),
      clients,
    });
    expect(t.internet.online).toBe(true);
    expect(t.radios).toEqual([]);
    expect(t.ports.length).toBeGreaterThan(0);
    expect(t.wired.flatMap((g) => g.clients.map((c) => c.name))).toContain('laptop');
    // Every present client is placed exactly once.
    expect(t.wired.flatMap((g) => g.clients)).toHaveLength(clients.filter(isPresent).length);
  });
});

describe('helpers', () => {
  it('hangs devices on an access point off it: its WiFi and its ports, not the gateway', () => {
    const AP = '02:5e:00:53:20:00';
    const base = { randomMac: false, bridgeKnown: true } as const;
    const clients: Client[] = [
      {
        ...base,
        mac: '02:00:00:00:00:01',
        name: 'tablet',
        network: 'lan',
        wireless: { ifname: 'phy1-ap0', signal: -60, rxRate: 0, txRate: 0, ap: { mac: AP, name: 'Office AP' } },
      },
      {
        ...base,
        mac: '02:00:00:00:00:02',
        name: 'printer',
        network: 'lan',
        wired: { port: 'lan2', mesh: false, age: 5, ap: { mac: AP, name: 'Office AP' } },
      },
      { ...base, mac: '02:00:00:00:00:03', name: 'desk', network: 'lan', wired: { port: 'lan1', mesh: false, age: 5 } },
    ] as Client[];
    expect(clientsOfAp(clients, AP).map((c) => [c.name, c.port])).toEqual([
      ['printer', 'lan2'],
      ['tablet', undefined],
    ]);
    const t = buildTopology({ clients });
    expect(t.wired.flatMap((g) => g.clients.map((c) => [c.name, c.port]))).toEqual([['desk', 'lan1']]);
  });

  it('reads the channel width from htmode', () => {
    expect(channelWidth('HE80')).toBe('80 MHz');
    expect(channelWidth('VHT160')).toBe('160 MHz');
    expect(channelWidth('HT40+')).toBe('40 MHz');
    expect(channelWidth('NOHT')).toBeUndefined();
    expect(channelWidth(undefined)).toBeUndefined();
  });

  it('counts neither a bare reservation nor a lease as present, only being heard from', () => {
    const bridgeKnown = true;
    expect(isPresent({ mac: 'a', randomMac: false, ip: '10.0.0.5', bridgeKnown, reservation: { section: 's', ip: '10.0.0.5' } })).toBe(false);
    expect(isPresent({ mac: 'a', randomMac: false, ip: '10.0.0.5', bridgeKnown, leaseExpires: 100 })).toBe(false);
    expect(isPresent({ mac: 'a', randomMac: false, ip: '10.0.0.5', bridgeKnown, wired: { port: 'lan1', mesh: false, age: 1 } })).toBe(true);
  });
});

describe('topoVpn', () => {
  const base: VpnClient = {
    enabled: true,
    up: true,
    amnezia: false,
    endpoint: '203.0.113.7:51820',
    address: '10.2.0.2',
    mode: 'all',
    devices: [],
    deviceMacs: {},
    skip: [],
    sites: [],
    dns: [],
    ipv6: false,
    ipv6Route: 'blocked',
    killSwitch: false,
    live: { connected: true } as VpnClient['live'],
  };
  const name = (ip: string) => (ip === '10.0.0.10' ? 'Desktop' : ip);

  it('is absent while the VPN is off', () => {
    expect(topoVpn(undefined, name)).toBeUndefined();
    expect(topoVpn({ ...base, enabled: false }, name)).toBeUndefined();
  });

  it('whole network: the internet connection only carries the tunnel', () => {
    expect(topoVpn({ ...base, killSwitch: true }, name)).toEqual({
      connected: true,
      address: '10.2.0.2',
      endpoint: '203.0.113.7:51820',
      carries: 'All internet traffic, every device and the router',
      rest: 'Only the VPN connection itself (kill switch on: nothing else if the VPN drops)',
    });
  });

  it('names what skips the VPN next to the tunnel', () => {
    expect(topoVpn({ ...base, skip: ['bank.example.com', '203.0.113.0/24'] }, name)?.rest).toBe(
      'Only the VPN connection itself, and 2 sites or addresses that skip the VPN',
    );
  });

  it('chosen devices by name, everything else direct', () => {
    expect(topoVpn({ ...base, mode: 'some', devices: ['10.0.0.10', '10.0.1.5'] }, name)).toMatchObject({
      carries: '2 devices: Desktop, 10.0.1.5',
      rest: 'Everything else',
    });
  });

  it('claims nothing about the connection when its live state was not read', () => {
    expect(topoVpn({ ...base, live: undefined }, name, false)?.connected).toBeUndefined();
    // Read, but no instance: down, not unknown.
    expect(topoVpn({ ...base, live: undefined }, name, true)?.connected).toBe(false);
  });
});

describe('topoWan2', () => {
  const m = { supported: true, enabled: true, source: 'port', port: 'lan4', mode: 'failover', standby: false } as unknown as MultiWan;
  const up: Uplink = { name: 'wanb', up: true, proto: 'dhcp', address: '192.168.8.20', gateway: '192.168.8.1', dns: [] };
  const name = (mac: string) => (mac === 'aa:bb:cc:dd:ee:01' ? 'TV' : mac);

  it('is absent without multi-WAN', () => {
    expect(topoWan2(undefined, up, [], name)).toBeUndefined();
    expect(topoWan2({ ...m, enabled: false }, up, [], name)).toBeUndefined();
  });

  it('failover: WAN2 takes over, devices pinned to each side listed', () => {
    const pinned = [
      { mac: 'aa:bb:cc:dd:ee:01', choice: 'wan2_only' as const },
      { mac: 'aa:bb:cc:dd:ee:02', choice: 'wan1' as const },
    ];
    expect(topoWan2(m, up, pinned, name)).toEqual({
      online: true,
      address: '192.168.8.20',
      gateway: '192.168.8.1',
      via: 'Port lan4',
      state: 'online',
      wan1: ['Everything while it is up', 'Always: 1 device: aa:bb:cc:dd:ee:02'],
      wan2: ['Takes over while WAN1 is down', 'Always: 1 device: TV'],
    });
  });

  it('balance, and a standby repeater waiting, waking and awake', () => {
    expect(topoWan2({ ...m, mode: 'balance' }, up, [], name)).toMatchObject({
      wan1: ['Shares new connections with WAN2'],
      wan2: ['Shares new connections with WAN1'],
    });
    expect(topoWan2({ ...m, source: 'wifi', ssid: 'Phone', standby: true }, undefined, [], name, true)).toMatchObject({
      online: false,
      state: 'standby',
      via: 'WiFi “Phone”',
      wan2: ['On standby: connects while WAN1 is down'],
    });
    const repeater = { ...m, source: 'wifi', ssid: 'Phone', standby: true } as MultiWan;
    expect(topoWan2(repeater, undefined, [], name)).toMatchObject({
      state: 'waking',
      wan2: ['Awake while WAN1 is down: carries everything'],
    });
    expect(topoWan2(repeater, up, [], name)).toMatchObject({ state: 'online' });
  });
});
