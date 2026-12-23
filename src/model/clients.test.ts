import { describe, expect, it } from 'vitest';
import { fixtures, vmFixtures } from '../../test/fixtures';
import vmLeases from '../../test/fixtures/ubus/vm/vlan/luci-rpc.getDHCPLeases.json';
import wrxLeases from '../../test/fixtures/ubus/dl-wrx36/plain/luci-rpc.getDHCPLeases.json';
import wrxBridge from '../../test/fixtures/ubus/dl-wrx36/plain/netui.traffic.bridge.json';
import labApBridge from '../../test/fixtures/ubus/ap/tl-wdr4300/netui.agent.bridge.json';
import officeApBridge from '../../test/fixtures/ubus/ap/ax3600/netui.agent.bridge.json';
import type { BridgeHost } from '../api/types';
import type { AssocStation } from '../api/types';
import {
  clientAddresses,
  clientKind,
  clientSettings,
  isOffline,
  withRadioInfo,
  clientSettingsOps,
  matchesFilter,
  mergeClients,
  validateClientSettings,
  type ClientSources,
} from './clients';
import { normalizeBlockRules } from './firewall';
import { localSubnets, routerMacs } from './network';

const subnets = [{ network: 'lan', address: '10.231.1.0', prefix: 24, gateway: '10.231.1.2' }];

function sources(extra: Partial<ClientSources> = {}): ClientSources {
  return {
    leases: fixtures.leases(),
    hints: fixtures.hints(),
    dhcp: fixtures.uci.dhcp(),
    blocks: normalizeBlockRules(fixtures.uci.firewall()),
    routerMacs: routerMacs(fixtures.deviceStatus()),
    subnets,
    ...extra,
  };
}

// Shape taken from iwinfo assoclist; see test/fixtures/ubus/README.md.
function station(mac: string, over: Partial<AssocStation> = {}): AssocStation {
  return {
    mac,
    signal: -52,
    noise: -95,
    inactive: 10,
    connected_time: 600,
    rx: { rate: 144400, packets: 10, bytes: 2000 },
    tx: { rate: 86700, packets: 5, bytes: 1000 },
    ...over,
  };
}

describe('mergeClients (recorded fixtures)', () => {
  const clients = mergeClients(sources());
  const byMac = new Map(clients.map((c) => [c.mac, c]));

  it('merges uppercase lease and hint MACs into one lowercase client', () => {
    const laptop = byMac.get('02:4e:55:00:01:10')!;
    expect(laptop).toMatchObject({
      name: 'laptop', // reservation name wins
      ip: '10.231.1.128', // the lease, not the reservation, is the current address
      leaseExpires: fixtures.leases().dhcp_leases.find((l) => l.hostname === 'laptop')!.expires,
      network: 'lan',
      reservation: { section: 'cfg05fe63', name: 'laptop', ip: '10.231.1.50' },
      randomMac: true,
    });
    expect(clients.filter((c) => c.mac === '02:4e:55:00:01:10')).toHaveLength(1);
  });

  it('names a lease without a hostname from the host part of the host hint', () => {
    expect(byMac.get('da:a1:19:00:01:11')).toMatchObject({
      name: 'netui-client-phone',
      ip: '10.231.1.192',
    });
  });

  it('attaches the block rule, disabled in the fixture', () => {
    expect(byMac.get('da:a1:19:00:01:11')!.block).toMatchObject({ enabled: false, managed: true });
  });

  it('excludes the router itself and hosts outside local subnets', () => {
    expect(byMac.has('02:4e:55:00:01:02')).toBe(false); // router LAN
    expect(byMac.has('02:4e:55:00:00:02')).toBe(false); // router WAN
    expect(byMac.has('ae:3d:8c:24:1e:4a')).toBe(false); // WAN gateway, 10.231.0.1
  });

  it('includes a neighbor on the LAN that has no lease', () => {
    const host = byMac.get('9a:3d:59:1b:de:92')!;
    expect(host.ip).toBe('10.231.1.1');
    expect(host.leaseExpires).toBeUndefined();
  });
});

