import { describe, expect, it } from 'vitest';
import type { UciConfig, UciSection } from '../api/types';
import { FakeRouter, stageOn } from '../../test/fakeRouter';
import type { Client } from './clients';
import type { Subnet } from './network';
import {
  accessCaveats,
  accessGrid,
  dev,
  focusView,
  forwardGroups,
  INTERNET,
  isolationChecks,
  isTunnel,
  localNetworks,
  net,
  openingsLabel,
  parsePlace,
  pathBetween,
  placeKey,
  THE_ROUTER,
  type AccessContext,
} from './access';

type Row = [name: string, type: string, values: Record<string, string | string[]>];

/** A config back as rows, to build a variant of it. */
const rowsOf = (c: UciConfig): Row[] =>
  Object.values(c).map((s) => [s['.anonymous'] ? '@x' : s['.name'], s['.type'], Object.fromEntries(Object.entries(s).filter(([k]) => !k.startsWith('.')))] as Row);

function cfg(rows: Row[]): UciConfig {
  const out: UciConfig = {};
  rows.forEach(([name, type, values], i) => {
    const anon = name.startsWith('@');
    const id = anon ? `cfg${String(i).padStart(4, '0')}` : name;
    out[id] = { '.name': id, '.type': type, '.anonymous': anon, '.index': i, ...values } as UciSection;
  });
  return out;
}

