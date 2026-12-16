import { describe, expect, it } from 'vitest';
import type { UciConfig, UciGet, UciSection } from '../api/types';
import wrxFirewall from '../../test/fixtures/ubus/dl-wrx36/plain/uci.get.firewall.json';
import wrxWireless from '../../test/fixtures/ubus/dl-wrx36/plain/uci.get.wireless.json';
import wrxSystem from '../../test/fixtures/ubus/dl-wrx36/plain/uci.get.system.json';
import wrxUpnp from '../../test/fixtures/ubus/dl-wrx36/plain/uci.get.upnpd.json';
import wrxSqm from '../../test/fixtures/ubus/dl-wrx36/plain/uci.get.sqm.json';
import clockChrony from '../../test/fixtures/ubus/bench-v2/netui.services.clock.chrony.json';
import clockBuiltIn from '../../test/fixtures/ubus/bench-v2/netui.services.clock.json';
import { allFindings, runChecks, summary, type HealthInput } from './health';

const values = (f: unknown): UciConfig => structuredClone((f as UciGet).values) as UciConfig;
const section = (name: string, type: string, v: Record<string, string | string[]>): UciSection => ({
  '.anonymous': false,
  '.index': 99,
  '.name': name,
  '.type': type,
  ...v,
});

function input(patch: Partial<HealthInput> = {}): HealthInput {
  const wireless = values(wrxWireless);
  // The fixture's keys are redacted; give them a good one.
  for (const s of Object.values(wireless)) if (s['.type'] === 'wifi-iface') s.key = 'correct horse battery';
  return {
    firewall: values(wrxFirewall),
    wireless,
    system: values(wrxSystem),
    upnpd: values(wrxUpnp),
    sqm: values(wrxSqm),
    rootPassword: true,
    protocol: 'https:',
    ...patch,
  };
}

const ids = (i: HealthInput) => allFindings(runChecks(i)).map((f) => f.id);
const find = (i: HealthInput, id: string) => allFindings(runChecks(i)).find((f) => f.id === id);

