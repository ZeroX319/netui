// The gateway's radios and the devices on each, for Topology and the
// Dashboard's WiFi card. Apart from model/topology so that the Dashboard does
// not carry the rest of the tree (Topology is a lazy page).

import type { Client } from './clients';
import { displayName, isOffline } from './clients';
import type { WifiModel } from './wifi';

export interface TopoClient {
  mac: string;
  name: string;
  ip?: string;
  /** dBm, wireless only. */
  signal?: number;
  ssid?: string;
  /** Wired: the bridge port it was heard on ("lan2"), or "mesh" behind a mesh node. */
  port?: string;
  /** A repeater: the devices behind it (they reach the router through its link). */
  behind?: TopoClient[];
}

export interface TopoRadio {
  section: string;
  band: string;
  enabled: boolean;
  /** Live channel when up, else the configured one ("Auto" for auto). */
  channel?: string;
  /** "80 MHz" from htmode. */
  width?: string;
  ssids: string[];
  clients: TopoClient[];
  /** Nothing runs on it and no device is on it: not a branch of the network. */
  idle: boolean;
}

/** "HE80" -> "80 MHz"; "NOHT" or unknown -> undefined. */
export function channelWidth(htmode: string | undefined): string | undefined {
  const m = htmode ? /^(?:HT|VHT|HE|EHT)(\d+)\+?$/.exec(htmode) : null;
  return m ? `${m[1]} MHz` : undefined;
}

/** On the network now: associated, or heard from on a bridge port (see isOffline). */
export function isPresent(c: Client): boolean {
  return !isOffline(c);
}

export const byName = (a: TopoClient, b: TopoClient) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });

export function topoClient(c: Client, present: Client[]): TopoClient {
  const port = c.wireless ? undefined : c.wired?.mesh ? 'mesh' : c.wired?.port;
  const behind = c.repeater ? present.filter((b) => b.via?.mac === c.mac).map((b) => topoClient(b, present)).sort(byName) : [];
  return {
    mac: c.mac,
    name: displayName(c),
    ip: c.ip,
    signal: c.wireless?.signal,
    ssid: c.wireless?.ssid,
    ...(port ? { port } : {}),
    ...(behind.length ? { behind } : {}),
  };
}

/** Devices in a list, those behind its repeaters included. */
export const deviceCount = (list: TopoClient[]): number => list.reduce((n, c) => n + 1 + (c.behind?.length ?? 0), 0);

/**
 * Each radio with the devices on it; stations matched to no radio (not by
 * ifname, nor as the only radio on their band) go to otherWireless.
 */
export function radioLanes(wifi: WifiModel | undefined, present: Client[]): { radios: TopoRadio[]; otherWireless: TopoClient[] } {
  const radios: TopoRadio[] = (wifi?.radios ?? []).map((r) => {
    const members = (wifi?.wlans ?? []).flatMap((w) =>
      w.members.filter((m) => m.radio === r.section).map((m) => ({ ssid: w.ssid, member: m })),
    );
    const ifnames = new Set(members.map((m) => m.member.ifname).filter(Boolean));
    return {
      section: r.section,
      band: r.bandLabel,
      enabled: r.enabled,
      channel: r.live?.channel != null ? String(r.live.channel) : r.channel === 'auto' ? 'Auto' : r.channel,
      width: channelWidth(r.htmode),
      ssids: [...new Set(members.filter((m) => m.member.enabled && r.enabled).map((m) => m.ssid))],
      clients: present
        .filter((c) => c.wireless && !c.wireless.ap && ifnames.has(c.wireless.ifname))
        .map((c) => topoClient(c, present))
        .sort(byName),
      idle: !!r.idle,
    };
  });

  const placed = new Set(radios.flatMap((r) => r.clients.map((c) => c.mac)));
  const otherWireless: TopoClient[] = [];
  // Stations on adopted access points hang off those devices, not this router's radios.
  for (const c of present.filter((x) => x.wireless && !x.wireless.ap && !placed.has(x.mac))) {
    // Not matched by ifname (e.g. the radio is down in UCI but still serving):
    // fall back to the only radio on the same band.
    const sameBand = radios.filter((r) => r.band === c.wireless!.band);
    if (sameBand.length === 1) sameBand[0]!.clients.push(topoClient(c, present));
    else otherWireless.push(topoClient(c, present));
  }
  radios.forEach((r) => {
    r.clients.sort(byName);
    // Still serving a device although the settings say off: it stays a branch.
    r.idle &&= r.clients.length === 0;
  });

  return { radios, otherWireless };
}
