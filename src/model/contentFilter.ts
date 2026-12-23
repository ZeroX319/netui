// Content filtering per network through public filtering resolvers
// (Cloudflare for Families). Three pieces:
//   dhcp <pool>.dhcp_option  "6,<v4>,<v4>"    dnsmasq hands these out over DHCPv4.
//                                             Written with dns.ts setDhcpOption, so
//                                             it replaces a custom DNS entry from the
//                                             Networks page rather than adding a
//                                             second option 6; switching off removes
//                                             option 6 only while it is still ours.
//   dhcp <pool>.dns          <v6> <v6>        odhcpd (and dnsmasq DHCPv6) announce
//                                             these instead of the router over RA and
//                                             DHCPv6. Same override/remove rule.
//   firewall rule "netui: filter <net>"      REJECT tcp/udp 53 and 853 from the
//                                             network to the internet unless the
//                                             destination is one of the resolvers.
//                                             One rule per way out (the WAN zone, a
//                                             VPN service's, ...), all by that name:
//                                             a rule names one destination zone, and
//                                             DNS leaving through another would pass.
// Every other dhcp_option entry is kept in place.
//
// Ad blocking (adblock-fast) and DNS over HTTPS (https-dns-proxy) each have a
// "force DNS" of their own: a redirect of port 53 from the networks they list
// (by name, used as the zone name; "lan" when unset) to the router. It comes
// before this filter's rules and catches every lookup, the filter's own
// servers' too, so the router answers them unfiltered. A filtered network
// they cover counts as partly applied; turning a filter on (or Repair) turns
// their force DNS off, as saving ad blocking with a filter on already does,
// and marks it (netui_force_dns '1'; both packages ignore options they do not
// know). Turning the last filter off turns a marked force DNS on again.
//
// Lookups that leave through a VPN tunnel may never reach the filter: some
// providers answer every plain DNS lookup in the tunnel themselves (seen on the
// bench: an answer from an address with no DNS server). netui cannot tell, so
// it says so, unless the filter's servers are on the tunnel's skip list (a
// network rule "to <server> lookup main", as the VPN service writes it).

import type { UciConfig, UciSection, UciValue } from '../api/types';
import { bool, diffSection, list, sectionsOfType, str, type UciOp } from '../api/uci';
import { findDhcpOption, setDhcpOption } from './dns';
import { dohActive, dohDhcpCleanOps } from './dohDnsmasq';
import { isTunnelNetwork, networkLabel, type Subnet } from './network';
import { inSubnet, parseCidr } from '../lib/ip';
import { policyMatrix, zoneList, zoneOfNetwork } from './policy';

export type FilterLevel = 'none' | 'malware' | 'family';

export const RESOLVERS: Record<Exclude<FilterLevel, 'none'>, { v4: [string, string]; v6: [string, string] }> = {
  malware: { v4: ['1.1.1.2', '1.0.0.2'], v6: ['2606:4700:4700::1112', '2606:4700:4700::1002'] },
  family: { v4: ['1.1.1.3', '1.0.0.3'], v6: ['2606:4700:4700::1113', '2606:4700:4700::1003'] },
};

export const FILTER_PREFIX = 'netui: filter ';

