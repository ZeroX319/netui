import { describe, expect, it } from 'vitest';
import { wrxFixtures } from '../../test/fixtures';
import { FakeRouter, stageOn } from '../../test/fakeRouter';
import { fakeKey } from '../../test/fakeReads/vpn';
import type { UciConfig, WgInstances } from '../api/types';
import type { UciOp } from '../api/uci';
import { normalizeVpn } from './vpn';
import {
  SKIP_MARK,
  VPN_MARK,
  MWAN3_DEFAULT,
  clientDraft,
  createClientOps,
  deleteClientOps,
  editClientOps,
  killSwitchText,
  normalizeVpnClient,
  onLan,
  parseSkip,
  parseWgConf,
  reachedFromOutside,
  skipsSites,
  validateClient,
  whenDown,
  type ClientDraft,
  type WgConf,
} from './vpnClient';

const PRIV = fakeKey('CLIENT-PRIVATE');
const SERVER = fakeKey('PROVIDER-PUBLIC');
const PSK = fakeKey('PSK');

// The shape providers hand out (this one mirrors the bench test server's).
const CONF = `[Interface]
# Device: router
PrivateKey = ${PRIV}
Address = 10.66.0.2/32, fd00:66::2/128
DNS = 10.66.0.1

[Peer]
PublicKey = ${SERVER}
PresharedKey = ${PSK}
AllowedIPs = 0.0.0.0/0, ::/0
Endpoint = vpn.example.net:51820
PersistentKeepalive = 25
`;

const conf = () => parseWgConf(CONF) as WgConf;

function wrx() {
  const f = wrxFixtures('plain');
  return { network: f.uci.network(), firewall: f.uci.firewall(), dhcp: f.uci.dhcp() };
}

type Ctx = ReturnType<typeof wrx>;

function staged(ctx: Ctx, ops: UciOp[]): Ctx {
  const out = stageOn(new FakeRouter(ctx), ops);
  return { network: out.network!, firewall: out.firewall!, dhcp: out.dhcp! };
}

const ALL: ClientDraft = { enabled: true, mode: 'all', devices: [], killSwitch: false, skip: [], sites: [] };

/** Section names in config order. */
const order = (c: UciConfig) =>
  Object.values(c)
    .sort((a, b) => Number(a['.index']) - Number(b['.index']))
    .map((x) => x['.name']);

describe('parseWgConf', () => {
  it('reads a provider file', () => {
    expect(conf()).toEqual({
      privateKey: PRIV,
      addresses: ['10.66.0.2/32', 'fd00:66::2/128'],
      dns: ['10.66.0.1'],
      mtu: undefined,
      publicKey: SERVER,
      presharedKey: PSK,
      endpointHost: 'vpn.example.net',
      endpointPort: '51820',
      keepalive: '25',
      ipv6: true,
    });
    const v6 = parseWgConf(CONF.replace('vpn.example.net:51820', '[2001:db8::1]:443')) as WgConf;
    expect([v6.endpointHost, v6.endpointPort]).toEqual(['2001:db8::1', '443']);
  });

  it('says what is wrong with other files', () => {
    const err = (t: string) => (parseWgConf(t) as { error: string }).error;
    expect(err('hello')).toMatch(/Not a WireGuard/);
    expect(err(CONF.replace('0.0.0.0/0, ::/0', '10.0.0.0/8'))).toMatch(/does not send all traffic/);
    expect(err(`${CONF}\n[Peer]\nPublicKey = ${SERVER}\nEndpoint = b:1\nAllowedIPs = 0.0.0.0/0\n`)).toMatch(
      /more than one/,
    );
    expect(err(CONF.replace(PRIV, 'short'))).toMatch(/PrivateKey/);
    // As some providers hand files out: a placeholder where the key goes.
    expect(err(CONF.replace(PRIV, '<insert_your_private_key_here>'))).toMatch(/no private key yet, only a placeholder/);
    expect(err(CONF.replace('vpn.example.net:51820', 'vpn.example.net'))).toMatch(/Endpoint/);
  });
});

describe('AmneziaWG', () => {
  // An Amnezia app file: the same layout plus obfuscation options in [Interface].
  const AWG_CONF = CONF.replace(
    'DNS = 10.66.0.1',
    `DNS = 10.66.0.1
Jc = 4
Jmin = 40
Jmax = 70
S1 = 68
S2 = 149
H1 = 471800590-471800690
H2 = 1246894907-1246895000
H3 = 923637689-923637690
H4 = 1769581055-1869581055
I1 = <b 0xf6ab3267fa><t><r 10>`,
  );
  const awgConf = () => parseWgConf(AWG_CONF) as WgConf;

  it('keeps the obfuscation options as UCI writes them', () => {
    expect(awgConf().awg).toEqual({
      awg_jc: '4',
      awg_jmin: '40',
      awg_jmax: '70',
      awg_s1: '68',
      awg_s2: '149',
      awg_h1: '471800590-471800690',
      awg_h2: '1246894907-1246895000',
      awg_h3: '923637689-923637690',
      awg_h4: '1769581055-1869581055',
      awg_i1: '<b 0xf6ab3267fa><t><r 10>',
    });
    // A plain WireGuard file has none.
    expect(conf().awg).toBeUndefined();
  });

  it('creates an amneziawg interface and peer, and reads them back', () => {
    const c = wrx();
    const out = staged(c, createClientOps(awgConf(), ALL, c));
    expect(out.network.vpnclient).toMatchObject({
      proto: 'amneziawg',
      private_key: PRIV,
      awg_jc: '4',
      awg_h1: '471800590-471800690',
      awg_i1: '<b 0xf6ab3267fa><t><r 10>',
    });
    expect(out.network.netui_vpnclient_peer!['.type']).toBe('amneziawg_vpnclient');
    // The rest of the setup is the same as for WireGuard.
    expect(out.firewall.netui_vpnclient_zone).toMatchObject({ name: 'vpnclient', masq: '1' });
    expect(out.network.netui_vpnclient_route).toMatchObject({ interface: 'vpnclient', table: '1051' });

    const v = normalizeVpnClient(out.network, out.firewall, undefined, undefined, 0, out.dhcp)!;
    expect(v).toMatchObject({ amnezia: true, enabled: true, endpoint: 'vpn.example.net:51820' });
    // Editing keeps the protocol: the ops never touch the interface's proto.
    const edited = staged(out, editClientOps(v, { ...ALL, killSwitch: true }, out));
    expect(edited.network.vpnclient!.proto).toBe('amneziawg');
    expect(normalizeVpnClient(edited.network, edited.firewall, undefined, undefined, 0, edited.dhcp)!.amnezia).toBe(true);
  });

  it('reads a setup LuCI imported as AmneziaWG', () => {
    // LuCI's import writes the same sections under proto amneziawg.
    const c = wrx();
    const out = staged(c, createClientOps(conf(), ALL, c));
    out.network.vpnclient = { ...out.network.vpnclient!, proto: 'amneziawg', awg_jc: '4' };
    out.network.netui_vpnclient_peer = { ...out.network.netui_vpnclient_peer!, '.type': 'amneziawg_vpnclient' };
    const v = normalizeVpnClient(out.network, out.firewall, undefined, undefined, 0, out.dhcp);
    expect(v).toMatchObject({ amnezia: true, enabled: true });
  });

  it('leaves plain WireGuard files as wireguard', () => {
    const c = wrx();
    const out = staged(c, createClientOps(conf(), ALL, c));
    expect(out.network.vpnclient!.proto).toBe('wireguard');
    expect(out.network.netui_vpnclient_peer!['.type']).toBe('wireguard_vpnclient');
    expect(normalizeVpnClient(out.network, out.firewall, undefined, undefined, 0, out.dhcp)!.amnezia).toBe(false);
  });
});

