import { describe, expect, it } from 'vitest';
import type { ManagedDeviceList, PendingDeviceList, SyncResult, UciConfig } from '../api/types';
import listJson from '../../test/fixtures/ubus/bench-v2/netui.devices.list.json';
import discoverJson from '../../test/fixtures/ubus/bench-v2/netui.devices.discover.json';
import syncJson from '../../test/fixtures/ubus/bench-v2/netui.devices.sync.json';
import { agentAtLeast, apAddressKind, firmwareVersion, hostnameFor, olderAgents, reserveApOps, sortDevices, suggestedName } from './devices';
import updatingJson from '../../test/fixtures/ubus/bench-v2/netui.devices.list.agent-updating.json';
import updatedJson from '../../test/fixtures/ubus/bench-v2/netui.devices.list.agent-updated.json';

// Plain assignments: tsc checks the recordings against the types.
const list: ManagedDeviceList = listJson;
const discovered: PendingDeviceList = discoverJson;
const synced: SyncResult = syncJson;

describe('devices', () => {
  it('reads the recorded adopted AX3600', () => {
    const [ap] = list.devices;
    expect(ap).toMatchObject({ name: 'Office AP', model: 'Xiaomi AX3600', online: true });
    expect(firmwareVersion(ap!.release)).toBe('25.12.6');
    expect(synced.devices[ap!.mac]).toMatchObject({ result: true, networks: 2, skipped: [] });
  });

  it('keeps the revision for snapshots and passes unknown strings through', () => {
    expect(firmwareVersion('OpenWrt SNAPSHOT r0-957029c3')).toBe('SNAPSHOT r0-957029c3');
    expect(firmwareVersion('Custom build')).toBe('Custom build');
    expect(firmwareVersion(undefined)).toBeUndefined();
  });

  it("suggests a name from the hostname unless it is OpenWrt's default", () => {
    const [p] = discovered.devices;
    expect(p!.hostname).toBe('OpenWrt');
    expect(suggestedName(p!)).toBe('Xiaomi AX3600 AP');
    expect(suggestedName({ ...p!, hostname: 'garage' })).toBe('garage');
  });

  it('puts online devices first, then sorts by name', () => {
    const d = (name: string, online: boolean) => ({ mac: name, name, online });
    expect(sortDevices([d('b', false), d('c', true), d('a', true)]).map((x) => x.name)).toEqual(['a', 'c', 'b']);
  });

  it('turns a name into the hostname the plugin sets', () => {
    expect(hostnameFor('Office AP')).toBe('Office-AP');
    expect(hostnameFor('  Kids room / upstairs ')).toBe('Kids-room-upstairs');
    expect(hostnameFor('!!!')).toBe('netui-ap');
  });
});

describe("an access point's agent and address", () => {
  it('compares netui-agent versions, treating unknown ones as older', () => {
    expect(agentAtLeast('0.4.9-r1', '0.4.9')).toBe(true);
    expect(agentAtLeast('0.5.0-r1', '0.4.9')).toBe(true);
    expect(agentAtLeast('0.4.4-r1', '0.4.9')).toBe(false);
    expect(agentAtLeast('0.4.10', '0.4.9')).toBe(true);
    expect(agentAtLeast(undefined, '0.4.9')).toBe(false);
    expect(agentAtLeast('@VERSION@', '0.4.9')).toBe(false);
  });

  const dhcp = (hosts: Record<string, Record<string, unknown>>) =>
    Object.fromEntries(Object.entries(hosts).map(([k, v]) => [k, { '.name': k, '.type': 'host', '.anonymous': true, ...v }])) as UciConfig;
  const mac = '64:70:02:c2:fc:22';

  it('tells a reservation, an address fixed on the device and an automatic one apart', () => {
    expect(apAddressKind(mac, dhcp({}), { lan: { '.anonymous': false, '.index': 0, '.name': 'lan', '.type': 'interface', proto: 'dhcp' } })).toEqual({ kind: 'automatic' });
    expect(apAddressKind(mac, dhcp({ h1: { mac: ['64:70:02:C2:FC:22'], ip: '192.168.1.50' } }), undefined)).toEqual({
      kind: 'reserved',
      ip: '192.168.1.50',
    });
    // As 24.10/25.x write it: with a prefix.
    expect(
      apAddressKind(mac, dhcp({}), { lan: { '.anonymous': false, '.index': 0, '.name': 'lan', '.type': 'interface', proto: 'static', ipaddr: '192.168.1.60/24' } }),
    ).toEqual({ kind: 'fixed', ip: '192.168.1.60' });
  });

  it('reserves the current address under the hostname, or adds it to a reservation for the MAC', () => {
    expect(reserveApOps(mac, '192.168.1.174', 'Lab AP', dhcp({}))).toEqual([
      { op: 'add', config: 'dhcp', type: 'host', values: { mac: ['64:70:02:C2:FC:22'], name: 'Lab-AP', ip: '192.168.1.174' } },
    ]);
    expect(reserveApOps(mac, '192.168.1.174', 'Lab AP', dhcp({ h1: { mac: '64:70:02:C2:FC:22', name: 'lab' } }))).toEqual([
      { op: 'set', config: 'dhcp', section: 'h1', values: { ip: '192.168.1.174' } },
    ]);
    expect(() => reserveApOps(mac, '192.168.1.174', 'Lab AP', dhcp({ h1: { mac: ['AA:BB:CC:DD:EE:FF'], name: 'nas', ip: '192.168.1.174' } }))).toThrow(
      '192.168.1.174 is already reserved for nas.',
    );
  });
});

describe('olderAgents', () => {
  // Recorded on the bench while the gateway updated the Lab AP's netui-agent
  // from 0.6.0 to 0.6.2; the Office AP still ran 0.6.0.
  // (A cast: JSON gives `state` as a string, not as one of its three values. Everything else checked without it.)
  const updating = updatingJson as ManagedDeviceList;
  const updated = updatedJson as ManagedDeviceList;
  const names = (l: ManagedDeviceList, min: string) => olderAgents(l.devices, min).map((d) => d.name);

  it('lists the access points that run an older netui-agent', () => {
    expect(names(updating, '0.6.2')).toEqual(['Lab AP', 'Office AP']);
    expect(names(updating, '0.6.0')).toEqual([]);
  });

  it('leaves out one just updated, also while its rpcd restarts and it reports no version', () => {
    expect(updated.devices[0]).toMatchObject({ online: false, agent: null, update: { state: 'done', from: '0.6.0-r1', version: '0.6.2-r1' } });
    expect(names(updated, '0.6.2')).toEqual(['Office AP']);
  });

  it('cannot tell for a device that reports no version', () => {
    expect(olderAgents([{ ...updating.devices[1]!, online: false, agent: null }], '0.6.2')).toEqual([]);
    expect(olderAgents([{ ...updating.devices[1]!, agent: 'dev' }], '0.6.2')).toEqual([]);
  });
});
