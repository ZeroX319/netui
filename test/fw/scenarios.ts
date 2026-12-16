// Firewall setups for the packet test (scripts/test-fw.sh): each is compiled
// by the real fw4, loaded into a kernel, and probed with real connections
// between one network namespace per device. The Access Map's model has to
// predict every result.
//
// Rows are [section name, type, values] in config order; '@' names are
// anonymous sections. Zones list networks only: the plan adds each network's
// bridge as the zone's device (no netifd runs in the test).

export type Row = [name: string, type: string, values: Record<string, string | string[]>];

export interface Scenario {
  name: string;
  /** Network id -> device names on it (first octets come from the plan). */
  networks: Record<string, string[]>;
  firewall: Row[];
  /** Pairs to leave out, "from>to", where the model says it cannot tell. */
  note?: string;
}

const defaults = (forward = 'REJECT'): Row => ['@defaults', 'defaults', { input: 'REJECT', output: 'ACCEPT', forward }];
const zone = (name: string, networks: string[], input: string, forward: string, extra: Record<string, string | string[]> = {}): Row => [
  `z_${name}`,
  'zone',
  { name, network: networks, input, output: 'ACCEPT', forward, ...extra },
];
const wan = (): Row => zone('wan', ['wan'], 'REJECT', 'DROP', { masq: '1' });
const fwd = (src: string, dest: string, extra: Record<string, string> = {}): Row => [`f_${src}_${dest}`, 'forwarding', { src, dest, ...extra }];
const rule = (name: string, values: Record<string, string | string[]>): Row => [name, 'rule', { name, ...values }];
const redirect = (name: string, values: Record<string, string | string[]>): Row => [name, 'redirect', { name, target: 'DNAT', ...values }];
const essentials = (z: string): Row[] => [
  rule(`${z}_dhcp`, { src: z, proto: 'udp', dest_port: '67-68', target: 'ACCEPT', family: 'ipv4' }),
  rule(`${z}_dns`, { src: z, proto: ['tcp', 'udp'], dest_port: '53', target: 'ACCEPT' }),
];

// Addresses the plan gives: network i (in order) is 10.9.<i+1>.0/24, its
// gateway .1, its hosts .10, .11, ...; a host's MAC is 02:00:00:00:<net>:<host>.
export const ip = (net: number, host: number) => `10.9.${net + 1}.${10 + host}`;
export const mac = (net: number, host: number) => `02:00:00:00:0${net + 1}:${(10 + host).toString(16)}`;