describe('parseSkip', () => {
  it('reads addresses, networks and sites', () => {
    expect(parseSkip('203.0.113.7')).toEqual({ kind: 'ip4', value: '203.0.113.7' });
    expect(parseSkip(' 203.0.113.0/24 ')).toEqual({ kind: 'ip4', value: '203.0.113.0/24' });
    expect(parseSkip('2001:db8::/32')).toEqual({ kind: 'ip6', value: '2001:db8::/32' });
    expect(parseSkip('Bank.Example.com')).toEqual({ kind: 'site', value: 'bank.example.com' });
    expect(parseSkip('*.example.com')).toEqual({ kind: 'site', value: 'example.com' });
    expect(parseSkip('https://www.example.com/login?x=1')).toEqual({ kind: 'site', value: 'www.example.com' });
    expect(parseSkip('example.com:443')).toEqual({ kind: 'site', value: 'example.com' });
  });

  it('refuses what is neither', () => {
    for (const bad of ['', 'localhost', '203.0.113.0/0', '203.0.113.0/33', '1.2.3.4/24/1', 'ex ample.com', '2001:db8::/129', 'a/b'])
      expect(parseSkip(bad), bad).toBeNull();
    expect(validateClient({ ...ALL, skip: ['example.com', 'nope'] })).toMatch(/"nope"/);
    expect(validateClient({ ...ALL, skip: Array.from({ length: 65 }, (_, i) => `s${i}.example.com`) })).toMatch(/At most 64/);
  });
});