describe('runChecks', () => {
  it('finds nothing on the bench gateway as configured', () => {
    expect(ids(input())).toEqual([]);
    const s = summary(runChecks(input()));
    expect(s).toMatchObject({ risk: 0, warn: 0, info: 0 });
    expect(s.passed).toBe(runChecks(input()).length);
  });

  it('flags a missing root password and plain HTTP', () => {
    expect(ids(input({ rootPassword: false, protocol: 'http:' }))).toEqual(['root-password', 'http']);
    // Unknown (viewer login): no finding.
    expect(ids(input({ rootPassword: undefined }))).toEqual([]);
  });

  it('flags an open internet zone and fixes it with REJECT', () => {
    const fw = values(wrxFirewall);
    fw.cfg03dc81!.input = 'ACCEPT';
    // A zone's own forward policy covers traffic back out to that zone only (fw4's
    // accept_to_wan matches the WAN's own interfaces): nothing reaches the LAN by it.
    fw.cfg03dc81!.forward = 'ACCEPT';
    const i = input({ firewall: fw });
    expect(ids(i)).toEqual(['wan-input:wan']);
    expect(find(i, 'wan-input:wan')!.fix!.ops).toEqual([{ op: 'set', config: 'firewall', section: 'cfg03dc81', values: { input: 'REJECT' } }]);
    // fw4 takes a prefix of the name.
    fw.cfg03dc81!.input = 'acc';
    expect(ids(input({ firewall: fw }))).toEqual(['wan-input:wan']);
  });

  it('finds the internet reaching the LAN by the default forward policy or a forwarding', () => {
    const fw = values(wrxFirewall);
    fw.cfg01e63d!.forward = 'ACCEPT';
    const byDefault = find(input({ firewall: fw }), 'wan-forward:wan')!;
    expect(byDefault.detail).toMatch(/default forward policy is Accept.*on to LAN/);
    // Changing the default changes every pair of networks: no one-click fix.
    expect(byDefault.fix).toBeUndefined();
    expect(byDefault.link).toEqual({ href: '/settings/security', label: 'Policies' });
    // The zone's own forward policy does not help: the finding stays.
    fw.cfg03dc81!.forward = 'REJECT';
    expect(ids(input({ firewall: fw }))).toEqual(['wan-forward:wan']);

    const fwd = values(wrxFirewall);
    fwd.in = section('in', 'forwarding', { src: 'wan', dest: 'lan' });
    expect(find(input({ firewall: fwd }), 'wan-forward:wan')!.fix!.ops).toEqual([{ op: 'delete', config: 'firewall', section: 'in' }]);
  });

  it('does not treat a masquerading VPN server zone as the internet (its devices go out through the WAN)', () => {
    const fw = values(wrxFirewall);
    fw.wg_zone = section('wg_zone', 'zone', { name: 'wireguard', network: ['wg0'], input: 'ACCEPT', output: 'ACCEPT', forward: 'ACCEPT', masq: '1' });
    fw.wg_lan = section('wg_lan', 'forwarding', { src: 'wireguard', dest: 'lan' });
    fw.wg_wan = section('wg_wan', 'forwarding', { src: 'wireguard', dest: 'wan' });
    expect(ids(input({ firewall: fw }))).toEqual([]);
    // Without a forwarding to the WAN the firewall config cannot tell; the tunnel's peers can.
    delete fw.wg_wan;
    expect(ids(input({ firewall: fw }))).toEqual(['wan-input:wireguard', 'wan-forward:wireguard']);
    const wg0 = section('wg0', 'interface', { proto: 'wireguard', listen_port: '51820' });
    const server = { wg0, peer: section('peer', 'wireguard_wg0', { allowed_ips: ['10.14.0.2/32'] }) };
    expect(ids(input({ firewall: fw, network: server }))).toEqual([]);
  });

  it('keeps flagging a VPN service zone that is open, even with a forwarding to the WAN', () => {
    const fw = values(wrxFirewall);
    fw.vpn_zone = section('vpn_zone', 'zone', { name: 'vpn', network: ['wgvpn'], input: 'ACCEPT', output: 'ACCEPT', forward: 'REJECT', masq: '1' });
    fw.lan_vpn = section('lan_vpn', 'forwarding', { src: 'lan', dest: 'vpn' });
    fw.vpn_wan = section('vpn_wan', 'forwarding', { src: 'vpn', dest: 'wan' });
    const network = {
      wgvpn: section('wgvpn', 'interface', { proto: 'wireguard' }),
      peer: section('peer', 'wireguard_wgvpn', { allowed_ips: ['0.0.0.0/0'], endpoint_host: 'vpn.example.net' }),
    };
    expect(ids(input({ firewall: fw, network }))).toEqual(['wan-input:vpn']);
  });

  it('reads a zone without a policy of its own the way the firewall does: from the defaults', () => {
    const fw = values(wrxFirewall);
    delete fw.cfg03dc81!.input;
    expect(ids(input({ firewall: fw }))).toEqual([]);
    fw.cfg01e63d!.input = 'ACCEPT';
    const i = input({ firewall: fw });
    expect(ids(i)).toEqual(['wan-input:wan']);
    expect(find(i, 'wan-input:wan')!.detail).toMatch(/no input policy of its own and takes the firewall's default, Accept/);
    expect(find(i, 'wan-input:wan')!.fix!.ops).toEqual([{ op: 'set', config: 'firewall', section: 'cfg03dc81', values: { input: 'REJECT' } }]);
  });

  it('leaves out a rule for any zone that only some devices on the inside match', () => {
    const fw = values(wrxFirewall);
    fw.a = section('a', 'rule', { name: 'from my laptop', src: '*', src_ip: '192.168.1.10', proto: 'tcp', dest_port: '22', target: 'ACCEPT' });
    fw.b = section('b', 'rule', { name: 'by MAC', src: '*', src_mac: 'aa:bb:cc:dd:ee:ff', proto: 'tcp', dest_port: '22', target: 'ACCEPT' });
    expect(ids(input({ firewall: fw }))).toEqual([]);
    // A public source address, or "all but", is still the internet.
    fw.c = section('c', 'rule', { name: 'from work', src: '*', src_ip: '203.0.113.9', proto: 'tcp', dest_port: '22', target: 'ACCEPT' });
    fw.d = section('d', 'rule', { name: 'all but one', src: '*', src_ip: '!192.168.1.10', proto: 'tcp', dest_port: '22', target: 'ACCEPT' });
    expect(ids(input({ firewall: fw }))).toEqual(['any-rule:c', 'any-rule:d']);
  });

  it('finds a rule for any zone that opens ssh on the router, without a one-click fix', () => {
    const fw = values(wrxFirewall);
    fw.any_ssh = section('any_ssh', 'rule', { name: 'ssh from anywhere', src: '*', proto: 'tcp', dest_port: '22', target: 'ACCEPT' });
    // To another zone, a port nobody minds, or refusing: not this.
    fw.any_fwd = section('any_fwd', 'rule', { name: 'to a server', src: '*', dest: 'lan', proto: 'tcp', dest_port: '22', target: 'ACCEPT' });
    fw.any_ntp = section('any_ntp', 'rule', { name: 'ntp', src: '*', proto: 'udp', dest_port: '123', target: 'ACCEPT' });
    fw.any_no = section('any_no', 'rule', { name: 'no telnet', src: '*', proto: 'tcp', dest_port: '23', target: 'REJECT' });
    const i = input({ firewall: fw });
    expect(ids(i)).toEqual(['any-rule:any_ssh']);
    expect(find(i, 'any-rule:any_ssh')).toMatchObject({ title: 'The internet can reach ssh on the router', link: { href: '/settings/security/rules' } });
    expect(find(i, 'any-rule:any_ssh')!.fix).toBeUndefined();
  });

  it('finds a port forward that ends on the router itself', () => {
    const fw = values(wrxFirewall);
    fw.fwd_ssh = section('fwd_ssh', 'redirect', { name: 'ssh outside', src: 'wan', src_dport: '2222', dest_ip: '192.168.1.1', dest_port: '22', proto: 'tcp', target: 'DNAT' });
    fw.fwd_nas = section('fwd_nas', 'redirect', { name: 'nas ssh', src: 'wan', src_dport: '2223', dest: 'lan', dest_ip: '192.168.1.20', dest_port: '22', proto: 'tcp', target: 'DNAT' });
    const network = { lan: section('lan', 'interface', { proto: 'static', ipaddr: '192.168.1.1/24' }) };
    const i = input({ firewall: fw, network });
    expect(ids(i)).toEqual(['wan-redirect:fwd_ssh']);
    expect(find(i, 'wan-redirect:fwd_ssh')!.detail).toBe('The port forward "ssh outside" sends port 2222 from the internet to the router itself. For remote access, a VPN is safer.');
    expect(find(i, 'wan-redirect:fwd_ssh')!.fix!.ops).toEqual([{ op: 'set', config: 'firewall', section: 'fwd_ssh', values: { enabled: '0' } }]);
    // Without the router's addresses nothing is claimed about a forward to an address.
    expect(ids(input({ firewall: fw }))).toEqual([]);
  });

  it('does not offer to cut guests off where they go out through the LAN (an access point)', () => {
    const fw = values(wrxFirewall);
    fw.gz = section('gz', 'zone', { name: 'guest', network: ['guest'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' });
    fw.gf = section('gf', 'forwarding', { src: 'guest', dest: 'lan' });
    const iface = (name: string, address: string, route: boolean) => ({ interface: name, up: true, 'ipv4-address': [{ address, mask: 24 }], route: route ? [{ target: '0.0.0.0', mask: 0, nexthop: '192.168.0.1' }] : [] });
    const ifaces = { interface: [iface('lan', '192.168.0.2', true), iface('guest', '10.0.30.1', false)] } as never;
    const i = input({ firewall: fw, ifaces });
    expect(ids(i)).toEqual(['guest-zone:guest>lan']);
    const f = find(i, 'guest-zone:guest>lan')!;
    expect(f.fix).toBeUndefined();
    expect(f.link).toEqual({ href: '/settings/security/rules', label: 'Traffic Rules' });
    expect(f.detail).toMatch(/reaches the internet through LAN on this router/);
    // A rule that refuses the LAN's own addresses keeps them apart.
    fw.keep = section('keep', 'rule', { name: 'guests stay off the LAN', src: 'guest', dest: 'lan', dest_ip: ['192.168.0.0/16'], proto: 'all', target: 'REJECT' });
    expect(ids(input({ firewall: fw, ifaces }))).toEqual([]);
    // One that covers part of it, or only some ports, does not.
    fw.keep!.dest_ip = ['192.168.0.128/25'];
    expect(ids(input({ firewall: fw, ifaces }))).toEqual(['guest-zone:guest>lan']);
    fw.keep!.dest_ip = ['192.168.0.0/16'];
    fw.keep!.dest_port = '80';
    expect(ids(input({ firewall: fw, ifaces }))).toEqual(['guest-zone:guest>lan']);
    // A rule that leaves an address out, comes after one letting guests in, or is narrowed otherwise does not keep them apart.
    fw.keep!.dest_ip = ['192.168.0.0/16', '!192.168.0.10'];
    delete fw.keep!.dest_port;
    expect(ids(input({ firewall: fw, ifaces }))).toEqual(['guest-zone:guest>lan']);
    fw.keep!.dest_ip = ['192.168.0.0/16'];
    expect(ids(input({ firewall: fw, ifaces }))).toEqual([]);
    const { keep, ...rest } = fw;
    const before = { ...rest, nas: section('nas', 'rule', { name: 'guests to the printer', src: 'guest', dest: 'lan', proto: 'tcp', dest_port: '631', target: 'ACCEPT' }), keep: keep! };
    before.keep!['.index'] = 100;
    expect(ids(input({ firewall: before, ifaces }))).toEqual(['guest-zone:guest>lan']);
    fw.keep!.device = 'br-guest';
    expect(ids(input({ firewall: fw, ifaces }))).toEqual(['guest-zone:guest>lan']);
    // Until the live interfaces are known, no Block: it could be an access point.
    delete fw.keep;
    expect(find(input({ firewall: fw }), 'guest-zone:guest>lan')!.fix).toBeUndefined();
    // A router that goes out through its WAN keeps the one-click fix.
    delete fw.keep;
    const routed = { interface: [iface('wan', '203.0.113.7', true), iface('lan', '192.168.1.1', false)] } as never;
    expect(find(input({ firewall: fw, ifaces: routed }), 'guest-zone:guest>lan')!.fix!.ops).toEqual([{ op: 'delete', config: 'firewall', section: 'gf' }]);
  });

  it('skips a zone that is switched off', () => {
    const fw = values(wrxFirewall);
    fw.old_zone = section('old_zone', 'zone', { name: 'old', network: ['old'], input: 'ACCEPT', forward: 'ACCEPT', masq: '1', enabled: '0' });
    expect(ids(input({ firewall: fw }))).toEqual([]);
  });

  it('does not treat the Tailscale zone as the internet (it masquerades, input Accept)', () => {
    const fw = values(wrxFirewall);
    fw.netui_tailscale_zone = section('netui_tailscale_zone', 'zone', {
      name: 'tailscale',
      network: ['tailscale'],
      input: 'ACCEPT',
      output: 'ACCEPT',
      forward: 'REJECT',
      masq: '1',
      mtu_fix: '1',
    });
    expect(ids(input({ firewall: fw }))).toEqual([]);
  });

  it('flags input rules that open ssh or the web interface to the internet, not WireGuard', () => {
    const fw = values(wrxFirewall);
    fw.ssh = section('ssh', 'rule', { name: 'Allow-SSH', src: 'wan', proto: 'tcp', dest_port: '22', target: 'ACCEPT' });
    fw.web = section('web', 'rule', { name: 'Web', src: 'wan', proto: 'tcp', dest_port: '8000-8100', target: 'ACCEPT', enabled: '0' });
    fw.all = section('all', 'rule', { name: 'Everything', src: 'wan', proto: 'tcp', target: 'ACCEPT' });
    fw.wg = section('wg', 'rule', { name: 'WireGuard', src: 'wan', proto: 'udp', dest_port: '51820', target: 'ACCEPT' });
    const i = input({ firewall: fw });
    expect(ids(i)).toEqual(['wan-rule:ssh', 'wan-rule:all']);
    expect(find(i, 'wan-rule:ssh')!.title).toBe('The internet can reach ssh on the router');
    expect(find(i, 'wan-rule:ssh')!.fix!.ops).toEqual([{ op: 'set', config: 'firewall', section: 'ssh', values: { enabled: '0' } }]);
  });

  it('checks WiFi: open, weak encryption, short or common keys, WPS', () => {
    const w = input().wireless!;
    w.default_radio0!.encryption = 'psk-mixed+tkip+ccmp';
    w.default_radio1!.encryption = 'psk-mixed+tkip+ccmp';
    w.default_radio1!.wps_pushbutton = '1';
    w.guest = section('guest', 'wifi-iface', { device: 'radio1', mode: 'ap', ssid: 'Cafe', encryption: 'none', network: 'lan' });
    w.iot = section('iot', 'wifi-iface', { device: 'radio1', mode: 'ap', ssid: 'Things', encryption: 'psk2', key: '12345678' });
    w.short = section('short', 'wifi-iface', { device: 'radio1', mode: 'ap', ssid: 'Short', encryption: 'sae', key: 'abc12345x' });
    w.off = section('off', 'wifi-iface', { device: 'radio1', mode: 'ap', ssid: 'Off', encryption: 'none', disabled: '1' });
    w.mesh = section('mesh', 'wifi-iface', { device: 'radio0', mode: 'mesh', mesh_id: 'm', encryption: 'none' });
    const i = input({ wireless: w });
    expect(ids(i).sort()).toEqual(['wifi-key:Short', 'wifi-key:Things', 'wifi-open:Cafe', 'wifi-weak:netui-test', 'wps:netui-test'].sort());
    expect(find(i, 'wifi-key:Things')!.severity).toBe('risk');
    expect(find(i, 'wifi-weak:netui-test')!.fix!.ops).toEqual([
      { op: 'set', config: 'wireless', section: 'default_radio0', values: { encryption: 'psk2+ccmp' } },
      { op: 'set', config: 'wireless', section: 'default_radio1', values: { encryption: 'psk2+ccmp' } },
    ]);
    expect(find(i, 'wps:netui-test')!.fix!.ops).toEqual([{ op: 'unset', config: 'wireless', section: 'default_radio1', options: ['wps_pushbutton'] }]);
  });

  it('skips networks on a radio that is off', () => {
    const w = input().wireless!;
    w.radio1!.disabled = '1';
    w.open = section('open', 'wifi-iface', { device: 'radio1', mode: 'ap', ssid: 'OpenWrt', encryption: 'none' });
    expect(ids(input({ wireless: w }))).toEqual([]);
  });

  it('checks WiFi broadcast by access points only too', () => {
    const w = input().wireless!;
    w.aps = section('aps', 'wifi-iface', { device: 'netui_aps_5g', mode: 'ap', ssid: 'Cafe', encryption: 'none', network: 'lan' });
    // An unknown radio is not on the air anywhere.
    w.stray = section('stray', 'wifi-iface', { device: 'radio9', mode: 'ap', ssid: 'Stray', encryption: 'none' });
    expect(ids(input({ wireless: w }))).toEqual(['wifi-open:Cafe']);
  });

  it('checks that a guest zone cannot reach the LAN or the router', () => {
    const fw = values(wrxFirewall);
    fw.gz = section('gz', 'zone', { name: 'guest', network: ['guest'], input: 'ACCEPT', output: 'ACCEPT', forward: 'REJECT' });
    fw.gf = section('gf', 'forwarding', { src: 'guest', dest: 'lan' });
    fw.gw = section('gw', 'forwarding', { src: 'guest', dest: 'wan' });
    const iface = (name: string, route: boolean) => ({ interface: name, up: true, route: route ? [{ target: '0.0.0.0', mask: 0 }] : [] });
    const i = input({ firewall: fw, ifaces: { interface: [iface('wan', true), iface('lan', false)] } as never });
    expect(ids(i)).toEqual(['guest-zone:guest>lan', 'guest-router:guest']);
    expect(find(i, 'guest-zone:guest>lan')!.fix!.ops).toEqual([{ op: 'delete', config: 'firewall', section: 'gf' }]);
    // Blocking router access keeps DHCP and DNS.
    expect(find(i, 'guest-router:guest')!.fix!.ops.map((o) => o.op)).toEqual(['set', 'add', 'add']);
  });

  it('flags UPnP without secure mode', () => {
    const u = values(wrxUpnp);
    const s = Object.values(u).find((x) => x['.type'] === 'upnpd')!;
    s.enabled = '1';
    s.secure_mode = '0';
    const i = input({ upnpd: u });
    expect(ids(i)).toEqual(['upnp-secure']);
    expect(find(i, 'upnp-secure')!.fix!.ops).toEqual([{ op: 'set', config: 'upnpd', section: s['.name'], values: { secure_mode: '1' } }]);
  });

  it('flags hardware offloading only when something it would bypass is on', () => {
    const fw = values(wrxFirewall);
    Object.assign(fw.cfg01e63d!, { flow_offloading: '1', flow_offloading_hw: '1' });
    expect(ids(input({ firewall: fw, sqm: undefined }))).toEqual([]);
    fw.l = section('l', 'netui_limit', { mac: '00:11:22:33:44:55', download: '5' });
    const i = input({ firewall: fw, sqm: undefined });
    expect(ids(i)).toEqual(['hw-offload']);
    expect(find(i, 'hw-offload')!.title).toBe('Hardware offloading bypasses speed limits');
  });

  it('flags a clock without time servers', () => {
    const sys = values(wrxSystem);
    const ntp = Object.values(sys).find((x) => x['.type'] === 'timeserver')!;
    ntp.enabled = '0';
    const i = input({ system: sys });
    expect(ids(i)).toEqual(['ntp']);
    expect(find(i, 'ntp')!.fix!.ops).toEqual([{ op: 'unset', config: 'system', section: ntp['.name'], options: ['enabled'] }]);
  });

  it('trusts another time service in place of the built-in client', () => {
    const sys = values(wrxSystem);
    Object.values(sys).find((x) => x['.type'] === 'timeserver')!.enabled = '0';
    const checks = runChecks(input({ system: sys, timeServices: clockChrony.running }));
    expect(checks.flatMap((c) => c.findings)).toEqual([]);
    expect(checks.find((c) => c.id === 'ntp')!.label).toBe('The clock is kept right from time servers (chrony)');
    // Only the built-in client running (it would be, with its config on) keeps the check.
    expect(ids(input({ system: sys, timeServices: clockBuiltIn.running }))).toEqual(['ntp']);
  });

  it('notes a DMZ', () => {
    const fw = values(wrxFirewall);
    fw.d = section('d', 'redirect', { name: 'netui: DMZ', target: 'DNAT', src: 'wan', dest: 'lan', src_dport: '1-65535', dest_ip: '192.168.1.50' });
    expect(find(input({ firewall: fw }), 'dmz')).toMatchObject({ severity: 'info', title: '192.168.1.50 is exposed to the internet (DMZ)' });
  });
});
