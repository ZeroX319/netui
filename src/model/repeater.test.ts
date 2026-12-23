import { describe, expect, it } from 'vitest';
import { fixtures } from '../../test/fixtures';
import vmLeases from '../../test/fixtures/ubus/vm/vlan/luci-rpc.getDHCPLeases.json';
import vmHints from '../../test/fixtures/ubus/vm/vlan/luci-rpc.getHostHints.json';
import wrxLeases from '../../test/fixtures/ubus/dl-wrx36/plain/luci-rpc.getDHCPLeases.json';
import wrxBridge from '../../test/fixtures/ubus/dl-wrx36/plain/netui.traffic.bridge.json';
import type { AssocStation, DhcpLeases, HostHints, NeighborEntry } from '../api/types';
import { frameMac, hasRepeater, isOffline, matchesFilter, mergeClients, type Client, type ClientSources } from './clients';
import { placeRepeaters, type RepeaterSources } from './repeater';
import { buildTopology } from './topology';

// The shape of issue #29: a range extender in repeater mode on the 5 GHz
// radio. It leases under its own MAC (R) but is heard only under its WiFi
// MAC (M = R with other bits in the first octet), and so is every device
// behind it. Documentation MACs (00:00:5e:00:53:xx) and addresses.
const R = '00:00:5e:00:53:62';
const M = '06:00:5e:00:53:62';
const LAPTOP = '02:00:5e:00:53:04';
const CAMERA = '00:00:5e:00:53:a4';
const IDLE = '00:00:5e:00:53:b1';
const PHONE = '02:00:5e:00:53:16';

const subnets = [{ network: 'lan', address: '192.0.2.0', prefix: 24, gateway: '192.0.2.1' }];

const lease = (mac: string, ip: string, hostname?: string) => ({ macaddr: mac.toUpperCase(), ipaddr: ip, expires: 40000, ...(hostname ? { hostname } : {}) });

const leases: DhcpLeases = {
  dhcp6_leases: [],
  dhcp_leases: [
    lease(R, '192.0.2.162', 'ME'),
    lease(LAPTOP, '192.0.2.4', 'Mac'),
    lease(CAMERA, '192.0.2.104', 'IPC'),
    lease(IDLE, '192.0.2.101'),
    lease(PHONE, '192.0.2.16', 'iPad'),
  ],
};

// luci-rpc lists every address the neighbor table holds for a MAC, and names
// it after any of them (here the camera's reverse lookup).
const hints: HostHints = {
  [M.toUpperCase()]: { ipaddrs: ['192.0.2.4', '192.0.2.104', '192.0.2.162', '192.0.2.101'], ip6addrs: ['fe80::1'], name: 'IPC.lan' },
  [PHONE.toUpperCase()]: { ipaddrs: ['192.0.2.16'], ip6addrs: [], name: 'iPad.lan' },
};

const neigh: NeighborEntry[] = [
  { ip: '192.0.2.162', mac: M, age: 3 },
  { ip: '192.0.2.4', mac: M, age: 0 },
  { ip: '192.0.2.104', mac: M, age: 12 },
  // Last answered 15 minutes ago: it left.
  { ip: '192.0.2.101', mac: M, age: 900 },
  { ip: '192.0.2.16', mac: PHONE, age: 1 },
];

function station(mac: string): AssocStation {
  return {
    mac,
    signal: -60,
    noise: -95,
    inactive: 10,
    connected_time: 600,
    rx: { rate: 144400, packets: 10, bytes: 2000 },
    tx: { rate: 86700, packets: 5, bytes: 1000 },
  };
}

function sources(over: Partial<ClientSources> = {}): ClientSources {
  return {
    leases,
    hints,
    subnets,
    assoc: [{ ifname: 'phy1-ap0', ssid: 'Home', band: '5 GHz', stations: [station(M), station(PHONE)] }],
    bridge: [],
    wifiPorts: { ap: new Set(['phy1-ap0']), mesh: new Set() },
    ...over,
  };
}

function place(src: ClientSources = sources(), over: Partial<RepeaterSources> = {}): Map<string, Client> {
  const merged = mergeClients(src);
  const placed = placeRepeaters(merged, { leases: src.leases, neigh, subnets, ...over });
  return new Map(placed.map((c) => [c.mac, c]));
}

describe('mergeClients with a repeater', () => {
  it('no longer gives the repeater WiFi address another device name and address', () => {
    const m = mergeClients(sources()).find((c) => c.mac === M)!;
    expect(m.wireless?.band).toBe('5 GHz');
    expect(m.name).toBeUndefined();
    expect(m.ip).toBeUndefined();
    expect(m.ip6).toBeUndefined();
  });

  it('is detected from the neighbor table', () => {
    expect(hasRepeater(leases, neigh)).toBe(true);
    expect(hasRepeater(leases, [{ ip: '192.0.2.16', mac: PHONE, age: 1 }])).toBe(false);
    // Without the table (no rtnl) nothing is placed; the hints fix above still holds.
    expect(hasRepeater(leases, undefined)).toBe(false);
  });
});