describe('VPN client config', () => {
  it('sends the LAN and the router through the tunnel by policy, with the provider DNS', () => {
    const c = wrx();
    const out = staged(c, createClientOps(conf(), ALL, c));
    expect(out.network.vpnclient).toMatchObject({
      proto: 'wireguard',
      private_key: PRIV,
      addresses: ['10.66.0.2/32', 'fd00:66::2/128'],
      dns: ['10.66.0.1'],
      netui_dns: ['10.66.0.1'],
    });
    expect(out.network.netui_vpnclient_peer).toMatchObject({
      '.type': 'wireguard_vpnclient',
      endpoint_host: 'vpn.example.net',
      allowed_ips: ['0.0.0.0/0', '::/0'],
      route_allowed_ips: '0',
      preshared_key: PSK,
    });
    expect(out.network.netui_vpnclient_route).toMatchObject({ '.type': 'route', interface: 'vpnclient', target: '0.0.0.0/0', table: '1051' });
    expect(out.network.netui_vpnclient_main).toMatchObject({ '.type': 'rule', lookup: 'main', suppress_prefixlength: '0', priority: '5310' });
    expect(out.network.netui_vpnclient_all).toMatchObject({ '.type': 'rule', in: 'lan', lookup: '1051', priority: '5320' });
    expect(out.network.netui_vpnclient_self).toMatchObject({ in: 'loopback', lookup: '1051', priority: '5320' });
    // The file routes IPv6: the same for IPv6.
    expect(out.network.netui_vpnclient_route6).toMatchObject({ '.type': 'route6', target: '::/0', table: '1051' });
    expect(out.network.netui_vpnclient_main6).toMatchObject({ '.type': 'rule6', suppress_prefixlength: '0' });
    expect(out.network.netui_vpnclient_all6).toMatchObject({ '.type': 'rule6', in: 'lan' });
    expect(out.network.netui_vpnclient_self6).toMatchObject({ '.type': 'rule6', in: 'loopback' });
    expect(out.firewall.netui_vpnclient_zone).toMatchObject({
      name: 'vpnclient',
      masq: '1',
      mtu_fix: '1',
      input: 'REJECT',
    });
    expect(out.firewall.netui_vpnclient_lan).toMatchObject({ src: 'lan', dest: 'vpnclient' });
    expect(out.firewall.netui_vpnclient_kill).toBeUndefined();
    expect(out.dhcp.netui_vpnclient_skip).toBeUndefined();

    const v = normalizeVpnClient(out.network, out.firewall, undefined, undefined, 0, out.dhcp)!;
    expect(v).toMatchObject({
      enabled: true,
      mode: 'all',
      devices: [],
      killSwitch: false,
      skip: [],
      ipv6: true,
      endpoint: 'vpn.example.net:51820',
      address: '10.66.0.2',
    });
    // Not a server, nor an "other" interface.
    expect(normalizeVpn(out.network, out.firewall, undefined, undefined, 0)).toEqual({ servers: [], others: [] });
  });

  it('routes chosen devices by policy, IPv4 only, with a kill switch by MAC', () => {
    const c = wrx();
    const d: ClientDraft = {
      enabled: true,
      mode: 'some',
      devices: [
        { ip: '192.168.1.201', mac: '02:42:c0:a8:01:c9' },
        { ip: '192.168.1.150', mac: 'aa:bb:cc:00:00:01' },
      ],
      killSwitch: true,
      skip: [],
      sites: [],
    };
    const out = staged(c, createClientOps(conf(), d, c));
    expect(out.network.vpnclient!.dns).toBeUndefined();
    expect(out.network.netui_vpnclient_peer!.route_allowed_ips).toBe('0');
    expect(out.network.netui_vpnclient_route).toMatchObject({
      interface: 'vpnclient',
      target: '0.0.0.0/0',
      table: '1051',
    });
    expect(out.network.netui_vpnclient_dev0).toMatchObject({ '.type': 'rule', src: '192.168.1.201/32', lookup: '1051', priority: '5320' });
    expect(out.network.netui_vpnclient_dev1).toMatchObject({ src: '192.168.1.150/32' });
    // LAN to LAN stays local for them too.
    expect(out.network.netui_vpnclient_main).toBeDefined();
    expect(out.network.netui_vpnclient_all).toBeUndefined();
    expect(out.network.netui_vpnclient_route6).toBeUndefined();
    expect(out.firewall.netui_vpnclient_kill).toMatchObject({
      src: 'lan',
      dest: 'wan',
      proto: 'all',
      target: 'REJECT',
      src_mac: ['02:42:c0:a8:01:c9', 'aa:bb:cc:00:00:01'],
    });
    const v = normalizeVpnClient(out.network, out.firewall, undefined, undefined, 0, out.dhcp)!;
    expect(v).toMatchObject({ mode: 'some', devices: ['192.168.1.201', '192.168.1.150'], killSwitch: true });
    expect(validateClient({ ...d, devices: [] })).toMatch(/at least one/);
  });

  it('sends skipped addresses and sites out directly, ahead of the tunnel rules', () => {
    const c = wrx();
    const d: ClientDraft = { ...ALL, skip: ['203.0.113.0/24', 'bank.example.com', '2001:db8::/32', '198.51.100.7', 'https://video.example.org/'] };
    expect(skipsSites(d)).toBe(true);
    expect(skipsSites({ mode: 'all', skip: ['203.0.113.1'], sites: [] })).toBe(false);
    const out = staged(c, createClientOps(conf(), d, c));
    expect(out.network.netui_vpnclient_skip0).toMatchObject({ '.type': 'rule', dest: '203.0.113.0/24', lookup: 'main', priority: '5300' });
    expect(out.network.netui_vpnclient_skip1).toMatchObject({ '.type': 'rule6', dest: '2001:db8::/32', lookup: 'main' });
    // netifd needs the prefix: a bare address became a rule without dest on the bench.
    expect(out.network.netui_vpnclient_skip2).toMatchObject({ '.type': 'rule', dest: '198.51.100.7/32' });
    expect(out.network.netui_vpnclient_skipmark).toMatchObject({ '.type': 'rule', mark: SKIP_MARK, lookup: 'main', priority: '5300' });
    expect(out.network.netui_vpnclient_skipmark6).toMatchObject({ '.type': 'rule6', mark: SKIP_MARK });
    expect(out.dhcp.netui_vpnclient_skip).toMatchObject({
      '.type': 'ipset',
      name: ['netui_vpnskip4', 'netui_vpnskip6'],
      domain: ['bank.example.com', 'video.example.org'],
    });
    expect(out.firewall.netui_vpnclient_set4).toMatchObject({ '.type': 'ipset', name: 'netui_vpnskip4', family: 'ipv4', match: ['dest_ip'] });
    expect(out.firewall.netui_vpnclient_set6).toMatchObject({ name: 'netui_vpnskip6', family: 'ipv6' });
    // fw4 puts a MARK rule with a source zone and dest '*' in mangle_prerouting.
    expect(out.firewall.netui_vpnclient_mark4).toMatchObject({
      src: 'lan',
      dest: '*',
      ipset: 'netui_vpnskip4',
      target: 'MARK',
      set_mark: SKIP_MARK,
    });
    expect(out.firewall.netui_vpnclient_mark6).toMatchObject({ ipset: 'netui_vpnskip6' });
    // No kill switch, nothing to let through.
    expect(out.firewall.netui_vpnclient_pass).toBeUndefined();

    const v = normalizeVpnClient(out.network, out.firewall, undefined, undefined, 0, out.dhcp)!;
    expect(v.skip).toEqual(['203.0.113.0/24', '2001:db8::/32', '198.51.100.7', 'bank.example.com', 'video.example.org']);
    expect(editClientOps(v, clientDraft(v, () => undefined), out)).toEqual([]);
  });

  it('refuses IPv6 around a tunnel without it, and still lists IPv6 entries', () => {
    const c = wrx();
    const v4 = parseWgConf(CONF.replace(', ::/0', '').replace(', fd00:66::2/128', '')) as WgConf;
    expect(v4.ipv6).toBe(false);
    let out = staged(c, createClientOps(v4, { ...ALL, skip: ['2001:db8::/32', '203.0.113.1', 'example.com'] }, c));
    expect(out.network.netui_vpnclient_skip0).toMatchObject({ '.type': 'rule6', dest: '2001:db8::/32' });
    expect(out.network.netui_vpnclient_skip1).toMatchObject({ '.type': 'rule', dest: '203.0.113.1/32' });
    expect(out.network.netui_vpnclient_route6).toBeUndefined();
    // LAN and link-local IPv6 stays local; the rest is refused, not sent around the VPN.
    expect(out.network.netui_vpnclient_main6).toMatchObject({ '.type': 'rule6', lookup: 'main', suppress_prefixlength: '0', priority: '5310' });
    expect(out.network.netui_vpnclient_all6).toMatchObject({ '.type': 'rule6', in: 'lan', action: 'unreachable', priority: '5320' });
    expect(out.network.netui_vpnclient_self6).toMatchObject({ '.type': 'rule6', in: 'loopback', action: 'unreachable' });
    expect(out.network.netui_vpnclient_all6!.lookup).toBeUndefined();
    // Skipped IPv6 still goes out directly, ahead of that.
    expect(out.network.netui_vpnclient_skipmark6).toMatchObject({ '.type': 'rule6', mark: SKIP_MARK, priority: '5300' });
    expect(out.firewall.netui_vpnclient_mark6).toMatchObject({ ipset: 'netui_vpnskip6', target: 'MARK' });
    // Both sets: dnsmasq is told about both.
    expect(out.firewall.netui_vpnclient_set6).toBeDefined();
    const v = normalizeVpnClient(out.network, out.firewall, undefined, undefined, 0, out.dhcp)!;
    expect(v.skip).toEqual(['2001:db8::/32', '203.0.113.1', 'example.com']);
    expect(v.ipv6).toBe(false);

    // Switched off: IPv6 works normally again.
    out = staged(out, editClientOps(v, { ...clientDraft(v, () => undefined), enabled: false }, out));
    expect(out.network.netui_vpnclient_all6).toBeUndefined();
    expect(out.network.netui_vpnclient_self6).toBeUndefined();
    const off = normalizeVpnClient(out.network, out.firewall, undefined, undefined, 0, out.dhcp)!;
    out = staged(out, editClientOps(off, { ...clientDraft(off, () => undefined), enabled: true }, out));
    expect(out.network.netui_vpnclient_all6).toMatchObject({ action: 'unreachable' });
  });

  it('refuses chosen devices\' IPv6 to the internet, which never goes into the tunnel', () => {
    const c = wrx();
    const d: ClientDraft = {
      enabled: true,
      mode: 'some',
      devices: [{ ip: '192.168.1.201', mac: '02:42:c0:a8:01:c9' }],
      killSwitch: false,
      skip: ['2001:db8::1'],
      sites: [],
    };
    let out = staged(c, createClientOps(conf(), d, c));
    expect(out.firewall.netui_vpnclient_nov6).toMatchObject({
      src: 'lan',
      dest: 'wan',
      family: 'ipv6',
      target: 'REJECT',
      src_mac: ['02:42:c0:a8:01:c9'],
    });
    // Skipped addresses are let through first.
    expect(out.firewall.netui_vpnclient_pass).toMatchObject({ dest_ip: ['2001:db8::1'], target: 'ACCEPT' });
    const fw = order(out.firewall);
    expect(fw.indexOf('netui_vpnclient_nov6')).toBeGreaterThan(fw.indexOf('netui_vpnclient_pass'));
    // No routing rule refuses anyone's IPv6 in this mode.
    expect(out.network.netui_vpnclient_all6).toBeUndefined();
    // Switched off with the service.
    const v = normalizeVpnClient(out.network, out.firewall, undefined, undefined, 0, out.dhcp)!;
    out = staged(out, editClientOps(v, { ...clientDraft(v, (ip) => (ip === '192.168.1.201' ? '02:42:c0:a8:01:c9' : undefined)), enabled: false }, out));
    expect(out.firewall.netui_vpnclient_nov6!.enabled).toBe('0');
    // A device whose MAC is unknown cannot be matched for IPv6.
    const noMac = staged(c, createClientOps(conf(), { ...d, devices: [{ ip: '192.168.1.201' }] }, c));
    expect(noMac.firewall.netui_vpnclient_nov6).toBeUndefined();
  });

  it('lets skipped traffic past the kill switch, which stays after those rules', () => {
    const c = wrx();
    let s = staged(c, createClientOps(conf(), { ...ALL, killSwitch: true }, c));
    let v = normalizeVpnClient(s.network, s.firewall, undefined, undefined, 0, s.dhcp)!;
    const ops = editClientOps(v, { ...clientDraft(v, () => undefined), skip: ['203.0.113.0/24', '2001:db8::1', 'example.com'] }, s);
    // The kill rule existed before the new ones: deleted and added after them.
    expect(ops.filter((o) => 'section' in o && o.section === 'netui_vpnclient_kill').map((o) => o.op)).toEqual(['delete']);
    s = staged(s, ops);
    expect(s.firewall.netui_vpnclient_pass).toMatchObject({
      src: 'lan',
      dest: 'wan',
      target: 'ACCEPT',
      proto: 'all',
      dest_ip: ['203.0.113.0/24', '2001:db8::1'],
    });
    expect(s.firewall.netui_vpnclient_pass4).toMatchObject({ ipset: 'netui_vpnskip4', target: 'ACCEPT' });
    expect(s.firewall.netui_vpnclient_pass6).toMatchObject({ ipset: 'netui_vpnskip6', target: 'ACCEPT' });
    const fw = order(s.firewall);
    expect(fw.indexOf('netui_vpnclient_kill')).toBeGreaterThan(fw.indexOf('netui_vpnclient_pass6'));
    expect(fw.indexOf('netui_vpnclient_kill')).toBeGreaterThan(fw.indexOf('netui_vpnclient_pass'));

    // In place now: an edit that keeps them leaves the kill rule alone.
    v = normalizeVpnClient(s.network, s.firewall, undefined, undefined, 0, s.dhcp)!;
    const more = editClientOps(v, { ...clientDraft(v, () => undefined), skip: [...v.skip, 'example.org'] }, s);
    expect(more).toEqual([
      { op: 'set', config: 'dhcp', section: 'netui_vpnclient_skip', values: { domain: ['example.com', 'example.org'] } },
    ]);
    // Without the kill switch the pass rules go too.
    s = staged(s, editClientOps(v, { ...clientDraft(v, () => undefined), killSwitch: false }, s));
    expect(s.firewall.netui_vpnclient_pass).toBeUndefined();
    expect(s.firewall.netui_vpnclient_pass4).toBeUndefined();
    expect(s.firewall.netui_vpnclient_kill).toBeUndefined();
    expect(s.firewall.netui_vpnclient_mark4).toBeDefined();
  });

  it('switches modes in place without restarting the tunnel, and writes nothing when unchanged', () => {
    const c = wrx();
    let s = staged(c, createClientOps(conf(), ALL, c));
    let v = normalizeVpnClient(s.network, s.firewall, undefined, undefined, 0, s.dhcp)!;
    expect(
      editClientOps(
        v,
        clientDraft(v, () => undefined),
        s,
      ),
    ).toEqual([]);

    const some: ClientDraft = { enabled: true, mode: 'some', devices: [{ ip: '192.168.1.201' }], killSwitch: true, skip: [], sites: [] };
    s = staged(s, editClientOps(v, some, s));
    expect(s.network.vpnclient!.dns).toBeUndefined();
    expect(s.network.vpnclient!.mtu).toBeUndefined();
    expect(s.network.netui_vpnclient_all).toBeUndefined();
    expect(s.network.netui_vpnclient_route6).toBeUndefined();
    expect(s.network.netui_vpnclient_dev0).toMatchObject({ src: '192.168.1.201/32' });
    // No MAC known: matched by address.
    expect(s.firewall.netui_vpnclient_kill).toMatchObject({ src_ip: ['192.168.1.201'] });

    v = normalizeVpnClient(s.network, s.firewall, undefined, undefined, 0, s.dhcp)!;
    s = staged(s, editClientOps(v, { ...ALL, killSwitch: true }, s));
    expect(s.network.netui_vpnclient_route).toBeDefined();
    expect(s.network.netui_vpnclient_all).toBeDefined();
    expect(s.network.netui_vpnclient_dev0).toBeUndefined();
    expect(s.network.vpnclient!.dns).toEqual(['10.66.0.1']);
    expect(s.firewall.netui_vpnclient_kill!.src_ip).toBeUndefined();
  });

  it('converts the layout before v0.5 on the next edit', () => {
    const c = wrx();
    // What createClientOps wrote for all devices until v0.4.11.
    let s = staged(c, createClientOps(conf(), ALL, c));
    s = staged(s, [
      { op: 'set', config: 'network', section: 'netui_vpnclient_peer', values: { route_allowed_ips: '1' } },
      ...['route', 'route6', 'main', 'main6', 'all', 'all6', 'self', 'self6'].map(
        (n): UciOp => ({ op: 'delete', config: 'network', section: `netui_vpnclient_${n}` }),
      ),
    ]);
    const v = normalizeVpnClient(s.network, s.firewall, undefined, undefined, 0, s.dhcp)!;
    expect(v.mode).toBe('all');
    s = staged(s, editClientOps(v, { ...clientDraft(v, () => undefined), killSwitch: true }, s));
    expect(s.network.netui_vpnclient_peer!.route_allowed_ips).toBe('0');
    expect(s.network.netui_vpnclient_all).toBeDefined();
    expect(s.network.netui_vpnclient_route).toBeDefined();
    // The nudge that makes netifd set the interface up again.
    expect(s.network.vpnclient!.mtu).toBe('1420');
  });

  it('turns off with the kill switch off too, and removes everything it made', () => {
    const c = wrx();
    let s = staged(c, createClientOps(conf(), { ...ALL, killSwitch: true, skip: ['example.com', '203.0.113.1'] }, c));
    const v = normalizeVpnClient(s.network, s.firewall, undefined, undefined, 0, s.dhcp)!;
    s = staged(s, editClientOps(v, { ...clientDraft(v, () => undefined), enabled: false }, s));
    expect(s.network.vpnclient!.disabled).toBe('1');
    expect(s.firewall.netui_vpnclient_kill!.enabled).toBe('0');
    const off = normalizeVpnClient(s.network, s.firewall, undefined, undefined, 0, s.dhcp)!;
    expect(off).toMatchObject({ enabled: false, killSwitch: true });
    // Back on: the kill switch comes back with it.
    const on = staged(s, editClientOps(off, { ...clientDraft(off, () => undefined), enabled: true }, s));
    expect(on.firewall.netui_vpnclient_kill!.enabled).toBeUndefined();
    expect(on.network.vpnclient!.disabled).toBeUndefined();

    const gone = staged(s, deleteClientOps(s));
    expect(gone.network).toEqual(c.network);
    expect(gone.firewall).toEqual(c.firewall);
    expect(gone.dhcp).toEqual(c.dhcp);

    // Content Filtering's rule for this way out goes with it; the one for the WAN stays.
    const rule = (dest: string) => ({ '.type': 'rule', '.anonymous': true, '.index': 999, name: 'netui: filter lan', src: 'lan', dest, target: 'REJECT' });
    const filtered = { ...s, firewall: { ...s.firewall, fw: { ...rule('wan'), '.name': 'fw' }, fv: { ...rule('vpnclient'), '.name': 'fv' } } } as typeof s;
    const after = staged(filtered, deleteClientOps(filtered));
    expect(after.firewall.fv).toBeUndefined();
    expect(after.firewall.fw).toBeDefined();
  });

  it('reads the live handshake', () => {
    const c = wrx();
    const s = staged(c, createClientOps(conf(), ALL, c));
    const wg = {
      vpnclient: {
        name: 'vpnclient',
        public_key: fakeKey('PUB'),
        listen_port: 40000,
        fwmark: 'off',
        peers: [
          {
            public_key: SERVER,
            endpoint: '192.0.2.10:51820',
            latest_handshake: '1000',
            transfer_rx: '540',
            transfer_tx: '628',
            persistent_keepalive: '25',
            allowed_ips: ['0.0.0.0/0'],
          },
        ],
      },
    } as unknown as WgInstances;
    expect(normalizeVpnClient(s.network, s.firewall, undefined, wg, 1010, s.dhcp)!.live).toMatchObject({
      connected: true,
      rx: 540,
      tx: 628,
    });
  });
});

