import { describe, expect, it } from 'vitest';
import type { UciGet } from '../api/types';
import recorded from '../../test/fixtures/ubus/bench-v2/gateway.uci.get.adblock-fast.json';
import { adblockDraft, adblockOps, readAdblock, validateAdblock, DEFAULT_LIST } from './adblock';

const cfg = () => structuredClone((recorded as UciGet).values);

describe('ad blocking', () => {
  it('reads the stock config: off, block lists with sizes, the required allow entry hidden', () => {
    const a = readAdblock(cfg());
    expect(a.enabled).toBe(false);
    expect(a.lists.length).toBeGreaterThan(10);
    expect(a.lists[0]).toMatchObject({ name: 'Hagezi - Pro', size: 3476485, enabled: false });
    expect(a.allowed).toEqual([]);
  });

  it('suggests the default list when none is chosen', () => {
    const c = cfg();
    const d = adblockDraft(readAdblock(c));
    expect(d.lists).toHaveLength(1);
    expect(c[d.lists[0]!]!.name).toBe(DEFAULT_LIST);
  });

  it('turns blocking on with the chosen lists and domains, keeping jsdelivr allowed', () => {
    const c = cfg();
    const d = { ...adblockDraft(readAdblock(c)), enabled: true, allowed: 'Example.com.\nshop.example.org', blocked: 'ads.example.net' };
    expect(validateAdblock(d)).toEqual({});
    const ops = adblockOps(d, c, false);
    expect(ops[0]).toEqual({
      op: 'set',
      config: 'adblock-fast',
      section: 'config',
      values: { enabled: '1', allowed_domain: ['cdn.jsdelivr.net', 'example.com', 'shop.example.org'], blocked_domain: ['ads.example.net'] },
    });
    expect(ops.filter((o) => o.op === 'set' && o.section !== 'config')).toEqual([
      { op: 'set', config: 'adblock-fast', section: d.lists[0], values: { enabled: '1' } },
    ]);
  });

  it('turns force DNS off when a network has content filtering', () => {
    const c = cfg();
    const ops = adblockOps({ ...adblockDraft(readAdblock(c)), enabled: true }, c, true);
    expect(ops).toContainEqual({ op: 'set', config: 'adblock-fast', section: 'config', values: { force_dns: '0', netui_force_dns: '1' } });
    // Already off (by someone else): left alone, no mark.
    c.config!.force_dns = '0';
    expect(JSON.stringify(adblockOps({ ...adblockDraft(readAdblock(c)), enabled: true }, c, true))).not.toContain('netui_force_dns');
  });

  it('switches force DNS off and on as chosen (issue #25)', () => {
    const c = cfg();
    expect(readAdblock(c).force).toBe(true);
    const off = { ...adblockDraft(readAdblock(c)), force: false };
    expect(adblockOps(off, c, false)).toContainEqual({ op: 'set', config: 'adblock-fast', section: 'config', values: { force_dns: '0' } });
    c.config!.force_dns = '0';
    expect(readAdblock(c).force).toBe(false);
    expect(JSON.stringify(adblockOps(off, c, false))).not.toContain('force_dns');
    expect(adblockOps({ ...off, force: true }, c, false)).toContainEqual({
      op: 'set',
      config: 'adblock-fast',
      section: 'config',
      values: { force_dns: '1' },
    });
  });

  it('names the firewall zones force DNS covers', () => {
    const c = cfg();
    expect(readAdblock(c).forceZones).toEqual(['lan']);
    c.config!.force_dns_interface = ['lan', 'guest iot'];
    expect(readAdblock(c).forceZones).toEqual(['lan', 'guest', 'iot']);
    delete c.config!.force_dns_interface;
    expect(readAdblock(c).forceZones).toEqual(['lan']);
  });

  it('keeps a wish for force DNS while a network is filtered', () => {
    const c = cfg();
    c.config!.force_dns = '0';
    c.config!.netui_force_dns = '1';
    // Off for the filter, wanted: the switch shows on.
    expect(readAdblock(c, true).force).toBe(true);
    // No filter (removed outside netui, the mark left behind): it is off, and shown so.
    expect(readAdblock(c).force).toBe(false);
    const stale = adblockOps(adblockDraft(readAdblock(c)), c, false);
    expect(stale).toContainEqual({ op: 'unset', config: 'adblock-fast', section: 'config', options: ['netui_force_dns'] });
    expect(JSON.stringify(stale)).not.toContain('"force_dns"');
    const d = adblockDraft(readAdblock(c, true));
    expect(JSON.stringify(adblockOps(d, c, true))).not.toContain('force_dns');
    // Switched off now: the mark goes, so removing the filter leaves it off.
    expect(adblockOps({ ...d, force: false }, c, true)).toContainEqual({ op: 'unset', config: 'adblock-fast', section: 'config', options: ['netui_force_dns'] });
    // No filter left: on, mark removed.
    const ops = adblockOps(d, c, false);
    expect(ops).toContainEqual({ op: 'set', config: 'adblock-fast', section: 'config', values: { force_dns: '1' } });
    expect(ops).toContainEqual({ op: 'unset', config: 'adblock-fast', section: 'config', options: ['netui_force_dns'] });
  });

  it('rejects bad domains and an empty selection', () => {
    expect(validateAdblock({ enabled: true, lists: [], allowed: 'not a domain!', blocked: '', force: true })).toMatchObject({
      lists: expect.any(String),
      allowed: expect.stringMatching(/not a domain name/),
    });
  });
});
