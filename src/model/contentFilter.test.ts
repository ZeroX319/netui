import { describe, expect, it } from 'vitest';
import { wrxFixtures } from '../../test/fixtures';
import { FakeRouter, stageOn } from '../../test/fakeRouter';
import type { Subnet } from './network';
import { filterOps, forceDnsOnly, normalizeFilters } from './contentFilter';
import { filterForceDnsOps, forceDnsOps, forceDnsZones, readForceDns } from './forceDns';
import { normalizeTrafficRules } from './trafficRules';
import { policyMatrix } from './policy';

const subnets: Subnet[] = [
  { network: 'lan', address: '192.168.1.0', prefix: 24, gateway: '192.168.1.1' },
  { network: 'iot', address: '192.168.10.0', prefix: 24, gateway: '192.168.10.1' },
];

function router() {
  const f = wrxFixtures('vlan');
  return new FakeRouter({ network: f.uci.network(), dhcp: f.uci.dhcp(), firewall: f.uci.firewall() });
}

const read = (r: FakeRouter) => normalizeFilters(['lan', 'iot'], r.current('dhcp')!, r.current('firewall')!);
const ctx = (r: FakeRouter) => ({ dhcp: r.current('dhcp')!, fw: r.current('firewall')!, subnets });

describe('content filtering', () => {
  it('starts off on the recorded router', () => {
    expect(read(router())).toEqual([
      { network: 'lan', level: 'none', pool: 'lan', zone: 'lan', rule: undefined, rules: [], uncovered: [], bypass: [], tunnels: [], foreignDns: [], incomplete: false },
      { network: 'iot', level: 'none', pool: 'iot', zone: 'iot', rule: undefined, rules: [], uncovered: [], bypass: [], tunnels: [], foreignDns: [], incomplete: false },
    ]);
  });

  it('turns on family filtering for a network: DHCP DNS plus a bypass block', () => {
    const r = router();
    const [, iot] = read(r);
    const ops = filterOps(iot!, 'family', ctx(r));
    expect(ops).toEqual([
      {
        op: 'set',
        config: 'dhcp',
        section: 'iot',
        values: { dhcp_option: ['6,1.1.1.3,1.0.0.3'], dns: ['2606:4700:4700::1113', '2606:4700:4700::1003'] },
      },
      {
        op: 'add',
        config: 'firewall',
        type: 'rule',
        values: {
          name: 'netui: filter iot',
          src: 'iot',
          dest: 'wan',
          dest_ip: ['!1.1.1.3', '!1.0.0.3', '!2606:4700:4700::1113', '!2606:4700:4700::1003'],
          proto: ['tcp', 'udp'],
          dest_port: ['53', '853'],
          target: 'REJECT',
        },
      },
    ]);
    stageOn(r, ops);
    expect(read(r)[1]).toMatchObject({ level: 'family', incomplete: false });
    // Shows up in the matrix, not in the traffic rule list.
    expect(normalizeTrafficRules({ fw: r.current('firewall')!, subnets })).toHaveLength(3);
    expect(policyMatrix(r.current('firewall')!).cell('iot', 'wan').rules.map((x) => x.name)).toEqual(['netui: filter iot']);
  });

  it('switches level and turns off, keeping foreign dhcp options', () => {
    const r = router();
    r.configs.dhcp!.lan!.dhcp_option = ['3,192.168.1.1', '42,192.168.1.1'];
    stageOn(r, filterOps(read(r)[0]!, 'family', ctx(r)));
    expect(r.current('dhcp')!.lan!.dhcp_option).toEqual(['3,192.168.1.1', '42,192.168.1.1', '6,1.1.1.3,1.0.0.3']);

    const malware = filterOps(read(r)[0]!, 'malware', ctx(r));
    stageOn(r, malware);
    expect(read(r)[0]).toMatchObject({ level: 'malware', incomplete: false });
    expect(r.current('dhcp')!.lan!.dhcp_option).toEqual(['3,192.168.1.1', '42,192.168.1.1', '6,1.1.1.2,1.0.0.2']);
    expect(r.current('firewall')![read(r)[0]!.rule!]!.dest_ip).toEqual([
      '!1.1.1.2',
      '!1.0.0.2',
      '!2606:4700:4700::1112',
      '!2606:4700:4700::1002',
    ]);

    stageOn(r, filterOps(read(r)[0]!, 'none', ctx(r)));
    expect(read(r)[0]).toMatchObject({ level: 'none', rule: undefined });
    expect(r.current('dhcp')!.lan!.dhcp_option).toEqual(['3,192.168.1.1', '42,192.168.1.1']);
    expect(r.current('dhcp')!.lan!.dns).toBeUndefined();
  });

  it('overrides custom DNS in place and only removes its own servers', () => {
    const r = router();
    r.configs.dhcp!.lan!.dhcp_option = ['3,192.168.1.1', '6,9.9.9.9', '42,192.168.1.1'];
    r.configs.dhcp!.lan!.dns = ['2620:fe::fe'];
    const [lan] = read(r);
    expect(lan).toMatchObject({ level: 'none', foreignDns: ['9.9.9.9', '2620:fe::fe'] });
    expect(lan!.blocker).toBeUndefined();

    stageOn(r, filterOps(lan!, 'malware', ctx(r)));
    expect(r.current('dhcp')!.lan!.dhcp_option).toEqual(['3,192.168.1.1', '6,1.1.1.2,1.0.0.2', '42,192.168.1.1']);
    expect(r.current('dhcp')!.lan!.dns).toEqual(['2606:4700:4700::1112', '2606:4700:4700::1002']);
    expect(read(r)[0]).toMatchObject({ level: 'malware', foreignDns: [] });

    // Someone sets custom DNS again on the Networks page; switching the filter off keeps it.
    r.current('dhcp')!.lan!.dhcp_option = ['3,192.168.1.1', '6,8.8.8.8', '42,192.168.1.1'];
    const now = read(r)[0]!;
    expect(now).toMatchObject({ level: 'malware', incomplete: true });
    stageOn(r, filterOps(now, 'none', ctx(r)));
    expect(r.current('dhcp')!.lan!.dhcp_option).toEqual(['3,192.168.1.1', '6,8.8.8.8', '42,192.168.1.1']);
    expect(r.current('dhcp')!.lan!.dns).toBeUndefined();
    expect(read(r)[0]).toMatchObject({ level: 'none', rule: undefined });
  });

  it('blocks other DNS on every way out, and repairs a filter set before a way out was added', () => {
    const r = router();
    stageOn(r, filterOps(read(r)[0]!, 'family', ctx(r)));
    expect(read(r)[0]).toMatchObject({ level: 'family', incomplete: false, uncovered: [] });

    // A VPN service set up afterwards: DNS leaving through it is not blocked.
    r.handle('uci', 'add', { config: 'firewall', type: 'zone', name: 'vpn_zone', values: { name: 'vpnclient', network: ['vpnclient'], input: 'REJECT', forward: 'REJECT', masq: '1' } });
    r.handle('uci', 'add', { config: 'firewall', type: 'forwarding', name: 'lan_vpn', values: { src: 'lan', dest: 'vpnclient' } });
    const gap = read(r)[0]!;
    expect(gap).toMatchObject({ level: 'family', incomplete: true, uncovered: ['vpnclient'] });

    // Repair: the same level again adds the missing rule and leaves the first alone.
    const repair = filterOps(gap, 'family', ctx(r));
    expect(repair).toEqual([
      {
        op: 'add',
        config: 'firewall',
        type: 'rule',
        values: {
          name: 'netui: filter lan',
          src: 'lan',
          dest: 'vpnclient',
          dest_ip: ['!1.1.1.3', '!1.0.0.3', '!2606:4700:4700::1113', '!2606:4700:4700::1003'],
          proto: ['tcp', 'udp'],
          dest_port: ['53', '853'],
          target: 'REJECT',
        },
      },
    ]);
    stageOn(r, repair);
    const whole = read(r)[0]!;
    expect(whole).toMatchObject({ level: 'family', incomplete: false, uncovered: [] });
    expect(whole.rules).toHaveLength(2);

    // A rule switched off by hand is a hole too; repairing switches it back on.
    r.handle('uci', 'set', { config: 'firewall', section: whole.rules[1]!, values: { enabled: '0' } });
    expect(read(r)[0]).toMatchObject({ incomplete: true, uncovered: ['vpnclient'] });
    stageOn(r, filterOps(read(r)[0]!, 'family', ctx(r)));
    expect(read(r)[0]).toMatchObject({ incomplete: false, uncovered: [] });

    // Both levels switch together, and off removes both rules.
    stageOn(r, filterOps(read(r)[0]!, 'malware', ctx(r)));
    expect(read(r)[0]).toMatchObject({ level: 'malware', incomplete: false });
    stageOn(r, filterOps(read(r)[0]!, 'none', ctx(r)));
    expect(read(r)[0]).toMatchObject({ level: 'none', rules: [], incomplete: false });

    // The way out gone again: its rule goes with the next change.
    stageOn(r, filterOps(read(r)[0]!, 'family', ctx(r)));
    r.handle('uci', 'delete', { config: 'firewall', section: 'vpn_zone' });
    expect(read(r)[0]).toMatchObject({ level: 'family', incomplete: false });
    stageOn(r, filterOps(read(r)[0]!, 'malware', ctx(r)));
    expect(read(r)[0]!.rules).toHaveLength(1);
  });

  it('counts only the ways out the filtered network can use', () => {
    const r = router();
    r.handle('uci', 'add', { config: 'firewall', type: 'zone', name: 'vpn_zone', values: { name: 'vpnclient', network: ['vpnclient'], input: 'REJECT', forward: 'REJECT', masq: '1' } });
    r.handle('uci', 'add', { config: 'firewall', type: 'forwarding', name: 'lan_vpn', values: { src: 'lan', dest: 'vpnclient' } });
    const [, iot] = read(r);
    const ops = filterOps(iot!, 'family', ctx(r));
    expect(ops.flatMap((o) => (o.op === 'add' ? [o.values.dest] : []))).toEqual(['wan']);
    stageOn(r, ops);
    expect(read(r)[1]).toMatchObject({ level: 'family', incomplete: false, uncovered: [] });
    // The LAN does use it: both.
    expect(filterOps(read(r)[0]!, 'family', ctx(r)).filter((o) => o.op === 'add')).toHaveLength(2);
  });

  it('turns off a forced DNS that sends a filtered network past the filter, and back on with the last filter', () => {
    const r = router();
    const conf = (name: string, v: Record<string, string | string[]>) => ({ config: { '.name': 'config', '.type': name, '.anonymous': false, '.index': 0, ...v } }) as never;
    // Ad blocking on, forcing DNS for lan (its default when the list is unset).
    const forcers = { adblock: conf('adblock-fast', { enabled: '1' }) };
    const withF = () => ({ ...ctx(r), forcers });
    const before = normalizeFilters(['lan', 'iot'], r.current('dhcp')!, r.current('firewall')!, undefined, forcers);
    expect(before[0]).toMatchObject({ level: 'none', bypass: [], incomplete: false });

    const on = filterOps(read(r)[0]!, 'family', withF());
    expect(on).toContainEqual({ op: 'set', config: 'adblock-fast', section: 'config', values: { force_dns: '0', netui_force_dns: '1' } });
    // The IoT network is not one it forces: nothing there.
    expect(filterOps(read(r)[1]!, 'family', withF()).some((o) => o.config === 'adblock-fast')).toBe(false);

    // Filter set without it (another tool, or an older netui): partly applied, Repair turns it off.
    stageOn(r, on.filter((o) => o.config !== 'adblock-fast'));
    const gap = normalizeFilters(['lan'], r.current('dhcp')!, r.current('firewall')!, undefined, forcers)[0]!;
    expect(gap).toMatchObject({ level: 'family', bypass: ['ad blocking'], incomplete: true });
    expect(filterOps(gap, 'family', withF())).toEqual([{ op: 'set', config: 'adblock-fast', section: 'config', values: { force_dns: '0', netui_force_dns: '1' } }]);

    // Turned off by netui: the filter holds; the last filter gone, it comes back.
    const marked = { adblock: conf('adblock-fast', { enabled: '1', force_dns: '0', netui_force_dns: '1' }) };
    const held = normalizeFilters(['lan'], r.current('dhcp')!, r.current('firewall')!, undefined, marked)[0]!;
    expect(held).toMatchObject({ bypass: [], incomplete: false });
    const off = filterOps(held, 'none', { ...ctx(r), forcers: marked });
    expect(off).toContainEqual({ op: 'set', config: 'adblock-fast', section: 'config', values: { force_dns: '1' } });
    expect(off).toContainEqual({ op: 'unset', config: 'adblock-fast', section: 'config', options: ['netui_force_dns'] });
    // While another network is still filtered it stays off.
    stageOn(r, filterOps(read(r)[1]!, 'malware', ctx(r)));
    expect(filterOps(read(r)[0]!, 'none', { ...ctx(r), forcers: marked }).some((o) => o.config === 'adblock-fast')).toBe(false);
    // Turned off by someone else (no mark): left alone.
    const theirs = { adblock: conf('adblock-fast', { enabled: '1', force_dns: '0' }) };
    expect(filterOps(read(r)[1]!, 'none', { ...ctx(r), forcers: theirs }).some((o) => o.config === 'adblock-fast')).toBe(false);
  });

  it('needs no ad blocking follow-up for a change of its force DNS alone', () => {
    const set = (values: Record<string, string>) => ({ op: 'set' as const, config: 'adblock-fast' as const, section: 'config', values });
    expect(forceDnsOnly([set({ force_dns: '0', netui_force_dns: '1' })])).toEqual(['adblock-fast']);
    expect(forceDnsOnly([set({ force_dns: '1' }), { op: 'unset', config: 'adblock-fast', section: 'config', options: ['netui_force_dns'] }])).toEqual(['adblock-fast']);
    expect(forceDnsOnly([set({ force_dns: '0', enabled: '1' })])).toEqual([]);
    expect(forceDnsOnly([{ op: 'set', config: 'dhcp', section: 'lan', values: { dns: ['1.1.1.3'] } }])).toEqual([]);
  });

  it('counts DNS over HTTPS forcing only while it runs, and only for the networks it lists', () => {
    const r = router();
    stageOn(r, filterOps(read(r)[1]!, 'family', ctx(r)));
    const doh = { config: { '.name': 'config', '.type': 'main', '.anonymous': false, '.index': 0, force_dns_src_interface: 'lan iot' } } as never;
    const dhcp = r.current('dhcp')!;
    expect(normalizeFilters(['iot'], dhcp, r.current('firewall')!, undefined, { doh })[0]!.bypass).toEqual([]);
    const running = structuredClone(dhcp);
    Object.values(running).find((s) => s['.type'] === 'dnsmasq')!.doh_server = ['127.0.0.1#5053'];
    expect(normalizeFilters(['iot'], running, r.current('firewall')!, undefined, { doh })[0]!.bypass).toEqual(['DNS over HTTPS']);
  });

  it('puts dnsmasq back as before the proxy when a filter changes DNS over HTTPS while it runs', () => {
    const r = router();
    const conf = (v: Record<string, string>) => ({ config: { '.name': 'config', '.type': 'main', '.anonymous': false, '.index': 0, ...v } }) as never;
    const running = structuredClone(r.current('dhcp')!);
    const dnsmasq = Object.values(running).find((s) => s['.type'] === 'dnsmasq')!;
    Object.assign(dnsmasq, {
      server: ['/mask.icloud.com/', '127.0.0.1#5053', '9.9.9.9'],
      doh_server: ['127.0.0.1#5053'],
      doh_backup_server: ['9.9.9.9'],
      noresolv: '1',
      doh_backup_noresolv: '-1',
    });
    const at = (dhcp: typeof running, forcers: object) => ({ ...ctx(r), dhcp, forcers });
    const lan = (dhcp: typeof running, forcers: object) => normalizeFilters(['lan'], dhcp, r.current('firewall')!, undefined, forcers)[0]!;
    const clean = (ops: ReturnType<typeof filterOps>) => ops.filter((o) => o.config === 'dhcp' && 'section' in o && o.section === dnsmasq['.name']);
    // Filter on: force DNS off, and dnsmasq's section back to the user's servers in the same apply.
    const forcing = { doh: conf({}) };
    const on = filterOps(lan(running, forcing), 'family', at(running, forcing));
    expect(on).toContainEqual({ op: 'set', config: 'https-dns-proxy', section: 'config', values: { force_dns: '0', netui_force_dns: '1' } });
    expect(clean(on)).toEqual([
      { op: 'set', config: 'dhcp', section: dnsmasq['.name'], values: { server: ['9.9.9.9'] } },
      { op: 'unset', config: 'dhcp', section: dnsmasq['.name'], options: ['noresolv', 'doh_server', 'doh_backup_server', 'doh_backup_noresolv'] },
    ]);
    // The last filter off: force DNS back on, the same cleanup.
    stageOn(r, on.filter((o) => o.config === 'firewall'));
    const marked = { doh: conf({ force_dns: '0', netui_force_dns: '1' }) };
    const off = filterOps(lan(running, marked), 'none', at(running, marked));
    expect(off).toContainEqual({ op: 'set', config: 'https-dns-proxy', section: 'config', values: { force_dns: '1' } });
    expect(clean(off)).toHaveLength(2);
    // Not running, or the proxy's config untouched: dnsmasq's section is left alone.
    expect(clean(filterOps(lan(r.current('dhcp')!, marked), 'none', at(r.current('dhcp')!, marked)))).toEqual([]);
    const theirs = { doh: conf({ force_dns: '0' }) };
    expect(clean(filterOps(lan(running, theirs), 'none', at(running, theirs)))).toEqual([]);
  });

  it('says when lookups leave through a VPN tunnel, unless the filter servers skip it', () => {
    const r = router();
    r.handle('uci', 'add', { config: 'firewall', type: 'zone', name: 'vpn_zone', values: { name: 'vpnclient', network: ['vpnclient'], input: 'REJECT', forward: 'REJECT', masq: '1' } });
    r.handle('uci', 'add', { config: 'firewall', type: 'forwarding', name: 'lan_vpn', values: { src: 'lan', dest: 'vpnclient' } });
    stageOn(r, filterOps(read(r)[0]!, 'family', ctx(r)));
    const sec = (name: string, type: string, v: Record<string, string>) => ({ '.name': name, '.type': type, '.anonymous': false, '.index': 900, ...v });
    const net = { ...r.current('network')!, vpnclient: sec('vpnclient', 'interface', { proto: 'wireguard' }), peer: { ...sec('peer', 'wireguard_vpnclient', {}), allowed_ips: ['0.0.0.0/0'] } } as never;
    const lan = () => normalizeFilters(['lan', 'iot'], r.current('dhcp')!, r.current('firewall')!, net)[0]!;
    expect(lan()).toMatchObject({ level: 'family', incomplete: false, tunnels: ['VPN Service'] });
    // The VPN service switched off: no tunnel.
    (net as Record<string, Record<string, string>>).vpnclient!.disabled = '1';
    expect(lan().tunnels).toEqual([]);
    delete (net as Record<string, Record<string, string>>).vpnclient!.disabled;
    // Both servers on its skip list: lookups to them go around the tunnel.
    Object.assign(net, { s0: sec('s0', 'rule', { dest: '1.1.1.3/32', lookup: 'main' }) });
    expect(lan().tunnels).toEqual(['VPN Service']);
    Object.assign(net, { s1: sec('s1', 'rule', { dest: '1.0.0.0/24', lookup: 'main' }) });
    expect(lan().tunnels).toEqual([]);
    // Without the network config, nothing is claimed.
    expect(read(r)[0]!.tunnels).toEqual([]);
  });

  it('flags a half-applied filter', () => {
    const r = router();
    r.configs.dhcp!.iot!.dhcp_option = ['6,1.1.1.2,1.0.0.2'];
    expect(read(r)[1]).toMatchObject({ level: 'malware', incomplete: true });
  });

  it('narrows a shared zone by subnet and stays IPv4-only there', () => {
    const r = router();
    r.configs.firewall!.cfg02dc81!.network = ['lan', 'iot'];
    r.configs.firewall!.cfg0fdc81!.network = [];
    const [, iot] = read(r);
    const add = filterOps(iot!, 'malware', ctx(r))[1]!;
    expect(add).toMatchObject({
      op: 'add',
      values: { src: 'lan', src_ip: '192.168.10.0/24', dest_ip: ['!1.1.1.2', '!1.0.0.2'] },
    });
  });

  it('switches the router-DNS redirect off for a filter and on again without it', () => {
    const r = router();
    stageOn(r, forceDnsOps(r.current('firewall')!, true));
    expect(r.current('firewall')!.netui_dns_iot).toBeDefined();
    const on = [...filterOps(read(r)[1]!, 'family', ctx(r)), ...filterForceDnsOps(ctx(r).fw, 'iot', true)];
    expect(on).toContainEqual({ op: 'set', config: 'firewall', section: 'netui_dns_iot', values: { enabled: '0' } });
    expect(on.some((o) => o.op !== 'add' && o.section === 'netui_dns_lan')).toBe(false);
    // Without force DNS: nothing.
    expect(filterForceDnsOps(router().current('firewall')!, 'iot', true)).toEqual([]);
    stageOn(r, on);
    // Still on, and in line with what DNS Settings would write.
    expect(readForceDns(r.current('firewall')!)).toEqual({ on: true, missing: [] });
    expect(forceDnsOps(r.current('firewall')!, true)).toEqual([]);
    // Another level: nothing to switch.
    expect(filterForceDnsOps(ctx(r).fw, 'iot', true)).toEqual([]);
    const off = [...filterOps(read(r)[1]!, 'none', ctx(r)), ...filterForceDnsOps(ctx(r).fw, 'iot', false)];
    expect(off).toContainEqual({ op: 'unset', config: 'firewall', section: 'netui_dns_iot', options: ['enabled'] });
    stageOn(r, off);
    expect(r.current('firewall')!.netui_dns_iot!.enabled).toBeUndefined();
    expect(forceDnsOps(r.current('firewall')!, true)).toEqual([]);
  });

  it('keeps the zone’s redirect off while another network in it is filtered', () => {
    const r = router();
    r.configs.firewall!.cfg02dc81!.network = ['lan', 'iot'];
    r.configs.firewall!.cfg0fdc81!.network = [];
    stageOn(r, forceDnsOps(r.current('firewall')!, true));
    const [lan, iot] = read(r);
    stageOn(r, [...filterOps(lan!, 'family', ctx(r)), ...filterForceDnsOps(ctx(r).fw, 'lan', true)]);
    stageOn(r, [...filterOps(iot!, 'family', ctx(r)), ...filterForceDnsOps(ctx(r).fw, 'iot', true)]);
    expect(r.current('firewall')!.netui_dns_lan!.enabled).toBe('0');
    expect(filterForceDnsOps(ctx(r).fw, 'iot', false)).toEqual([]);
    // The last one in the zone: on again.
    stageOn(r, filterOps(read(r)[1]!, 'none', ctx(r)));
    expect(filterForceDnsOps(ctx(r).fw, 'lan', false)).toEqual([{ op: 'unset', config: 'firewall', section: 'netui_dns_lan', options: ['enabled'] }]);
  });

  it('never sends DNS from a VPN service zone to the router, whatever that zone forwards to', () => {
    const r = router();
    r.handle('uci', 'add', { config: 'firewall', type: 'zone', name: 'vpn_zone', values: { name: 'vpn', network: ['wgvpn'], input: 'REJECT', forward: 'REJECT', masq: '1' } });
    r.handle('uci', 'add', { config: 'firewall', type: 'forwarding', name: 'vpn_wan', values: { src: 'vpn', dest: 'wan' } });
    const network = { ...r.current('network')!, wgvpn: { '.name': 'wgvpn', '.type': 'interface', '.anonymous': false, '.index': 900, proto: 'wireguard' }, p: { '.name': 'p', '.type': 'wireguard_wgvpn', '.anonymous': true, '.index': 901, allowed_ips: ['0.0.0.0/0'] } } as never;
    const fw = r.current('firewall')!;
    expect(forceDnsZones(fw, network)).not.toContain('vpn');
    const ops = forceDnsOps(fw, true, undefined, network);
    expect(ops.some((o) => o.op === 'add' && o.values.src === 'vpn')).toBe(false);
  });

  it('cannot filter a network without DHCP', () => {
    const r = router();
    r.configs.dhcp!.iot!.ignore = '1';
    expect(read(r)[1]!.blocker).toMatch(/DHCP is off/);
  });
});