describe('chosen sites', () => {
  const SITES: ClientDraft = { ...ALL, mode: 'sites', sites: ['203.0.113.0/24', 'video.example.org', '2001:db8::1'] };
  const conf4 = () => parseWgConf(CONF.replace(', fd00:66::2/128', '').replace(', ::/0', '')) as WgConf;

  it('sends only the listed addresses and sites into the tunnel, their DNS through it', () => {
    const c = wrx();
    expect(validateClient({ ...SITES, sites: [] })).toBe('List at least one site or address.');
    expect(skipsSites(SITES)).toBe(true);
    const out = staged(c, createClientOps(conf(), { ...SITES, skip: ['ignored.example.com'] }, c));
    expect(out.network.netui_vpnclient_all).toBeUndefined();
    expect(out.network.vpnclient!.dns).toBeUndefined();
    expect(out.network.netui_vpnclient_site0).toMatchObject({ '.type': 'rule', in: 'lan', dest: '203.0.113.0/24', lookup: '1051', priority: '5320' });
    expect(out.network.netui_vpnclient_site1).toMatchObject({ '.type': 'rule6', dest: '2001:db8::1/128', lookup: '1051' });
    expect(out.network.netui_vpnclient_sitemark).toMatchObject({ mark: VPN_MARK, lookup: '1051', priority: '5320' });
    expect(out.network.netui_vpnclient_sitemark6).toMatchObject({ '.type': 'rule6', mark: VPN_MARK });
    expect(out.network.netui_vpnclient_route6).toMatchObject({ target: '::/0', table: '1051' });
    // VPN_MARK, plus mwan3's "main table" bits so multi-WAN leaves it to the VPN's rules.
    expect(out.firewall.netui_vpnclient_vmark4).toMatchObject({ src: 'lan', dest: '*', ipset: 'netui_vpnsites4', set_mark: '0x10000f00/0x10000f00' });
    expect(out.firewall.netui_vpnclient_vmarka).toMatchObject({ src: 'lan', dest: '*', dest_ip: ['203.0.113.0/24', '2001:db8::1/128'], set_mark: MWAN3_DEFAULT });
    // The router's own lookups to the provider's DNS too (no src: mangle_output).
    expect(out.firewall.netui_vpnclient_dnsmark).toMatchObject({ dest_ip: ['10.66.0.1'], target: 'MARK', set_mark: MWAN3_DEFAULT });
    expect(out.firewall.netui_vpnclient_dnsmark!.src).toBeUndefined();
    expect(out.dhcp.netui_vpnclient_sites).toMatchObject({ name: ['netui_vpnsites4', 'netui_vpnsites6'], domain: ['video.example.org'] });
    // The skip list belongs to the other modes.
    expect(out.dhcp.netui_vpnclient_skip).toBeUndefined();
    // The sites' lookups go to the provider's DNS, routed into the tunnel.
    expect(out.network.netui_vpnclient_dns0).toMatchObject({ dest: '10.66.0.1/32', lookup: '1051' });
    const dnsmasq = Object.values(out.dhcp).find((x) => x['.type'] === 'dnsmasq')!;
    expect(dnsmasq.server).toContain('/video.example.org/10.66.0.1');
    // An IPv6 tunnel carries their IPv6: nothing refused.
    expect(out.firewall.netui_vpnclient_no6s).toBeUndefined();

    const v = normalizeVpnClient(out.network, out.firewall, undefined, undefined, 0, out.dhcp)!;
    expect(v).toMatchObject({ mode: 'sites', sites: ['203.0.113.0/24', '2001:db8::1', 'video.example.org'] });
    expect(editClientOps(v, clientDraft(v, () => undefined), out)).toEqual([]);
  });

  it('refuses the sites\' IPv6 around an IPv4-only tunnel, and covers them with the kill switch', () => {
    const c = wrx();
    const out = staged(c, createClientOps(conf4(), { ...SITES, killSwitch: true }, c));
    expect(out.network.netui_vpnclient_sitemark6).toBeUndefined();
    expect(out.firewall.netui_vpnclient_no6a).toMatchObject({ family: 'ipv6', dest_ip: ['2001:db8::1'], target: 'REJECT' });
    expect(out.firewall.netui_vpnclient_no6s).toMatchObject({ family: 'ipv6', ipset: 'netui_vpnsites6', target: 'REJECT' });
    expect(out.firewall.netui_vpnclient_kill).toMatchObject({ dest: 'wan', dest_ip: ['203.0.113.0/24', '2001:db8::1'], target: 'REJECT' });
    expect(out.firewall.netui_vpnclient_kills4).toMatchObject({ ipset: 'netui_vpnsites4', target: 'REJECT' });
    const v = normalizeVpnClient(out.network, out.firewall, undefined, undefined, 0, out.dhcp)!;
    expect(v.killSwitch).toBe(true);

    // Off: the sites go out directly, their DNS too.
    const off = staged(out, editClientOps(v, { ...clientDraft(v, () => undefined), enabled: false }, out));
    expect(off.firewall.netui_vpnclient_kills4!.enabled).toBe('0');
    expect(off.firewall.netui_vpnclient_no6s!.enabled).toBe('0');
    const dnsmasq = Object.values(off.dhcp).find((x) => x['.type'] === 'dnsmasq')!;
    expect(dnsmasq.server ?? []).not.toContain('/video.example.org/10.66.0.1');
  });

  it('switches its multi-WAN marks off with the service, so mwan3 has the traffic back', () => {
    const c = wrx();
    const on = staged(c, createClientOps(conf(), SITES, c));
    const marks = ['netui_vpnclient_vmark4', 'netui_vpnclient_vmark6', 'netui_vpnclient_vmarka', 'netui_vpnclient_dnsmark'];
    for (const m of marks) expect(on.firewall[m]?.enabled, m).toBeUndefined();
    const v = normalizeVpnClient(on.network, on.firewall, undefined, undefined, 0, on.dhcp)!;
    const off = staged(on, editClientOps(v, { ...clientDraft(v, () => undefined), enabled: false }, on));
    for (const m of marks) expect(off.firewall[m], m).toMatchObject({ target: 'MARK', enabled: '0' });
    const back = normalizeVpnClient(off.network, off.firewall, undefined, undefined, 0, off.dhcp)!;
    const again = staged(off, editClientOps(back, { ...clientDraft(back, () => undefined), enabled: true }, off));
    for (const m of marks) expect(again.firewall[m]?.enabled, m).toBeUndefined();
  });

  it('switches to and from the other modes, and removes everything it made', () => {
    const c = wrx();
    let s = staged(c, createClientOps(conf(), SITES, c));
    let v = normalizeVpnClient(s.network, s.firewall, undefined, undefined, 0, s.dhcp)!;
    s = staged(s, editClientOps(v, { ...clientDraft(v, () => undefined), mode: 'all' }, s));
    expect(s.network.netui_vpnclient_site0).toBeUndefined();
    expect(s.dhcp.netui_vpnclient_sites).toBeUndefined();
    expect(s.network.vpnclient!.dns).toEqual(['10.66.0.1']);
    v = normalizeVpnClient(s.network, s.firewall, undefined, undefined, 0, s.dhcp)!;
    expect(v.mode).toBe('all');
    s = staged(s, editClientOps(v, { ...clientDraft(v, () => undefined), mode: 'sites', sites: ['example.com'] }, s));
    expect(s.network.vpnclient!.dns).toBeUndefined();

    const gone = staged(s, deleteClientOps(s));
    expect(gone.network).toEqual(c.network);
    expect(gone.firewall).toEqual(c.firewall);
    expect(gone.dhcp).toEqual(c.dhcp);
  });
});

