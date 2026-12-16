import { describe, expect, it } from 'vitest';
import { wrxFixtures } from '../../test/fixtures';
import { FakeRouter, stageOn } from '../../test/fakeRouter';
import type { UciConfig, UciGet } from '../api/types';
import mwan3Recorded from '../../test/fixtures/ubus/bench-v2/gateway.uci.get.mwan3.json';
import { readMultiWan, removeMultiWanOps, standbyIdle, wan2State } from './multiwan';
import { multiWanOps, staSecurityFor, validateMultiWan, wan2Ports, type MultiWanDraft } from './multiwanEdit';
import { normalizeSwitch } from './ports';

const mwan3 = () => structuredClone((mwan3Recorded as UciGet).values);

/** A DL-WRX36 recording plus the stock mwan3 config, as one router. */
function bench(name: 'plain' | 'vlan', cfg?: Record<string, UciConfig>) {
  const f = wrxFixtures(name);
  const configs = cfg ?? { network: f.uci.network(), firewall: f.uci.firewall(), mwan3: mwan3(), wireless: f.uci.wireless() };
  const sw = normalizeSwitch(configs.network!, configs.firewall, f.deviceStatus(), f.board());
  const ctx = { network: configs.network!, firewall: configs.firewall!, mwan3: configs.mwan3!, wireless: configs.wireless, sw };
  return { configs, sw, ctx, f };
}

function apply(configs: Record<string, UciConfig>, ops: Parameters<typeof stageOn>[1]) {
  const r = new FakeRouter(configs);
  stageOn(r, ops);
  return {
    network: r.current('network')!,
    firewall: r.current('firewall')!,
    mwan3: r.current('mwan3')!,
    wireless: r.current('wireless')!,
  };
}

const draft: MultiWanDraft = {
  source: 'port',
  port: 'lan4',
  radio: '',
  ssid: '',
  security: 'none',
  key: '',
  proto: 'dhcp',
  address: '',
  prefix: '24',
  gateway: '',
  dns: '',
  mode: 'failover',
  standby: false,
};
const repeater: MultiWanDraft = { ...draft, source: 'wifi', radio: 'radio0', ssid: 'Cafe WiFi', security: 'sae-mixed', key: 'coffee1234' };

