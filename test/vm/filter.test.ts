// Content filtering next to the VPN service, on real OpenWrt: the filter
// refuses DNS to any server but its own, on every way out. A filter set
// before the VPN service existed has one rule, for the WAN zone: DNS leaving
// through the tunnel passes until the filter is repaired.
//
// Two stand-in DNS servers answer on TCP port 53 here with the address the
// request came from (like echo.py): "another server" and the family filter's
// first resolver, both reached through the tunnel.

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { filterOps, normalizeFilters, RESOLVERS } from '../../src/model/contentFilter';
import { createClientOps, deleteClientOps, parseWgConf, type ClientDraft, type WgConf } from '../../src/model/vpnClient';
import { apply, config, ensureWireguard, fromLan, login, ROUTER_KEY, SERVER_PUB, ssh, until } from './router';

const VIA_VPN = '10.66.0.2';
const ECHO = 'http://198.51.100.10:8000';
const FILTER_IP = RESOLVERS.family.v4[0];
const OTHER_DNS = 'http://198.51.100.10:53';
const FILTER_DNS = `http://${FILTER_IP}:53`;

const CONF = `[Interface]
PrivateKey = ${ROUTER_KEY}
Address = ${VIA_VPN}/32

[Peer]
PublicKey = ${SERVER_PUB}
AllowedIPs = 0.0.0.0/0
Endpoint = 10.0.2.2:51820
PersistentKeepalive = 25
`;

const subnets = [{ network: 'lan', address: '192.168.1.0', prefix: 24, gateway: '192.168.1.1' }];
const ctx = async () => ({ network: await config('network'), firewall: await config('firewall'), dhcp: await config('dhcp') });
const state = async () => {
  const c = await ctx();
  return { c, f: normalizeFilters(['lan'], c.dhcp, c.firewall, c.network)[0]! };
};
const set = async (level: 'none' | 'family') => {
  const { c, f } = await state();
  return filterOps(f, level, { dhcp: c.dhcp, fw: c.firewall, subnets, network: c.network });
};

// Separate processes: the test's own calls (execFileSync) block this one while they wait.
const ANSWER = `
import http.server, socketserver, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        b = (self.client_address[0] + '\\n').encode()
        self.send_response(200); self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)
    def log_message(self, *a): pass
socketserver.TCPServer.allow_reuse_address = True
socketserver.TCPServer((sys.argv[1], 53), H).serve_forever()
`;
const servers: ChildProcess[] = [];
const listen = (address: string) => servers.push(spawn('python3', ['-c', ANSWER, address], { stdio: 'ignore' }));

describe('Content filter with a VPN service', () => {
  beforeAll(async () => {
    execFileSync('ip', ['addr', 'replace', `${FILTER_IP}/32`, 'dev', 'lo']);
    listen('198.51.100.10');
    listen(FILTER_IP);
    await login();
    await ensureWireguard();
  });

  afterAll(() => {
    for (const s of servers) s.kill();
    execFileSync('ip', ['addr', 'del', `${FILTER_IP}/32`, 'dev', 'lo']);
  });

  it('a filter from before the VPN service lets other DNS servers through the tunnel', async () => {
    const draft: ClientDraft = { enabled: true, mode: 'all', devices: [], killSwitch: false, skip: [], sites: [] };
    await apply(createClientOps(parseWgConf(CONF) as WgConf, draft, await ctx()));
    expect(await until(() => /\t[1-9]\d*$/m.test(ssh('wg show vpnclient latest-handshakes', true)), 60_000)).toBe(true);
    expect(await until(() => fromLan(ECHO) === VIA_VPN)).toBe(true);
    expect(fromLan(OTHER_DNS)).toBe(VIA_VPN);

    // The filter as it was written with one way out: a rule for the WAN zone only.
    const ops = await set('family');
    const old = ops.filter((o) => !(o.op === 'add' && o.config === 'firewall' && o.values.dest !== 'wan'));
    expect(ops.length - old.length).toBe(1);
    await apply(old);

    const { f } = await state();
    expect(f).toMatchObject({ level: 'family', incomplete: true, uncovered: ['vpnclient'] });
    // The hole, with real packets: another DNS server answers, through the tunnel.
    expect(fromLan(OTHER_DNS)).toBe(VIA_VPN);
  });

  it('repaired, it refuses other DNS servers through the tunnel too, and lets its own through', async () => {
    const repair = await set('family');
    expect(repair).toHaveLength(1);
    expect(repair[0]).toMatchObject({ op: 'add', config: 'firewall', values: { dest: 'vpnclient', target: 'REJECT' } });
    await apply(repair);

    expect((await state()).f).toMatchObject({ level: 'family', incomplete: false, uncovered: [] });
    expect(await until(() => fromLan(OTHER_DNS) === '', 30_000)).toBe(true);
    expect(fromLan(FILTER_DNS)).toBe(VIA_VPN);
    // Everything that is not DNS goes on as before.
    expect(fromLan(ECHO)).toBe(VIA_VPN);
    // The firewall took both rules as written: nothing skipped.
    expect(ssh('fw4 check 2>&1', true)).not.toMatch(/netui: filter lan.*(skip|ignor|invalid)/i);
    expect(ssh('nft list ruleset').match(/!fw4: netui: filter lan/g)!.length).toBeGreaterThanOrEqual(4);
  });

  it('switched off, both rules go; without the VPN service one rule is the whole filter', async () => {
    await apply(await set('none'));
    expect((await state()).f).toMatchObject({ level: 'none', rules: [], incomplete: false });
    expect(await until(() => fromLan(OTHER_DNS) === VIA_VPN, 30_000)).toBe(true);
    expect(ssh('nft list ruleset')).not.toMatch(/netui: filter lan/);

    await apply(deleteClientOps(await ctx()));
    const direct = await until(() => {
      const a = fromLan(OTHER_DNS);
      return a && a !== VIA_VPN ? a : '';
    }, 30_000);
    expect(direct).not.toBe('');

    const ops = await set('family');
    expect(ops.filter((o) => o.op === 'add' && o.config === 'firewall')).toHaveLength(1);
    await apply(ops);
    expect((await state()).f).toMatchObject({ level: 'family', incomplete: false, uncovered: [] });
    expect(await until(() => fromLan(OTHER_DNS) === '', 30_000)).toBe(true);

    await apply(await set('none'));
    expect(await until(() => fromLan(OTHER_DNS) !== '', 30_000)).toBe(true);
  });
});