describe('chosen sites while the VPN is down', () => {
  const SITES: ClientDraft = { ...ALL, mode: 'sites', sites: ['203.0.113.0/24', 'video.example.org'] };
  const client = (d: ClientDraft, file = conf()) => {
    const c = wrx();
    const out = staged(c, createClientOps(file, d, c));
    return normalizeVpnClient(out.network, out.firewall, undefined, undefined, 0, out.dhcp)!;
  };

  it('blocks only the chosen sites and addresses with the kill switch, and says so', () => {
    expect(whenDown(client({ ...SITES, killSwitch: true }))).toBe(
      'The chosen sites and addresses are blocked; everything else works as usual',
    );
    expect(killSwitchText('sites').label).toBe('Block the chosen sites if the VPN is down');
    expect(killSwitchText('sites').hint).not.toMatch(/lose internet/);
    // The other modes: their devices' internet.
    expect(whenDown(client({ ...ALL, killSwitch: true }))).toBe('Their internet is blocked');
    expect(killSwitchText('all').hint).toMatch(/lose internet access/);
  });

  it('says sites looked up through the VPN may not load without it, and addresses go out directly', () => {
    const v = client(SITES);
    expect(v.dns).toEqual(['10.66.0.1']);
    expect(whenDown(v)).toBe(
      'The chosen addresses go out directly. The chosen sites may not load until it is back: they are looked up through the VPN',
    );
    expect(whenDown(client({ ...SITES, sites: ['video.example.org'] }))).toBe(
      'The chosen sites may not load until it is back: they are looked up through the VPN',
    );
    // Addresses only, or a file without DNS: nothing depends on the tunnel's DNS.
    expect(whenDown(client({ ...SITES, sites: ['203.0.113.0/24'] }))).toBe('The chosen sites and addresses go out directly');
    expect(whenDown(client(SITES, parseWgConf(CONF.replace('DNS = 10.66.0.1\n', '')) as WgConf))).toBe(
      'The chosen sites and addresses go out directly',
    );
    expect(whenDown(client({ ...SITES, enabled: false }))).toBe('Switched off: everything goes out directly');
  });
});