describe('multi-WAN', () => {
  it('reads stock mwan3 as supported, without a WAN2', () => {
    const { configs } = bench('plain');
    expect(readMultiWan(configs.network!, configs.mwan3!)).toMatchObject({ supported: true, enabled: false, mode: 'balance' });
  });

  it('puts WAN2 in the zone WAN1 is in when that zone is not called wan', () => {
    const b = bench('plain');
    const zone = Object.values(b.configs.firewall!).find((z) => z.name === 'wan')!;
    zone.name = 'internet';
    const next = apply(b.configs, multiWanOps(draft, b.ctx));
    expect(next.firewall[zone['.name']]!.network).toContain('wanb');
    const removed = apply(next, removeMultiWanOps({ ...b.ctx, network: next.network, firewall: next.firewall, mwan3: next.mwan3 }));
    expect(removed.firewall[zone['.name']]!.network).not.toContain('wanb');
  });

  it('adds WAN2 on a LAN port: out of the bridge, into the wan zone, failover in mwan3', () => {
    const b = bench('plain');
    const next = apply(b.configs, multiWanOps(draft, b.ctx));
    expect(readMultiWan(next.network, next.mwan3)).toMatchObject({ enabled: true, port: 'lan4', proto: 'dhcp', mode: 'failover' });
    expect(next.network.wanb).toMatchObject({ proto: 'dhcp', device: 'lan4', metric: '20' });
    expect(next.network.wan!.metric).toBe('10');
    const zone = Object.values(next.firewall).find((z) => z.name === 'wan')!;
    expect(zone.network).toContain('wanb');
    expect(next.mwan3.https!.use_policy).toBe('wan_wanb');
    // Connections start again on WAN2 when WAN1 goes down. mwan3 flushes the
    // whole table, so the backup going away in failover flushes nothing.
    expect(next.mwan3.wan!.flush_conntrack).toEqual(['ifdown', 'disconnected']);
    expect(next.mwan3.wanb!.flush_conntrack).toBeUndefined();
    // mwan3 flushes routing tables up to its interface limit when it stops:
    // a 4-bit mask keeps it to tables 1-12, clear of Tailscale's 52.
    expect(b.configs.mwan3!.globals!.mmx_mask).toBe('0x3F00');
    expect(next.mwan3.globals!.mmx_mask).toBe('0x0f00');
    const balanced = apply(b.configs, multiWanOps({ ...draft, mode: 'balance' }, b.ctx));
    expect(balanced.mwan3.wanb!.flush_conntrack).toEqual(['ifdown', 'disconnected']);
    // IPv6 stays on WAN1's normal routing: mwan3's IPv6 members are off.
    expect(next.mwan3.https!.family).toBe('ipv4');
    if (b.configs.mwan3!.default_rule_v6) expect(next.mwan3.default_rule_v6!.use_policy).toBe('default');
    const sw = normalizeSwitch(next.network, next.firewall, b.f.deviceStatus(), b.f.board());
    expect(sw.ports.find((p) => p.name === 'lan4')).toMatchObject({ role: 'wan', wanLabel: 'WAN2' });
    expect(sw.ports.find((p) => p.name === 'wan')).toMatchObject({ role: 'wan', wanLabel: 'WAN' });
    expect(sw.ports.find((p) => p.name === 'lan3')!.role).toBe('lan');
  });

  it('takes the port out of every VLAN on a VLAN-filtering bridge', () => {
    const b = bench('vlan');
    const next = apply(b.configs, multiWanOps({ ...draft, mode: 'balance' }, b.ctx));
    const vlans = Object.values(next.network).filter((s) => s['.type'] === 'bridge-vlan');
    expect(vlans.length).toBeGreaterThan(1);
    for (const v of vlans) expect((v.ports as string[]).some((p) => p.startsWith('lan4'))).toBe(false);
    expect(readMultiWan(next.network, next.mwan3).mode).toBe('balance');
  });

  it('moves WAN2 to another port and puts the old one back on the LAN', () => {
    const b = bench('plain');
    const once = apply(b.configs, multiWanOps(draft, b.ctx));
    const b2 = bench('plain', once);
    const twice = apply(once, multiWanOps({ ...draft, port: 'lan3' }, b2.ctx));
    const sw = normalizeSwitch(twice.network, twice.firewall, b.f.deviceStatus(), b.f.board());
    expect(sw.ports.find((p) => p.name === 'lan3')!.role).toBe('wan');
    expect(sw.ports.find((p) => p.name === 'lan4')!.role).toBe('lan');
    expect(wan2Ports(sw, 'lan3').map((p) => p.name)).not.toContain('wan');
  });

  it('removes WAN2 again', () => {
    const b = bench('plain');
    const once = apply(b.configs, multiWanOps(draft, b.ctx));
    const back = apply(once, removeMultiWanOps(bench('plain', once).ctx));
    expect(back.network.wanb).toBeUndefined();
    expect(Object.values(back.firewall).find((z) => z.name === 'wan')!.network).not.toContain('wanb');
    expect(back.mwan3.wanb!.enabled).toBe('0');
    const sw = normalizeSwitch(back.network, back.firewall, b.f.deviceStatus(), b.f.board());
    expect(sw.ports.find((p) => p.name === 'lan4')!.role).toBe('lan');
  });

  it('writes a static WAN2 and validates it', () => {
    const b = bench('plain');
    const s: MultiWanDraft = { ...draft, proto: 'static', address: '203.0.113.10', prefix: '29', gateway: '203.0.113.9', dns: '1.1.1.1, 9.9.9.9' };
    expect(validateMultiWan(s)).toEqual({});
    const next = apply(b.configs, multiWanOps(s, b.ctx));
    expect(next.network.wanb).toMatchObject({ proto: 'static', ipaddr: '203.0.113.10/29', gateway: '203.0.113.9', dns: ['1.1.1.1', '9.9.9.9'] });
    expect(validateMultiWan({ ...s, gateway: '198.51.100.1' }).gateway).toMatch(/subnet/);
    expect(validateMultiWan({ ...s, port: '' }).port).toBeTruthy();
  });

  it('uses another WiFi network as WAN2 (repeater): a client interface on the radio, no port taken', () => {
    const b = bench('plain');
    expect(validateMultiWan(repeater)).toEqual({});
    const next = apply(b.configs, multiWanOps(repeater, b.ctx));
    expect(next.wireless.wanb_sta).toMatchObject({
      '.type': 'wifi-iface',
      device: 'radio0',
      mode: 'sta',
      network: 'wanb',
      ifname: 'wanb-sta',
      ssid: 'Cafe WiFi',
      encryption: 'sae-mixed',
      key: 'coffee1234',
    });
    expect(next.network.wanb).toMatchObject({ proto: 'dhcp' });
    expect(next.network.wanb!.device).toBeUndefined();
    expect(readMultiWan(next.network, next.mwan3, next.wireless)).toMatchObject({ enabled: true, source: 'wifi', radio: 'radio0', ssid: 'Cafe WiFi' });
    const sw = normalizeSwitch(next.network, next.firewall, b.f.deviceStatus(), b.f.board());
    expect(sw.ports.filter((p) => p.name.startsWith('lan')).every((p) => p.role === 'lan')).toBe(true);
  });

  it('puts the repeater on standby, leaving it to the router to switch on and off', () => {
    const b = bench('plain');
    const on = apply(b.configs, multiWanOps({ ...repeater, standby: true }, b.ctx));
    expect(on.wireless.wanb_sta).toMatchObject({ netui_standby: '1' });
    // Set up on: the router idles it at runtime once it reaches the internet, never in the config.
    expect(on.wireless.wanb_sta!.disabled).toBeUndefined();
    const ctx = { ...b.ctx, network: on.network, firewall: on.firewall, mwan3: on.mwan3, wireless: on.wireless };
    const m = readMultiWan(on.network, on.mwan3, on.wireless);
    expect(m.standby).toBe(true);
    expect(standbyIdle(m, false, true)).toBe(true);
    expect(standbyIdle(m, false, false)).toBe(false);
    // Link still up while WAN1 works: being checked before it goes idle.
    expect(standbyIdle(m, false, true, true)).toBe(false);
    expect(wan2State(m, false, false, true, true)).toBe('checking');
    expect(wan2State(m, false, false, true, false)).toBe('standby');
    expect(wan2State(m, false, false, false, true)).toBe('waking');
    expect(wan2State(m, true, false, true, true)).toBe('online');
    // Left disabled by an earlier version that idled it in the config: an edit enables it again.
    on.wireless.wanb_sta!.disabled = '1';
    const again = apply({ network: on.network, firewall: on.firewall, mwan3: on.mwan3, wireless: on.wireless }, multiWanOps({ ...repeater, standby: true, ssid: 'Cafe 2' }, ctx));
    expect(again.wireless.wanb_sta).toMatchObject({ netui_standby: '1', ssid: 'Cafe 2' });
    expect(again.wireless.wanb_sta!.disabled).toBeUndefined();
    // Off (or load balancing): connected all the time.
    const off = apply({ network: on.network, firewall: on.firewall, mwan3: on.mwan3, wireless: on.wireless }, multiWanOps({ ...repeater, mode: 'balance', standby: true }, ctx));
    expect(off.wireless.wanb_sta!.disabled).toBeUndefined();
    expect(off.wireless.wanb_sta!.netui_standby).toBeUndefined();
  });

  it('validates the repeater network name and password', () => {
    expect(validateMultiWan({ ...repeater, ssid: '' }).ssid).toBeTruthy();
    expect(validateMultiWan({ ...repeater, key: 'short' }).key).toBeTruthy();
    expect(validateMultiWan({ ...repeater, security: 'none', key: '' })).toEqual({});
    expect(validateMultiWan({ ...repeater, radio: '' }).radio).toBeTruthy();
  });

  it('switches WAN2 from a port to USB tethering: port back on the LAN, device usbwan', () => {
    const b = bench('plain');
    const once = apply(b.configs, multiWanOps(draft, b.ctx));
    const usb = apply(once, multiWanOps({ ...draft, source: 'usb' }, bench('plain', once).ctx));
    expect(usb.network.wanb).toMatchObject({ proto: 'dhcp', device: 'usbwan' });
    expect(readMultiWan(usb.network, usb.mwan3, usb.wireless).source).toBe('usb');
    const sw = normalizeSwitch(usb.network, usb.firewall, b.f.deviceStatus(), b.f.board());
    expect(sw.ports.find((p) => p.name === 'lan4')!.role).toBe('lan');
  });

  it('drops the repeater interface when WAN2 moves off WiFi or is removed', () => {
    const b = bench('plain');
    const wifi = apply(b.configs, multiWanOps(repeater, b.ctx));
    const usb = apply(wifi, multiWanOps({ ...repeater, source: 'usb' }, bench('plain', wifi).ctx));
    expect(usb.wireless.wanb_sta).toBeUndefined();
    const removed = apply(wifi, removeMultiWanOps(bench('plain', wifi).ctx));
    expect(removed.wireless.wanb_sta).toBeUndefined();
    expect(removed.network.wanb).toBeUndefined();
  });

  it("deletes WAN2's Smart Queues queue with WAN2, so the port is not left shaped", () => {
    const sqm = { netui_wan2: { '.name': 'netui_wan2', '.type': 'queue', '.anonymous': false, '.index': 1, interface: 'lan4', enabled: '1' } } as never;
    const ops = removeMultiWanOps({ ...bench('plain').ctx, sqm });
    expect(ops).toContainEqual({ op: 'delete', config: 'sqm', section: 'netui_wan2' });
    expect(removeMultiWanOps({ ...bench('plain').ctx, sqm: {} }).some((o) => o.config === 'sqm')).toBe(false);
  });

  it("moves WAN2's Smart Queues queue along when WAN2 changes device", () => {
    const sqm = { netui_wan2: { '.name': 'netui_wan2', '.type': 'queue', '.anonymous': false, '.index': 1, interface: 'lan4', enabled: '1' } } as never;
    const sqmSet = (ops: ReturnType<typeof multiWanOps>) => ops.find((o) => o.config === 'sqm');
    const b = bench('plain');
    expect(sqmSet(multiWanOps({ ...draft, port: 'lan3' }, { ...b.ctx, sqm }))).toEqual({
      op: 'set',
      config: 'sqm',
      section: 'netui_wan2',
      values: { interface: 'lan3' },
    });
    expect(sqmSet(multiWanOps(repeater, { ...b.ctx, sqm }))).toMatchObject({ values: { interface: 'wanb-sta' } });
    expect(sqmSet(multiWanOps({ ...draft, source: 'usb', port: '' }, { ...b.ctx, sqm }))).toMatchObject({ values: { interface: 'usbwan' } });
    // Same device, or no queue: nothing.
    expect(sqmSet(multiWanOps(draft, { ...b.ctx, sqm }))).toBeUndefined();
    expect(sqmSet(multiWanOps({ ...draft, port: 'lan3' }, b.ctx))).toBeUndefined();
  });

  it('maps scanned security to a client setting', () => {
    expect(staSecurityFor('Open')).toBe('none');
    expect(staSecurityFor('WPA2')).toBe('psk2');
    expect(staSecurityFor('WPA2/WPA3')).toBe('sae-mixed');
    expect(staSecurityFor('WPA3')).toBe('sae');
    expect(staSecurityFor('Enterprise')).toBeUndefined();
    expect(staSecurityFor('WEP')).toBeUndefined();
  });
});