const LEVELS = ['malware', 'family'] as const;
type Level = (typeof LEVELS)[number];
const dhcpOption = (l: Level) => `6,${RESOLVERS[l].v4.join(',')}`;
const sameList = (a: string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

export interface NetworkFilter {
  network: string;
  level: FilterLevel;
  /** dhcp section serving the network. */
  pool?: string;
  zone?: string;
  /** netui's firewall rule for this network (the first, when there are several ways out). */
  rule?: string;
  /** Every rule of this network's filter. */
  rules: string[];
  /** Ways out (zone names) the rules do not cover: DNS to any server passes there. */
  uncovered: string[];
  /** Services that send this network's DNS to the router (see the top of this file): 'ad blocking', 'DNS over HTTPS'. */
  bypass: string[];
  /** VPN tunnels its lookups may leave through, where the provider may answer them itself (labels). */
  tunnels: string[];
  /** Custom DNS servers (Networks page or LuCI) a filter would override. */
  foreignDns: string[];
  /** The DHCP and firewall halves disagree (edited elsewhere, or half-applied), a way out is not covered, or a service sends its DNS to the router. */
  incomplete: boolean;
  /** Why filtering cannot be switched on. */
  blocker?: string;
}

function levelFromOptions(opts: string[]): FilterLevel {
  const six = findDhcpOption(opts, 6);
  return LEVELS.find((l) => sameList(six, [dhcpOption(l)])) ?? 'none';
}

function levelFromRule(dest: string[]): FilterLevel {
  return LEVELS.find((l) => dest.includes(`!${RESOLVERS[l].v4[0]}`)) ?? 'none';
}

/**
 * The zones the filtered network's DNS can leave through: internet zones its
 * zone may forward to (a forwarding, or the default forward policy), the one
 * called wan first. A VPN service only the LAN uses is no way out for the IoT
 * network. With none (or no zone), the first internet zone, as before.
 */
function waysOut(fw: UciConfig, network: UciConfig | undefined, zone: string | undefined): string[] {
  const inet = zoneList(fw, network).filter((z) => z.internet).map((z) => z.name);
  const sorted = [...inet.filter((n) => n === 'wan'), ...inet.filter((n) => n !== 'wan')];
  const m = zone ? policyMatrix(fw, undefined, network) : undefined;
  const open = m ? sorted.filter((z) => z !== zone && m.cell(zone!, z).verdict === 'allow') : [];
  return open.length ? open : sorted.slice(0, 1).concat(sorted.length ? [] : ['wan']);
}

/** The configs of the services that can force DNS to the router; a missing one is not installed. */
export interface DnsForcers {
  adblock?: UciConfig;
  doh?: UciConfig;
}

const names = (v: Parameters<typeof list>[0]) => list(v).flatMap((x) => x.split(/[\s,]+/)).filter(Boolean);

/** The ways out that are VPN tunnels, unless the filter's servers skip them. */
function tunnelsOut(ways: string[], fw: UciConfig, net: UciConfig | undefined, level: Level): string[] {
  if (!net) return [];
  const skips = sectionsOfType(net, 'rule')
    .filter((r) => str(r.lookup) === 'main' && !bool(r.disabled, false))
    .map((r) => parseCidr(str(r.dest) ?? ''))
    .filter((c): c is { address: string; prefix: number } => !!c);
  if (RESOLVERS[level].v4.every((ip) => skips.some((c) => inSubnet(ip, c.address, c.prefix)))) return [];
  return zoneList(fw, net)
    .filter((z) => ways.includes(z.name))
    .flatMap((z) =>
      z.networks.filter((n) => {
        const i = net[n];
        return !!i && !bool(i.disabled, false) && isTunnelNetwork({ proto: str(i.proto) ?? '', device: str(i.device) });
      }),
    )
    .map(networkLabel);
}

/**
 * Packages among `ops` whose only change is their force DNS: their own reload
 * picks it up, so the follow-up step after the apply (for ad blocking, a new
 * download of every block list) is not needed.
 */
export function forceDnsOnly(ops: UciOp[]): string[] {
  const keys = (o: UciOp) => (o.op === 'set' ? Object.keys(o.values) : o.op === 'unset' ? o.options : null);
  const only = (pkg: string) => {
    const mine = ops.filter((o) => o.config === pkg);
    return mine.length > 0 && mine.every((o) => o.op !== 'add' && o.section === 'config' && !!keys(o)?.every((k) => k === 'force_dns' || k === FORCE_MARK));
  };
  return ['adblock-fast', 'https-dns-proxy'].filter(only);
}

/** Marks a force DNS netui turned off for a filter: on again once no network is filtered. */
export const FORCE_MARK = 'netui_force_dns';

/**
 * A package's force DNS as the switch shows it (its `config` section; the
 * packages' default is on). With a filtered network: what the user wants, on
 * or off only for the filter (marked). Otherwise what it is: a mark left
 * behind (a filter removed outside netui) does not make it on. Besides the
 * port 53 redirect it rejects DNS over TLS (port 853) leaving the network,
 * which breaks a phone's private DNS set to a server name (issue #25).
 */
export function wantsForce(c: UciSection | undefined, filtered = false): boolean {
  return bool(c?.force_dns, true) || (filtered && str(c?.[FORCE_MARK]) === '1');
}

/**
 * The firewall zones a package's force DNS covers: its list of names (used as
 * zone names), "lan" when unset. Other networks' devices are left alone.
 */
export function forceZones(pkg: 'adblock-fast' | 'https-dns-proxy', c: UciSection | undefined): string[] {
  const zones = names(pkg === 'adblock-fast' ? c?.force_dns_interface : c?.force_dns_src_interface);
  return zones.length ? zones : ['lan'];
}

/**
 * Ops that make a package's force DNS what the user wants. While a network
 * is filtered it stays off and the wish is kept in the mark, so turning the
 * last filter off turns it on again; a user's "off" carries no mark.
 */
export function packageForceOps(pkg: 'adblock-fast' | 'https-dns-proxy', c: UciSection | undefined, want: boolean, filtered: boolean): UciOp[] {
  if (!c) return [];
  const force = want && !filtered;
  const mark = want && filtered;
  const values: Record<string, UciValue> = {};
  if (bool(c.force_dns, true) !== force) values.force_dns = force ? '1' : '0';
  if (mark && str(c[FORCE_MARK]) !== '1') values[FORCE_MARK] = '1';
  const ops: UciOp[] = Object.keys(values).length ? [{ op: 'set', config: pkg, section: 'config', values }] : [];
  if (!mark && c[FORCE_MARK] !== undefined) ops.push({ op: 'unset', config: pkg, section: 'config', options: [FORCE_MARK] });
  return ops;
}

/** Force DNS turned back on where netui turned it off. */
function restoreForcing(s: DnsForcers | undefined): UciOp[] {
  const pkgs = [['adblock-fast', s?.adblock], ['https-dns-proxy', s?.doh]] as const;
  return pkgs.flatMap(([pkg, cfg]): UciOp[] =>
    str(cfg?.config?.[FORCE_MARK]) === '1'
      ? [
          { op: 'set', config: pkg, section: 'config', values: { force_dns: '1' } },
          { op: 'unset', config: pkg, section: 'config', options: [FORCE_MARK] },
        ]
      : [],
  );
}

/** Which services send this zone's DNS to the router right now, with the ops that stop them. */
function forcing(zone: string | undefined, s: DnsForcers | undefined, dhcp: UciConfig): { name: string; ops: UciOp[] }[] {
  if (!zone || !s) return [];
  const out: { name: string; ops: UciOp[] }[] = [];
  const off = (pkg: 'adblock-fast' | 'https-dns-proxy'): UciOp[] => [{ op: 'set', config: pkg, section: 'config', values: { force_dns: '0', [FORCE_MARK]: '1' } }];
  const a = s.adblock?.config;
  if (a && bool(a.enabled, false) && bool(a.force_dns, true)) {
    if (forceZones('adblock-fast', a).includes(zone)) out.push({ name: 'ad blocking', ops: off('adblock-fast') });
  }
  const d = s.doh?.config;
  if (d && bool(d.force_dns, true) && dohActive(dhcp)) {
    if (forceZones('https-dns-proxy', d).includes(zone)) out.push({ name: 'DNS over HTTPS', ops: off('https-dns-proxy') });
  }
  return out;
}

/**
 * `netConfig` (the network config) tells a VPN server's zone from a way out; without it the firewall config alone decides.
 * `forcers`: ad blocking's and DNS over HTTPS's configs, when known.
 */
export function normalizeFilters(networks: string[], dhcp: UciConfig, fw: UciConfig, netConfig?: UciConfig, forcers?: DnsForcers): NetworkFilter[] {
  const pools = sectionsOfType(dhcp, 'dhcp');
  const rules = sectionsOfType(fw, 'rule');
  return networks.map((network) => {
    const out = waysOut(fw, netConfig, zoneOfNetwork(fw, network)?.name);
    const pool = pools.find((p) => str(p.interface) === network);
    const opts = list(pool?.dhcp_option);
    const mine = rules.filter((r) => str(r.name) === `${FILTER_PREFIX}${network}`);
    const rule = mine[0];
    const fromDhcp = levelFromOptions(opts);
    // Every rule has to be for the same level: one left at another level is a hole.
    const levels = new Set(mine.map((r) => levelFromRule(list(r.dest_ip))));
    const fromRule = levels.size === 1 ? [...levels][0]! : 'none';
    const live = mine.filter((r) => bool(r.enabled, true));
    const dests = new Set(live.map((r) => str(r.dest)));
    const uncovered = !mine.length || dests.has('*') ? [] : out.filter((z) => !dests.has(z));
    const v6 = list(pool?.dns);
    const zone = zoneOfNetwork(fw, network)?.name;
    const f: NetworkFilter = {
      network,
      level: fromDhcp !== 'none' ? fromDhcp : fromRule,
      pool: pool?.['.name'],
      zone,
      rule: rule?.['.name'],
      rules: mine.map((r) => r['.name']),
      uncovered,
      bypass: [],
      tunnels: [],
      foreignDns:
        fromDhcp === 'none'
          ? [...findDhcpOption(opts, 6).flatMap((o) => o.split(',').slice(1)), ...v6]
          : v6.filter((a) => !RESOLVERS[fromDhcp].v6.includes(a)),
      incomplete: fromDhcp !== fromRule || uncovered.length > 0,
    };
    if (f.level !== 'none') {
      f.tunnels = tunnelsOut(out, fw, netConfig, f.level);
      f.bypass = forcing(zone, forcers, dhcp).map((x) => x.name);
      if (f.bypass.length) f.incomplete = true;
    }
    if (!pool || str(pool.ignore) === '1') f.blocker = 'DHCP is off on this network.';
    else if (!zone) f.blocker = 'This network has no firewall zone.';
    return f;
  });
}

/** The rules for `level`: one per way out. */
export function filterRules(level: Level, f: NetworkFilter, ctx: { fw: UciConfig; subnets: Subnet[]; network?: UciConfig }): Record<string, UciValue>[] {
  const zone = zoneOfNetwork(ctx.fw, f.network);
  const subnet = ctx.subnets.find((s) => s.network === f.network);
  // A zone shared with other networks is narrowed by IPv4 subnet, which makes
  // the rule IPv4-only: leave out the IPv6 exceptions fw4 could not pair.
  const shared = !!zone && zone.networks.length > 1 && !!subnet;
  const allowed = [...RESOLVERS[level].v4, ...(shared ? [] : RESOLVERS[level].v6)];
  return waysOut(ctx.fw, ctx.network, zone?.name).map((dest) => ({
    name: `${FILTER_PREFIX}${f.network}`,
    src: f.zone ?? '',
    src_ip: shared ? `${subnet!.address}/${subnet!.prefix}` : '',
    dest,
    dest_ip: allowed.map((a) => `!${a}`),
    proto: ['tcp', 'udp'],
    dest_port: ['53', '853'],
    target: 'REJECT',
  }));
}

/**
 * Ops to move a network to `level`. Turning a filter on overrides the pool's
 * DNS servers; turning it off removes them only while they are still the
 * filter's own, so a custom server set since then survives.
 */
export function filterOps(
  f: NetworkFilter,
  level: FilterLevel,
  ctx: { dhcp: UciConfig; fw: UciConfig; subnets: Subnet[]; network?: UciConfig; forcers?: DnsForcers },
): UciOp[] {
  const ops: UciOp[] = [];
  if (f.pool) {
    const pool = ctx.dhcp[f.pool];
    const opts = list(pool?.dhcp_option);
    const dns = list(pool?.dns);
    const was = levelFromOptions(opts);
    const own = LEVELS.flatMap((l) => RESOLVERS[l].v6);
    ops.push(
      ...diffSection(
        'dhcp',
        f.pool,
        pool,
        level !== 'none'
          ? { dhcp_option: setDhcpOption(opts, 6, RESOLVERS[level].v4), dns: RESOLVERS[level].v6 }
          : { dhcp_option: was !== 'none' ? setDhcpOption(opts, 6, []) : opts, dns: dns.filter((a) => !own.includes(a)) },
      ),
    );
  }
  const wanted = level === 'none' ? [] : filterRules(level, f, ctx);
  wanted.forEach((values, i) => {
    const section = f.rules[i];
    // A rule switched off by hand would leave its way out open.
    if (section) ops.push(...diffSection('firewall', section, ctx.fw[section], { ...values, enabled: '' }));
    else {
      const set = Object.fromEntries(Object.entries(values).filter(([, v]) => v.length > 0));
      ops.push({ op: 'add', config: 'firewall', type: 'rule', values: set });
    }
  });
  for (const section of f.rules.slice(wanted.length)) ops.push({ op: 'delete', config: 'firewall', section });
  if (level !== 'none') for (const x of forcing(f.zone, ctx.forcers, ctx.dhcp)) ops.push(...x.ops);
  // The last filter gone: what netui turned off for the filters comes back.
  const others = sectionsOfType(ctx.fw, 'rule').some((r) => (str(r.name) ?? '').startsWith(FILTER_PREFIX) && !f.rules.includes(r['.name']));
  if (level === 'none' && !others) ops.push(...restoreForcing(ctx.forcers));
  // Any change to the proxy's config makes procd restart it while it runs, and
  // a restart backs up dnsmasq's servers again: put them back as before the
  // proxy in the same apply, as the DNS over HTTPS card does (model/doh.ts).
  const doh = ctx.forcers?.doh;
  if (doh && dohActive(ctx.dhcp) && ops.some((o) => o.config === 'https-dns-proxy')) ops.push(...dohDhcpCleanOps(ctx.dhcp, doh));
  return ops;
}
