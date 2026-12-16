import { describe, expect, it } from 'vitest';
import { vpnSummary, wayOut, type WayOutInput } from './wayOut';
import type { VpnClient } from './vpnClient';

const wan = { name: 'wan', up: true, proto: 'dhcp', device: 'wan', address: '203.0.113.45', gateway: '203.0.113.1', dns: [] };
const base: WayOutInput = { known: true, uplink: wan, online: true, viaLan: false };
const vpnAll = (connected: boolean | undefined, killSwitch: boolean) => ({ mode: 'all' as const, connected, killSwitch, count: 0 });

describe('wayOut', () => {
  it('says what the internet connection says, without anything on top', () => {
    expect(wayOut(base)).toMatchObject({ online: true, tone: 'ok', say: 'Your internet is up', pill: 'Internet', notes: [] });
    expect(wayOut({ ...base, online: false })).toMatchObject({ online: false, tone: 'bad', say: 'Your internet is down', pill: 'Offline' });
    expect(wayOut({ ...base, known: false }).say).toBe('Checking the connection…');
    expect(wayOut({ ...base, viaLan: true, uplink: { ...wan, name: 'lan' } }).say).toBe('Online through LAN');
  });

  it('puts the VPN service on the way out when every device goes through it', () => {
    const w = wayOut({ ...base, vpn: vpnAll(true, true) });
    expect(w).toMatchObject({ online: true, tone: 'ok', say: 'Your internet is up, through the VPN service', vpnNode: { up: true } });
  });

  it('calls devices cut off when the VPN drops with the kill switch on, although the connection is fine', () => {
    const w = wayOut({ ...base, vpn: vpnAll(false, true) });
    expect(w).toMatchObject({ online: false, tone: 'bad', pill: 'Offline (VPN down)', vpnNode: { up: false } });
    expect(w.say).toBe('The VPN service is down: devices are cut off');
    expect(w.notes[0]).toMatch(/kill switch/);
  });

  it('warns when the VPN drops without a kill switch: traffic leaves unprotected', () => {
    expect(wayOut({ ...base, vpn: vpnAll(false, false) })).toMatchObject({
      online: true,
      tone: 'warn',
      say: 'The VPN service is down: traffic goes straight to the internet',
      pill: 'Internet (VPN down)',
    });
  });

  it('claims nothing about a VPN whose state could not be read', () => {
    const w = wayOut({ ...base, vpn: vpnAll(undefined, true) });
    expect(w).toMatchObject({ online: true, tone: 'ok', vpnNode: { up: undefined } });
    expect(w.notes).toEqual(['Whether the VPN is connected could not be read.']);
  });

  it('notes chosen devices or sites through the VPN, and what a drop does to them', () => {
    const some = { mode: 'some' as const, connected: true, killSwitch: true, count: 3 };
    expect(wayOut({ ...base, vpn: some })).toMatchObject({ tone: 'ok', say: 'Your internet is up', notes: ['3 devices go through the VPN service (connected); everything else goes straight out.'] });
    expect(wayOut({ ...base, vpn: { ...some, connected: false } })).toMatchObject({ tone: 'warn', notes: ['The VPN service is down: the 3 devices it carries are cut off.'] });
    const sites = { mode: 'sites' as const, connected: false, killSwitch: false, count: 1 };
    expect(wayOut({ ...base, vpn: sites }).notes).toEqual(['The VPN service is down: the 1 site it carries goes straight to the internet.']);
    // The internet connection itself down: nothing about the VPN to add.
    expect(wayOut({ ...base, online: false, vpn: some }).notes).toEqual([]);
  });

  it('follows multi-WAN: the backup carrying, a missing fallback, balance with one down', () => {
    expect(wayOut({ ...base, multiwan: { mode: 'failover', wan1: true, wan2: 'standby' } })).toMatchObject({ tone: 'ok', notes: ['WAN2 is on standby, ready if WAN goes down.'] });
    expect(wayOut({ ...base, multiwan: { mode: 'failover', wan1: true, wan2: 'offline' } })).toMatchObject({ tone: 'warn', notes: ['WAN2, the backup, is offline: there is no fallback right now.'] });
    expect(wayOut({ ...base, multiwan: { mode: 'failover', wan1: false, wan2: 'online' } })).toMatchObject({
      online: true,
      tone: 'warn',
      say: 'Your internet is up, on the backup connection',
      pill: 'Internet (backup)',
    });
    expect(wayOut({ ...base, multiwan: { mode: 'failover', wan1: false, wan2: 'waking' } })).toMatchObject({ online: false, say: 'Your internet is down: both connections are offline' });
    expect(wayOut({ ...base, multiwan: { mode: 'balance', wan1: true, wan2: 'online' } }).say).toBe('Your internet is up, on both connections');
    expect(wayOut({ ...base, multiwan: { mode: 'balance', wan1: true, wan2: 'offline' } })).toMatchObject({ tone: 'warn', say: 'Your internet is up, on WAN only' });
  });

  it('combines them: on the backup connection, through the VPN', () => {
    const w = wayOut({ ...base, multiwan: { mode: 'failover', wan1: false, wan2: 'online' }, vpn: vpnAll(true, true) });
    expect(w).toMatchObject({ online: true, tone: 'warn', say: 'Your internet is up, on the backup connection, through the VPN service' });
  });
});

describe('vpnSummary', () => {
  const client: VpnClient = {
    enabled: true,
    up: true,
    amnezia: true,
    endpoint: '203.0.113.7:51820',
    mode: 'all',
    devices: [],
    deviceMacs: {},
    killSwitch: false,
    skip: [],
    sites: [],
    dns: [],
    ipv6: false,
    ipv6Route: 'blocked',
  };

  it('claims nothing when the live state was not read, down only when it was', () => {
    expect(vpnSummary(client, false)?.connected).toBeUndefined();
    expect(vpnSummary(client, true)?.connected).toBe(false);
    expect(vpnSummary({ ...client, live: { connected: true } as VpnClient['live'] }, true)?.connected).toBe(true);
    expect(vpnSummary({ ...client, enabled: false }, true)).toBeUndefined();
  });
});
