// Which internet connection a device uses with multi-WAN.
//
// One mwan3 rule per device, dev<mac> (mwan3 skips names over 15 characters),
// matching its reserved IPv4
// address (mwan3 matches addresses, not MACs) and pointing at one of mwan3's
// stock policies. mwan3 takes the first matching rule, so these rules are kept
// ahead of every other rule (the stock https and default rules): any other
// rule in front of one of ours is moved behind them (deleted and added again).
// A device without a reservation gets one for its current address.
//
// IPv6 only runs over WAN1, and mwan3's rules here match IPv4 addresses, so a
// device sent to WAN2 first would still reach the internet over IPv6 through
// WAN1. For those, a firewall rule netui_dev6_<mac> rejects its IPv6 traffic to
// the internet (by MAC): it falls back to IPv4, which follows its WAN. Its
// IPv6 on the local network is untouched.

import type { UciConfig } from '../api/types';
import { diffSection, list, sectionsOfType, str, type UciOp } from '../api/uci';
import { frameMac, type Client } from './clients';
import { isDeviceRule, isTailnetRule, keepRulesFirst, ruleName, v6RuleName, WAN_CHOICES, type DeviceWan, type WanChoice } from './wanRules';

export * from './wanRules';

/** Choices that put WAN2 first: IPv6 (WAN1 only) would bypass them. */
export const blocksIpv6 = (choice: WanChoice) => choice === 'wan2' || choice === 'wan2_only';

function v6Ops(choice: WanChoice, mac: string, fw: UciConfig | undefined): UciOp[] {
  if (!fw) return [];
  const name = v6RuleName(mac);
  const have = fw[name];
  if (!blocksIpv6(choice)) return have ? [{ op: 'delete', config: 'firewall', section: name }] : [];
  const zones = sectionsOfType(fw, 'zone');
  // The zone called wan, else the one WAN1 is in (a renamed internet zone).
  const dest = str((zones.find((z) => str(z.name) === 'wan') ?? zones.find((z) => list(z.network).includes('wan')))?.name);
  if (!dest) return [];
  const values = {
    name: `netui: ${mac.toUpperCase()} uses WAN2, IPv4 only`,
    src: '*',
    dest,
    family: 'ipv6',
    src_mac: mac.toUpperCase(),
    proto: 'all',
    target: 'REJECT',
  };
  return have ? diffSection('firewall', name, have, values) : [{ op: 'add', config: 'firewall', type: 'rule', name, values }];
}

/** The address a device's rule should match: its reservation, else its current lease. */
export function wanAddress(c: Client): string | undefined {
  return c.reservation?.ip ?? c.ip;
}

export function validateWanChoice(choice: WanChoice, c: Client): string | null {
  if (choice === 'auto') return null;
  if (!wanAddress(c)) return 'This device has no IPv4 address yet. Connect it once, then choose its connection.';
  return null;
}

function ruleValues(choice: Exclude<WanChoice, 'auto'>, ip: string) {
  return { src_ip: ip, family: 'ipv4', proto: 'all', use_policy: WAN_CHOICES[choice].policy! };
}

/**
 * Ops to give the device `choice`: its rule (added, changed or removed),
 * a reservation for the address it matches, the rule order, and (with `fw`)
 * its IPv6 block when WAN2 comes first.
 */
export function wanChoiceOps(choice: WanChoice, c: Client, mwan3: UciConfig, dhcp: UciConfig, fw?: UciConfig): UciOp[] {
  const name = ruleName(c.mac);
  const rule = mwan3[name];
  if (choice === 'auto') return [...(rule ? [{ op: 'delete' as const, config: 'mwan3' as const, section: name }] : []), ...v6Ops(choice, frameMac(c), fw)];
  const ip = wanAddress(c)!;
  const ops: UciOp[] = [];

  // A fixed address, so the rule keeps matching this device.
  const r = c.reservation;
  if (!r) ops.push({ op: 'add', config: 'dhcp', type: 'host', values: { mac: [c.mac.toUpperCase()], ip } });
  else if (!r.ip) ops.push(...diffSection('dhcp', r.section, dhcp[r.section], { ip }));

  if (rule) ops.push(...diffSection('mwan3', name, rule, ruleValues(choice, ip)));
  else ops.push({ op: 'add', config: 'mwan3', type: 'rule', name, values: ruleValues(choice, ip) });
  // Tailscale's bypass rules count as ours, so they stay in front.
  ops.push(...keepRulesFirst(mwan3, (n) => isDeviceRule(n) || isTailnetRule(n), !rule));
  ops.push(...v6Ops(choice, frameMac(c), fw));
  return ops;
}

/** The device's rule matches an address it no longer has reserved. */
export function wanRuleStale(d: DeviceWan, c: Client): boolean {
  return d.choice !== 'auto' && !!d.ip && d.ip !== wanAddress(c);
}