describe('placeRepeaters', () => {
  const rows = place();

  it('makes one row of the repeater: its lease, with the link of the MAC it is heard under', () => {
    expect(rows.has(M)).toBe(false);
    const r = rows.get(R)!;
    expect(r).toMatchObject({ name: 'ME', ip: '192.0.2.162', repeater: true, linkMac: M });
    expect(r.wireless).toMatchObject({ ifname: 'phy1-ap0', band: '5 GHz' });
    expect(isOffline(r)).toBe(false);
    expect(frameMac(r)).toBe(M);
  });

  it('puts the devices that answered behind it lately there, as connected', () => {
    for (const mac of [LAPTOP, CAMERA]) {
      const c = rows.get(mac)!;
      expect(c.via).toMatchObject({ mac: R, name: 'ME' });
      expect(isOffline(c)).toBe(false);
      expect(matchesFilter(c, 'wired')).toBe(false);
      expect(matchesFilter(c, 'wireless')).toBe(true);
      expect(matchesFilter(c, 'offline')).toBe(false);
      // Rules can only match the repeater: its own MAC is never heard.
      expect(frameMac(c)).toBe(mac);
    }
    expect(rows.get(LAPTOP)!.via!.age).toBe(0);
  });

  it('leaves a device whose address stopped answering offline', () => {
    const idle = rows.get(IDLE)!;
    expect(idle.via).toBeUndefined();
    expect(isOffline(idle)).toBe(true);
  });

  it('leaves ordinary stations alone', () => {
    const phone = rows.get(PHONE)!;
    expect(phone).toMatchObject({ name: 'iPad', ip: '192.0.2.16' });
    expect(phone.via).toBeUndefined();
    expect(phone.repeater).toBeUndefined();
  });

  it('keeps a block or speed limit set on the WiFi address with the merged row', () => {
    const block = { section: 'b', name: 'Block ME', enabled: true, macs: [M] };
    const r = place(sources({ blocks: [block] as never })).get(R)!;
    expect(r.block).toBe(block);
  });

  it('marks the WiFi address a repeater when its own lease is not there to pair with', () => {
    const src = sources({ leases: { ...leases, dhcp_leases: leases.dhcp_leases.filter((l) => l.macaddr !== R.toUpperCase()) } });
    const rows = place(src, { leases: src.leases });
    const m = rows.get(M)!;
    expect(m).toMatchObject({ repeater: true });
    // Not the camera's name; an address nobody else leases is its own.
    expect(m.name).toBeUndefined();
    expect(m.ip).toBe('192.0.2.162');
    expect(rows.get(LAPTOP)!.via).toMatchObject({ mac: M, name: M });
  });

  it('is not fooled by a computer on cable and WiFi answering for its WiFi address on the cable', () => {
    const WIRED = '00:00:5e:00:53:c1';
    const WIFI = '02:00:5e:00:53:c2';
    const src: ClientSources = {
      leases: { dhcp6_leases: [], dhcp_leases: [lease(WIRED, '192.0.2.71', 'laptop'), lease(WIFI, '192.0.2.72', 'laptop')] },
      hints: { [WIRED.toUpperCase()]: { ipaddrs: ['192.0.2.71', '192.0.2.72'], ip6addrs: ['fe80::71'] } },
      subnets,
      assoc: [{ ifname: 'phy1-ap0', band: '5 GHz', stations: [station(WIFI)] }],
      bridge: [{ mac: WIRED, port: 'lan1', bridge: 'br-lan', age: 2 }],
      wifiPorts: { ap: new Set(['phy1-ap0']), mesh: new Set() },
    };
    const flux = [
      { ip: '192.0.2.71', mac: WIRED, age: 1 },
      { ip: '192.0.2.72', mac: WIRED, age: 1 },
    ];
    const rows = new Map(placeRepeaters(mergeClients(src), { leases: src.leases, neigh: flux, subnets }).map((c) => [c.mac, c]));
    expect(rows.get(WIRED)).toMatchObject({ ip: '192.0.2.71', ip6: ['fe80::71'], wired: { port: 'lan1' } });
    expect(rows.get(WIRED)!.repeater).toBeUndefined();
    expect(rows.get(WIFI)!.via).toBeUndefined();
  });

  it('ignores a MAC that is not here now', () => {
    const rows = place(sources({ assoc: [] }));
    expect(rows.get(R)!.repeater).toBeUndefined();
    expect(rows.get(LAPTOP)!.via).toBeUndefined();
  });

  it('hangs the devices behind it under the repeater in the topology', () => {
    const topo = buildTopology({ clients: [...rows.values()], wifi: undefined });
    const r = topo.otherWireless.find((c) => c.mac === R)!;
    expect(r.behind?.map((c) => c.mac)).toEqual([CAMERA, LAPTOP]);
    expect(topo.wired.flatMap((g) => g.clients)).toEqual([]);
  });
});

describe('no repeater in the recordings', () => {
  it('finds none in the DL-WRX36 neighbor table', () => {
    expect(hasRepeater(wrxLeases, wrxBridge.neigh)).toBe(false);
  });

  it('leaves names and addresses from host hints as they were on the VM and the dev container', () => {
    // One MAC leasing on two VLANs holds both addresses: its own.
    const vm = mergeClients({ leases: vmLeases as DhcpLeases, hints: vmHints, subnets: [{ network: 'lan', address: '10.232.1.0', prefix: 24, gateway: '10.232.1.1' }] });
    expect(vm.find((c) => c.mac === '52:54:00:23:02:00')).toMatchObject({ name: 'vmclient', ip: '10.232.1.107' });
    expect(vm.find((c) => c.mac === '52:54:00:23:01:00')).toMatchObject({ name: 'netui-vm', ip6: ['fe80::5054:ff:fe23:100'] });
    const dev = mergeClients({ leases: fixtures.leases(), hints: fixtures.hints(), subnets: [{ network: 'lan', address: '10.231.1.0', prefix: 24, gateway: '10.231.1.2' }] });
    expect(dev.find((c) => c.mac === 'da:a1:19:00:01:11')).toMatchObject({ name: 'netui-client-phone', ip: '10.231.1.192' });
  });
});