export const SCENARIOS: Scenario[] = [
  {
    // The mockup's house: a server network with the router left open to it,
    // guests, one device's exception toward the LAN, port forwards with one
    // shadowed by an earlier one.
    name: 'server-home',
    networks: { lan: ['laptop', 'backup'], servers: ['media', 'nas'], guest: ['phone'] },
    firewall: [
      defaults(),
      zone('lan', ['lan'], 'ACCEPT', 'ACCEPT'),
      wan(),
      zone('servers', ['servers'], 'ACCEPT', 'REJECT'),
      zone('guest', ['guest'], 'REJECT', 'REJECT'),
      fwd('lan', 'wan'),
      fwd('lan', 'servers'),
      fwd('servers', 'wan'),
      fwd('guest', 'wan'),
      rule('renew', { src: 'wan', proto: 'udp', dest_port: '68', target: 'ACCEPT', family: 'ipv4' }),
      ...essentials('guest'),
      rule('nas_backup', { src: 'servers', dest: 'lan', src_mac: [mac(1, 1)], dest_ip: [ip(0, 1)], proto: 'tcp', dest_port: '22', target: 'ACCEPT' }),
      redirect('web', { src: 'wan', dest: 'servers', proto: 'tcp', src_dport: '443', dest_ip: ip(1, 0) }),
      redirect('alt', { src: 'wan', dest: 'servers', proto: 'tcp', src_dport: '8080', dest_ip: ip(1, 0), dest_port: '80' }),
      redirect('old_nas', { src: 'wan', dest: 'servers', proto: 'tcp', src_dport: '8081', dest_ip: ip(1, 1) }),
      redirect('dev', { src: 'wan', dest: 'servers', proto: 'tcp', src_dport: '8080-8082', dest_ip: ip(1, 0) }),
    ],
  },
  {
    // Rules for "any zone" against rules for one zone: which comes first?
    name: 'any-zone-rules',
    networks: { lan: ['laptop'], iot: ['plug'], cams: ['cam'] },
    firewall: [
      defaults(),
      zone('lan', ['lan'], 'ACCEPT', 'ACCEPT'),
      wan(),
      zone('iot', ['iot'], 'REJECT', 'REJECT'),
      zone('cams', ['cams'], 'REJECT', 'REJECT'),
      fwd('lan', 'wan'),
      fwd('lan', 'iot'),
      fwd('iot', 'wan'),
      // A zone rule first in the config, an any-zone block after it.
      rule('lan_to_cams', { src: 'lan', dest: 'cams', proto: 'tcp', dest_port: '554', target: 'ACCEPT' }),
      rule('nobody_554', { src: '*', dest: 'cams', proto: 'tcp', dest_port: '554', target: 'REJECT' }),
      // An any-zone allow, then a zone block after it.
      rule('all_to_cams_web', { src: '*', dest: 'cams', proto: 'tcp', dest_port: '80', target: 'ACCEPT' }),
      rule('iot_not_cams', { src: 'iot', dest: 'cams', target: 'REJECT' }),
      // Input from any zone.
      rule('any_ssh', { src: '*', proto: 'tcp', dest_port: '22', target: 'ACCEPT' }),
      rule('iot_no_ssh', { src: 'iot', proto: 'tcp', dest_port: '22', target: 'REJECT' }),
      // From one zone to anywhere.
      rule('cams_ntp', { src: 'cams', dest: '*', proto: 'udp', dest_port: '123', target: 'ACCEPT' }),
      ...essentials('iot'),
    ],
  },
  {
    // Two networks in one zone, a network in no zone, and a default forward
    // policy that accepts.
    name: 'zones-and-defaults',
    networks: { lan: ['laptop'], office: ['desk'], lab: ['bench'], loose: ['stray'] },
    firewall: [
      defaults('ACCEPT'),
      zone('lan', ['lan', 'office'], 'ACCEPT', 'REJECT'),
      wan(),
      zone('lab', ['lab'], 'REJECT', 'ACCEPT'),
      fwd('lan', 'wan'),
      rule('office_to_lan_web', { src: 'lan', dest: 'lan', src_ip: ['10.9.2.0/24'], dest_ip: ['10.9.1.0/24'], proto: 'tcp', dest_port: '443', target: 'ACCEPT' }),
      rule('lab_no_lan_smb', { src: 'lab', dest: 'lan', proto: 'tcp', dest_port: '445', target: 'REJECT' }),
      ...essentials('lab'),
    ],
  },
  {
    // Blocks carved out of an allowed path, protocol-only rules, a family
    // limit, and rules to the router with an address.
    name: 'partial-rules',
    networks: { lan: ['laptop', 'tablet'], srv: ['box'] },
    firewall: [
      defaults(),
      zone('lan', ['lan'], 'REJECT', 'ACCEPT'),
      wan(),
      zone('srv', ['srv'], 'REJECT', 'REJECT'),
      fwd('lan', 'wan'),
      fwd('lan', 'srv'),
      rule('no_smb', { src: 'lan', dest: 'srv', proto: 'tcp', dest_port: '445', target: 'REJECT' }),
      rule('tablet_nothing', { src: 'lan', dest: 'srv', src_mac: [mac(0, 1)], target: 'REJECT' }),
      rule('srv_udp_only', { src: 'srv', dest: 'lan', proto: 'udp', target: 'ACCEPT' }),
      rule('srv_v6_web', { src: 'srv', dest: 'lan', proto: 'tcp', dest_port: '80', family: 'ipv6', target: 'ACCEPT' }),
      rule('lan_admin', { src: 'lan', dest_ip: ['10.9.1.1'], proto: 'tcp', dest_port: '443', target: 'ACCEPT' }),
      rule('lan_dns', { src: 'lan', proto: ['tcp', 'udp'], dest_port: '53', target: 'ACCEPT' }),
      rule('srv_ssh_from_box', { src: 'srv', src_ip: [ip(1, 0)], proto: 'tcp', dest_port: '22', target: 'ACCEPT' }),
    ],
  },
  {
    // Port forwards: all ports of a protocol, limited senders, a block rule in
    // front of a forward, a forward from a local network, and the internet
    // let straight into a network by a rule.
    name: 'forwards',
    networks: { lan: ['pc'], dmz: ['web', 'game'] },
    firewall: [
      defaults(),
      zone('lan', ['lan'], 'ACCEPT', 'ACCEPT'),
      wan(),
      zone('dmz', ['dmz'], 'REJECT', 'REJECT'),
      fwd('lan', 'wan'),
      fwd('dmz', 'wan'),
      rule('wan_no_dmz_9000', { src: 'wan', dest: 'dmz', proto: 'tcp', dest_port: '9000', target: 'REJECT' }),
      rule('wan_dmz_isakmp', { src: 'wan', dest: 'dmz', proto: 'udp', dest_port: '500', target: 'ACCEPT' }),
      redirect('web', { src: 'wan', dest: 'dmz', proto: 'tcp', src_dport: '80', dest_ip: ip(1, 0) }),
      redirect('blocked_one', { src: 'wan', dest: 'dmz', proto: 'tcp', src_dport: '9000', dest_ip: ip(1, 0) }),
      redirect('friends', { src: 'wan', dest: 'dmz', proto: 'tcp', src_dport: '2222', src_ip: '198.51.100.7', dest_ip: ip(1, 1), dest_port: '22' }),
      redirect('all_udp', { src: 'wan', dest: 'dmz', proto: 'udp', dest_ip: ip(1, 1) }),
      redirect('lan_to_web', { src: 'lan', dest: 'dmz', proto: 'tcp', src_dport: '8443', dest_ip: ip(1, 0), dest_port: '443' }),
      // A forwarded range with rules that block only its two ends.
      rule('wan_no_dmz_ends', { src: 'wan', dest: 'dmz', proto: 'tcp', dest_port: '7000 7010', target: 'REJECT' }),
      redirect('range', { src: 'wan', dest: 'dmz', proto: 'tcp', src_dport: '7000-7010', dest_ip: ip(1, 0) }),
      ...essentials('dmz'),
    ],
  },
  {
    // The odd corners: a zone switched off, forwardings for any zone, a DMZ
    // the way netui writes it, forwards to the router itself, lists and
    // negations in rules.
    name: 'odd-corners',
    networks: { lan: ['pc', 'tv'], kids: ['pad'], old: ['relic'], open: ['kiosk'] },
    firewall: [
      defaults(),
      zone('lan', ['lan'], 'ACCEPT', 'ACCEPT'),
      wan(),
      zone('kids', ['kids'], 'REJECT', 'REJECT'),
      zone('old', ['old'], 'ACCEPT', 'ACCEPT', { enabled: '0' }),
      zone('open', ['open'], 'REJECT', 'REJECT'),
      fwd('lan', 'wan'),
      fwd('kids', 'wan'),
      ['f_open_any', 'forwarding', { src: 'open', dest: '*' }],
      ['f_off', 'forwarding', { src: 'kids', dest: 'lan', enabled: '0' }],
      rule('kids_two_hosts', { src: 'kids', dest: 'lan', dest_ip: [ip(0, 1), '10.9.1.200'], proto: 'tcp', dest_port: '8009 8443', target: 'ACCEPT' }),
      rule('kids_not_22', { src: 'kids', dest: 'lan', proto: 'tcp', dest_port: '!22', dest_ip: [ip(0, 0)], target: 'ACCEPT' }),
      rule('lan_tcp_router_off', { src: 'lan', proto: 'tcp', dest_port: '8080', target: 'REJECT' }),
      rule('disabled_rule', { src: 'kids', dest: 'lan', target: 'ACCEPT', enabled: '0' }),
      rule('kids_block_then_allow_1', { src: 'kids', proto: 'tcp', dest_port: '443', target: 'REJECT' }),
      rule('kids_block_then_allow_2', { src: 'kids', proto: 'tcp', dest_port: '80 443', target: 'ACCEPT' }),
      ...essentials('kids'),
      redirect('to_router', { src: 'wan', proto: 'tcp', src_dport: '2200', dest_port: '22' }),
      redirect('force_dns', { src: 'kids', proto: ['tcp', 'udp'], src_dport: '53', dest_port: '53' }),
      ['dmz_a', 'redirect', { name: 'netui: DMZ', target: 'DNAT', src: 'wan', dest: 'lan', proto: ['tcp', 'udp'], src_dport: '1-2199', dest_ip: ip(0, 1) }],
      ['dmz_b', 'redirect', { name: 'netui: DMZ', target: 'DNAT', src: 'wan', dest: 'lan', proto: ['tcp', 'udp'], src_dport: '2201-65535', dest_ip: ip(0, 1) }],
    ],
  },
  {
    // fw4's fine print: wildcard forwardings, a forwarding within one zone,
    // protocol and MAC spellings, negated addresses, a rule without a target,
    // a forwarding for IPv6 only, a forward to the router's own address, and
    // a limited forward that does not take the port from the one after it.
    name: 'fine-print',
    networks: { lan: ['pc', 'nas'], office: ['desk'], iot: ['plug', 'bulb'], guest: ['phone'], lab: ['rig'] },
    firewall: [
      defaults(),
      zone('lan', ['lan', 'office'], 'ACCEPT', 'REJECT'),
      wan(),
      zone('iot', ['iot'], 'REJECT', 'REJECT'),
      zone('guest', ['guest'], 'REJECT', 'REJECT'),
      zone('lab', ['lab'], 'REJECT', 'REJECT'),
      fwd('lan', 'wan'),
      fwd('lan', 'lan'),
      fwd('iot', 'wan'),
      ['f_any_lab', 'forwarding', { src: '*', dest: 'lab' }],
      ['f_guest_v6', 'forwarding', { src: 'guest', dest: 'lan', family: 'ipv6' }],
      rule('lab_closed_to_iot', { src: 'iot', dest: 'lab', target: 'REJECT' }),
      rule('spelled', { src: 'guest', dest: 'iot', proto: 'tcpudp', dest_port: '1883', target: 'ACCEPT' }),
      rule('numbered', { src: 'guest', proto: '6', dest_port: '8080', target: 'ACCEPT' }),
      rule('anyproto', { src: 'guest', dest: 'wan', proto: 'any', target: 'ACCEPT' }),
      rule('dashed_mac', { src: 'iot', dest: 'lan', src_mac: [mac(2, 0).replace(/:/g, '-').toUpperCase()], proto: 'tcp', dest_port: '445', target: 'ACCEPT' }),
      rule('not_mac', { src: 'iot', dest: 'lan', src_mac: [`!${mac(2, 0)}`], proto: 'tcp', dest_port: '9000', target: 'ACCEPT' }),
      rule('not_ip', { src: 'iot', dest: 'wan', src_ip: [`!${ip(2, 1)}`], proto: 'tcp', dest_port: '443', target: 'REJECT' }),
      rule('no_target', { src: 'lan', dest: 'wan', proto: 'tcp', dest_port: '80' }),
      rule('v4_block', { src: 'iot', dest: 'wan', src_ip: [ip(2, 0)], proto: 'udp', target: 'REJECT' }),
      redirect('to_router_ip', { src: 'wan', proto: 'tcp', src_dport: '8443', dest_ip: '10.9.1.1', dest_port: '443' }),
      redirect('friends_first', { src: 'wan', dest: 'lan', proto: 'tcp', src_dport: '2222', src_ip: '198.51.100.7', dest_ip: ip(0, 0), dest_port: '22' }),
      redirect('everyone_after', { src: 'wan', dest: 'lan', proto: 'tcp', src_dport: '2222', dest_ip: ip(0, 1), dest_port: '22' }),
      redirect('no_source', { proto: 'tcp', src_dport: '81', dest_ip: ip(0, 0) }),
      ...essentials('iot'),
    ],
  },
  {
    // A VPN server's zone set up by hand with masquerading (a bridge stands in
    // for the tunnel): its devices reach the LAN and go out through the WAN,
    // and nothing from the internet gets in through it. Two zones leave a
    // policy out and take the defaults': the tunnel's forward, the cameras'
    // input (Accept here, so they reach the router).
    name: 'vpn-server-masq',
    networks: { lan: ['pc', 'nas'], wg0: ['phone', 'tablet'], cams: ['cam'] },
    firewall: [
      ['@defaults', 'defaults', { input: 'ACCEPT', output: 'ACCEPT', forward: 'REJECT' }],
      zone('lan', ['lan'], 'ACCEPT', 'ACCEPT'),
      wan(),
      ['z_wireguard', 'zone', { name: 'wireguard', network: ['wg0'], input: 'ACCEPT', output: 'ACCEPT', masq: '1' }],
      ['z_cams', 'zone', { name: 'cams', network: ['cams'], output: 'ACCEPT', forward: 'REJECT' }],
      fwd('lan', 'wan'),
      fwd('wireguard', 'lan'),
      fwd('wireguard', 'wan'),
      fwd('lan', 'wireguard'),
      fwd('lan', 'cams'),
    ],
  },
];