describe('mergeClients (wireless)', () => {
  it('attaches the association with rates in Mbit/s', () => {
    const [c] = mergeClients({
      assoc: [{ ifname: 'phy0-ap0', ssid: 'home', band: '5 GHz', stations: [station('AA:BB:CC:00:00:01')] }],
    });
    expect(c).toMatchObject({
      mac: 'aa:bb:cc:00:00:01',
      wireless: { ifname: 'phy0-ap0', ssid: 'home', band: '5 GHz', signal: -52, rxRate: 144.4, txRate: 86.7 },
    });
    expect(matchesFilter(c!, 'wireless')).toBe(true);
    expect(matchesFilter(c!, 'wired')).toBe(false);
  });

  it('merges an associated station with its lease', () => {
    const clients = mergeClients({
      ...sources(),
      assoc: [{ ifname: 'phy1-ap0', stations: [station('da:a1:19:00:01:11')] }],
    });
    const phone = clients.find((c) => c.mac === 'da:a1:19:00:01:11')!;
    expect(phone.wireless?.ifname).toBe('phy1-ap0');
    expect(phone.ip).toBe('10.231.1.192');
  });

  it('ignores malformed MACs instead of merging them under a shared key', () => {
    const clients = mergeClients({
      leases: { dhcp_leases: [{ macaddr: 'garbage', ipaddr: '10.0.0.9', expires: 1 }], dhcp6_leases: [] },
    });
    expect(clients).toEqual([]);
  });
});

describe('matchesFilter', () => {
  it('puts enabled blocks under Blocked only', () => {
    const [c] = mergeClients({
      blocks: [{ section: 'x', macs: ['aa:bb:cc:00:00:02'], enabled: true, managed: true, name: '' }],
    });
    expect(matchesFilter(c!, 'blocked')).toBe(true);
    expect(matchesFilter(c!, 'wired')).toBe(false);
  });
});

describe('client settings', () => {
  const dhcp = fixtures.uci.dhcp();
  const clients = mergeClients(sources());
  const laptop = clients.find((c) => c.mac === '02:4e:55:00:01:10')!;
  const other = clients.find((c) => !c.reservation && c.ip)!;

  it('reads the recorded reservation', () => {
    expect(clientSettings(laptop)).toEqual({ alias: 'laptop', fixedIp: true, ip: '10.231.1.50' });
    expect(clientSettings(other)).toEqual({ alias: '', fixedIp: false, ip: other.ip });
  });

  it('produces no ops when unchanged', () => {
    expect(clientSettingsOps(clientSettings(laptop), laptop, dhcp)).toEqual([]);
    expect(clientSettingsOps(clientSettings(other), other, dhcp)).toEqual([]);
  });

  it('edits an existing reservation in place', () => {
    expect(clientSettingsOps({ alias: 'laptop', fixedIp: false, ip: '' }, laptop, dhcp)).toEqual([
      { op: 'unset', config: 'dhcp', section: 'cfg05fe63', options: ['ip'] },
    ]);
    expect(clientSettingsOps({ alias: '', fixedIp: false, ip: '' }, laptop, dhcp)).toEqual([
      { op: 'delete', config: 'dhcp', section: 'cfg05fe63' },
    ]);
  });

  it('adds a host section with the MAC as an uppercase list, as recorded', () => {
    expect(clientSettingsOps({ alias: 'tv', fixedIp: true, ip: '10.231.1.60' }, other, dhcp)).toEqual([
      { op: 'add', config: 'dhcp', type: 'host', values: { mac: [other.mac.toUpperCase()], name: 'tv', ip: '10.231.1.60' } },
    ]);
  });

  it('validates alias and address', () => {
    const v = (s: Partial<ReturnType<typeof clientSettings>>) =>
      validateClientSettings({ alias: '', fixedIp: true, ip: '10.231.1.60', ...s }, other, subnets, dhcp);
    expect(v({})).toBeNull();
    expect(v({ alias: 'living room' })).toMatch(/DNS name/);
    expect(v({ ip: '10.231.1' })).toMatch(/IPv4/);
    expect(v({ ip: '192.168.9.9' })).toMatch(/not in any local network/);
    expect(v({ ip: '10.231.1.2' })).toMatch(/router/);
    expect(v({ ip: '10.231.1.50' })).toMatch(/reserved for laptop/);
    expect(validateClientSettings({ alias: 'laptop', fixedIp: true, ip: '10.231.1.50' }, laptop, subnets, dhcp)).toBeNull();
  });

  it('keeps one client for a MAC leasing on two VLANs, with both addresses', () => {
    const vm = vmFixtures('vlan');
    const clients = mergeClients({
      leases: vmLeases,
      routerMacs: routerMacs(vm.deviceStatus()),
      subnets: localSubnets(vm.uci.network(), vm.uci.firewall(), vm.ifaceDump()),
    });
    expect(clients).toEqual([
      expect.objectContaining({
        mac: '52:54:00:23:02:00',
        name: 'vmclient',
        ip: '10.232.1.107',
        network: 'lan',
        otherAddresses: [{ ip: '10.232.20.107', network: 'iot' }],
      }),
    ]);
  });
});