describe('the demo router', () => {
  it('runs a VPN service exactly as netui would write it', async () => {
    const { initialConfigs } = await import('../demo/data');
    const c = initialConfigs();
    const ctx = { network: c.network!, firewall: c.firewall!, dhcp: c.dhcp! };
    const v = normalizeVpnClient(ctx.network, ctx.firewall, undefined, undefined, 0, ctx.dhcp)!;
    expect(v).toMatchObject({ mode: 'all', killSwitch: true, skip: ['203.0.113.0/24', 'bank.example.com'] });
    // Nothing to change: the demo's sections are the model's.
    expect(editClientOps(v, clientDraft(v, () => undefined), ctx)).toEqual([]);
  });
});

describe('past multi-WAN', () => {
  it('lets mwan3 leave tunnel traffic to the VPN, but not what skips it', () => {
    const c = wrx();
    const out = staged(c, createClientOps(conf(), { ...ALL, skip: ['203.0.113.0/24', '2001:db8::1', 'bank.example.com'] }, c));
    expect(out.firewall.netui_vpnclient_mwan4).toMatchObject({
      src: 'lan',
      dest: '*',
      family: 'ipv4',
      ipset: '!netui_vpnskip4',
      dest_ip: ['!203.0.113.0/24'],
      target: 'MARK',
      set_mark: MWAN3_DEFAULT,
    });
    expect(out.firewall.netui_vpnclient_mwan6).toMatchObject({ family: 'ipv6', ipset: '!netui_vpnskip6', dest_ip: ['!2001:db8::1/128'] });
    // The router's lookups to the provider's DNS: no src (mangle_output).
    expect(out.firewall.netui_vpnclient_dnsmark).toMatchObject({ target: 'MARK', set_mark: MWAN3_DEFAULT });
    expect(out.firewall.netui_vpnclient_dnsmark!.src).toBeUndefined();

    // Chosen devices: only theirs, no IPv6 and no DNS (theirs is the router's).
    const some: ClientDraft = { ...ALL, mode: 'some', devices: [{ ip: '192.168.1.201', mac: '02:42:c0:a8:01:c9' }] };
    const s = staged(c, createClientOps(conf(), some, c));
    expect(s.firewall.netui_vpnclient_mwan4).toMatchObject({ src_mac: ['02:42:c0:a8:01:c9'], set_mark: MWAN3_DEFAULT });
    expect(s.firewall.netui_vpnclient_mwan4!.ipset).toBeUndefined();
    expect(s.firewall.netui_vpnclient_mwan6).toBeUndefined();
    expect(s.firewall.netui_vpnclient_dnsmark).toBeUndefined();

    // Off: the rules stay, switched off, so mwan3 has everything back.
    const off = staged(c, createClientOps(conf(), { ...ALL, enabled: false }, c));
    expect(off.firewall.netui_vpnclient_mwan4).toMatchObject({ enabled: '0' });
  });
});