// A home with a server network set up the way people often do it: its zone
// copied from the LAN's (input ACCEPT: the router's settings are open to it).
function serverHome(extra: Row[] = []): UciConfig {
  return cfg([
    ['@defaults', 'defaults', { input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' }],
    ['lan_zone', 'zone', { name: 'lan', network: ['lan'], input: 'ACCEPT', output: 'ACCEPT', forward: 'ACCEPT' }],
    ['wan_zone', 'zone', { name: 'wan', network: ['wan', 'wan6'], input: 'REJECT', output: 'ACCEPT', forward: 'DROP', masq: '1' }],
    ['srv_zone', 'zone', { name: 'servers', network: ['servers'], input: 'ACCEPT', output: 'ACCEPT', forward: 'REJECT' }],
    ['guest_zone', 'zone', { name: 'guest', network: ['guest'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' }],
    ['@forwarding', 'forwarding', { src: 'lan', dest: 'wan' }],
    ['lan_srv', 'forwarding', { src: 'lan', dest: 'servers' }],
    ['srv_wan', 'forwarding', { src: 'servers', dest: 'wan' }],
    ['guest_wan', 'forwarding', { src: 'guest', dest: 'wan' }],
    ['@rule', 'rule', { name: 'Allow-DHCP-Renew', src: 'wan', proto: 'udp', dest_port: '68', target: 'ACCEPT', family: 'ipv4' }],
    ['@rule', 'rule', { name: 'Allow-Ping', src: 'wan', proto: 'icmp', icmp_type: 'echo-request', family: 'ipv4', target: 'ACCEPT' }],
    ['@rule', 'rule', { name: 'Allow-guest-DHCP', src: 'guest', proto: 'udp', dest_port: '67-68', target: 'ACCEPT', family: 'ipv4' }],
    ['@rule', 'rule', { name: 'Allow-guest-DNS', src: 'guest', proto: ['tcp', 'udp'], dest_port: '53', target: 'ACCEPT' }],
    ['nas_backup', 'rule', { name: 'NAS backup', src: 'servers', dest: 'lan', src_mac: ['AA:00:00:00:00:02'], dest_ip: ['192.168.1.20'], proto: 'tcp', dest_port: '22', target: 'ACCEPT' }],
    ['boxes', 'rule', { name: 'Allow streaming boxes', src: 'guest', dest: 'servers', ipset: 'media_boxes', target: 'ACCEPT' }],
    ['fwd_web', 'redirect', { name: 'Media web', target: 'DNAT', src: 'wan', dest: 'servers', proto: 'tcp', src_dport: '443', dest_ip: '10.0.20.10' }],
    ['fwd_alt', 'redirect', { name: 'Media alt', target: 'DNAT', src: 'wan', dest: 'servers', proto: 'tcp', src_dport: '8080', dest_ip: '10.0.20.10', dest_port: '80' }],
    ['fwd_old', 'redirect', { name: 'Old NAS web', target: 'DNAT', src: 'wan', dest: 'servers', proto: 'tcp', src_dport: '8081', dest_ip: '10.0.20.11' }],
    ['fwd_dev', 'redirect', { name: 'Dev sites', target: 'DNAT', src: 'wan', dest: 'servers', proto: 'tcp', src_dport: '8080-8089', dest_ip: '10.0.20.10' }],
    ['fwd_rdp', 'redirect', { name: 'Desktop', target: 'DNAT', src: 'wan', dest: 'servers', proto: 'tcp', src_dport: '3389', dest_ip: '10.0.20.10' }],
    ...extra,
  ]);
}

const subnets: Subnet[] = [
  { network: 'lan', address: '192.168.1.0', prefix: 24, gateway: '192.168.1.1' },
  { network: 'servers', address: '10.0.20.0', prefix: 24, gateway: '10.0.20.1' },
  { network: 'guest', address: '10.0.30.0', prefix: 24, gateway: '10.0.30.1' },
];

const client = (mac: string, name: string, ip: string | undefined, network: string | undefined): Client => ({ mac, name, ip, network, randomMac: false });
const media = client('aa:00:00:00:00:01', 'Media server', '10.0.20.10', 'servers');
const nas = client('aa:00:00:00:00:02', 'NAS', '10.0.20.11', 'servers');
const laptop = client('aa:00:00:00:00:03', 'Laptop', '192.168.1.50', 'lan');
const backup = client('aa:00:00:00:00:04', 'Backup PC', '192.168.1.20', 'lan');
const phone = client('aa:00:00:00:00:05', 'Guest phone', '10.0.30.120', 'guest');
const away = client('aa:00:00:00:00:06', 'Tablet', undefined, undefined);
const clients = [media, nas, laptop, backup, phone, away];

const ctx = (fw: UciConfig = serverHome()): AccessContext => ({ fw, subnets, clients });

function applied(fw: UciConfig, ops: Parameters<typeof stageOn>[1]): UciConfig {
  return stageOn(new FakeRouter({ firewall: fw }), ops).firewall!;
}

describe('places', () => {
  it('round-trips through a key', () => {
    for (const p of [INTERNET, THE_ROUTER, net('lan'), dev('aa:00:00:00:00:01')]) expect(parsePlace(placeKey(p))).toEqual(p);
    expect(parsePlace('device:AA:00:00:00:00:01')).toEqual(dev('aa:00:00:00:00:01'));
    expect(parsePlace('nonsense')).toBeUndefined();
  });

  it('lists the local networks, not the uplinks', () => {
    expect(localNetworks(ctx())).toEqual(['lan', 'servers', 'guest']);
  });
});

describe('pathBetween', () => {
  it('opens the forwarded ports to the internet and nothing else', () => {
    const p = pathBetween(INTERNET, dev(media.mac), ctx());
    expect(p.level).toBe('some');
    expect(p.forwards.map((f) => f.name)).toEqual(['Media web', 'Media alt', 'Dev sites', 'Desktop']);
    // 443, 3389 and 8080-8089.
    expect(p.portCount).toBe(12);
    expect(p.label).toBe('12 ports');
    expect(p.risky).toEqual(['Remote desktop']);
    expect(p.why.map((w) => w.text)).toContain('Ports 8080 of "Dev sites" never applies: "Media alt" takes it first.'.replace('Ports 8080', 'Port 8080'));
    expect(p.why.map((w) => w.text)).toContain('Port 8081 of "Dev sites" never applies: "Old NAS web" takes it first.');
    expect(p.why.at(-1)?.text).toBe('Everything else from the internet is dropped by the firewall.');
  });

  it('names a few forwarded ports by their service', () => {
    const p = pathBetween(INTERNET, dev(nas.mac), ctx());
    expect(p).toMatchObject({ level: 'some', label: 'Port 8081', risky: [] });
  });

  it('keeps the internet out of a network nothing is forwarded to', () => {
    const p = pathBetween(INTERNET, net('guest'), ctx());
    expect(p.level).toBe('none');
    expect(p.label).toBe('Blocked');
  });

  it('ignores the WAN’s own DHCP replies and ping when asking whether the internet reaches the router', () => {
    expect(pathBetween(INTERNET, THE_ROUTER, ctx()).level).toBe('none');
    const wg = serverHome([['wg', 'rule', { name: 'WireGuard', src: 'wan', proto: 'udp', dest_port: '51820', target: 'ACCEPT' }]]);
    expect(pathBetween(INTERNET, THE_ROUTER, ctx(wg))).toMatchObject({ level: 'some', label: 'WireGuard' });
  });

  it('follows forwardings between networks', () => {
    expect(pathBetween(net('lan'), dev(media.mac), ctx()).level).toBe('all');
    expect(pathBetween(dev(media.mac), net('lan'), ctx())).toMatchObject({ level: 'none', label: 'Blocked', decided: 'policy' });
  });

  it('counts a rule for one device as an exception on the network', () => {
    expect(pathBetween(net('servers'), net('lan'), ctx())).toMatchObject({ level: 'some', label: '1 exception' });
    const p = pathBetween(dev(nas.mac), dev(backup.mac), ctx());
    expect(p).toMatchObject({ level: 'some', label: 'SSH' });
    expect(pathBetween(dev(nas.mac), dev(laptop.mac), ctx()).level).toBe('none');
  });

  it('reads the router’s incoming policy and the DNS/DHCP rules', () => {
    expect(pathBetween(net('servers'), THE_ROUTER, ctx())).toMatchObject({ level: 'all', label: 'Everything' });
    expect(pathBetween(net('guest'), THE_ROUTER, ctx())).toMatchObject({ level: 'some', label: 'DHCP, DNS' });
  });

  it('never calls a path blocked that a rule netui cannot read might open', () => {
    const p = pathBetween(net('guest'), net('servers'), ctx());
    expect(p.level).toBe('unknown');
    expect(p.label).toBe('Can’t tell');
    expect(p.unsure[0]?.text).toMatch(/address list media_boxes/);
  });

  it('puts devices on one network past the firewall', () => {
    expect(pathBetween(dev(media.mac), dev(nas.mac), ctx())).toMatchObject({ level: 'same', decided: 'same' });
  });

  it('cannot tell for a device without an address', () => {
    expect(pathBetween(net('lan'), dev(away.mac), ctx()).level).toBe('unknown');
    expect(pathBetween(dev(away.mac), INTERNET, ctx()).level).toBe('unknown');
  });

  it('notes include files netui does not read', () => {
    const inc = serverHome([['custom', 'include', { type: 'nftables', path: '/etc/nftables.d/10-cameras.nft' }]]);
    expect(pathBetween(net('lan'), INTERNET, ctx(inc)).unsure.map((u) => u.text)).toEqual([
      'The firewall loads /etc/nftables.d/10-cameras.nft, which netui does not read.',
    ]);
    const ours = serverHome([['netui_limits', 'include', { type: 'script', path: '/usr/share/netui/limits.sh' }]]);
    expect(pathBetween(net('lan'), INTERNET, ctx(ours)).unsure).toEqual([]);
  });

  it('takes the internet through a VPN service when the kill switch blocks the WAN', () => {
    const fw = cfg([
      ['@defaults', 'defaults', { input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' }],
      ['lan_zone', 'zone', { name: 'lan', network: ['lan'], input: 'ACCEPT', output: 'ACCEPT', forward: 'ACCEPT' }],
      ['wan_zone', 'zone', { name: 'wan', network: ['wan'], input: 'REJECT', output: 'ACCEPT', forward: 'DROP', masq: '1' }],
      ['vpn_zone', 'zone', { name: 'vpnclient', network: ['vpnclient'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT', masq: '1' }],
      ['@forwarding', 'forwarding', { src: 'lan', dest: 'wan' }],
      ['@forwarding', 'forwarding', { src: 'lan', dest: 'vpnclient' }],
      ['mark', 'rule', { name: 'netui: skip the VPN: mark sites (IPv4)', src: 'lan', dest: '*', ipset: 'netui_vpnskip4', proto: 'all', target: 'MARK', set_mark: '0x1000000/0x1000000' }],
      ['pass', 'rule', { name: 'netui: skip the VPN: addresses', src: 'lan', dest: 'wan', proto: 'all', target: 'ACCEPT', dest_ip: ['203.0.113.0/24'] }],
      ['pass4', 'rule', { name: 'netui: skip the VPN: sites (IPv4)', src: 'lan', dest: 'wan', proto: 'all', target: 'ACCEPT', ipset: 'netui_vpnskip4' }],
      ['kill', 'rule', { name: 'netui: VPN kill switch', src: 'lan', dest: 'wan', proto: 'all', target: 'REJECT' }],
    ]);
    const p = pathBetween(net('lan'), INTERNET, { fw, subnets: subnets.slice(0, 1), clients: [] });
    expect(p.level).toBe('all');
    expect(p.unsure).toEqual([]);
    expect(p.why[0]?.text).toMatch(/^Through VPN Service: /);
    // With a rule for every zone (an ad blocker's), both ways out are "some":
    // the mostly open one is the way out, not the kill switch's few sites.
    fw.blk = { '.name': 'blk', '.type': 'rule', '.anonymous': false, '.index': 1, src: 'lan', dest: '*', proto: 'tcp udp', dest_port: '853', target: 'REJECT' } as never;
    const q = pathBetween(net('lan'), INTERNET, { fw, subnets: subnets.slice(0, 1), clients: [] });
    expect(q).toMatchObject({ level: 'some', label: 'All but Encrypted DNS' });
  });
});

describe('labels', () => {
  it('names known services and lists a few ports', () => {
    expect(openingsLabel([{ proto: 'udp', ports: '67-68' }, { proto: 'tcp udp', ports: '53' }])).toBe('DHCP, DNS');
    expect(openingsLabel([{ proto: 'tcp', ports: '22 443' }])).toBe('SSH, Web');
    expect(openingsLabel([{ proto: 'tcp', ports: '9000' }])).toBe('Port 9000');
    expect(openingsLabel([{ proto: 'tcp', ports: '9000 9001 22' }])).toBe('SSH, Ports 9000, 9001');
    expect(openingsLabel([{ proto: 'tcp', ports: '27015-27030 9000 9001 9002 9003' }])).toBe('20 ports');
    expect(openingsLabel([{ proto: 'tcp', ports: '' }])).toBe('Every TCP port');
  });

  it('groups forwards by service', () => {
    const p = pathBetween(INTERNET, dev(media.mac), ctx());
    expect(forwardGroups(p.forwards).map((g) => [g.service, g.count, g.risky])).toEqual([
      ['Web', 11, false],
      ['Remote desktop', 1, true],
    ]);
  });
});

describe('focusView', () => {
  it('sums up a server', () => {
    const v = focusView(dev(media.mac), ctx());
    expect(v.summary.title).toBe('Open to the internet on 12 ports, can’t reach your other networks');
    expect(v.summary.facts.map((f) => f.text)).toEqual([
      'Open to the internet · 12 ports',
      'Remote desktop open to anyone',
      'Can’t reach 2 networks',
      'Router: everything it offers, settings included',
      '1 path not checked',
    ]);
    expect(v.incoming.map((r) => [r.title, r.sub, r.path.label])).toEqual([
      ['Internet', 'Anyone', '12 ports'],
      ['Other Servers devices', 'NAS', 'Not filtered'],
      ['LAN', '2 devices', 'Everything'],
      ['Guest', '1 device', 'Can’t tell'],
    ]);
    expect(v.outgoing.map((r) => [r.title, r.path.label])).toEqual([
      ['Internet', 'Everything'],
      ['This router', 'Everything'],
      ['Other Servers devices', 'Not filtered'],
      ['LAN', 'Blocked'],
      ['Guest', 'Blocked'],
    ]);
  });

  it('shows a network’s own devices reaching each other', () => {
    const v = focusView(net('servers'), ctx());
    expect(v.incoming.some((r) => r.path.level === 'same')).toBe(false);
    expect(v.outgoing.find((r) => r.path.level === 'same')).toMatchObject({ title: 'Each other', sub: '2 devices on Servers' });
    // The NAS's backup rule is an exception toward the LAN.
    expect(v.summary.title).toBe('Open to the internet on 12 ports, reaches 1 of 2 other networks');
  });
});

describe('accessGrid', () => {
  it('lays out every network both ways', () => {
    const g = accessGrid(ctx());
    expect(g.rows.map((r) => r.label)).toEqual(['LAN', 'Servers', 'Guest', 'Internet']);
    expect(g.cols.map((c) => c.label)).toEqual(['Internet', 'This router', 'LAN', 'Servers', 'Guest']);
    const cell = (r: number, c: number) => g.cell(g.rows[r]!, g.cols[c]!).label;
    expect(cell(0, 0)).toBe('Everything');
    expect(cell(1, 2)).toBe('1 exception');
    expect(cell(3, 3)).toBe('12 ports');
    expect(cell(0, 2)).toBe('Same network');
  });

  it('folds networks that read the same everywhere', () => {
    const rows: Row[] = [
      ['@defaults', 'defaults', { input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' }],
      ['lan_zone', 'zone', { name: 'lan', network: ['lan'], input: 'ACCEPT', output: 'ACCEPT', forward: 'ACCEPT' }],
      ['wan_zone', 'zone', { name: 'wan', network: ['wan'], input: 'REJECT', output: 'ACCEPT', forward: 'DROP', masq: '1' }],
      ['@forwarding', 'forwarding', { src: 'lan', dest: 'wan' }],
    ];
    const nets: Subnet[] = [subnets[0]!];
    for (let i = 1; i <= 8; i++) {
      rows.push([`z${i}`, 'zone', { name: `iot${i}`, network: [`iot${i}`], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' }]);
      rows.push([`f${i}`, 'forwarding', { src: `iot${i}`, dest: 'wan' }]);
      nets.push({ network: `iot${i}`, address: `10.1.${i}.0`, prefix: 24, gateway: `10.1.${i}.1` });
    }
    const c = { fw: cfg(rows), subnets: nets, clients: [] };
    const g = accessGrid(c);
    expect(g.rows.map((r) => r.label)).toEqual(['LAN', 'IoT1', 'Internet']);
    expect(g.rows[1]!.members).toHaveLength(8);
    expect(g.folded).toBe(7);
    expect(g.cell(g.rows[1]!, g.cols[3]!).label).toBe('Kept apart');
    // Unfolding one keeps the rest together.
    expect(accessGrid(c, { unfold: ['iot3'] }).rows.map((r) => r.label)).toEqual(['LAN', 'IoT1', 'IoT3', 'Internet']);
    // Few networks: nothing folds.
    expect(accessGrid(c, { foldAbove: 20 }).folded).toBe(0);
  });
});

describe('isolationChecks', () => {
  it('finds the open router and offers DNS and DHCP only', () => {
    const c = ctx();
    // The LAN counts as trusted only once someone said so.
    expect(isolationChecks('servers', 'servers', c).map((k) => k.id)).toEqual(['others', 'router', 'inbound', 'no-trusted', 'peers']);
    // (The browser is on the LAN: closing the router to Servers cannot cut it off.)
    const checks = isolationChecks('servers', 'servers', { ...c, uiZone: 'lan' }, { purposes: { lan: 'trusted' } });
    expect(checks[0]!.title).toBe('Servers can start connections to part of LAN');
    expect(checks.map((k) => [k.id, k.status])).toEqual([
      // An exception is an opening: stated, not passed.
      ['trusted', 'info'],
      ['others', 'ok'],
      ['router', 'warn'],
      ['inbound', 'warn'],
      ['manage-lan', 'ok'],
      ['peers', 'info'],
    ]);
    expect(checks[0]!.detail).toBe('Blocked except what you allowed: LAN: 1 exception.');
    expect(checks[3]!.detail).toMatch(/Remote desktop is open to anyone/);

    const fix = checks.find((k) => k.id === 'router')!.fix!;
    expect(fix.label).toBe('Allow Only DNS and DHCP');
    const after = ctx(applied(c.fw, fix.ops));
    expect(pathBetween(net('servers'), THE_ROUTER, after)).toMatchObject({ level: 'some', label: 'DHCP, DNS' });
    expect(isolationChecks('servers', 'servers', after).find((k) => k.id === 'router')!.status).toBe('ok');
  });

  it('never offers to close the router to the network this browser is on', () => {
    const k = isolationChecks('servers', 'servers', { ...ctx(), uiZone: 'servers' }).find((x) => x.id === 'router')!;
    expect(k.status).toBe('warn');
    expect(k.fix).toBeUndefined();
    expect(k.detail).toMatch(/You are connected through this zone/);
  });

  it('wants cameras off the internet and can take them off', () => {
    const c = ctx();
    const checks = isolationChecks('guest', 'local', c);
    const inet = checks.find((k) => k.id === 'internet')!;
    expect(inet).toMatchObject({ status: 'warn', expected: { should: 'Blocked', is: 'Everything' } });
    const after = ctx(applied(c.fw, inet.fix!.ops));
    expect(pathBetween(net('guest'), INTERNET, after).level).toBe('none');
  });

  it('flags a network that reaches a trusted one, and blocks it in one click', () => {
    const open = serverHome([['srv_lan', 'forwarding', { src: 'servers', dest: 'lan' }]]);
    const k = isolationChecks('servers', 'servers', ctx(open), { purposes: { lan: 'trusted' } }).find((x) => x.id === 'trusted')!;
    expect(k).toMatchObject({ status: 'warn', title: 'Servers can start connections to LAN' });
    expect(k.fix!.label).toBe('Block Servers → LAN');
    const after = ctx(applied(open, k.fix!.ops));
    expect(pathBetween(net('servers'), net('lan'), after).level).toBe('some');
  });

  it('cannot split two networks that share a zone in one click', () => {
    const shared = serverHome();
    (shared.lan_zone as UciSection).network = ['lan', 'servers'];
    delete shared.srv_zone;
    const k = isolationChecks('servers', 'servers', ctx(shared), { purposes: { lan: 'trusted' } }).find((x) => x.id === 'trusted')!;
    expect(k.status).toBe('warn');
    expect(k.fix).toBeUndefined();
    expect(k.detail).toMatch(/share a firewall zone/);
  });
});

describe('WiFi client isolation', () => {
  const wireless = cfg([
    ['radio0', 'wifi-device', { band: '5g' }],
    ['radio1', 'wifi-device', { band: '2g' }],
    ['g5', 'wifi-iface', { device: 'radio0', mode: 'ap', ssid: 'Guests', network: 'guest', isolate: '1' }],
    ['g2', 'wifi-iface', { device: 'radio1', mode: 'ap', ssid: 'Guests', network: 'guest', isolate: '1' }],
    ['h5', 'wifi-iface', { device: 'radio0', mode: 'ap', ssid: 'Home', network: 'lan' }],
  ]);
  const wifi = (ssid: string, band: string, ap?: string): Client['wireless'] => ({
    ifname: 'phy0-ap0',
    ssid,
    band,
    signal: -50,
    rxRate: 100,
    txRate: 100,
    ...(ap ? { ap: { mac: ap, name: 'Office AP' } } : {}),
  });
  const guest = (n: number, extra: Partial<Client>): Client => ({ ...client(`bb:00:00:00:00:0${n}`, `guest-${n}`, `10.0.30.${10 + n}`, 'guest'), ...extra });
  const a = guest(1, { wireless: wifi('Guests', '5 GHz') });
  const b = guest(2, { wireless: wifi('Guests', '5 GHz') });
  const c = guest(3, { wireless: wifi('Guests', '2.4 GHz') });
  const d = guest(4, {});
  const e = guest(5, { wireless: wifi('Guests', '5 GHz', 'cc:00:00:00:00:01') });
  const wctx = (w: UciConfig = wireless): AccessContext => ({ fw: serverHome(), subnets, clients: [a, b, c, d, e, laptop], wireless: w });

  it('keeps devices on the same isolated WiFi interface apart, nobody else', () => {
    expect(pathBetween(dev(a.mac), dev(b.mac), wctx())).toMatchObject({ level: 'none', label: 'Kept apart' });
    expect(pathBetween(dev(a.mac), dev(b.mac), wctx()).why[0]!.text).toBe('Both are on Guest. WiFi isolation on Guests (5 GHz) keeps devices on it apart.');
    // The other band, a wired device and another access point's WiFi still reach it.
    for (const x of [c, d, e]) expect(pathBetween(dev(a.mac), dev(x.mac), wctx()).level).toBe('same');
  });

  it('counts the neighbors a device can still reach', () => {
    const v = focusView(dev(a.mac), wctx());
    const row = v.outgoing.find((r) => r.peers)!;
    expect(row).toMatchObject({ title: 'Other Guest devices', path: { level: 'some', label: '3 of 4 devices' } });
    expect(row.path.why[1]!.text).toBe("WiFi isolation on Guests (5 GHz) keeps devices on it apart. guest-1 and guest-2 can't reach each other; the other 3 can.");
    // Without isolation they all reach it.
    const off = cfg([['g5', 'wifi-iface', { device: 'radio0', mode: 'ap', ssid: 'Guests', network: 'guest' }]]);
    expect(focusView(dev(a.mac), wctx(off)).outgoing.find((r) => r.peers)!.path.label).toBe('Not filtered');
  });

  it('says so for the network and in the grid and the checks', () => {
    const v = focusView(net('guest'), wctx());
    expect(v.outgoing.find((r) => r.peers)!.path).toMatchObject({ level: 'some', label: 'Partly' });
    const g = accessGrid(wctx());
    const row = g.rows.find((r) => r.label === 'Guest')!;
    expect(g.cell(row, g.cols.find((c) => c.label === 'Guest')!).label).toBe('WiFi kept apart');
    expect(g.cell(g.rows[0]!, g.cols.find((c) => c.label === 'LAN')!).label).toBe('Same network');
    const peers = isolationChecks('guest', 'guests', wctx()).find((k) => k.id === 'peers')!;
    expect(peers.title).toBe('Devices on Guest can partly reach each other');
    expect(peers.detail).toMatch(/WiFi isolation is on for Guests/);
  });

  it('keeps two bridge-isolated WiFi networks apart on one router', () => {
    const w = cfg([
      ['radio0', 'wifi-device', { band: '5g' }],
      ['radio1', 'wifi-device', { band: '2g' }],
      ['g5', 'wifi-iface', { device: 'radio0', mode: 'ap', ssid: 'Guests', network: 'guest', bridge_isolate: '1' }],
      ['g2', 'wifi-iface', { device: 'radio1', mode: 'ap', ssid: 'Guests', network: 'guest', bridge_isolate: '1' }],
    ]);
    expect(pathBetween(dev(a.mac), dev(c.mac), wctx(w)).level).toBe('none');
    expect(pathBetween(dev(a.mac), dev(d.mac), wctx(w)).level).toBe('same');
  });
});

// Each of these was wrong before a packet test against the real fw4 (scripts/test-fw.sh)
// or a reading of its source said so.
describe('what fw4 really does', () => {
  const base: Row[] = [
    ['@defaults', 'defaults', { input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' }],
    ['lan_zone', 'zone', { name: 'lan', network: ['lan'], input: 'ACCEPT', output: 'ACCEPT', forward: 'ACCEPT' }],
    ['wan_zone', 'zone', { name: 'wan', network: ['wan'], input: 'REJECT', output: 'ACCEPT', forward: 'DROP', masq: '1' }],
    ['srv_zone', 'zone', { name: 'servers', network: ['servers'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' }],
    ['guest_zone', 'zone', { name: 'guest', network: ['guest'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' }],
    ['@forwarding', 'forwarding', { src: 'lan', dest: 'wan' }],
    ['@forwarding', 'forwarding', { src: 'guest', dest: 'wan' }],
  ];
  const with_ = (...extra: Row[]): AccessContext => ctx(cfg([...base, ...extra]));
  const r = (name: string, values: Record<string, string | string[]>): Row => [name, 'rule', { name, ...values }];

  it('reads rules for any zone before a zone\'s own, whatever the config order', () => {
    const c = with_(r('lan_in', { src: 'lan', dest: 'servers', target: 'ACCEPT' }), r('nobody', { src: '*', dest: 'servers', target: 'REJECT' }));
    expect(pathBetween(net('lan'), net('servers'), c).level).toBe('none');
    const d = with_(r('guest_out', { src: 'guest', dest: 'servers', target: 'REJECT' }), r('everyone', { src: '*', dest: 'servers', target: 'ACCEPT' }));
    expect(pathBetween(net('guest'), net('servers'), d).level).toBe('all');
  });

  it('counts a rule to one of the router\'s addresses, and a forward to it', () => {
    const c = with_(r('admin', { src: 'guest', dest_ip: ['10.0.30.1'], proto: 'tcp', dest_port: '443', target: 'ACCEPT' }));
    expect(pathBetween(net('guest'), THE_ROUTER, c).level).toBe('some');
    const f = with_(['fw', 'redirect', { name: 'Admin', target: 'DNAT', src: 'wan', proto: 'tcp', src_dport: '8443', dest_ip: '192.168.1.1', dest_port: '443' }]);
    expect(pathBetween(INTERNET, THE_ROUTER, f)).toMatchObject({ level: 'some', label: 'Web (8443)' });
    expect(pathBetween(INTERNET, net('lan'), f).level).toBe('none');
  });

  it('sees a port forward from a local network, and one a rule blocks on the way in', () => {
    const c = with_(['lf', 'redirect', { name: 'Printer', target: 'DNAT', src: 'guest', proto: 'tcp', src_dport: '9100', dest_ip: '192.168.1.50' }]);
    expect(pathBetween(net('guest'), dev(laptop.mac), c)).toMatchObject({ level: 'some', label: 'Printing forwarded' });
    const b = with_(
      r('no_web', { src: 'wan', dest: 'servers', proto: 'tcp', dest_port: '443', target: 'REJECT' }),
      ['fw', 'redirect', { name: 'Web', target: 'DNAT', src: 'wan', dest: 'servers', proto: 'tcp', src_dport: '443', dest_ip: '10.0.20.10' }],
    );
    const p = pathBetween(INTERNET, dev(media.mac), b);
    expect(p.level).toBe('none');
    expect(p.forwards[0]!.blocked).toBe('all');
    expect(p.why.map((w) => w.text)).toContain('"Web" does not work: a traffic rule blocks that port on the way in.');
  });

  it('follows forwardings for any zone and within a zone', () => {
    expect(pathBetween(net('guest'), net('servers'), with_(['f', 'forwarding', { src: 'guest', dest: '*' }])).level).toBe('all');
    expect(pathBetween(INTERNET, net('servers'), with_(['f', 'forwarding', { src: '*', dest: 'servers' }])).level).toBe('all');
    const v6 = pathBetween(net('guest'), net('servers'), with_(['f', 'forwarding', { src: 'guest', dest: 'servers', family: 'ipv6' }]));
    expect(v6).toMatchObject({ level: 'some', label: 'Everything (IPv6)' });
  });

  it('takes fw4\'s spellings: protocols, MACs, negations, prefixes', () => {
    const c = with_(
      r('a', { src: 'guest', dest: 'lan', proto: 'tcpudp', dest_port: '445', target: 'ACC' }),
      r('b', { src: 'servers', dest: 'lan', src_mac: ['AA-00-00-00-00-01'], proto: '6', dest_port: '22', target: 'ACCEPT' }),
      r('c', { src: 'servers', dest: 'guest', src_mac: ['!aa:00:00:00:00:01'], target: 'ACCEPT' }),
    );
    expect(pathBetween(net('guest'), net('lan'), c)).toMatchObject({ level: 'some', label: 'File sharing' });
    expect(pathBetween(dev(media.mac), net('lan'), c)).toMatchObject({ level: 'some', label: 'SSH' });
    expect(pathBetween(dev(media.mac), net('guest'), c).level).toBe('none');
    expect(pathBetween(dev(nas.mac), net('guest'), c).level).toBe('all');
  });

  it('does not call IPv6 blocked by a rule for an IPv4 address, nor apply a rule without a target', () => {
    const c = with_(r('home', { src: 'lan', dest: 'wan', src_ip: ['192.168.1.50'], target: 'REJECT' }), r('nothing', { src: 'guest', dest: 'wan' }));
    expect(pathBetween(dev(laptop.mac), INTERNET, c)).toMatchObject({ level: 'some', label: 'Everything (IPv6)' });
    expect(pathBetween(net('guest'), INTERNET, c).level).toBe('all');
  });

  it('treats a zone switched off as no zone: the defaults decide', () => {
    const off = cfg([...base]);
    (off.guest_zone as UciSection).enabled = '0';
    expect(pathBetween(net('guest'), INTERNET, ctx(off))).toMatchObject({ level: 'none', decided: 'policy' });
    (off[Object.keys(off)[0]!] as UciSection).forward = 'ACCEPT';
    expect(pathBetween(net('guest'), net('lan'), ctx(off)).level).toBe('all');
  });

  it('leaves a blocked device its router and its own network', () => {
    const c = with_(r('netui: block Laptop', { src: '*', dest: '*', src_mac: ['AA:00:00:00:00:03'], target: 'REJECT' }));
    expect(pathBetween(dev(laptop.mac), INTERNET, c).level).toBe('none');
    expect(pathBetween(dev(laptop.mac), THE_ROUTER, c).level).toBe('all');
    expect(pathBetween(dev(laptop.mac), dev(backup.mac), c).level).toBe('same');
  });

  it('routes a tunnel network\'s devices through its zone instead of calling them one network', () => {
    const c: AccessContext = {
      ...with_(['wg_zone', 'zone', { name: 'vpn', network: ['wg0'], input: 'ACCEPT', output: 'ACCEPT', forward: 'REJECT' }], ['@forwarding', 'forwarding', { src: 'vpn', dest: 'lan' }]),
      network: cfg([['wg0', 'interface', { proto: 'wireguard' }]]),
    };
    expect(pathBetween(net('wg0'), net('wg0'), c)).toMatchObject({ level: 'none', label: 'Blocked' });
    const g = accessGrid(c);
    const wg = g.rows.find((x) => x.label === 'wg0')!;
    expect(g.cell(wg, g.cols.find((x) => x.label === 'wg0')!).label).toBe('Blocked');
    expect(focusView(net('lan'), c).incoming.find((x) => x.title === 'wg0')).toMatchObject({ sub: 'Remote devices (a tunnel)', path: { level: 'all' } });
  });

  it('shows a zone that matches by device as a place of its own', () => {
    const c = with_(['tun_zone', 'zone', { name: 'ovpn', device: ['tun0'], input: 'ACCEPT', output: 'ACCEPT', forward: 'REJECT' }], ['@forwarding', 'forwarding', { src: 'ovpn', dest: 'lan' }]);
    const row = focusView(net('lan'), c).incoming.find((x) => x.title === 'Zone ovpn')!;
    expect(row).toMatchObject({ sub: 'Not one of your networks', path: { level: 'all' } });
  });
});

describe('outside the firewall config', () => {
  it('counts ports a device opened itself, and says UPnP can open more', () => {
    const c: AccessContext = { ...ctx(), outside: { upnp: { networks: ['lan'], mappings: [{ proto: 'udp', external: '3074', internal: '3074', ip: '192.168.1.50', name: 'console' }] } } };
    const v = focusView(dev(laptop.mac), c);
    expect(v.incoming[0]!.path).toMatchObject({ level: 'some', label: 'Port 3074' });
    expect(v.summary.facts.map((f) => f.text)).toContain('UPnP on: devices here can open ports themselves');
    expect(focusView(dev(backup.mac), c).summary.title).toMatch(/^No ports forwarded from the internet/);
    expect(isolationChecks('lan', 'trusted', c).find((k) => k.id === 'inbound')!.detail).toMatch(/opened on a device's request \(UPnP\)/);
  });

  it('holds a paused device\'s traffic through the router, not on its own network', () => {
    const c: AccessContext = { ...ctx(), outside: { paused: { [laptop.mac]: 'Sam\'s devices are paused (People).' } } };
    expect(pathBetween(dev(laptop.mac), INTERNET, c)).toMatchObject({ level: 'none', label: 'Paused' });
    expect(pathBetween(net('lan'), dev(laptop.mac), c).level).toBe('same');
    expect(pathBetween(dev(laptop.mac), THE_ROUTER, c).level).toBe('all');
    expect(focusView(dev(laptop.mac), c).summary.title).toMatch(/^Paused: nothing passes the router right now/);
  });

  it('never calls a network closed to the internet while a tunnel runs, nor passes checks with unread rules', () => {
    const t: AccessContext = { ...ctx(), outside: { tunnel: true } };
    expect(focusView(net('guest'), t).summary.title).toMatch(/^No ports forwarded from the internet/);
    expect(isolationChecks('guest', 'guests', t).find((k) => k.id === 'inbound')!.status).toBe('info');
    const inc = ctx(serverHome([['custom', 'include', { type: 'nftables', path: '/etc/custom.nft' }]]));
    expect(isolationChecks('guest', 'guests', inc).filter((k) => k.status === 'ok')).toEqual([]);
    // A script include fw4 itself ignores does not count.
    const ignored = ctx(serverHome([['old', 'include', { path: '/etc/firewall.user' }]]));
    expect(pathBetween(net('lan'), INTERNET, ignored).unsure).toEqual([]);
  });

  it('puts a device with a leg in another network on that network too', () => {
    const multi: Client = { ...nas, otherAddresses: [{ ip: '10.0.30.5', network: 'guest' }] };
    const c: AccessContext = { fw: serverHome(), subnets, clients: [media, multi, laptop, backup, phone] };
    expect(pathBetween(dev(phone.mac), dev(multi.mac), c)).toMatchObject({ level: 'same' });
  });

  it('says what a stock rule from the internet is: IPv6 only, not a port forward', () => {
    const c = ctx(serverHome([['isakmp', 'rule', { name: 'Allow-ISAKMP', src: 'wan', dest: 'lan', proto: 'udp', dest_port: '500', target: 'ACCEPT' }]]));
    const v = focusView(net('lan'), c);
    expect(v.summary.title).toMatch(/^No port forwards; a rule opens IPsec over IPv6/);
    expect(isolationChecks('lan', 'trusted', c).find((k) => k.id === 'inbound')).toMatchObject({ status: 'info' });
  });
});

describe('more purposes', () => {
  it('Work: closed both ways, and can close the way in', () => {
    const c = ctx();
    const k = isolationChecks('servers', 'work', c).find((x) => x.id === 'inbound-local')!;
    expect(k).toMatchObject({ status: 'warn', title: 'LAN can reach Servers' });
    expect(k.fix!.label).toBe('Block LAN → Servers');
    const after = ctx(applied(c.fw, k.fix!.ops));
    // The LAN is closed now; the guests' rule with an address list keeps it from passing.
    const then = isolationChecks('servers', 'work', after).find((x) => x.id === 'inbound-local')!;
    expect(then).toMatchObject({ status: 'info', title: 'None of your other networks can reach Servers' });
    expect(then.detail).toMatch(/Not checked for Guest/);
  });

  it('Kids: wants the family filter and says what a DNS filter cannot stop', () => {
    const none: AccessContext = { ...ctx(), dhcp: cfg([['guest', 'dhcp', { interface: 'guest' }]]) };
    expect(isolationChecks('guest', 'kids', none).find((x) => x.id === 'filter')).toMatchObject({ status: 'warn', tab: 'filtering' });
    const on: AccessContext = {
      ...ctx(serverHome([['flt', 'rule', { name: 'netui: filter guest', src: 'guest', dest: 'wan', proto: ['tcp', 'udp'], dest_port: '53', dest_ip: ['!1.1.1.3', '!1.0.0.3'], target: 'REJECT' }]])),
      dhcp: cfg([['guest', 'dhcp', { interface: 'guest', dhcp_option: ['6,1.1.1.3,1.0.0.3'] }]]),
    };
    const checks = isolationChecks('guest', 'kids', on);
    expect(checks.find((x) => x.id === 'filter')!.status).toBe('ok');
    expect(checks.map((x) => x.id)).toContain('filter-limits');
    // Lookups through a VPN tunnel: the provider may answer them itself.
    const tunneled: AccessContext = {
      ...on,
      fw: cfg([...rowsOf(on.fw), ['vpn_zone', 'zone', { name: 'vpnclient', network: ['vpnclient'], input: 'REJECT', forward: 'REJECT', masq: '1' }], ['guest_vpn', 'forwarding', { src: 'guest', dest: 'vpnclient' }], ['flt_vpn', 'rule', { name: 'netui: filter guest', src: 'guest', dest: 'vpnclient', proto: ['tcp', 'udp'], dest_port: '53', dest_ip: ['!1.1.1.3', '!1.0.0.3'], target: 'REJECT' }]]),
      network: cfg([['vpnclient', 'interface', { proto: 'wireguard' }], ['p', 'wireguard_vpnclient', { allowed_ips: ['0.0.0.0/0'] }]]),
    };
    const t = isolationChecks('guest', 'kids', tunneled).find((x) => x.id === 'filter')!;
    expect(t.status).toBe('info');
    expect(t.detail).toMatch(/Through VPN Service, the provider may answer DNS itself.*add 1\.1\.1\.3 and 1\.0\.0\.3 to the VPN’s Skip the VPN list/);
    // Ad blocking forcing DNS for guest: the router answers every lookup, past the filter.
    const forcers = { adblock: { config: { '.name': 'config', '.type': 'adblock-fast', '.anonymous': false, '.index': 0, enabled: '1', force_dns_interface: ['guest'] } } } as never;
    expect(isolationChecks('guest', 'kids', { ...on, forcers }).find((x) => x.id === 'filter')).toMatchObject({
      status: 'warn',
      title: 'Ad blocking sends Guest’s DNS to the router',
      tab: 'filtering',
    });
    // A VPN service set up since: other DNS servers are still open through it.
    const vpn: AccessContext = {
      ...on,
      fw: cfg([
        ...rowsOf(on.fw),
        ['vpn_zone', 'zone', { name: 'vpnclient', network: ['vpnclient'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT', masq: '1' }],
        ['guest_vpn', 'forwarding', { src: 'guest', dest: 'vpnclient' }],
      ]),
    };
    expect(isolationChecks('guest', 'kids', vpn).find((x) => x.id === 'filter')).toMatchObject({
      status: 'warn',
      title: 'The content filter does not cover every way out',
      detail: 'DNS to any other server still passes through VPN Service. Use Repair under Ad Blocking & Filtering.',
    });
    // Without the DHCP settings nothing is claimed.
    expect(isolationChecks('guest', 'kids', ctx()).find((x) => x.id === 'filter')!.status).toBe('info');
  });

  it('No internet: trusted networks must still reach it', () => {
    const checks = isolationChecks('guest', 'local', ctx(), { purposes: { lan: 'trusted' } });
    expect(checks.find((x) => x.id === 'manage-lan')).toMatchObject({ status: 'warn', fix: { label: 'Allow LAN → Guest' } });
  });

  it('Remote access: says what someone on the VPN gets', () => {
    const c: AccessContext = {
      ...ctx(serverHome([['wg_zone', 'zone', { name: 'vpn', network: ['wg0'], input: 'ACCEPT', output: 'ACCEPT', forward: 'REJECT' }], ['wg_lan', 'forwarding', { src: 'vpn', dest: 'lan' }]])),
      network: cfg([['wg0', 'interface', { proto: 'wireguard' }]]),
    };
    expect(isTunnel('wg0', c)).toBe(true);
    expect(isTunnel('lan', c)).toBe(false);
    const checks = isolationChecks('wg0', 'remote', c, { purposes: { lan: 'trusted' } });
    expect(checks.map((k) => [k.id, k.status, k.title])).toEqual([
      ['reach-lan', 'ok', 'Remote devices reach LAN'],
      ['others', 'ok', 'Remote devices reach nothing beyond that'],
      ['peers-remote', 'info', 'Remote devices cannot reach each other'],
      ['router', 'info', "Remote devices can open this router's settings"],
      ['internet', 'info', 'Remote devices cannot use your internet connection'],
    ]);
  });
});

// From the security review of the map and its one-click fixes.
describe('fixes and claims that must not overreach', () => {
  const shared = (): UciConfig =>
    cfg([
      ['@defaults', 'defaults', { input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' }],
      ['lan_zone', 'zone', { name: 'lan', network: ['lan', 'servers'], input: 'ACCEPT', output: 'ACCEPT', forward: 'REJECT' }],
      ['wan_zone', 'zone', { name: 'wan', network: ['wan'], input: 'REJECT', output: 'ACCEPT', forward: 'DROP', masq: '1' }],
      ['guest_zone', 'zone', { name: 'guest', network: ['guest'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' }],
      ['@forwarding', 'forwarding', { src: 'lan', dest: 'wan' }],
    ]);

  it('offers no one-click fix that would change more networks than it names', () => {
    // "Allow LAN -> Guest" would be a forwarding from the zone LAN shares with Servers.
    const k = isolationChecks('guest', 'local', ctx(shared()), { purposes: { lan: 'trusted' } }).find((x) => x.id === 'manage-lan')!;
    expect(k.status).toBe('warn');
    expect(k.fix).toBeUndefined();
    // And closing the router to a zone only when netui knows the browser is elsewhere.
    expect(isolationChecks('servers', 'servers', ctx()).find((x) => x.id === 'router')!.fix).toBeUndefined();
    expect(isolationChecks('servers', 'servers', { ...ctx(), uiZone: 'lan' }).find((x) => x.id === 'router')!.fix!.label).toBe('Allow Only DNS and DHCP');
  });

  it('passes no check while the thing it names is open', () => {
    const c = ctx(serverHome([['adm', 'rule', { name: 'guest admin', src: 'guest', proto: 'tcp', dest_port: '22 80 443', target: 'ACCEPT' }], ['tcp', 'rule', { name: 'guest tcp', src: 'guest', dest: 'lan', proto: 'tcp', target: 'ACCEPT' }]]));
    const checks = isolationChecks('guest', 'guests', c);
    expect(checks.find((x) => x.id === 'router')).toMatchObject({ status: 'warn', title: 'Guest can use more than DNS and DHCP on this router' });
    expect(checks.find((x) => x.id === 'others')!.status).not.toBe('ok');
    expect(checks.filter((x) => x.status === 'ok').map((x) => x.id)).toEqual(['inbound', 'internet']);
  });

  it('blocks a forwarded range only where a rule blocks it', () => {
    const c = ctx(
      serverHome([
        ['ends', 'rule', { name: 'ends', src: 'wan', dest: 'servers', proto: 'tcp', dest_port: '8000 8100', target: 'REJECT' }],
        ['rng', 'redirect', { name: 'Range', target: 'DNAT', src: 'wan', dest: 'servers', proto: 'tcp', src_dport: '8000-8100', dest_ip: '10.0.20.11' }],
      ]),
    );
    const f = pathBetween(INTERNET, dev(nas.mac), c).forwards.find((x) => x.name === 'Range')!;
    expect(f.blocked).toBe('8000 8100');
    expect(pathBetween(INTERNET, dev(nas.mac), c).level).toBe('some');
  });

  it('keeps devices on two radios of one WiFi name together, and a device on a foreign WiFi unplaced', () => {
    const wireless = cfg([
      ['radio0', 'wifi-device', { band: '5g' }],
      ['radio2', 'wifi-device', { band: '5g' }],
      ['a', 'wifi-iface', { device: 'radio0', mode: 'ap', ssid: 'Guests', network: 'guest', isolate: '1' }],
      ['b', 'wifi-iface', { device: 'radio2', mode: 'ap', ssid: 'Guests', network: 'guest', isolate: '1' }],
    ]);
    const on = (ifname: string, n: number, network = 'guest', ip = `10.0.30.${20 + n}`): Client => ({
      ...client(`bb:00:00:00:01:0${n}`, `g${n}`, ip, network),
      wireless: { ifname, ssid: 'Guests', band: '5 GHz', signal: -50, rxRate: 1, txRate: 1 },
    });
    const [x, y, z] = [on('phy0-ap0', 1), on('phy2-ap0', 2), on('phy0-ap0', 3)];
    const stray = on('phy0-ap0', 4, 'lan', '192.168.1.77');
    const c: AccessContext = { fw: serverHome(), subnets, clients: [x, y, z, stray, laptop], wireless };
    expect(pathBetween(dev(x.mac), dev(y.mac), c).level).toBe('same');
    expect(pathBetween(dev(x.mac), dev(z.mac), c).level).toBe('none');
    // Its address says LAN, its WiFi says Guest: no claim either way.
    expect(pathBetween(dev(stray.mac), INTERNET, c)).toMatchObject({ level: 'unknown' });
    expect(pathBetween(net('guest'), dev(stray.mac), c).level).toBe('unknown');
  });

  it('takes a zone with the default route for the internet, and keeps a lone "…6" network on the map', () => {
    const fw = cfg([
      ['@defaults', 'defaults', { input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' }],
      ['lan_zone', 'zone', { name: 'lan', network: ['lan'], input: 'ACCEPT', output: 'ACCEPT', forward: 'ACCEPT' }],
      ['wan_zone', 'zone', { name: 'wan', network: ['wan'], input: 'REJECT', output: 'ACCEPT', forward: 'DROP', masq: '1' }],
      ['v6_zone', 'zone', { name: 'fiber6', network: ['wan6'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' }],
      ['@forwarding', 'forwarding', { src: 'lan', dest: 'wan' }],
      ['@forwarding', 'forwarding', { src: 'fiber6', dest: 'lan' }],
    ]);
    const base: AccessContext = { fw, subnets: subnets.slice(0, 1), clients: [] };
    // Unknown as an uplink: at least it is on the map, reaching the LAN.
    expect(localNetworks(base)).toEqual(['lan', 'wan6']);
    // With its default route known, it is the internet, and the LAN is open to it.
    const routed: AccessContext = { ...base, uplinkNetworks: ['wan', 'wan6'] };
    expect(localNetworks(routed)).toEqual(['lan']);
    expect(pathBetween(INTERNET, net('lan'), routed).level).toBe('all');
  });
});

// netui.services firewall, recorded on the bench gateway: adblock-fast hands
// fw4 a DNS redirect and a rule rejecting DNS over TLS from the LAN; Tailscale
// keeps iptables-nft tables; miniupnpd's include files are in place.
import gatewayExtras from '../../test/fixtures/ubus/dl-wrx36/plain/netui.services.firewall.json';
import type { FirewallExtras } from '../api/types';

describe('what the firewall applies besides its config', () => {
  const extras = gatewayExtras as unknown as FirewallExtras;

  it('counts the rules and redirects services add, before the config\'s own', () => {
    const c: AccessContext = { ...ctx(), extras };
    const p = pathBetween(net('lan'), INTERNET, c);
    expect(p).toMatchObject({ level: 'some', label: 'All but Encrypted DNS' });
    expect(p.why.map((w) => w.text)).toContain('A rule adblock-fast adds: blocks Encrypted DNS.');
    expect(p.why.map((w) => w.text)).toContain('A redirect adblock-fast adds: port 53 to any address goes to this router instead.');
    // Rules a service adds are changed in that service: no button to Traffic Rules.
    expect(p.why.find((w) => w.text.startsWith('A rule adblock-fast adds'))!.tab).toBeUndefined();
    // Other networks are untouched by it.
    expect(pathBetween(net('guest'), INTERNET, c).level).toBe('all');
  });

  it('names other programs\' tables without doubting the checks, and doubts them for a redirecting one', () => {
    const c: AccessContext = { ...ctx(), extras };
    expect(accessCaveats(c).some((n) => /ip filter, ip nat/.test(n) && /nothing they accept gets past this firewall/.test(n))).toBe(true);
    expect(pathBetween(net('guest'), INTERNET, c).unsure).toEqual([]);
    const nat: FirewallExtras = { ...extras, tables: [{ family: 'ip', name: 'vpnd', rules: 1, chains: [{ name: 'pre', type: 'nat', hook: 'prerouting', prio: -100, policy: 'accept', rules: 1 }] }] };
    const d: AccessContext = { ...ctx(), extras: nat };
    expect(pathBetween(net('guest'), INTERNET, d).unsure.map((u) => u.text)).toEqual(['The nftables table ip vpnd (kept by another program) can redirect connections (pre): netui does not read it.']);
    expect(isolationChecks('guest', 'guests', d).filter((k) => k.status === 'ok')).toEqual([]);
  });

  it('doubts everything when an included file holds rules, and says when nothing could be read', () => {
    const files: FirewallExtras = { ...extras, files: [...extras.files, { path: '/etc/nftables.d/20-mine.nft', lines: 4 }] };
    expect(pathBetween(net('guest'), INTERNET, { ...ctx(), extras: files }).unsure.map((u) => u.text)).toEqual([
      'The firewall loads /etc/nftables.d/20-mine.nft (4 lines), which netui does not read.',
    ]);
    expect(accessCaveats({ ...ctx(), extras: null })[0]).toMatch(/could not be read here/);
  });
});

describe('masquerading is not the internet', () => {
  it('keeps a masquerading local network local, and the LAN on the map', () => {
    const fw = serverHome();
    (fw.lan_zone as UciSection).masq = '1';
    (fw.guest_zone as UciSection).masq = '1';
    const network = cfg([
      ['lan', 'interface', { proto: 'static', ipaddr: '192.168.1.1/24' }],
      ['guest', 'interface', { proto: 'static', ipaddr: '10.0.30.1/24' }],
      ['wan', 'interface', { proto: 'dhcp' }],
    ]);
    const c: AccessContext = { fw, subnets, clients, network, uplinkNetworks: ['wan'] };
    expect(localNetworks(c)).toEqual(['lan', 'servers', 'guest']);
    expect(pathBetween(INTERNET, net('guest'), c).level).toBe('none');
    expect(pathBetween(net('guest'), INTERNET, c).level).toBe('all');
  });
});

describe('a VPN server zone that masquerades', () => {
  // Issue report: a hand-made WireGuard server zone with masquerading, whose
  // devices reach the LAN and go out through the WAN.
  const fw = cfg([
    ['@defaults', 'defaults', { input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' }],
    ['lan_zone', 'zone', { name: 'lan', network: ['lan'], input: 'ACCEPT', output: 'ACCEPT', forward: 'ACCEPT' }],
    ['wan_zone', 'zone', { name: 'wan', network: ['wan', 'wan6'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT', masq: '1' }],
    ['wg_zone', 'zone', { name: 'wireguard', network: ['wg0'], input: 'ACCEPT', output: 'ACCEPT', forward: 'REJECT', masq: '1' }],
    ['@forwarding', 'forwarding', { src: 'lan', dest: 'wan' }],
    ['@forwarding', 'forwarding', { src: 'wireguard', dest: 'lan' }],
    ['@forwarding', 'forwarding', { src: 'wireguard', dest: 'wan' }],
    ['@forwarding', 'forwarding', { src: 'lan', dest: 'wireguard' }],
  ]);
  const network = cfg([
    ['lan', 'interface', { proto: 'static', ipaddr: '192.168.1.1/24' }],
    ['wan', 'interface', { proto: 'dhcp' }],
    ['wg0', 'interface', { proto: 'wireguard', listen_port: '51820', addresses: ['10.14.0.1/24'] }],
  ]);
  const c: AccessContext = { fw, subnets: subnets.slice(0, 1), clients: [], network, uplinkNetworks: ['wan'] };

  it('is a network of its own, not the internet', () => {
    expect(localNetworks(c)).toContain('wg0');
    expect(pathBetween(INTERNET, net('lan'), c).level).toBe('none');
    expect(pathBetween(net('wg0'), net('lan'), c).level).toBe('all');
    expect(pathBetween(net('wg0'), INTERNET, c).level).toBe('all');
    expect(isolationChecks('lan', 'trusted', c).every((k) => k.status === 'ok')).toBe(true);
  });

  it('is local without a forwarding to the WAN too: its peers only have private addresses', () => {
    const lanOnly = cfg(rowsOf(fw).filter(([, type, v]) => !(type === 'forwarding' && v.src === 'wireguard' && v.dest === 'wan')));
    const peers = cfg([...rowsOf(network), ['@peer', 'wireguard_wg0', { allowed_ips: ['10.14.0.2/32', 'fd14::2/128'] }]]);
    const remote: AccessContext = { ...c, fw: lanOnly, network: peers };
    expect(localNetworks(remote)).toContain('wg0');
    expect(pathBetween(INTERNET, net('lan'), remote).level).toBe('none');
    // The firewall config alone cannot tell it from a way to the internet.
    expect(pathBetween(INTERNET, net('lan'), { ...remote, network: undefined }).level).toBe('all');
  });

  it('keeps a VPN service the internet, whatever it forwards to', () => {
    // A provider's tunnel, with a forwarding to the WAN ticked by mistake.
    for (const allowed of [['0.0.0.0/0', '::/0'], ['0.0.0.0/1', '128.0.0.0/1'], ['10.0.0.0/8', '2000::/3']]) {
      const service = cfg([...rowsOf(network), ['@peer', 'wireguard_wg0', { allowed_ips: allowed, endpoint_host: 'vpn.example.net' }]]);
      const x: AccessContext = { ...c, network: service };
      expect(localNetworks(x)).not.toContain('wg0');
      expect(pathBetween(INTERNET, net('lan'), x).level).toBe('all');
      expect(pathBetween(INTERNET, THE_ROUTER, x).level).toBe('all');
    }
    // A peer switched off does not count.
    const off = cfg([...rowsOf(network), ['@peer', 'wireguard_wg0', { allowed_ips: ['0.0.0.0/0'], disabled: '1' }]]);
    expect(pathBetween(INTERNET, net('lan'), { ...c, network: off }).level).toBe('none');
  });

  it('is the internet when it carries the default route, whatever it forwards to', () => {
    // Not WireGuard: nothing in the config says what is at the other end.
    const tun = cfg([...rowsOf(network).filter(([name]) => name !== 'wg0'), ['wg0', 'interface', { proto: 'none', device: 'tun0' }]]);
    expect(pathBetween(INTERNET, net('lan'), { ...c, network: tun }).level).toBe('none');
    expect(pathBetween(INTERNET, net('lan'), { ...c, network: tun, uplinkNetworks: ['wan', 'wg0'] }).level).toBe('all');
  });

  it('names each way in when there are several', () => {
    const wwan = cfg([
      ...rowsOf(fw),
      ['wwan_zone', 'zone', { name: 'wwan', network: ['wwan'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT', masq: '1' }],
      ['@forwarding', 'forwarding', { src: 'wwan', dest: 'lan' }],
    ]);
    const why = pathBetween(INTERNET, net('lan'), { ...c, fw: wwan }).why.map((y) => y.text);
    expect(why).toContain('The internet (WWAN) is allowed to start connections to LAN.');
    expect(why).toContain('Everything else is blocked: no forwarding from the internet to LAN.');
    // The reason that leads, and the one the check quotes, is the one that opens it.
    expect(why[0]).toBe('The internet (WWAN) is allowed to start connections to LAN.');
    const inbound = isolationChecks('lan', 'trusted', { ...c, fw: wwan }).find((k) => k.id === 'inbound')!;
    expect(inbound.detail).toBe('The internet (WWAN) is allowed to start connections to LAN. Forward only the ports a service needs.');
  });
});
