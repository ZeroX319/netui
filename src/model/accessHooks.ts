import { useMemo } from 'preact/hooks';
import { useQuery } from '@tanstack/react-query';
import { read } from '../api/ubus';
import type { FirewallExtras } from '../api/types';
import { useInterfaces, useStagedChanges, useUci, useUpnpStatus } from '../api/queries';
import { useTunnel } from '../api/tunnel';
import type { UciConfig } from '../api/types';
import { list, sectionsOfType, str } from '../api/uci';
import type { AccessContext, Outside } from './access';
import type { Client } from './clients';
import { useWanExposure } from './hooks';
import { lanUplink, wanNetworks, type Subnet } from './network';
import { inBedtime, normalizePeople, pauseState, wallClock } from './people';
import { normalizeTunnel } from './tunnel';
import { normalizeUpnp } from './upnp';

// The Access Map's inputs beyond the firewall config: what else on the router
// changes who can reach what, from data netui already reads. Each source is
// optional (a package not installed, a viewer without the right): without
// it, the map leaves that part out.

/** Pauses and bedtimes in force now (People): the firewall script rejects those devices' traffic through the router. */
function people(fw: UciConfig, zone: string | undefined, now: Date): Pick<Outside, 'paused' | 'bedtime'> {
  const paused: Record<string, string> = {};
  const bedtime: Record<string, string> = {};
  const clock = wallClock(now, zone);
  for (const p of normalizePeople(fw)) {
    const pause = pauseState(p, now.getTime() / 1000);
    const asleep = inBedtime(p, clock);
    for (const mac of p.macs) {
      if (pause.paused) paused[mac] = `${p.name}'s devices are paused (People): nothing they send or receive passes the router${pause.until ? ' for now' : ' until resumed'}.`;
      else if (asleep) paused[mac] = `It is bedtime for ${p.name} (People): nothing their devices send or receive passes the router until ${p.bedtime.stop}.`;
      else if (p.bedtimeOn) bedtime[mac] = `${p.name} has a bedtime (People): from ${p.bedtime.start} to ${p.bedtime.stop} on ${p.bedtime.days.join(', ')}, nothing passes the router for their devices.`;
    }
  }
  return { paused, bedtime };
}

export function useAccessContext(base: { fw: UciConfig; subnets: Subnet[]; clients: Client[]; uiZone?: string }) {
  const { fw, subnets, clients, uiZone } = base;
  const wireless = useUci('wireless').data;
  const network = useUci('network').data;
  const dhcp = useUci('dhcp').data;
  const system = useUci('system').data;
  const upnpd = useUci('upnpd').data;
  const opennds = useUci('opennds').data;
  const adblock = useUci('adblock-fast').data;
  const doh = useUci('https-dns-proxy').data;
  const forcers = useMemo(() => ({ adblock, doh }), [adblock, doh]);
  const upnp = upnpd ? normalizeUpnp(upnpd) : undefined;
  const mappings = useUpnpStatus(!!upnp?.enabled).data;
  const tunnel = normalizeTunnel(useTunnel(60_000).data);
  const staged = useStagedChanges().data;
  const ifaces = useInterfaces(false).data;
  const exposure = useWanExposure();
  // What fw4 applies besides its config: rules services add, its own include
  // files, other programs' tables. Changes rarely; a minute is fresh enough.
  const extrasQuery = useQuery({
    queryKey: ['netui.services', 'firewall'],
    queryFn: () => read<FirewallExtras>('netui.services', 'firewall'),
    refetchInterval: 60_000,
    retry: false,
  });
  const extras = extrasQuery.isError ? null : extrasQuery.data;

  // Networks with a default route: their zone is the internet, whatever it is called.
  const uplinkKey = (ifaces?.interface ?? []).filter((i) => i.up && i.route?.some((r) => r.mask === 0)).map((i) => i.interface).join();
  const uplinkNetworks = useMemo(() => (uplinkKey ? uplinkKey.split(',') : []), [uplinkKey]);
  const zone = system ? str(sectionsOfType(system, 'system')[0]?.zonename) : undefined;
  // A minute's resolution is plenty for a pause or a bedtime.
  const minute = Math.floor(Date.now() / 60_000);
  const outside = useMemo<Outside>(() => {
    const out: Outside = people(fw, zone, new Date(minute * 60_000));
    if (upnp?.enabled && upnpd) {
      const s = sectionsOfType(upnpd, 'upnpd')[0];
      const nets = list(s?.internal_iface);
      out.upnp = {
        networks: nets.length ? nets : ['lan'],
        // (Any device on the network can ask for mappings: a flood of them must not slow the page down.)
        mappings: (mappings ?? []).slice(0, 500).map((r) => ({ proto: r.proto.toLowerCase(), external: String(r.extport), internal: String(r.intport), ip: r.intaddr, name: r.descr })),
      };
    }
    if (tunnel && (tunnel.state === 'connected' || tunnel.state === 'connecting')) out.tunnel = true;
    const nds = opennds ? sectionsOfType(opennds, 'opennds')[0] : undefined;
    if (nds && str(nds.enabled) !== '0') {
      const iface = str(nds.gatewayinterface) ?? 'br-lan';
      // openNDS takes an interface section or a device.
      const found = network && Object.values(network).find((n) => n['.type'] === 'interface' && (n['.name'] === iface || str(n.device) === iface));
      if (found) out.portal = [found['.name']];
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fw, zone, minute, upnpd, mappings, tunnel?.state, opennds, network]);

  const ctx = useMemo<AccessContext>(
    () => ({ fw, subnets, clients, uiZone, wireless, network, dhcp, outside, uplinkNetworks, extras, forcers }),
    [fw, subnets, clients, uiZone, wireless, network, dhcp, outside, uplinkNetworks, extras, forcers],
  );
  return {
    ctx,
    /** Firewall changes staged in this session and not applied: the map shows them as if they were. */
    staged: (staged?.firewall?.length ?? 0) > 0,
    /** The WAN is behind another router or carrier-grade NAT: nothing arrives from the real internet. */
    exposure,
    /** This router gets its internet through its LAN (an access point): "Internet" is its unused WAN. */
    accessPoint: !!ifaces && !!lanUplink(ifaces, wanNetworks(fw, network)),
  };
}