describe('where IPv6 goes, from the rules on the router', () => {
  const v4conf = () => parseWgConf(CONF.replace(', ::/0', '').replace(', fd00:66::2/128', '')) as WgConf;
  const read = (s: Ctx) => normalizeVpnClient(s.network, s.firewall, undefined, undefined, 0, s.dhcp)!;

  it('through a tunnel that carries it, refused around one that does not', () => {
    const c = wrx();
    expect(read(staged(c, createClientOps(conf(), ALL, c))).ipv6Route).toBe('tunnel');
    expect(read(staged(c, createClientOps(v4conf(), ALL, c))).ipv6Route).toBe('blocked');
    const some: ClientDraft = { ...ALL, mode: 'some', devices: [{ ip: '192.168.1.201', mac: '02:42:c0:a8:01:c9' }] };
    expect(read(staged(c, createClientOps(conf(), some, c))).ipv6Route).toBe('blocked');
    // A device without a known MAC cannot be matched for IPv6: said, not hidden.
    expect(read(staged(c, createClientOps(conf(), { ...some, devices: [{ ip: '192.168.1.201' }] }, c))).ipv6Route).toBe('direct');
  });

  it('says a setup from before v0.5 lets it go around until applied again', () => {
    const c = wrx();
    let s = staged(c, createClientOps(v4conf(), ALL, c));
    // What v0.4.11 wrote for all devices: the tunnel's IPv4 routes in main, nothing for IPv6.
    s = staged(s, [
      { op: 'set', config: 'network', section: 'netui_vpnclient_peer', values: { route_allowed_ips: '1' } },
      ...['route', 'main', 'main6', 'all', 'all6', 'self', 'self6'].map(
        (n): UciOp => ({ op: 'delete', config: 'network', section: `netui_vpnclient_${n}` }),
      ),
    ]);
    const v = read(s);
    expect(v.ipv6Route).toBe('direct');
    s = staged(s, editClientOps(v, clientDraft(v, () => undefined), s));
    expect(read(s).ipv6Route).toBe('blocked');
  });
});