describe('client details', () => {
  it('keeps inactivity and IPv6 hints, and adds channel and width from the serving radio', () => {
    const [c] = withRadioInfo(
      mergeClients({
        assoc: [{ ifname: 'phy0-ap0', ssid: 'home', band: '5 GHz', stations: [station('aa:bb:cc:00:00:01', { inactive: 1200 })] }],
        hints: { 'AA:BB:CC:00:00:01': { ipaddrs: [], ip6addrs: ['fd00::5'] } },
      }),
      [{ ifname: 'phy0-ap0', info: { channel: 36, htmode: 'HE80' } }],
    );
    expect(c!.wireless).toMatchObject({ inactive: 1200, channel: 36, htmode: 'HE80' });
    expect(c!.ip6).toEqual(['fd00::5']);
    expect(clientAddresses(c!)).toEqual(['fd00::5']);
  });

  it('files known clients the router has not heard from under Offline, lease or not', () => {
    // The bridge heard only the laptop; the other leased host left (its
    // lease runs for hours yet) and the dev host's bridge is a host hint.
    const clients = mergeClients(sources({ bridge: [{ mac: '02:4e:55:00:01:10', port: 'lan1', bridge: 'br-lan', age: 2 }] }));
    const hinted = clients.find((c) => c.mac === '9a:3d:59:1b:de:92')!;
    const away = clients.find((c) => c.mac === 'da:a1:19:00:01:11')!;
    const laptop = clients.find((c) => c.mac === '02:4e:55:00:01:10')!;
    expect(away.leaseExpires).toBeGreaterThan(0);
    for (const c of [hinted, away]) {
      expect(isOffline(c)).toBe(true);
      expect(matchesFilter(c, 'offline')).toBe(true);
      expect(matchesFilter(c, 'wired')).toBe(false);
    }
    expect(laptop.wired).toEqual({ port: 'lan1', mesh: false, age: 2, alone: true });
    expect(matchesFilter(laptop, 'wired')).toBe(true);
    expect(matchesFilter(laptop, 'offline')).toBe(false);
    expect(clientAddresses(laptop)).toEqual(['10.231.1.128']);
  });

  it('reads the recorded bridge table: the workstation on lan1, routers behind the mesh not made clients', () => {
    const clients = mergeClients({
      leases: wrxLeases,
      bridge: wrxBridge.hosts,
      wifiPorts: { ap: new Set(['phy0-ap0', 'phy1-ap0']), mesh: new Set(['phy0-mesh0']) },
    });
    expect(clients.map((c) => [c.mac, c.wired])).toEqual([['00:00:5e:00:53:01', { port: 'lan1', mesh: false, age: 2, alone: true }]]);
  });

  describe('presence from the bridge table', () => {
    const PHONE = '3a:7c:12:9e:44:01';
    const lease = (mac: string) => ({ dhcp_leases: [{ macaddr: mac.toUpperCase(), ipaddr: '10.231.1.60', expires: 40000 }], dhcp6_leases: [] });
    const ports = { ap: new Set(['phy0-ap0']), mesh: new Set(['phy0-mesh0']) };
    const seen = (port: string, age = 3) => mergeClients({ leases: lease(PHONE), bridge: [{ mac: PHONE, port, bridge: 'br-lan', age }], wifiPorts: ports })[0]!;

    it('does not count a phone that left the WiFi as present, though the bridge still remembers it', () => {
      const c = seen('phy0-ap0');
      expect(c.wired).toBeUndefined();
      expect(isOffline(c)).toBe(true);
    });

    it('marks a device alone on its port, so the port counters are its traffic', () => {
      const host = (mac: string, port: string, age = 3) => ({ mac, port, bridge: 'br-lan', age });
      const SWITCH = '02:00:00:00:00:99';
      const merge = (bridge: ReturnType<typeof host>[]) => mergeClients({ leases: lease(PHONE), bridge, wifiPorts: ports })[0]!.wired;
      expect(merge([host(PHONE, 'lan2')])?.alone).toBe(true);
      // Heard on two VLANs of the same port: still one device.
      expect(merge([host(PHONE, 'lan2'), { ...host(PHONE, 'lan2'), bridge: 'br-iot' }])?.alone).toBe(true);
      // A switch on that port, or another device behind it lately: not alone.
      expect(merge([host(PHONE, 'lan2'), host(SWITCH, 'lan2', 200)])?.alone).toBeUndefined();
      // Long gone (past the five minutes) does not count.
      expect(merge([host(PHONE, 'lan2'), host(SWITCH, 'lan2', 400)])?.alone).toBe(true);
      // A swconfig VLAN device carries the whole VLAN; the mesh is other routers.
      expect(merge([host(PHONE, 'eth0.1')])?.alone).toBeUndefined();
      expect(merge([host(PHONE, 'phy0-mesh0')])?.alone).toBeUndefined();
    });

    it('does not keep a device on a port whose cable was pulled, though the bridge still remembers it', () => {
      const [c] = mergeClients({ leases: lease(PHONE), bridge: [{ mac: PHONE, port: 'lan3', bridge: 'br-lan', age: 20 }], wifiPorts: ports, noLink: new Set(['lan3']) });
      expect(c!.wired).toBeUndefined();
      expect(isOffline(c!)).toBe(true);
    });

    it('takes the association over a bridge entry', () => {
      const [c] = mergeClients({
        leases: lease(PHONE),
        assoc: [{ ifname: 'phy0-ap0', stations: [station(PHONE)] }],
        bridge: [{ mac: PHONE, port: 'phy0-ap0', bridge: 'br-lan', age: 0 }],
        wifiPorts: ports,
      });
      expect(c!.wireless).toBeTruthy();
      expect(c!.wired).toBeUndefined();
      expect(isOffline(c!)).toBe(false);
    });

    it('places a device behind a mesh node, and ignores an entry past the ageing time', () => {
      expect(seen('phy0-mesh0').wired).toEqual({ port: 'phy0-mesh0', mesh: true, age: 3 });
      expect(isOffline(seen('lan3', 301))).toBe(true);
      expect(isOffline(seen('lan3', 300))).toBe(false);
    });

    it('keeps the freshest port when a device moved', () => {
      const [c] = mergeClients({
        leases: lease(PHONE),
        bridge: [
          { mac: PHONE, port: 'lan1', bridge: 'br-lan', age: 200 },
          { mac: PHONE, port: 'lan3', bridge: 'br-lan', age: 4 },
        ],
        wifiPorts: ports,
      });
      expect(c!.wired?.port).toBe('lan3');
    });

    describe('behind adopted access points (recorded: Lab AP on lan2, Office AP over the mesh)', () => {
      const GATEWAY = 'f4:52:46:08:dc:a6';
      const LAB = { mac: '00:00:5e:00:53:02', name: 'Lab AP' };
      const OFFICE = { mac: '00:00:5e:00:53:03', name: 'Office AP' };
      const gwPorts = { ap: new Set(['phy0-ap0', 'phy1-ap0']), mesh: new Set(['phy0-mesh0']) };
      const at = (port: string, age = 5, wifi = false): BridgeHost => ({ mac: PHONE, port, bridge: 'br-lan', age, wifi });
      const place = (gw: BridgeHost, lab: BridgeHost[] | undefined, office: BridgeHost[] | undefined, mac = PHONE) =>
        mergeClients({
          leases: lease(mac),
          bridge: [...wrxBridge.hosts, { ...gw, mac }],
          wifiPorts: gwPorts,
          routerMacs: new Set([GATEWAY]),
          aps: [
            { ...LAB, bridge: lab && [...labApBridge.hosts, ...lab.map((h) => ({ ...h, mac }))] },
            { ...OFFICE, bridge: office && [...officeApBridge.hosts, ...office.map((h) => ({ ...h, mac }))] },
          ],
        }).find((c) => c.mac === mac)!;

      it('sends a phone that left the Lab AP away, though the gateway still hears it on lan2 (the bench case)', () => {
        // Recorded 95 s after it left: the gateway on lan2, the Office AP on its mesh uplink (the
        // phone's broadcasts), the Lab AP not at all: an access point drops a station that leaves.
        const c = place(at('lan2', 95), [], [at('phy1-mesh0', 95, true)]);
        expect(c.wired).toBeUndefined();
        expect(isOffline(c)).toBe(true);
        // The access points' tables decide, not the randomized MAC.
        expect(isOffline(place(at('lan2', 95), [], [], '00:1a:2b:00:00:07'))).toBe(true);
        // Still on the Lab AP's WiFi but no longer associated: away too.
        expect(isOffline(place(at('lan2', 3), [at('phy1-ap0', 3, true)], []))).toBe(true);
      });

      it("names the access point and its port for a device on the Office AP's lan1, through the mesh", () => {
        const c = place(at('phy0-mesh0', 3, true), [], [at('lan1', 3)]);
        expect(c.wired).toEqual({ port: 'lan1', mesh: false, age: 3, ap: OFFICE });
      });

      it("ignores an access point's uplink: a device it hears there is on the gateway's side", () => {
        // The Lab AP's switch chip puts its uplink and its ports on eth0, where it also hears the gateway.
        const c = place(at('lan2', 3), [at('eth0', 3)], []);
        expect(c.wired).toEqual({ port: 'lan2', mesh: false, age: 3 });
      });

      it("places a device the access point hears only on its uplink (a switch shared with it) on the gateway's port", () => {
        expect(place(at('lan2', 3), [at('eth0', 40)], []).wired).toEqual({ port: 'lan2', mesh: false, age: 3 });
        expect(place(at('phy0-mesh0', 3, true), [], [at('phy1-mesh0', 20, true)]).wired).toEqual({ port: 'phy0-mesh0', mesh: true, age: 3 });
        // Heard by no access point on that port: a station that left.
        expect(place(at('phy0-mesh0', 3, true), [], []).wired).toBeUndefined();
      });

      it('without the access point\'s table (older agent), sends a randomized MAC away and keeps a fixed one', () => {
        expect(isOffline(place(at('lan2', 3), undefined, []))).toBe(true);
        expect(place(at('lan2', 3), undefined, [], '00:1a:2b:00:00:07').wired).toEqual({ port: 'lan2', mesh: false, age: 3 });
      });
    });

    it('without the table, takes live connections as presence and never the lease', () => {
      const [c] = mergeClients({ leases: lease(PHONE) });
      expect(c!.bridgeKnown).toBeUndefined();
      expect(isOffline(c!)).toBe(true);
      expect(isOffline({ ...c!, active: true })).toBe(false);
      // Connected, but not known to be wired.
      expect(matchesFilter({ ...c!, active: true }, 'wired')).toBe(false);
    });

    it('with the table, does not let old connections keep a device present', () => {
      const c = seen('phy0-ap0');
      expect(isOffline({ ...c, active: true })).toBe(true);
    });
  });

  it('derives a device type from the name first, then from the OUI vendor', () => {
    const c = (name: string | undefined, mac = '02:00:00:00:00:01') => clientKind({ mac, name, randomMac: true });
    expect(c('Johns-iPhone')).toBe('phone');
    expect(c('DESKTOP-4KQ2M1L')).toBe('computer');
    expect(c('LGwebOSTV')).toBe('tv');
    expect(c('ESP_3A1F2B')).toBe('iot');
    expect(c('SonosZP')).toBe('speaker');
    expect(c(undefined, 'b8:27:eb:00:00:01')).toBe('computer'); // Raspberry Pi by OUI
    expect(c('unknown-thing')).toBeUndefined();
  });
});
