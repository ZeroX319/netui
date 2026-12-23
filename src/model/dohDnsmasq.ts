// What https-dns-proxy does to dnsmasq's section in `dhcp`, and how netui
// undoes it (see model/doh.ts for why every change to its config needs that).
// A module of its own so Content Filtering, which also changes the proxy's
// config, can use it without the rest of the DNS over HTTPS card.

import type { UciConfig } from '../api/types';
import { diffSection, list, sectionsOfType, str, type UciOp } from '../api/uci';
import { dnsmasqSection } from './dns';

/** The port netui gives the proxy. */
export const PORT = '5053';

/** Whether the proxy runs: dnsmasq points at it. */
export function dohActive(dhcp: UciConfig | undefined): boolean {
  return list(dhcp && dnsmasqSection(dhcp)?.doh_server).length > 0;
}

/** Domains the proxy answers itself so browsers keep using the router's DNS (force_dns). */
const CANARIES = ['/mask.icloud.com/', '/mask-h2.icloud.com/', '/use-application-dns.net/'];

/**
 * Ops that return dnsmasq's section to its state before the proxy: the
 * user's servers (current and backed up) without the proxy's own entries,
 * noresolv as backed up, and none of the proxy's bookkeeping options.
 */
export function dohDhcpCleanOps(dhcp: UciConfig, cfg: UciConfig): UciOp[] {
  const s = dnsmasqSection(dhcp);
  if (!s) return [];
  const doh = list(s.doh_server);
  const ports = new Set([
    PORT,
    '5054',
    ...sectionsOfType(cfg, 'https-dns-proxy').map((x) => str(x.listen_port)),
    ...doh.map((v) => v.split('#')[1]),
  ]);
  const own = (v: string) => {
    const m = /^(?:127\.0\.0\.1|::1)#(\d+)$/.exec(v);
    return doh.includes(v) || CANARIES.includes(v) || (!!m && ports.has(m[1]));
  };
  const servers = [...new Set([...list(s.server), ...list(s.doh_backup_server)])].filter((v) => v && !own(v));
  const nr = str(s.doh_backup_noresolv);
  return diffSection('dhcp', s['.name'], s, {
    server: servers,
    noresolv: nr === undefined ? str(s.noresolv) : nr === '-1' ? '' : nr,
    doh_server: [],
    doh_backup_server: [],
    doh_backup_noresolv: '',
  });
}