describe('IPv6 masquerading into the tunnel', () => {
  it('masquerades IPv6 only for a tunnel that carries it, and adds it to an older setup', () => {
    const c = wrx();
    const v6 = staged(c, createClientOps(conf(), ALL, c));
    expect(v6.firewall.netui_vpnclient_zone).toMatchObject({ masq: '1', masq6: '1' });
    const v4conf = parseWgConf(CONF.replace(', ::/0', '').replace(', fd00:66::2/128', '')) as WgConf;
    expect(staged(c, createClientOps(v4conf, ALL, c)).firewall.netui_vpnclient_zone!.masq6).toBeUndefined();
    // An IPv6 tunnel set up before masq6: the next edit adds it (LAN devices' IPv6 was dropped by the provider).
    const old = staged(v6, [{ op: 'unset', config: 'firewall', section: 'netui_vpnclient_zone', options: ['masq6'] }]);
    const v = normalizeVpnClient(old.network, old.firewall, undefined, undefined, 0, old.dhcp)!;
    expect(editClientOps(v, clientDraft(v, () => undefined), old)).toEqual([
      { op: 'set', config: 'firewall', section: 'netui_vpnclient_zone', values: { masq6: '1' } },
    ]);
  });
});

describe('review findings (v0.5)', () => {
  it('reads an address with a port as the address, and digits as no site', () => {
    expect(parseSkip('203.0.113.7:443')).toEqual({ kind: 'ip4', value: '203.0.113.7' });
    expect(parseSkip('https://203.0.113.7:8443/x')).toEqual({ kind: 'ip4', value: '203.0.113.7' });
    expect(parseSkip('[2001:db8::1]:443')).toEqual({ kind: 'ip6', value: '2001:db8::1' });
    expect(parseSkip('1.2.3')).toBeNull();
  });

  it("keeps a chosen device's MAC when the client list no longer knows the device", () => {
    const c = wrx();
    const d: ClientDraft = { ...ALL, mode: 'some', devices: [{ ip: '192.168.1.201', mac: '02:42:c0:a8:01:c9' }] };
    const s = staged(c, createClientOps(conf(), d, c));
    expect(s.network.netui_vpnclient_dev0).toMatchObject({ src: '192.168.1.201/32', netui_mac: '02:42:c0:a8:01:c9' });
    const v = normalizeVpnClient(s.network, s.firewall, undefined, undefined, 0, s.dhcp)!;
    expect(v.deviceMacs).toEqual({ '192.168.1.201': '02:42:c0:a8:01:c9' });
    // The device is away: nothing changes, its IPv6 stays refused by MAC.
    const draft = clientDraft(v, () => undefined);
    expect(draft.devices).toEqual([{ ip: '192.168.1.201', mac: '02:42:c0:a8:01:c9' }]);
    expect(editClientOps(v, draft, s)).toEqual([]);
    expect(v.ipv6Route).toBe('blocked');
  });

  it("says an IPv6 tunnel without IPv6 masquerading carries only the router's IPv6", () => {
    const c = wrx();
    let s = staged(c, createClientOps(conf(), ALL, c));
    s = staged(s, [{ op: 'unset', config: 'firewall', section: 'netui_vpnclient_zone', options: ['masq6'] }]);
    expect(normalizeVpnClient(s.network, s.firewall, undefined, undefined, 0, s.dhcp)!.ipv6Route).toBe('partly');
  });

  it('knows which devices are on the LAN and what answers from the internet', () => {
    const c = wrx();
    expect(onLan(c.network, '192.168.1.50')).toBe(true);
    expect(onLan(c.network, '192.168.10.50')).toBe(false);
    const outside = reachedFromOutside(c.network, c.firewall);
    expect(outside.servers).not.toContain('vpnclient');
    const fw = staged(c, [
      { op: 'add', config: 'firewall', type: 'redirect', name: 'fwd1', values: { target: 'DNAT', src: 'wan', dest_port: '80' } },
      { op: 'add', config: 'firewall', type: 'redirect', name: 'fwd2', values: { target: 'DNAT', src: 'wan', enabled: '0' } },
    ]);
    expect(reachedFromOutside(fw.network, fw.firewall).forwards).toBe(outside.forwards + 1);
  });
});
